import test, { after } from "node:test";
import assert from "node:assert/strict";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("task-not-started");
const { db, backfillCoreRecords } = await import("../src/db/index.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");

after(async () => {
  await waitForSnapshotsIdle();
  db.close();
  env.cleanup();
});

test("a task nobody has spoken to is not started, also after a restart, until its first message", async () => {
  const workspace = createWorkspace({ name: "空任务", path: env.root, allowedAgentKinds: ["mock"] });
  const task = taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, title: "先建着", prompt: "", permissionMode: "full", actor: "test" });
  assert.equal(taskManager.getTask(task.id)?.notStarted, true);
  assert.equal(taskManager.listTasks().find((item) => item.id === task.id)?.notStarted, true);

  backfillCoreRecords();
  assert.equal(taskManager.getTask(task.id)?.notStarted, true);
  assert.equal((db.prepare("SELECT count(*) AS n FROM task_runs WHERE task_id = ?").get(task.id) as { n: number }).n, 0, "没跑过就没有运行记录");

  taskManager.sendMessage(task.id, "做一件小事", [], "test");
  assert.equal(taskManager.getTask(task.id)?.notStarted, false);
  await waitFor(() => (["review", "done"].includes(taskManager.getTask(task.id)?.status ?? "") ? true : null), { timeoutMs: 10_000, description: "task finished" });

  // 说过话以后再停下来的，还是「已停止」
  db.prepare("UPDATE tasks SET status = 'stopped' WHERE id = ?").run(task.id);
  assert.equal(taskManager.getTask(task.id)?.notStarted, false);
});
