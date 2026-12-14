import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHmac } from "node:crypto";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";
const env = setupIsolatedDb("notification-channels");
const { config } = await import("../src/config.ts");
const { db } = await import("../src/db/index.ts");
const service = await import("../src/services/notificationChannelService.ts");
const { extractTerminalQr, startChannelLogin, getChannelLogin, cancelChannelLogin, openclawChannelStatus, sendOpenclawChannelMessage } = await import("../src/services/openclawChannelService.ts");
const Fastify = (await import("fastify")).default;
const { registerNotificationRoutes } = await import("../src/routes/notifications.ts");
const app = Fastify(); registerNotificationRoutes(app); await app.ready();
after(async () => { await app.close(); db.close(); env.cleanup(); });
beforeEach(() => fs.rmSync(path.join(config.dataDir, "notification-channels.json"), { force: true }));
const telegram = { token: "12345:secret_token", chatId: "-1234567" };
test("channels preserve secrets on edits, never return credentials, and require complete configuration to enable", () => {
  assert.equal(service.listNotificationChannels().length, 9);
  const saved = service.updateNotificationChannel("telegram", { values: telegram });
  assert.equal(saved.enabled, false); assert.equal(saved.configured, true);
  assert.deepEqual(saved.values, { chatId: telegram.chatId }); assert.deepEqual(saved.secrets, ["token"]);
  service.updateNotificationChannel("telegram", { values: { token: "", chatId: "99" }, enabled: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(config.dataDir, "notification-channels.json"), "utf8")).telegram.values.token, telegram.token);
  assert.throws(() => service.updateNotificationChannel("feishu", { enabled: true }), /必填/);
  assert.throws(() => service.updateNotificationChannel("slack", { values: { webhook: "https://evil.example/" } }), /官方/);
  assert.throws(() => service.updateNotificationChannel("webhook", { values: { webhook: "http://example.com" } }), /HTTPS/);
  assert.throws(() => service.updateNotificationChannel("instagram", { values: { accountId: "../messages" } }), /数字/);
  assert.equal(service.updateNotificationChannel("telegram", { clear: true }).configured, false);
});
test("Feishu and DingTalk signatures and Telegram/Instagram payloads match their APIs", () => {
  const feishu = service.channelRequest("feishu", { webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/key", secret: "s" }, "hello", 1700000000000);
  assert.equal((feishu.body as any).sign, createHmac("sha256", "1700000000\ns").update("").digest("base64"));
  const ding = service.channelRequest("dingtalk", { webhook: "https://oapi.dingtalk.com/robot/send?access_token=k", secret: "s" }, "hi", 1700000000000);
  assert.equal(new URL(ding.url).searchParams.get("sign"), createHmac("sha256", "s").update("1700000000000\ns").digest("base64"));
  const tg = service.channelRequest("telegram", telegram, "中文"); assert.deepEqual(tg.body, { chat_id: telegram.chatId, text: "中文" });
  const ig = service.channelRequest("instagram", { token: "secret", accountId: "123", recipientId: "456" }, "hi");
  assert.equal(ig.url, "https://graph.instagram.com/v25.0/123/messages"); assert.equal(ig.headers.Authorization, "Bearer secret");
  assert.deepEqual(ig.body, { recipient: { id: "456" }, message: { text: "hi" } });
});
test("notification dispatch respects enabled/category filters, records delivery and rejects provider errors", async () => {
  const calls: any[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => { calls.push({ url, ...init }); return new Response('{"ok":true}'); }) as typeof fetch;
  const item = { id: "n", title: "Done", detail: "test", source: "task_status", level: "success", createdAt: new Date().toISOString() } as any;
  service.updateNotificationChannel("telegram", { values: telegram });
  await service.forwardNotificationToChannels(item, fetchImpl); assert.equal(calls.length, 0);
  service.updateNotificationChannel("telegram", { enabled: true, categories: { done: false } });
  await service.forwardNotificationToChannels(item, fetchImpl); assert.equal(calls.length, 0);
  service.updateNotificationChannel("telegram", { categories: { done: true } });
  await service.forwardNotificationToChannels(item, fetchImpl); assert.equal(calls.length, 1);
  assert.ok(service.listNotificationChannels().find(c => c.kind === "telegram")?.lastSentAt);
  assert.equal(calls[0].redirect, "error");
  await assert.rejects(() => service.testNotificationChannel("telegram", (async () => new Response('{"ok":false,"description":"bad token"}')) as typeof fetch), /发送失败/);
  assert.ok(service.listNotificationChannels().find(c => c.kind === "telegram")?.lastError);
  assert.ok(!JSON.stringify(service.listNotificationChannels()).includes(telegram.token));
});
test("all new routes require authentication and reject unknown channels before spawning processes", async () => {
  for (const [method, url] of [["GET", "/api/notifications/channels"], ["PUT", "/api/notifications/channels/telegram"], ["POST", "/api/notifications/channels/telegram/test"], ["POST", "/api/notifications/openclaw/wechat/start"], ["GET", "/api/notifications/openclaw/status"]] as const) {
    assert.equal((await app.inject({ method, url })).statusCode, 401);
  }
  const original = config.adminToken; config.adminToken = "";
  try {
    assert.equal((await app.inject({ method: "POST", url: "/api/notifications/openclaw/bad/start" })).statusCode, 400);
    assert.equal((await app.inject({ method: "PUT", url: "/api/notifications/channels/bad", payload: {} })).statusCode, 400);
    const saved = await app.inject({ method: "PUT", url: "/api/notifications/channels/telegram", payload: { values: telegram } });
    assert.equal(saved.statusCode, 200); assert.ok(!saved.body.includes(telegram.token));
    assert.equal((await app.inject({ method: "GET", url: "/api/notifications/channels" })).json().length, 9);
  } finally { config.adminToken = original; }
});
test("terminal QR extraction keeps only scannable blocks and selects the latest QR", () => {
  const qr = Array.from({ length: 10 }, () => "████ ▄▄▀▀ ████████").join("\n") + "\n";
  assert.equal(extractTerminalQr(`token: secret\n\x1b[32m${qr}\x1b[0mLogin waiting\n`), qr.trimEnd());
  assert.equal(extractTerminalQr("error: channel not installed"), null);
});
test("OpenClaw QR jobs display a real child-process QR, cancel cleanly, and expose only sanitized account status", async () => {
  const original = config.openclaw.bin; const fake = path.join(env.root, "openclaw-fixture.mjs");
  const record = path.join(env.root, "args.json");
  fs.writeFileSync(fake, `import fs from 'node:fs'; const args=process.argv.slice(2); fs.writeFileSync(${JSON.stringify(record)},JSON.stringify(args));
    if(args[1]==='login'){console.log('DO_NOT_EXPOSE_TOKEN');console.log(('████ ▄▄▀▀ ████████\\n').repeat(10)); setTimeout(()=>{},60000);}
    else console.log(JSON.stringify({channelAccounts:{'openclaw-weixin':[{accountId:'test',configured:true,running:true,secret:'do-not-return'}]}}));`);
  config.openclaw.bin = fake;
  try {
    assert.throws(() => startChannelLogin("wechat", "../bad"), /格式/);
    assert.equal(startChannelLogin("wechat", "test").state, "waiting");
    await waitFor(() => getChannelLogin("wechat").qrText, { timeoutMs: 10000 });
    assert.ok(!JSON.stringify(getChannelLogin("wechat")).includes("DO_NOT_EXPOSE_TOKEN"));
    assert.deepEqual(JSON.parse(fs.readFileSync(record, "utf8")), ["channels", "login", "--channel", "openclaw-weixin", "--account", "test"]);
    assert.equal(cancelChannelLogin("wechat").state, "cancelled");
    assert.equal(getChannelLogin("wechat").qrText, null);
    const status = await openclawChannelStatus(); assert.equal(status[0].accounts[0].configured, true); assert.equal(status[0].accounts[0].connected, null); assert.ok(!JSON.stringify(status).includes("do-not-return"));
    await sendOpenclawChannelMessage("whatsapp", { target: "+8613800000000", account: "work" }, "test");
    assert.deepEqual(JSON.parse(fs.readFileSync(record, "utf8")), ["message", "send", "--channel", "whatsapp", "--target", "+8613800000000", "--message", "test", "--json", "--account", "work"]);
  } finally { cancelChannelLogin("wechat"); config.openclaw.bin = original; }
});
