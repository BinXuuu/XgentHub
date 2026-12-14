import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("task-flags");

const { db } = await import("../src/db/index.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { registerErrorHandler } = await import("../src/errorHandler.ts");
const { registerAuthRoutes } = await import("../src/routes/auth.ts");
const { registerTaskRoutes } = await import("../src/routes/tasks.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const Fastify = (await import("fastify")).default;
const cookie = (await import("@fastify/cookie")).default;

const app = Fastify({ logger: false });
await app.register(cookie);
registerErrorHandler(app);
registerAuthRoutes(app);
registerTaskRoutes(app);
await app.ready();
const login = await app.inject({ method: "POST", url: "/api/login", payload: { token: "test-token" } });
const cookieHeader = String(login.headers["set-cookie"]).split(";")[0];
const put = (url: string, payload: object) => app.inject({ method: "PUT", url, payload, headers: { cookie: cookieHeader } });

after(async () => {
  await app.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await waitForSnapshotsIdle();
  db.close();
  env.cleanup();
});

async function finishedTask(title: string) {
  const dir = path.join(env.root, title);
  fs.mkdirSync(dir, { recursive: true });
  const workspace = createWorkspace({ name: title, path: dir, allowedAgentKinds: [] });
  const task = taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, title, prompt: "hi", permissionMode: "full", actor: "test" });
  await waitFor(() => (["review", "done", "failed", "stopped"].includes(taskManager.getTask(task.id)?.status ?? "") ? true : null), {
    timeoutMs: 10_000,
    description: "mock task to finish",
  });
  return taskManager.getTask(task.id)!;
}

test("置顶、归档：不改最近活动时间；归档顺带取消置顶，置顶顺带取消归档", async () => {
  const task = await finishedTask("flags");
  const updatedAt = task.updatedAt;

  const pinned = (await put(`/api/tasks/${task.id}/flags`, { pinned: true })).json();
  assert.ok(pinned.pinnedAt);
  assert.equal(pinned.archivedAt, null);
  assert.equal(pinned.updatedAt, updatedAt, "pinning does not move the task in the recent list");

  const archived = (await put(`/api/tasks/${task.id}/flags`, { archived: true })).json();
  assert.ok(archived.archivedAt);
  assert.equal(archived.pinnedAt, null, "archiving also unpins");

  // 撤销归档：同时恢复置顶
  const restored = (await put(`/api/tasks/${task.id}/flags`, { archived: false, pinned: true })).json();
  assert.equal(restored.archivedAt, null);
  assert.ok(restored.pinnedAt);

  // 列表接口里带着这两个字段
  const listed = taskManager.listTasks().find((item) => item.id === task.id)!;
  assert.ok(listed.pinnedAt);
  assert.equal(listed.archivedAt, null);

  // 不认识的值不改任何东西
  const same = (await put(`/api/tasks/${task.id}/flags`, { pinned: "yes" })).json();
  assert.equal(same.pinnedAt, restored.pinnedAt);
});

test("正在跑的任务不能归档；不存在的任务回 404", async () => {
  const task = await finishedTask("busy");
  db.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(task.id);
  const res = await put(`/api/tasks/${task.id}/flags`, { archived: true });
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /还在跑/);
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(task.id);
  assert.equal((await put(`/api/tasks/no-such/flags`, { pinned: true })).statusCode, 404);
});

test("排队消息马上发：不支持插话的 Agent 在干活时说清楚、消息留着；停下后点马上发直接发出", async () => {
  const dir = path.join(env.root, "queue-now");
  fs.mkdirSync(dir, { recursive: true });
  const workspace = createWorkspace({ name: "queue-now", path: dir, allowedAgentKinds: [] });
  // 假 Agent 在「监督」模式下会停下来等审批：这时算在干活
  const task = taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, title: "queue-now", prompt: "hi", actor: "test" });
  await waitFor(() => (taskManager.getTask(task.id)?.status === "needs_approval" ? true : null), { timeoutMs: 10_000, description: "waiting for approval" });
  const item = taskManager.enqueueMessage(task.id, "下一步", [], "test");

  const edited = await put(`/api/tasks/${task.id}/queue/${item.id}`, { content: "下一步：写测试" });
  assert.equal(edited.statusCode, 200);
  assert.equal(edited.json().content, "下一步：写测试");

  const post = (url: string) => app.inject({ method: "POST", url, headers: { cookie: cookieHeader } });
  const refused = await post(`/api/tasks/${task.id}/queue/${item.id}/send-now`);
  assert.equal(refused.statusCode, 400);
  assert.match(refused.json().error, /不支持在干活时插话/);
  assert.equal(taskManager.listQueue(task.id).length, 1, "the message stays queued");

  await taskManager.stopTask(task.id, "test");
  await waitFor(() => (taskManager.getTask(task.id)?.status === "stopped" ? true : null), { description: "stopped" });
  assert.equal(taskManager.listQueue(task.id).length, 1, "stopping does not send the queue");
  const sent = await post(`/api/tasks/${task.id}/queue/${item.id}/send-now`);
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(sent.json(), { mode: "sent" });
  assert.equal(taskManager.listQueue(task.id).length, 0);
  assert.ok(taskManager.listMessages(task.id).some((m) => m.role === "user" && m.content === "下一步：写测试"));
  await waitFor(() => (["needs_approval", "review", "done"].includes(taskManager.getTask(task.id)?.status ?? "") ? true : null), { timeoutMs: 10_000, description: "the sent message ran" });
  await taskManager.stopTask(task.id, "test");
});
