import test, { after } from "node:test";
import assert from "node:assert/strict";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("message-search");
const { db } = await import("../src/db/index.ts");
const { searchMessages, buildSnippet, parseSearchTerms } = await import("../src/services/messageSearchService.ts");
const Fastify = (await import("fastify")).default;
const cookie = (await import("@fastify/cookie")).default;
const { registerAuthRoutes } = await import("../src/routes/auth.ts");
const { registerTaskRoutes } = await import("../src/routes/tasks.ts");
const { registerChatRoutes } = await import("../src/routes/chats.ts");

after(() => {
  db.close();
  env.cleanup();
});

let seq = 0;
function at(minute: number): string {
  return new Date(Date.UTC(2026, 10, 1, 8, minute)).toISOString();
}
function addTask(id: string, title: string) {
  db.prepare(
    `INSERT INTO tasks (id, agent_id, agent_kind, workspace_id, title, prompt, status, session_key, created_at, updated_at)
     VALUES (?, 'mock', 'mock', 'ws-search', ?, '开头的话', 'done', NULL, ?, ?)`,
  ).run(id, title, at(0), at(0));
}
function addTaskMessage(taskId: string, role: string, content: string, minute: number): string {
  const id = `tm-${++seq}`;
  db.prepare("INSERT INTO task_messages (id, task_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)").run(id, taskId, role, content, at(minute));
  return id;
}
function addChat(id: string, title: string) {
  db.prepare("INSERT INTO chats (id, agent_id, agent_kind, title, created_at, updated_at) VALUES (?, 'mock', 'mock', ?, ?, ?)").run(id, title, at(0), at(0));
}
function addChatMessage(chatId: string, role: string, content: string, minute: number): string {
  const id = `cm-${++seq}`;
  db.prepare("INSERT INTO chat_messages (id, chat_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)").run(id, chatId, role, content, at(minute));
  return id;
}

db.prepare("INSERT INTO workspaces (id, host_id, name, path, allowed_agent_kinds, created_at) VALUES ('ws-search', 'local', '搜索', ?, '[]', ?)").run(env.root, at(0));
addTask("task-a", "整理部署脚本");
addTask("task-b", "写周报");
const aOld = addTaskMessage("task-a", "user", "帮我看看 Nginx 的反向代理配置", 1);
const aNew = addTaskMessage("task-a", "agent", "已经改好了 nginx.conf，\n\n   重载后生效。", 5);
addTaskMessage("task-b", "agent", "本周完成了三件事：部署、测试、文档", 3);
addChat("chat-a", "随便聊聊");
const chatHit = addChatMessage("chat-a", "agent", "部署前记得先备份数据库", 2);

test("在任务消息正文里查：不分大小写、按任务归并、给出最近一条命中和一小段原文", () => {
  const hits = searchMessages("tasks", "NGINX");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.id, "task-a");
  assert.equal(hits[0]!.hits, 2);
  assert.equal(hits[0]!.messageId, aNew);
  assert.equal(hits[0]!.role, "agent");
  // 换行和多余空格合并成一个空格。
  assert.equal(hits[0]!.snippet, "已经改好了 nginx.conf， 重载后生效。");
  assert.notEqual(aOld, aNew);
});

test("两个字的中文也能查到；空格分开的多个词要出现在同一条消息里", () => {
  assert.deepEqual(searchMessages("tasks", "部署").map((hit) => hit.id), ["task-b"]);
  assert.deepEqual(searchMessages("tasks", "部署 文档").map((hit) => hit.id), ["task-b"]);
  assert.deepEqual(searchMessages("tasks", "部署 nginx"), []);
  assert.deepEqual(searchMessages("tasks", "   "), []);
});

test("任务和聊天各查各的；特殊字符按原样比对，不当通配符", () => {
  const chats = searchMessages("chats", "备份");
  assert.equal(chats.length, 1);
  assert.equal(chats[0]!.id, "chat-a");
  assert.equal(chats[0]!.messageId, chatHit);
  assert.deepEqual(searchMessages("tasks", "备份"), []);
  assert.deepEqual(searchMessages("tasks", "%"), []);
  assert.deepEqual(searchMessages("tasks", "_"), []);
});

test("原文片段：长消息只截关键词附近，前后加省略号", () => {
  const long = `${"甲".repeat(100)}关键词${"乙".repeat(100)}`;
  const snippet = buildSnippet(long, ["关键词"]);
  assert.ok(snippet.startsWith("…") && snippet.endsWith("…"));
  assert.ok(snippet.includes("关键词"));
  assert.ok(snippet.length < 100);
  assert.deepEqual(parseSearchTerms("  A  b a "), ["a", "b"]);
});

test("接口：要登录；/api/tasks/search 和 /api/chats/search 返回命中结果，不会被当成任务 ID", async () => {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  registerAuthRoutes(app);
  registerTaskRoutes(app);
  registerChatRoutes(app);
  await app.ready();
  try {
    const anonymous = await app.inject({ method: "GET", url: "/api/tasks/search?q=nginx" });
    assert.equal(anonymous.statusCode, 401);
    const login = await app.inject({ method: "POST", url: "/api/login", payload: { token: "test-token" } });
    const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };
    const tasks = await app.inject({ method: "GET", url: `/api/tasks/search?q=${encodeURIComponent("反向代理")}`, headers });
    assert.equal(tasks.statusCode, 200);
    assert.deepEqual(tasks.json().map((hit: { id: string }) => hit.id), ["task-a"]);
    const chats = await app.inject({ method: "GET", url: `/api/chats/search?q=${encodeURIComponent("备份")}`, headers });
    assert.equal(chats.statusCode, 200);
    assert.deepEqual(chats.json().map((hit: { id: string }) => hit.id), ["chat-a"]);
    const empty = await app.inject({ method: "GET", url: "/api/tasks/search", headers });
    assert.deepEqual(empty.json(), []);
  } finally {
    await app.close();
  }
});
