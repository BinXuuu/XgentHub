import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("wecom-bot");
// 这里只测接口本身，登录校验在别的测试里测过：不设令牌 = 本机开发模式，直接放行。
process.env.ADMIN_TOKEN = "";
const { db } = await import("../src/db/index.ts");
const { config } = await import("../src/config.ts");
const wecom = await import("../src/services/wecomBotService.ts");
const Fastify = (await import("fastify")).default;
const { registerNotificationRoutes } = await import("../src/routes/notifications.ts");

const app = Fastify();
registerNotificationRoutes(app);
await app.ready();

const KEY = "693a91f6-7xxx-4bc4-97a0-0ec2sifa5aaa";
const settingsFile = () => path.join(config.dataDir, "wecom-bot.json");

after(async () => {
  await app.close();
  db.close();
  env.cleanup();
});

beforeEach(() => {
  fs.rmSync(settingsFile(), { force: true });
  wecom.resetWecomStateForTest();
});

function fakeFetch(reply: { errcode: number; errmsg?: string } = { errcode: 0, errmsg: "ok" }) {
  const calls: { url: string; body: any }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

function notification(source: string, level: string, title = "任务已完成", detail = "修登录页") {
  return { id: "n1", level, title, detail, taskId: "t1", source, sourceKey: "k", readAt: null, createdAt: new Date().toISOString() } as any;
}

test("accepts a full webhook URL or a bare key, rejects other sites", () => {
  assert.equal(wecom.parseWecomKey(`https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${KEY}`), KEY);
  assert.equal(wecom.parseWecomKey(`  ${KEY}  `), KEY);
  assert.throws(() => wecom.parseWecomKey(`https://evil.example.com/cgi-bin/webhook/send?key=${KEY}`), /不是企业微信群机器人的地址/);
  assert.throws(() => wecom.parseWecomKey("https://qyapi.weixin.qq.com/cgi-bin/webhook/send"), /没找到机器人的 key/);
  assert.throws(() => wecom.parseWecomKey(""), /请粘贴/);
});

test("the key is never sent back to the page, only its last 4 characters", async () => {
  const res = await app.inject({ method: "PUT", url: "/api/notifications/wecom", payload: { webhook: `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${KEY}` } });
  assert.equal(res.statusCode, 200);
  assert.ok(!res.body.includes(KEY), "返回里不能有完整的 key");
  const status = res.json();
  assert.equal(status.enabled, true, "填了地址就自动打开");
  assert.equal(status.keyTail, KEY.slice(-4));
  assert.deepEqual(status.categories, { attention: true, done: true, failed: true, progress: false });

  const bad = await app.inject({ method: "PUT", url: "/api/notifications/wecom", payload: { webhook: "https://example.com/x" } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /不是企业微信/);

  const cleared = await app.inject({ method: "PUT", url: "/api/notifications/wecom", payload: { clear: true } });
  assert.equal(cleared.json().configured, false);
  assert.equal(cleared.json().enabled, false, "地址删了就一定是关的");
});

test("forwards only the chosen categories, as a text message to the bot", async () => {
  wecom.updateWecomBotSettings({ webhook: KEY });
  const { calls, impl } = fakeFetch();

  await wecom.forwardNotificationToWecom(notification("task_status", "success"), impl);
  await wecom.forwardNotificationToWecom(notification("approval", "warn", "命令待审批", "rm -rf build"), impl);
  await wecom.forwardNotificationToWecom(notification("subtask_dispatch", "info", "子任务已派发"), impl); // 其它进度：默认不发

  assert.equal(calls.length, 2);
  assert.match(calls[0].url, new RegExp(`/cgi-bin/webhook/send\\?key=${KEY}$`));
  assert.equal(calls[0].body.msgtype, "text");
  assert.match(calls[0].body.text.content, /^✅ 任务已完成\n修登录页\n—— Xgent · /);
  assert.match(calls[1].body.text.content, /^🔔 命令待审批\nrm -rf build/);
  assert.ok(wecom.getWecomBotStatus().lastSentAt);

  wecom.updateWecomBotSettings({ enabled: false });
  await wecom.forwardNotificationToWecom(notification("task_status", "success"), impl);
  assert.equal(calls.length, 2, "关掉后不发");
});

test("a dead bot address is reported in the status, not thrown", async () => {
  wecom.updateWecomBotSettings({ webhook: KEY });
  const { impl } = fakeFetch({ errcode: 93000, errmsg: "invalid webhook url" });
  await wecom.forwardNotificationToWecom(notification("task_status", "danger", "任务失败"), impl);
  assert.match(wecom.getWecomBotStatus().lastError ?? "", /机器人地址失效/);
  await assert.rejects(wecom.sendWecomTest(impl), /机器人地址失效/);
});

test("stays under WeCom's 20-per-minute limit and says how many were skipped", async () => {
  wecom.updateWecomBotSettings({ webhook: KEY });
  const { calls, impl } = fakeFetch();
  for (let i = 0; i < wecom.WECOM_RATE_LIMIT + 3; i += 1) await wecom.forwardNotificationToWecom(notification("task_status", "success"), impl);
  assert.equal(calls.length, wecom.WECOM_RATE_LIMIT);
});

test("long details are cut short", () => {
  const text = wecom.formatWecomText(notification("task_status", "danger", "任务失败", "错".repeat(1000)));
  assert.ok(text.length < 520);
  assert.match(text, /…\n—— Xgent/);
});

test("switching to another bot forgets the old bot's send record", async () => {
  wecom.updateWecomBotSettings({ webhook: KEY });
  await wecom.sendWecomTest(fakeFetch().impl);
  assert.ok(wecom.getWecomBotStatus().lastSentAt);
  wecom.updateWecomBotSettings({ webhook: "abcdefgh-0000-1111" });
  assert.equal(wecom.getWecomBotStatus().lastSentAt, null);
});
