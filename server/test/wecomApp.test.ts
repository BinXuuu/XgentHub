import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

// 企业微信自建应用：加解密对得上官方示例；回调端口校验网址、收消息、按指令操作任务；通知私聊发出。
// 企业微信那头用本机的假服务代替（WECOM_BOT_API_BASE 指过去），收到的每条「发消息」都记下来。

const env = setupIsolatedDb("wecom-app");
const sent: { touser: string; content: string }[] = [];
const fakeWecom = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url?.startsWith("/cgi-bin/gettoken")) {
      res.end(JSON.stringify({ errcode: 0, access_token: "fake-token", expires_in: 7200 }));
      return;
    }
    const payload = JSON.parse(body || "{}");
    sent.push({ touser: payload.touser, content: payload.text?.content ?? "" });
    res.end(JSON.stringify({ errcode: 0, errmsg: "ok" }));
  });
});
await new Promise<void>((resolve) => fakeWecom.listen(0, "127.0.0.1", resolve));
process.env.WECOM_BOT_API_BASE = `http://127.0.0.1:${(fakeWecom.address() as AddressInfo).port}`;

const { db } = await import("../src/db/index.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const crypto = await import("../src/services/wecomCrypto.ts");
const app = await import("../src/services/wecomAppService.ts");

const CORP = "ww0123456789abcdef";
const TOKEN = "xgentToken123";
const AES = "jWmYm7qr5nMoAUwZRjGtBxmz3KA1tkAj3ykkR6q2B2C";
const PORT = 42000 + Math.floor(Math.random() * 2000);

let workspaceId = "";

before(async () => {
  workspaceId = createWorkspace({ name: "企业微信测试", path: env.root, allowedAgentKinds: ["mock"] }).id;
  await app.updateWecomAppSettings({
    corpId: CORP,
    agentId: "1000002",
    secret: "s3cret",
    token: TOKEN,
    encodingAesKey: AES,
    userIds: "zhangsan",
    callbackPort: PORT,
    defaultAgentId: "mock",
    defaultWorkspaceId: workspaceId,
  });
});

after(async () => {
  await app.updateWecomAppSettings({ enabled: false });
  await waitForSnapshotsIdle();
  await new Promise<void>((resolve) => fakeWecom.close(() => resolve()));
  db.close();
  env.cleanup();
});

/** 像企业微信那样把一条文字消息加密、签名，POST 到回调端口。 */
let msgId = 1;
async function say(text: string, from = "zhangsan") {
  const xml = `<xml><ToUserName><![CDATA[${CORP}]]></ToUserName><FromUserName><![CDATA[${from}]]></FromUserName><CreateTime>${Math.floor(Date.now() / 1000)}</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[${text}]]></Content><MsgId>${msgId++}</MsgId><AgentID>1000002</AgentID></xml>`;
  const encrypted = crypto.wecomEncrypt(AES, CORP, xml);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = "12345";
  const signature = crypto.wecomSignature(TOKEN, timestamp, nonce, encrypted);
  const before = sent.length;
  const res = await fetch(`http://127.0.0.1:${PORT}/wecom/callback?msg_signature=${signature}&timestamp=${timestamp}&nonce=${nonce}`, {
    method: "POST",
    body: `<xml><ToUserName><![CDATA[${CORP}]]></ToUserName><Encrypt><![CDATA[${encrypted}]]></Encrypt><AgentID><![CDATA[1000002]]></AgentID></xml>`,
  });
  assert.equal(res.status, 200);
  // 通知末尾都有「—— Xgent · 电脑名」，回复没有：这样不会把同时到的通知当成回复
  const reply = await waitFor(() => sent.slice(before).find((item) => item.touser === from && !item.content.includes("—— Xgent ·")), {
    timeoutMs: 10_000,
    description: `reply to「${text}」`,
  });
  return reply.content;
}

test("crypto matches the official WeCom sample", () => {
  const echostr = "P9nAzCzyDtyTWESHep1vC5X9xho/qYX3Zpb4yKa9SKld1DsH3Iyt3tP3zNdtp+4RPcs8TgAE7OaBO+FZXvnaqQ==";
  assert.equal(crypto.wecomSignature("QDG6eK", "1409659589", "263014780", echostr), "5c45ff5e21c57e6ad56bac8758b79b1d9ac89fd3");
  assert.equal(crypto.wecomDecrypt(AES, "wx5823bf96d3bd56c7", echostr), "1616140317555161061");
  assert.equal(crypto.wecomDecrypt(AES, CORP, crypto.wecomEncrypt(AES, CORP, "你好 Xgent")), "你好 Xgent");
  assert.throws(() => crypto.wecomDecrypt(AES, "another-corp", crypto.wecomEncrypt(AES, CORP, "x")), /CorpID/);
});

test("secrets are not sent back; can't switch on until everything is filled", async () => {
  const status = app.getWecomAppStatus() as unknown as Record<string, unknown>;
  assert.equal(status.secret, undefined);
  assert.equal(status.encodingAesKey, undefined);
  assert.equal(status.secretSet, true);
  await assert.rejects(app.updateWecomAppSettings({ encodingAesKey: "short" }), /43 位/);
  // 留空不改
  await app.updateWecomAppSettings({ secret: "" });
  assert.equal(app.loadWecomAppSettings().secret, "s3cret");
});

test("the callback port answers WeCom's URL check and nothing else", async () => {
  await app.updateWecomAppSettings({ enabled: true });
  assert.equal(app.getWecomAppStatus().listening, true);

  const echostr = crypto.wecomEncrypt(AES, CORP, "echo-12345");
  const sig = crypto.wecomSignature(TOKEN, "1", "2", echostr);
  const ok = await fetch(`http://127.0.0.1:${PORT}/wecom/callback?msg_signature=${sig}&timestamp=1&nonce=2&echostr=${encodeURIComponent(echostr)}`);
  assert.equal(await ok.text(), "echo-12345");

  const bad = await fetch(`http://127.0.0.1:${PORT}/wecom/callback?msg_signature=wrong&timestamp=1&nonce=2&echostr=${encodeURIComponent(echostr)}`);
  assert.equal(bad.status, 401);
  const other = await fetch(`http://127.0.0.1:${PORT}/api/tasks`);
  assert.equal(other.status, 404, "这个端口只认 /wecom/callback");
});

test("only listed members can talk to Xgent", async () => {
  assert.match(await say("列表", "lisi"), /没有权限/);
  assert.match(await say("帮助"), /新任务/);
});

test("new task → approve → high-risk needs the computer → deny → follow-up, all from WeCom", async () => {
  const created = await say("新任务 把 helper 的返回值改成 2");
  assert.match(created, /已新建任务 #1/);
  const task = taskManager.listTasks()[0];
  assert.equal(task.agentId, "mock");
  assert.equal(task.workspaceId, workspaceId);

  // 中风险命令等批准：应用私聊发来通知
  const notice = await waitFor(() => sent.find((item) => /命令待审批 #1/.test(item.content)), { timeoutMs: 15_000, description: "approval notice" });
  assert.match(notice.content, /npm install left-pad/);
  assert.match(notice.content, /回复「批准」或「拒绝」/);
  assert.match(await say("批准"), /已批准 #1 的命令：npm install left-pad/);

  // 高风险命令：企业微信里不让批
  await waitFor(() => taskManager.listApprovals(task.id).find((item) => item.status === "pending" && item.command.includes("git push")), {
    timeoutMs: 15_000,
    description: "push approval",
  });
  const pushNotice = await waitFor(() => sent.find((item) => /高风险命令待审批 #1/.test(item.content)), { timeoutMs: 10_000, description: "push notice" });
  assert.match(pushNotice.content, /请到电脑上批准；回复「拒绝」可以直接拒绝/);
  assert.match(await say("可以"), /高风险命令，为了安全请到电脑上批准/);
  assert.match(await say("拒绝 先别推"), /已拒绝 #1 的命令：git push origin main/);
  await waitFor(() => (taskManager.getTask(task.id)?.status === "review" ? true : null), { timeoutMs: 15_000, description: "review" });

  // 进入复核的通知里带着 Agent 的最新回复
  const review = await waitFor(() => sent.find((item) => /任务进入复核 #1/.test(item.content)), { timeoutMs: 10_000, description: "review notice" });
  assert.match(review.content, /已跳过 git push/);

  // 「好的」这时没有命令要批，就当普通的一句话发给任务
  assert.match(await say("好的，再加一个单元测试"), /已发给 #1/);
  await waitFor(() => taskManager.listMessages(task.id).find((item) => item.role === "agent" && item.content.includes("再加一个单元测试")), {
    timeoutMs: 15_000,
    description: "follow-up reply",
  });
  // 追问后的这一轮做完，也要再通知一次（以前同一个任务只通知一次「进入复核」）
  const second = await waitFor(() => sent.filter((item) => /任务进入复核 #1/.test(item.content))[1], { timeoutMs: 10_000, description: "second review notice" });
  assert.match(second.content, /已收到你的补充："好的，再加一个单元测试"/);

  const list = await say("列表");
  assert.match(list, /#1 待复核 · 把 helper 的返回值改成 2/);
  assert.match(await say("#9"), /没有 #9 这个任务/);
  assert.match(await say("看看"), /Agent：/);
});

test("WeCom retries the same message: handled only once", async () => {
  const xml = `<xml><FromUserName><![CDATA[zhangsan]]></FromUserName><CreateTime>1</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[帮助]]></Content><MsgId>dup-1</MsgId></xml>`;
  const encrypted = crypto.wecomEncrypt(AES, CORP, xml);
  const sig = crypto.wecomSignature(TOKEN, "1", "2", encrypted);
  let handled = 0;
  const handler = async () => {
    handled += 1;
    return null;
  };
  const url = new URL(`http://x/wecom/callback?msg_signature=${sig}&timestamp=1&nonce=2`);
  const body = `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`;
  await app.handleCallback("POST", url, body, handler);
  await app.handleCallback("POST", url, body, handler);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(handled, 1);
});

test("answering an Agent's question from WeCom: a number picks the option", async () => {
  const task = taskManager.listTasks()[0];
  const questions = [
    { id: "plan", header: "方案", question: "用哪个方案？", options: [{ label: "方案A", description: "" }, { label: "方案B", description: "改动小" }], allowOther: true, secret: false },
  ];
  db.prepare("INSERT INTO approvals (id, task_id, command, cwd, risk_level, reason, status, created_at, questions) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)").run(
    "q-1", task.id, "Agent 在问你问题", env.root, "low", "", new Date().toISOString(), JSON.stringify(questions)
  );
  assert.match(await say("看看"), /Agent 在问你：\n用哪个方案？\n   1\) 方案A\n   2\) 方案B —— 改动小/);
  // 在问问题时「可以」不算批准命令，算回答；这里回数字 2
  assert.match(await say("2"), /已回答，#1 继续干活/);
  const approval = taskManager.listApprovals(task.id).find((item) => item.id === "q-1")!;
  assert.equal(approval.status, "approved");
  assert.deepEqual(approval.answers, { plan: ["方案B"] });
});
