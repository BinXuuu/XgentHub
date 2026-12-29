import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

// 设置页用到的几块：通知类别、数据备份接口、安装包版的更新提示。
const env = setupIsolatedDb("settings-panel");
process.env.AGENTHUB_DATA_BACKUP_DIR = path.join(env.root, "backups");
process.env.XGENT_DOWNLOAD_URL = "https://example.com/xgent/download";
// 查新版本的地址指向一个连不上的本机端口：不真的去 GitHub。
process.env.AGENTHUB_UPDATE_API_BASE = "http://127.0.0.1:9";

const { db } = await import("../src/db/index.ts");
const { bus } = await import("../src/eventBus.ts");
const { createNotification } = await import("../src/services/notificationService.ts");
const prefs = await import("../src/services/notificationPreferences.ts");
const updates = await import("../src/services/updateService.ts");
const Fastify = (await import("fastify")).default;
const cookie = (await import("@fastify/cookie")).default;
const { registerAuthRoutes } = await import("../src/routes/auth.ts");
const { registerNotificationRoutes } = await import("../src/routes/notifications.ts");
const { registerSystemRoutes } = await import("../src/routes/system.ts");

const app = Fastify({ logger: false });
await app.register(cookie);
registerAuthRoutes(app);
registerNotificationRoutes(app);
registerSystemRoutes(app);
await app.ready();

after(async () => {
  await app.close();
  db.close();
  delete process.env.AGENTHUB_DATA_BACKUP_DIR;
  delete process.env.XGENT_DOWNLOAD_URL;
  delete process.env.AGENTHUB_UPDATE_API_BASE;
  env.cleanup();
});

async function loginHeaders() {
  const login = await app.inject({ method: "POST", url: "/api/login", payload: { token: "test-token" } });
  return { cookie: String(login.headers["set-cookie"]).split(";")[0] };
}

test("通知类别：审批和转人工算「需要你处理」，完成、失败、其它进度各归各的", () => {
  assert.equal(prefs.notificationCategory({ source: "approval", level: "danger" }), "attention");
  assert.equal(prefs.notificationCategory({ source: "recovery", level: "warn" }), "attention");
  assert.equal(prefs.notificationCategory({ source: "recovery", level: "info" }), "progress");
  assert.equal(prefs.notificationCategory({ source: "task_status", level: "success" }), "done");
  assert.equal(prefs.notificationCategory({ source: "task_status", level: "danger" }), "failed");
  assert.equal(prefs.notificationCategory({ source: "task_status", level: "info" }), "progress");
  assert.equal(prefs.notificationCategory({ source: "subtask_dispatch", level: "info" }), "progress");
});

test("通知设置：默认全开；关掉的类别推送时标 popup: false，记录照样存", () => {
  assert.deepEqual(prefs.getNotificationPreferences(), { attention: true, done: true, failed: true, progress: true });
  const saved = prefs.updateNotificationPreferences({ progress: false, done: "乱填的", unknown: true });
  assert.deepEqual(saved, { attention: true, done: true, failed: true, progress: false }, "只认这四个开关、只认 true / false");

  const seen: Array<{ title: string; popup?: boolean }> = [];
  const listener = (event: { kind: string; notification?: { title: string; popup?: boolean } }) => {
    if (event.kind === "notification" && event.notification) seen.push(event.notification);
  };
  bus.on("dashboard", listener);
  try {
    createNotification({ level: "info", title: "任务已停止", source: "task_status", sourceKey: "t1:stopped" });
    createNotification({ level: "danger", title: "任务失败", source: "task_status", sourceKey: "t1:failed" });
  } finally {
    bus.off("dashboard", listener);
  }
  assert.deepEqual(seen.map((item) => [item.title, item.popup]), [["任务已停止", false], ["任务失败", true]]);
  const stored = db.prepare("SELECT COUNT(*) AS count FROM notifications WHERE source_key IN ('t1:stopped', 't1:failed')").get() as { count: number };
  assert.equal(stored.count, 2);
});

