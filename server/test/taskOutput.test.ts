import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";
import { summarizeLiveActivity } from "../../web/src/utils/liveActivity.ts";

// 过程输出：模型一个词一个词地吐，攒半秒合成一条再写库；先后顺序、按轮次分开、「正在做什么」都不能变。

const env = setupIsolatedDb("task-output");
const { db } = await import("../src/db/index.ts");
const { bus } = await import("../src/eventBus.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { createTaskRunForAgent } = await import("../src/services/coreModelService.ts");
const { orchestrator } = await import("../src/orchestrator/orchestratorService.ts");
const { createCustomAgent, deleteCustomAgent } = await import("../src/services/customAgentService.ts");
const { appendTaskOutput, emitTaskEvent, emitTaskStatusChanged } = await import("../src/services/eventService.ts");

const workspace = createWorkspace({ name: "输出测试", path: env.root, allowedAgentKinds: ["mock", "custom-api"] });
after(async () => {
  await waitForSnapshotsIdle();
  db.close();
  env.cleanup();
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function insertTask(taskId: string): string {
  const stamp = new Date().toISOString();
  db.prepare(
    `INSERT INTO tasks (id, agent_id, agent_kind, workspace_id, title, prompt, status, permission_mode, created_at, updated_at)
     VALUES (?, 'mock', 'mock', ?, ?, 'prompt', 'running', 'full', ?, ?)`
  ).run(taskId, workspace.id, taskId, stamp, stamp);
  return taskId;
}
// 直接查表：taskManager.listEvents 读之前会先把攒着的写掉，看不出是什么时候写的
const events = (taskId: string) =>
  (db.prepare("SELECT type, payload, created_at FROM task_events WHERE task_id = ? ORDER BY created_at, rowid").all(taskId) as any[]).map((row) => ({
    type: row.type as string,
    payload: JSON.parse(row.payload) as { chunk?: string; message?: string },
    createdAt: row.created_at as string,
  }));
const domainEvents = (taskId: string) =>
  (db.prepare("SELECT name, run_id, payload, created_at FROM domain_events WHERE task_id = ? ORDER BY created_at, rowid").all(taskId) as any[]).map((row) => ({
    name: row.name as string,
    runId: row.run_id as string | null,
    chunk: JSON.parse(row.payload).chunk as string | undefined,
    createdAt: row.created_at as string,
  }));

test("words streamed within half a second become one record, for the page as well", async () => {
  const taskId = insertTask("merge");
  const pushed: string[] = [];
  const listener = (event: { payload: { chunk: string } }) => pushed.push(event.payload.chunk);
  bus.on(`task:${taskId}`, listener);
  const words = Array.from({ length: 300 }, (_, i) => `词${i} `);
  for (const chunk of words) appendTaskOutput({ taskId, chunk });
  assert.equal(events(taskId).length, 0);
  await wait(700);
  assert.deepEqual(events(taskId).map((e) => e.payload.chunk), [words.join("")]);
  assert.deepEqual(domainEvents(taskId).map((e) => e.chunk), [words.join("")]);
  assert.deepEqual(pushed, [words.join("")]);

  // 打开页面时要读的：还攒着的也给它，不用等
  appendTaskOutput({ taskId, chunk: "刚写的" });
  assert.equal(taskManager.listEvents(taskId).at(-1)!.payload.chunk, "刚写的");
  bus.off(`task:${taskId}`, listener);

  // 任务删了就不写了，也不报错
  const gone = insertTask("gone");
  appendTaskOutput({ taskId: gone, chunk: "来不及写" });
  db.prepare("DELETE FROM tasks WHERE id = ?").run(gone);
  await wait(700);
  assert.equal(events(gone).length, 0);
});

test("pending output is written before whatever happens next, and before the run is marked finished", async () => {
  const taskId = insertTask("order");
  const run = createTaskRunForAgent({ task: taskManager.getTask(taskId)! });
  appendTaskOutput({ taskId, runId: run.id, chunk: "先" });
  appendTaskOutput({ taskId, runId: run.id, chunk: "写" });
  emitTaskEvent({ taskId, type: "log", payload: { message: "记一笔" }, runId: run.id });
  await wait(5);
  // 审批这类事件的时间是先取好再记的：输出仍然排在它前面
  const createdAt = new Date().toISOString();
  appendTaskOutput({ taskId, runId: run.id, chunk: "批之前" });
  await wait(5);
  emitTaskEvent({ taskId, type: "approval_resolved", payload: {}, createdAt });
  await wait(5);
  appendTaskOutput({ taskId, runId: run.id, chunk: "收尾" });
  await wait(5);
  orchestrator.updateRunStatus({ taskId, runId: run.id, status: "review" });
  emitTaskStatusChanged({ taskId, status: "review", runId: run.id });

  assert.deepEqual(events(taskId).map((e) => e.payload.chunk ?? e.type), ["先写", "log", "批之前", "approval_resolved", "收尾"]);
  assert.deepEqual(domainEvents(taskId).map((e) => e.chunk ?? e.name), ["先写", "task.log.created", "批之前", "approval.resolved", "收尾", "run.finished", "task.status.changed"]);
  // 流程图按时间排：收尾那段不能晚于这一轮的结束时间
  const { finished_at } = db.prepare("SELECT finished_at FROM task_runs WHERE id = ?").get(run.id) as { finished_at: string };
  assert.ok(events(taskId).at(-1)!.createdAt <= finished_at);
});

test("two runs streaming at the same time keep their words apart", async () => {
  const taskId = insertTask("parallel");
  const task = taskManager.getTask(taskId)!;
  const [a, b] = [createTaskRunForAgent({ task }), createTaskRunForAgent({ task })];
  for (const word of ["一", "二", "三"]) {
    appendTaskOutput({ taskId, runId: a.id, chunk: `甲${word}` });
    appendTaskOutput({ taskId, runId: b.id, chunk: `乙${word}` });
  }
  await wait(700);
  assert.deepEqual(domainEvents(taskId).map((e) => [e.runId, e.chunk]), [[a.id, "甲一甲二甲三"], [b.id, "乙一乙二乙三"]]);
});

test("commands and tool calls keep their own records, so the page still finds every step", async () => {
  const taskId = insertTask("steps");
  const request = "$ POST http://127.0.0.1:1/v1/chat/completions (model=a, stream=true)\n";
  const pieces = [
    request, "\n【思考】\n", "先", "看", "笔记",
    '\n\n【调用工具】笔记 · read_note {"name":"a"}\n', "【工具结果】", "内容\n",
    "$ npm test\nok\n", "跑", "完了",
    // 正文里的 $ 不是命令，不能和后面的字拼成一条
    request, "$", " npm", " install", "\n", "$", " npm", " run", " build",
  ];
  for (const chunk of pieces) appendTaskOutput({ taskId, chunk });
  await wait(700);
  appendTaskOutput({ taskId, chunk: "\n" });
  appendTaskOutput({ taskId, chunk: "$" });
  appendTaskOutput({ taskId, chunk: " echo" });
  await wait(700);

  const stored = events(taskId);
  assert.equal(stored.map((e) => e.payload.chunk).join(""), [...pieces, "\n", "$", " echo"].join(""));
  const raw = pieces.map((chunk) => ({ type: "terminal", payload: { chunk }, createdAt: stored[0]!.createdAt }));
  const steps = summarizeLiveActivity(stored, 0).steps.map((step) => step.label);
  assert.deepEqual(steps, ["调用 read_note", "运行命令：npm test"]);
  assert.deepEqual(steps, summarizeLiveActivity(raw, 0).steps.map((step) => step.label));
});

test("an API agent's streamed reply is a handful of records, all before the run's end", async () => {
  const words = Array.from({ length: 400 }, (_, i) => `字${i} `);
  const server = http.createServer(async (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (let i = 0; i < words.length; i += 20) {
      for (const content of words.slice(i, i + 20)) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      await wait(40);
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const agent = createCustomAgent({ template: "api", name: "逐词回复", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: "test-key", defaultModel: "test-model" });
  try {
    const task = taskManager.createTask({ agentId: agent.id, workspaceId: workspace.id, title: "逐词", prompt: "写一段", permissionMode: "full", actor: "test" });
    await waitFor(() => (taskManager.getTask(task.id)?.status === "review" ? true : null), { timeoutMs: 15000, description: "the reply is finished" });
    const output = domainEvents(task.id).filter((e) => e.name === "task.terminal.chunk");
    assert.ok(output.map((e) => e.chunk).join("").includes(words.join("")));
    assert.ok(output.length <= 12, `400 个词写了 ${output.length} 条`);
    const names = domainEvents(task.id).map((e) => e.name);
    assert.ok(names.lastIndexOf("task.terminal.chunk") < names.indexOf("run.finished"), names.join(","));
    assert.equal(taskManager.listMessages(task.id).at(-1)!.content, words.join(""));
  } finally {
    deleteCustomAgent(agent.id);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
