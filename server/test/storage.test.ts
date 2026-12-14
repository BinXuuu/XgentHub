import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("storage");
const { db } = await import("../src/db/index.ts");
const { config } = await import("../src/config.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { getStorageReport, cleanupStorage, findUnusedAttachments, folderSize } = await import("../src/services/storageService.ts");

after(() => {
  db.close();
  env.cleanup();
});

const dayAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

function attachment(name: string, ageDays: number, content = "img") {
  const file = path.join(config.dataDir, "attachments", "pending", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.utimesSync(file, dayAgo(ageDays), dayAgo(ageDays));
  return file;
}

test("存储：各部分大小；只删没被用到、放了一天以上的附件", async () => {
  const used = attachment("used.png", 3, "a".repeat(100));
  const mentioned = attachment("mentioned.png", 3);
  const fresh = attachment("fresh.png", 0);
  const orphan = attachment("orphan.png", 3, "b".repeat(500));
  const at = new Date().toISOString();
  const wsDir = path.join(env.root, "ws");
  fs.mkdirSync(wsDir, { recursive: true });
  const workspace = createWorkspace({ name: "ws", path: wsDir, allowedAgentKinds: [] });
  db.prepare("INSERT INTO tasks (id, agent_id, agent_kind, workspace_id, title, prompt, status, created_at, updated_at) VALUES ('t1', 'mock', 'mock', ?, 't', '', 'done', ?, ?)").run(workspace.id, at, at);
  db.prepare("INSERT INTO task_messages (id, task_id, role, content, images, created_at) VALUES ('m1', 't1', 'user', 'hi', ?, ?)").run(JSON.stringify([used]), at);
  db.prepare("INSERT INTO task_messages (id, task_id, role, content, images, created_at) VALUES ('m2', 't1', 'agent', ?, '[]', ?)").run(`看这张图 ![](/api/attachments?path=${encodeURIComponent(mentioned)}) mentioned.png`, at);

  assert.deepEqual(findUnusedAttachments().map((item) => path.basename(item.file)), ["orphan.png"]);
  const report = getStorageReport();
  assert.deepEqual(report.items.map((item) => item.key), ["database", "snapshots", "attachments", "backups", "worktrees"]);
  const attachments = report.items.find((item) => item.key === "attachments")!;
  assert.equal(attachments.files, 4);
  assert.ok(attachments.bytes >= 600);
  assert.ok(report.items.find((item) => item.key === "database")!.bytes > 0);
  assert.deepEqual(report.unusedAttachments, { files: 1, bytes: 500 });

  const result = await cleanupStorage("attachments");
  assert.equal(result.freedBytes, 500);
  assert.match(result.message, /1 个/);
  assert.equal(fs.existsSync(orphan), false);
  for (const kept of [used, mentioned, fresh]) assert.ok(fs.existsSync(kept), `${path.basename(kept)} is kept`);
});

test("存储：整理数据库、清理快照都能跑；统计不跟进链接、文件太多时标成没数完", async () => {
  assert.match((await cleanupStorage("database")).message, /整理好了/);
  assert.match((await cleanupStorage("snapshots", { snapshotKeepDays: 7 })).message, /快照/);

  const dir = path.join(env.root, "walk");
  fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(dir, "sub", `${i}.txt`), "12345");
  const outside = path.join(env.root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "big.bin"), Buffer.alloc(10_000));
  fs.symlinkSync(outside, path.join(dir, "link"), "junction");
  assert.deepEqual(folderSize(dir), { bytes: 25, files: 5, partial: false });
  assert.equal(folderSize(dir, { left: 3 }).partial, true);
});
