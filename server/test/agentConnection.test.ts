import test, { after } from "node:test";
import assert from "node:assert/strict";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

// 设置页的「断开连接」：Xgent 不再用这个底座，拿它当底座的 Agent 一起停；重新连接就回来。
const env = setupIsolatedDb("agent-connection");

const { db } = await import("../src/db/index.ts");
const Fastify = (await import("fastify")).default;
const cookie = (await import("@fastify/cookie")).default;
const { registerAuthRoutes } = await import("../src/routes/auth.ts");
const { registerAgentRoutes } = await import("../src/routes/agents.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { createRole, ROLE_AGENT_PREFIX } = await import("../src/services/roleService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { chatService } = await import("../src/services/chatService.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");

const app = Fastify({ logger: false });
await app.register(cookie);
registerAuthRoutes(app);
registerAgentRoutes(app);
after(async () => { await app.close(); await waitForSnapshotsIdle(); db.close(); env.cleanup(); });

const login = await app.inject({ method: "POST", url: "/api/login", payload: { token: "test-token" } });
const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };
const setConnected = (id: string, connected: unknown) =>
  app.inject({ method: "PUT", url: `/api/agents/${encodeURIComponent(id)}/connection`, headers, payload: { connected } });

test("断开的底座不再接活，重新连接后恢复", async () => {
  const workspace = createWorkspace({ name: "断开测试", path: env.root, allowedAgentKinds: [] });
  const roleAgentId = ROLE_AGENT_PREFIX + createRole({ name: "测试 Agent", baseAgentId: "mock", baseAgentKind: "mock" }).id;
  const newTask = (agentId: string) => taskManager.createTask({ agentId, workspaceId: workspace.id, title: "测试任务", actor: "test" });

  const task = newTask("mock");
  taskManager.sendMessage(task.id, "先做一轮", [], "test");
  await waitFor(() => (taskManager.getTask(task.id)!.status === "review" ? true : null), { description: "这一轮做完" });
  const chat = chatService.createChat({ agentId: "mock" });

  const off = await setConnected("mock", false);
  assert.equal(off.statusCode, 200);
  assert.equal(off.json().disconnected, true);
  const agents = taskManager.listAgents();
  assert.equal(agents.find((agent) => agent.id === "mock")!.disconnected, true);
  assert.equal(agents.find((agent) => agent.id === roleAgentId)!.disconnected, true);

  assert.throws(() => newTask("mock"), /已经断开连接/);
  assert.throws(() => newTask(roleAgentId), /用的底座已经断开连接/);
  assert.throws(() => taskManager.sendMessage(task.id, "接着做", [], "test"), /已经断开连接/);
  assert.throws(() => taskManager.retryTask(task.id, undefined, "test"), /已经断开连接/);
  assert.throws(() => chatService.createChat({ agentId: "mock" }), /已经断开连接/);
  await assert.rejects(chatService.sendMessage(chat.id, "你好"), /已经断开连接/);

  // 排队的消息不发出去，也不丢
  const queued = taskManager.enqueueMessage(task.id, "排着的话", [], "test");
  await assert.rejects(taskManager.sendQueuedNow(task.id, queued.id, "test"), /已经断开连接/);
  assert.deepEqual(taskManager.listQueue(task.id).map((item) => item.id), [queued.id]);

  assert.equal((await setConnected("mock", true)).json().disconnected, false);
  assert.ok(newTask(roleAgentId).id);
});

test("只认底座和布尔值", async () => {
  const roleAgentId = ROLE_AGENT_PREFIX + createRole({ name: "另一个 Agent", baseAgentId: "mock", baseAgentKind: "mock" }).id;
  assert.equal((await setConnected(roleAgentId, false)).statusCode, 400);
  assert.equal((await setConnected("没有这个", false)).statusCode, 404);
  assert.equal((await setConnected("mock", "no")).statusCode, 400);
});
