import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setupIsolatedDb } from "./helpers/testEnv.ts";
import { summarizeLiveActivity } from "../../web/src/utils/liveActivity.ts";

// 以前一个词存一条的过程输出，升级后第一次启动时合并一次：字一个不少，先后、步骤、别的事件都不变。

const env = setupIsolatedDb("output-merge");
const { db } = await import("../src/db/index.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { createTaskRunForAgent } = await import("../src/services/coreModelService.ts");
const { mergeOldTaskOutput } = await import("../src/services/outputMergeService.ts");
const { backupData, restoreDataBackup, startDataBackupSchedule } = await import("../src/services/dataBackupService.ts");

const workspace = createWorkspace({ name: "旧记录", path: env.root, allowedAgentKinds: ["mock"] });
after(() => {
  db.close();
  env.cleanup();
});

const START = Date.UTC(2026, 10, 17, 8);
let nextId = 0;
function insertTask(taskId: string): string {
  const stamp = new Date(START).toISOString();
  db.prepare(
    `INSERT INTO tasks (id, agent_id, agent_kind, workspace_id, title, prompt, status, permission_mode, created_at, updated_at)
     VALUES (?, 'mock', 'mock', ?, ?, 'prompt', 'review', 'full', ?, ?)`
  ).run(taskId, workspace.id, taskId, stamp, stamp);
  return taskId;
}
/** 照旧版的存法：两张表各一条，同一个时间 */
function record(taskId: string, runId: string | null, at: number, chunkOrEvent: string | { type: string; payload: unknown }) {
  const { type, payload } = typeof chunkOrEvent === "string" ? { type: "terminal", payload: { chunk: chunkOrEvent } } : chunkOrEvent;
  const createdAt = new Date(START + at).toISOString();
  const id = `old-${String(nextId++).padStart(5, "0")}`;
  db.prepare("INSERT INTO task_events (id, task_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)").run(id, taskId, type, JSON.stringify(payload), createdAt);
  db.prepare("INSERT INTO domain_events (id, name, version, task_id, run_id, legacy_type, payload, created_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?)").run(
    id, `task.${type}`, taskId, runId, type, JSON.stringify(payload), createdAt
  );
}
const rows = (table: "task_events" | "domain_events", taskId: string) => {
  const [type, run] = table === "task_events" ? ["type", "NULL"] : ["legacy_type", "run_id"];
  return (db.prepare(`SELECT id, ${type} AS type, ${run} AS run, payload, created_at AS createdAt FROM ${table} WHERE task_id = ? ORDER BY created_at, rowid`).all(taskId) as any[]).map((row) => ({
    ...row,
    payload: JSON.parse(row.payload),
  }));
};
/** 合并前后都要一样的东西 */
const picture = (taskId: string) =>
  (["task_events", "domain_events"] as const).map((table) => {
    const all = rows(table, taskId);
    const output = all.filter((row) => row.type === "terminal");
    const words: Record<string, string> = {};
    for (const row of output) words[row.run] = (words[row.run] ?? "") + row.payload.chunk;
    return {
      words,
      others: all.filter((row) => row.type !== "terminal"),
      steps: summarizeLiveActivity(output, 0, 1000).steps.map((step) => step.label),
    };
  });
const applied = () => Boolean(db.prepare("SELECT 1 FROM app_migrations WHERE id LIKE '%merge-task-output'").get());

/** 一个词一条的旧任务：想一想、调工具、写一段，中间夹着日志和改文件，最后两轮同时在写 */
function oldTask(taskId: string): string {
  insertTask(taskId);
  const task = taskManager.getTask(taskId)!;
  const [a, b] = [createTaskRunForAgent({ task }).id, createTaskRunForAgent({ task }).id];
  let at = 0;
  const say = (chunk: string | { type: string; payload: unknown }, run = a, gap = 10) => record(taskId, run, (at += gap), chunk);
  say("$ POST http://127.0.0.1:1/v1 (model=a, stream=true)\n");
  say("\n【思考】\n");
  for (let i = 0; i < 100; i++) say(`想${i} `);
  say({ type: "log", payload: { message: "记一笔" } });
  say("接着想");
  say('\n\n【调用工具】笔记 · read_note {"name":"a"}\n');
  say("【工具结果】内容\n");
  say({ type: "file", payload: { path: "a.txt", action: "modified", diff: "+一行" } });
  for (const chunk of ["$", " npm", " install", "，", "装完了"]) say(chunk);
  say("\n", a, 900);
  for (const chunk of ["$", " npm", " run", " build"]) say(chunk);
  say({ type: "terminal", payload: { chunk: "带别的内容", note: 1 } });
  for (let i = 0; i < 30; i++) {
    say(`甲${i}`, a, 5);
    say(`乙${i}`, b, 5);
  }
  return taskId;
}

test("old word-by-word output is merged once; words, order, steps and other events stay the same", async () => {
  const taskId = oldTask("merge");
  const quiet = insertTask("quiet");
  for (let i = 0; i < 5; i++) record(quiet, null, i * 2000, `隔两秒一段${i}`);
  const before = picture(taskId);
  const quietBefore = [rows("task_events", quiet), rows("domain_events", quiet)];
  const ids = rows("task_events", taskId).map((row) => row.id);
  const logs: string[] = [];

  await mergeOldTaskOutput((message) => logs.push(message));

  assert.deepEqual(picture(taskId), before);
  assert.deepEqual([rows("task_events", quiet), rows("domain_events", quiet)], quietBefore);
  assert.deepEqual(before[0]!.steps, ["调用 read_note"]); // 正文里的「$ npm」没有变成命令
  const output = rows("domain_events", taskId).filter((row) => row.type === "terminal");
  assert.ok(output.length <= 20, `还剩 ${output.length} 条`);
  assert.deepEqual(output.slice(-2).map((row) => row.payload.chunk), [0, 1].map((k) => Array.from({ length: 30 }, (_, i) => `${"甲乙"[k]}${i}`).join("")));
  assert.equal(output.at(-1)!.id, ids.at(-1)); // 并到这一段的最后一条上，时间不往前挪
  assert.ok(output.some((row) => row.payload.note === 1)); // 认不出的不动
  const kept = rows("task_events", taskId).map((row) => row.id);
  assert.deepEqual(kept, ids.filter((id) => kept.includes(id)));
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /合并好了：少了 \d+ 条/);
  assert.ok(applied());

  // 只做一次：以后启动不再动
  record(taskId, null, 60_000, "新");
  record(taskId, null, 60_010, "的");
  const later = rows("task_events", taskId);
  await mergeOldTaskOutput((message) => logs.push(message));
  assert.deepEqual(rows("task_events", taskId), later);
  assert.equal(logs.length, 1);
});

