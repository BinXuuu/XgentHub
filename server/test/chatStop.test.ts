import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

// 聊天：中途停止、断线时留住已经写出来的文字、别的设备能收到变化。
const env = setupIsolatedDb("chat-stop");
const fakeAcp = path.resolve(import.meta.dirname, "fixtures", "fake-acp.cjs");
const acpLog = path.join(env.root, "acp-calls.jsonl");
const shim = path.join(env.root, process.platform === "win32" ? "fake-acp.cmd" : "fake-acp.sh");
if (process.platform === "win32") fs.writeFileSync(shim, `@"${process.execPath}" "${fakeAcp}" %*\r\n`);
else fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fakeAcp}" "$@"\n`, { mode: 0o755 });
process.env.FAKE_ACP_LOG = acpLog;

const { db } = await import("../src/db/index.ts");
const { bus } = await import("../src/eventBus.ts");
const { chatService } = await import("../src/services/chatService.ts");
const { createCustomAgent } = await import("../src/services/customAgentService.ts");
const { networkAskError } = await import("../src/adapters/askErrors.ts");

/** 假模型：先写一段，再按消息里的词决定停在那里不动、断线还是写完。 */
let lastBody: any = null;
let dropped = 0;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    lastBody = JSON.parse(body);
    // 之前的对话也在这条里，只看最后说的那句
    const text = JSON.stringify(lastBody.messages.at(-1));
    const last = ["一直不回", "写到一半停住", "写到一半断线", "写完它"].sort((a, b) => text.lastIndexOf(b) - text.lastIndexOf(a))[0];
    res.on("close", () => {
      if (!res.writableEnded) dropped += 1;
    });
    if (last === "一直不回") return;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "写好的前半段" } }] })}\n\n`);
    if (last === "写到一半停住") return;
    if (last === "写到一半断线") return void setTimeout(() => res.destroy(), 300);
    res.end("data: [DONE]\n\n");
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

after(async () => {
  server.closeAllConnections();
  server.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  db.close();
  env.cleanup();
});

const agent = createCustomAgent({ template: "api", name: "慢模型", baseUrl, apiKey: "k", defaultModel: "m" });
const STOPPED = "已停止，这一轮还没有写出内容。";

/** 页面收到的实时片段里有了这段文字 */
function written(chatId: string, text: string): Promise<void> {
  return new Promise((resolve) => {
    let all = "";
    const listen = (payload: { delta?: string }) => {
      all += payload.delta ?? "";
      if (!all.includes(text)) return;
      bus.off(`draft:chat:${chatId}`, listen);
      resolve();
    };
    bus.on(`draft:chat:${chatId}`, listen);
  });
}

test("stopping keeps what was already written and cuts the request", async () => {
  const chat = chatService.createChat({ agentId: agent.id, title: "停一半" });
  const seen = written(chat.id, "前半段");
  const sending = chatService.sendMessage(chat.id, "写到一半停住");
  await seen;
  const before = dropped;
  assert.equal(chatService.stopReply(chat.id), true);
  const { agentMessage } = await sending;
  assert.equal(agentMessage.content, "写好的前半段\n\n> 这一轮中途停了，上面是停下之前已经写出来的部分。");
  assert.equal(chatService.getChat(chat.id)?.status, "idle");
  await waitFor(() => (dropped > before ? true : null), { timeoutMs: 5_000, description: "request cut" });
  assert.equal(chatService.stopReply(chat.id), false, "没有在回复了");
});

test("stopping before anything is written says so, and that note is not sent to the agent later", async () => {
  const chat = chatService.createChat({ agentId: agent.id, title: "还没写" });
  const sending = chatService.sendMessage(chat.id, "一直不回");
  await new Promise((resolve) => setTimeout(resolve, 200));
  chatService.stopReply(chat.id);
  assert.equal((await sending).agentMessage.content, STOPPED);
  const next = await chatService.sendMessage(chat.id, "写完它");
  assert.equal(next.agentMessage.content, "写好的前半段");
  assert.ok(!JSON.stringify(lastBody).includes("已停止"));
});

test("a connection that breaks midway keeps the text and explains the reason in plain words", async () => {
  const chat = chatService.createChat({ agentId: agent.id, title: "断线" });
  const { agentMessage } = await chatService.sendMessage(chat.id, "写到一半断线");
  assert.equal(agentMessage.content, "写好的前半段\n\n> 写到这里断了：和 慢模型 的连接断了");
  assert.equal(chatService.getChat(chat.id)?.status, "failed");
});

test("deleting a chat while it is replying stops the reply", async () => {
  const chat = chatService.createChat({ agentId: agent.id, title: "删掉" });
  const sending = chatService.sendMessage(chat.id, "一直不回");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const before = dropped;
  chatService.deleteChat(chat.id);
  await assert.rejects(sending, /已经删除/);
  await waitFor(() => (dropped > before ? true : null), { timeoutMs: 5_000, description: "request cut" });
});

test("stopping an ACP agent cancels its turn", async () => {
  const acp = createCustomAgent({ template: "acp", name: "慢 ACP", command: shim, args: "--acp" });
  const chat = chatService.createChat({ agentId: acp.id, title: "ACP" });
  const sending = chatService.sendMessage(chat.id, "慢一点");
  const calls = () => (fs.existsSync(acpLog) ? fs.readFileSync(acpLog, "utf8") : "");
  await waitFor(() => (calls().includes('"session/prompt"') ? true : null), { timeoutMs: 20_000, description: "prompt sent" });
  chatService.stopReply(chat.id);
  assert.equal((await sending).agentMessage.content, STOPPED);
  await waitFor(() => (calls().includes('"session/cancel"') ? true : null), { timeoutMs: 5_000, description: "cancel sent" });
});

test("stopping a command-line agent also ends the programs it started", async () => {
  const pidFile = path.join(env.root, "child.pid");
  const script = path.join(env.root, "slow-cli.cjs");
  fs.writeFileSync(
    script,
    `const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setTimeout(() => {}, 60000);`
  );
  const cli = createCustomAgent({ template: "cli", name: "慢命令行", command: process.execPath, argsTemplate: `"${script.replaceAll("\\", "/")}"` });
  const chat = chatService.createChat({ agentId: cli.id, title: "命令行" });
  const sending = chatService.sendMessage(chat.id, "你好");
  const pid = await waitFor(() => (fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, "utf8"))) || null, { timeoutMs: 15_000, description: "child started" });
  chatService.stopReply(chat.id);
  assert.equal((await sending).agentMessage.content, STOPPED);
  await waitFor(
    () => {
      try {
        process.kill(pid as number, 0);
        return null;
      } catch {
        return true;
      }
    },
    { timeoutMs: 10_000, description: "child ended" }
  );
});

test("other devices hear about every chat change, once per change", async () => {
  const heard: string[] = [];
  const listen = (event: { kind?: string; chatId?: string }) => void (event.kind === "chat_changed" && heard.push(event.chatId!));
  // 上一项测试最后那次变化是稍后才通知的，等它发完再开始听
  await new Promise((resolve) => setTimeout(resolve, 20));
  bus.on("dashboard", listen);
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return heard.splice(0);
  };
  try {
    const chat = chatService.createChat({ agentId: agent.id, title: "同步" });
    assert.deepEqual(await settle(), [chat.id]);
    chatService.renameChat(chat.id, "改了名");
    assert.deepEqual(await settle(), [chat.id]);
    await chatService.sendMessage(chat.id, "写完它");
    assert.deepEqual(await settle(), [chat.id, chat.id], "收到提问一次，回复写完一次");
    chatService.deleteChat(chat.id);
    assert.deepEqual(await settle(), [chat.id]);
  } finally {
    bus.off("dashboard", listen);
  }
});

test("network codes are turned into plain words", () => {
  const say = (code: string) => networkAskError("小助手", Object.assign(new TypeError("fetch failed"), { cause: { code } })).message;
  assert.equal(say("UND_ERR_HEADERS_TIMEOUT"), "等了 5 分钟，小助手 一直没有回应");
  assert.match(say("ECONNREFUSED"), /没有开着/);
  assert.match(say("ENOTFOUND"), /找不到这个地址/);
  assert.equal(say("SOMETHING_NEW"), "连不上 小助手：SOMETHING_NEW");
});