test("通知设置接口：要登录；改一个开关，其它不动", async () => {
  assert.equal((await app.inject({ method: "GET", url: "/api/notifications/preferences" })).statusCode, 401);
  assert.equal((await app.inject({ method: "PUT", url: "/api/notifications/preferences", payload: { done: false } })).statusCode, 401);
  const headers = await loginHeaders();
  const res = await app.inject({ method: "PUT", url: "/api/notifications/preferences", headers, payload: { done: false } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { attention: true, done: false, failed: true, progress: false });
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/notifications/preferences", headers })).json(), res.json());
});

test("数据备份接口：要登录；马上备份一次，列表里最新的就是它", async () => {
  assert.equal((await app.inject({ method: "POST", url: "/api/system/data-backups" })).statusCode, 401);
  const headers = await loginHeaders();
  const before = (await app.inject({ method: "GET", url: "/api/system/data-backups", headers })).json();
  assert.equal(before.dir, process.env.AGENTHUB_DATA_BACKUP_DIR);
  assert.equal(before.backups.length, 0);
  const created = await app.inject({ method: "POST", url: "/api/system/data-backups", headers });
  assert.equal(created.statusCode, 200);
  assert.match(created.json().name, /-manual$/);
  const list = (await app.inject({ method: "GET", url: "/api/system/data-backups", headers })).json();
  assert.equal(list.backups[0].name, created.json().name);
  assert.ok(fs.existsSync(path.join(list.backups[0].path, "agenthub.sqlite")));
  assert.ok(fs.existsSync(path.join(list.backups[0].path, "notification-preferences.json")), "通知设置也跟着备份");
});

test("安装包版：认得出来，不在程序里更新，带上下载页", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xgent-installer-"));
  try {
    fs.writeFileSync(path.join(dir, "bundled-runtime.txt"), "node 22");
    const detected = updates.detectInstallMode(dir);
    assert.equal(detected.mode, "installer");
    assert.match(detected.reason ?? "", /下载新的安装包/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  process.env.AGENTHUB_UPDATE_MODE = "installer";
  try {
    const info = await updates.checkForUpdate(true);
    assert.equal(info.mode, "installer");
    assert.equal(info.downloadUrl, "https://example.com/xgent/download");
    await assert.rejects(updates.startUpdate(), /下载新的安装包/, "安装包版不能走「下载源码重新构建」");
  } finally {
    delete process.env.AGENTHUB_UPDATE_MODE;
  }
  // 别的安装方式不带下载页。
  process.env.AGENTHUB_UPDATE_MODE = "archive";
  try {
    assert.equal((await updates.checkForUpdate(true)).downloadUrl, null);
  } finally {
    delete process.env.AGENTHUB_UPDATE_MODE;
  }
});

test("界面主题：选「跟随系统」时按系统深浅色走，选了亮色 / 暗色就固定", async () => {
  const { resolveTheme, readStoredPreference, readStoredTheme } = await import("../../web/src/utils/theme.ts");
  assert.equal(resolveTheme("system", true), "dark");
  assert.equal(resolveTheme("system", false), "light");
  assert.equal(resolveTheme("dark", false), "dark");
  assert.equal(resolveTheme("light", true), "light");
  // 刚打开页面用的颜色：没选过就跟随系统，选过的照选的来
  const open = (stored: string | null, systemDark: boolean) => {
    Object.assign(globalThis, { window: { localStorage: { getItem: () => stored }, matchMedia: () => ({ matches: systemDark }) } });
    try {
      return [readStoredPreference(), readStoredTheme()];
    } finally {
      Reflect.deleteProperty(globalThis, "window");
    }
  };
  assert.deepEqual(open(null, true), ["system", "dark"]);
  assert.deepEqual(open("system", false), ["system", "light"]);
  assert.deepEqual(open("light", true), ["light", "light"]);
  assert.deepEqual(open("dark", false), ["dark", "dark"]);
});

test("打开任务就把它的通知标成已读，别的任务的不动", async () => {
  createNotification({ level: "success", title: "任务已完成", taskId: "task-a", source: "task_status", sourceKey: "a:done" });
  createNotification({ level: "danger", title: "任务失败", taskId: "task-b", source: "task_status", sourceKey: "b:failed" });
  const headers = await loginHeaders();
  const res = await app.inject({ method: "POST", url: "/api/notifications/read-task/task-a", headers });
  assert.equal(res.json().count, 1);
  const unread = (await app.inject({ method: "GET", url: "/api/notifications?unreadOnly=1", headers })).json() as Array<{ sourceKey: string }>;
  assert.ok(unread.some((item) => item.sourceKey === "b:failed"));
  assert.ok(!unread.some((item) => item.sourceKey === "a:done"));
});

test("恢复备份：先自动备份现在的数据，表内容换回备份时的样子，登录不掉；有任务在跑时不让恢复", async () => {
  const headers = await loginHeaders();
  createNotification({ level: "info", title: "备份前就有", source: "test", sourceKey: "restore:old" });
  prefs.updateNotificationPreferences({ failed: false });
  const backup = (await app.inject({ method: "POST", url: "/api/system/data-backups", headers })).json();

  // 备份之后又改了：加一条、删一条、改设置。
  createNotification({ level: "info", title: "备份后才有", source: "test", sourceKey: "restore:new" });
  db.prepare("DELETE FROM notifications WHERE source_key = 'restore:old'").run();
  prefs.updateNotificationPreferences({ failed: true });

  const res = await app.inject({ method: "POST", url: "/api/system/data-backups/restore", headers, payload: { name: backup.name } });
  assert.equal(res.statusCode, 200, res.body);
  const result = res.json();
  assert.match(result.safety.name, /-before-restore$/);
  assert.ok(result.files.includes("notification-preferences.json"));
  const keys = (db.prepare("SELECT source_key FROM notifications").all() as { source_key: string }[]).map((row) => row.source_key);
  assert.ok(keys.includes("restore:old"), "删掉的回来了");
  assert.ok(!keys.includes("restore:new"), "备份后加的没了");
  assert.equal(prefs.getNotificationPreferences().failed, false, "JSON 配置也换回去了");
  assert.equal((await app.inject({ method: "GET", url: "/api/system/data-backups", headers })).statusCode, 200, "登录状态不受影响");

  // 恢复前的那份里有「备份后才有」：恢复错了还能回来。
  const back = await app.inject({ method: "POST", url: "/api/system/data-backups/restore", headers, payload: { name: result.safety.name } });
  assert.equal(back.statusCode, 200, back.body);
  assert.ok((db.prepare("SELECT 1 FROM notifications WHERE source_key = 'restore:new'").get()), "恢复回恢复前的数据");

  db.prepare("INSERT OR IGNORE INTO hosts (id, name, created_at) VALUES ('h-restore', '本机', ?)").run(new Date().toISOString());
  db.prepare("INSERT INTO workspaces (id, host_id, name, path, created_at) VALUES ('w-restore', 'h-restore', 'w', ?, ?)").run(env.root, new Date().toISOString());
  db.prepare("INSERT INTO tasks (id, agent_id, agent_kind, workspace_id, title, prompt, status, created_at, updated_at) VALUES ('t-restore', 'mock', 'mock', 'w-restore', 't', 'p', 'running', ?, ?)").run(new Date().toISOString(), new Date().toISOString());
  const busy = await app.inject({ method: "POST", url: "/api/system/data-backups/restore", headers, payload: { name: backup.name } });
  assert.equal(busy.statusCode, 400);
  assert.match(busy.json().error, /在运行或等你审批/);
  const missing = await app.inject({ method: "POST", url: "/api/system/data-backups/restore", headers, payload: { name: "20200101-000000-manual" } });
  assert.match(missing.json().error, /找不到这份备份/);
});