test("when it fails halfway nothing is lost, and the next start finishes the job", async () => {
  db.prepare("DELETE FROM app_migrations WHERE id LIKE '%merge-task-output'").run();
  const taskId = oldTask("halfway");
  const before = picture(taskId);
  const count = () => rows("task_events", taskId).length + rows("domain_events", taskId).length;
  const total = count();
  // 第二张表写到一半出错
  const stuck = rows("domain_events", taskId).find((row) => row.payload.chunk === "乙3").id;
  db.exec(`CREATE TRIGGER stuck BEFORE DELETE ON domain_events WHEN OLD.id = '${stuck}' BEGIN SELECT RAISE(ABORT, '硬盘满了'); END`);
  const logs: string[] = [];
  await mergeOldTaskOutput((message) => logs.push(message));
  assert.match(logs[0]!, /没合并完，下次启动接着来：硬盘满了/);
  assert.equal(applied(), false);
  assert.deepEqual(picture(taskId), before);
  const half = count();
  assert.ok(half < total);

  db.exec("DROP TRIGGER stuck");
  await mergeOldTaskOutput((message) => logs.push(message));
  assert.ok(applied());
  assert.deepEqual(picture(taskId), before);
  assert.ok(count() < half);
});

test("records that change while the merge is running are left alone", async () => {
  db.prepare("DELETE FROM app_migrations WHERE id LIKE '%merge-task-output'").run();
  const busy = insertTask("busy");
  const gone = insertTask("gone");
  const words = Array.from({ length: 3000 }, (_, i) => `字${i} `);
  db.exec("BEGIN");
  words.forEach((word, i) => record(busy, null, i * 10, word));
  words.slice(0, 100).forEach((word, i) => record(gone, null, i * 10, word));
  db.exec("COMMIT");
  const logs: string[] = [];
  const running = mergeOldTaskOutput((message) => logs.push(message));
  while (rows("task_events", busy).length === words.length) await new Promise((resolve) => setImmediate(resolve));

  // 第一批写完了，后面的还没动：这时任务接着输出、最后一条换成了别的内容（恢复了备份）、另一个任务被删
  const last = rows("task_events", busy).at(-1)!;
  assert.equal(last.payload.chunk, words.at(-1));
  db.prepare("UPDATE task_events SET payload = ? WHERE id = ?").run(JSON.stringify({ chunk: "恢复回来的一段" }), last.id);
  record(busy, null, 60_000, "新的");
  for (const table of ["task_events", "domain_events"]) db.prepare(`DELETE FROM ${table} WHERE task_id = ?`).run(gone);
  db.prepare("DELETE FROM tasks WHERE id = ?").run(gone);
  await running;

  const text = (table: "task_events" | "domain_events") => rows(table, busy).map((row) => row.payload.chunk).join("");
  assert.equal(text("task_events"), [...words.slice(0, -1), "恢复回来的一段", "新的"].join(""));
  assert.equal(text("domain_events"), [...words, "新的"].join(""));
  assert.ok(rows("domain_events", busy).length < 100);
  assert.match(logs.join(), /合并好了/);
  assert.ok(applied());
});

test("restoring an older backup brings the old records back, so they are merged again at the next start", async () => {
  db.prepare("DELETE FROM app_migrations WHERE id LIKE '%merge-task-output'").run();
  const taskId = oldTask("restored");
  const before = picture(taskId);
  const total = rows("task_events", taskId).length;
  const backupDir = path.join(env.root, "backups-restore");
  const backup = backupData("manual", backupDir);
  await mergeOldTaskOutput(() => {});
  const merged = rows("task_events", taskId).length;
  assert.ok(merged < total && applied());

  restoreDataBackup(backup.name, backupDir);
  assert.equal(rows("task_events", taskId).length, total);
  assert.equal(applied(), false);
  await mergeOldTaskOutput(() => {});
  assert.equal(rows("task_events", taskId).length, merged);
  assert.deepEqual(picture(taskId), before);
});

test("the merge waits for the startup backup and is skipped when that backup fails", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const logs: string[] = [];
  let started = 0;
  const run = () => {
    const stop = startDataBackupSchedule((message) => logs.push(message), () => (started += 1));
    assert.equal(started, 0);
    t.mock.timers.tick(5_000);
    stop();
  };
  try {
    process.env.AGENTHUB_DATA_BACKUP_DIR = path.join(env.root, "backups-start");
    run();
    assert.equal(started, 1);
    const [name] = fs.readdirSync(process.env.AGENTHUB_DATA_BACKUP_DIR);
    const copy = new DatabaseSync(path.join(process.env.AGENTHUB_DATA_BACKUP_DIR, name!, "agenthub.sqlite"), { readOnly: true });
    assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM task_events").get() as { n: number }).n, (db.prepare("SELECT COUNT(*) AS n FROM task_events").get() as { n: number }).n);
    copy.close();

    started = 0;
    // 备份文件夹建不出来（同名的是个文件）
    process.env.AGENTHUB_DATA_BACKUP_DIR = path.join(env.root, "not-a-folder");
    fs.writeFileSync(process.env.AGENTHUB_DATA_BACKUP_DIR, "");
    run();
    assert.equal(started, 0);
    assert.match(logs.at(-1)!, /数据备份失败/);
  } finally {
    delete process.env.AGENTHUB_DATA_BACKUP_DIR;
  }
});
