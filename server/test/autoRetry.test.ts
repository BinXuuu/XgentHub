import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("auto-retry");
const { db } = await import("../src/db/index.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { createCustomAgent } = await import("../src/services/customAgentService.ts");
const { listSubtasks, listTaskRuns } = await import("../src/services/coreModelService.ts");
const { listNotifications } = await import("../src/services/notificationService.ts");
const { busyTaskCount } = await import("../src/services/keepAwakeService.ts");
const { autoRetryDelays, explainFailure, isTemporaryFailure } = await import("../src/services/taskFailoverService.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");

const fixture = path.resolve(import.meta.dirname, "fixtures/fake-failover.cjs");
let counter = 0;

beforeEach(() => {
  process.env.AGENTHUB_AUTO_RETRY = "0.4,0.4";
});
after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 600));
  await waitForSnapshotsIdle();
  db.close();
  env.cleanup();
});

function agent(mode: string) {
  const log = path.join(env.root, `agent-${counter++}.jsonl`);
  const created = createCustomAgent({ template: "cli", name: `retry-${counter}`, command: process.execPath, argsTemplate: `"${fixture}" ${mode} "${log}"`, stdinTemplate: "{prompt}", modelArgTemplate: "--model {model}" });
  return { ...created, prompts: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line).prompt as string) : []) };
}
function workspace() {
  const dir = path.join(env.root, `ws-${counter++}`);
  fs.mkdirSync(dir);
  return createWorkspace({ name: "Retry Workspace", path: dir, allowedAgentKinds: ["custom-cli"] });
}
function start(main: ReturnType<typeof agent>, failoverPolicy?: any) {
  return taskManager.createTask({ agentId: main.id, workspaceId: workspace().id, title: "画一张图", prompt: "画一个蓝色的圆", permissionMode: "full", failoverPolicy, actor: "test" });
}
const wait = <T>(read: () => T | null | undefined | false, description: string) => waitFor(() => read() || null, { timeoutMs: 20_000, description });
const status = (id: string) => taskManager.getTask(id)!.status;
/** 所有轮都结束、也不在等重试 */
const settled = (id: string) => wait(() => !["running", "needs_approval"].includes(status(id)) && !taskManager.getTask(id)!.autoRetry && listTaskRuns(id).every((run) => run.finishedAt), "task settled");
const waiting = (id: string) => wait(() => taskManager.getTask(id)!.autoRetry, "waiting for the automatic retry");
const failures = (id: string) => listNotifications({ limit: 500 } as any).filter((item: any) => item.taskId === id && item.title === "任务失败");
const messages = (id: string, role: string) => taskManager.listMessages(id).filter((message) => message.role === role).map((message) => message.content);

test("real error texts get a reason a person can read, and only the ones that pass by themselves are retried", () => {
  const cases: [string, string, boolean][] = [
    ["Antigravity 调用失败：\nAPI error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded", "network", true],
    ["Antigravity 调用失败：\nThere was a network issue connecting to the server, please try again.", "network", true],
    ["Antigravity 调用失败：\nOur servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model x on the server)", "busy", true],
    ["Antigravity 调用失败（exit code 1）：\nAntigravity CLI 命令超时（6000s），已终止进程。", "time_limit", false],
    ["API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\"}}", "busy", true],
    ["Codex 这一轮失败了：stream disconnected before completion: error sending request", "network", true],
    ["Codex 这一轮失败了：unexpected status 502 Bad Gateway", "busy", true],
    ["无法连接 Ollama（http://localhost:11434）：连不上 Ollama：对方没有开着，或者地址、端口填错了", "not_running", false],
    ["Doubao 返回 HTTP 429：Too Many Requests", "rate_limit", true],
    ["You've hit your usage limit", "quota", false],
    ["TypeError: x is not a function", "other", false],
  ];
  for (const [text, kind, retry] of cases) {
    const failure = explainFailure(text);
    assert.equal(failure.kind, kind, text);
    assert.equal(isTemporaryFailure(failure), retry, text);
  }
  assert.match(explainFailure("命令超时（6000s），已终止进程").reason, /100 分钟/);
  assert.equal(explainFailure(null, "【第一步 · Codex】\n没有指定模型：请先选择模型。").reason, "没有指定模型：请先选择模型。");
  assert.match(explainFailure(null, "我先看一下目录里有什么。").reason, /没说原因/, "ordinary talk is not shown as the reason");
  assert.equal(explainFailure("对方未确认消息送达").reason, "对方未确认消息送达", "an explicit error is always shown");
  assert.deepEqual(autoRetryDelays("0"), []);
  assert.deepEqual(autoRetryDelays(""), [60, 180]);
  assert.deepEqual(autoRetryDelays("30"), [30]);
});

test("a busy provider is retried with the original request, and nobody is told the task failed", async () => {
  const main = agent("busy-1");
  const task = start(main);
  const retry = await waiting(task.id);
  assert.equal(status(task.id), "failed");
  assert.deepEqual([retry.attempt, retry.max, retry.reason], [1, 2, "对方服务器正忙"]);
  assert.equal(busyTaskCount(), 1, "the computer stays awake for the retry");
  await wait(() => status(task.id) === "review", "retry succeeded");
  await settled(task.id);
  assert.equal(listTaskRuns(task.id).length, 2);
  const [first, second] = main.prompts();
  assert.match(first!, /画一个蓝色的圆/);
  assert.match(second!, /已经做完的不要重做[\s\S]*画一个蓝色的圆/);
  assert.deepEqual(messages(task.id, "user"), ["画一个蓝色的圆", "自动重试（第 1/2 次）：接着把上一轮没做完的做完"], "the long instruction is not shown in the conversation");
  assert.match(messages(task.id, "system").join("\n"), /对方服务器正忙。.*后自动重试（第 1\/2 次）/);
  assert.deepEqual(failures(task.id), []);
  assert.equal(busyTaskCount(), 0);
});

test("after the last retry the task fails once, saying why and how often it was tried", async () => {
  const main = agent("busy");
  const task = start(main);
  await wait(() => failures(task.id).length, "failure notification");
  await settled(task.id);
  assert.equal(status(task.id), "failed");
  assert.equal(main.prompts().length, 3);
  assert.equal(main.prompts()[2]!.match(/上一轮的要求/g)!.length, 1, "retry instructions do not pile up");
  assert.deepEqual(failures(task.id).map((item: any) => item.detail), ["画一张图：对方服务器正忙（已自动重试 2 次）"]);
  assert.equal(listTaskRuns(task.id).at(-1)!.error, "对方服务器正忙（已自动重试 2 次）");

  // 自己再发一句：次数重新算
  taskManager.sendMessage(task.id, "再来一次", [], "test");
  assert.equal((await waiting(task.id)).attempt, 1);
  await taskManager.stopTask(task.id, "test");
});

test("cancelling while it waits: nothing more runs and the task stays failed", async () => {
  const main = agent("busy-1");
  const task = start(main);
  await waiting(task.id);
  await taskManager.stopTask(task.id, "test");
  assert.equal(taskManager.getTask(task.id)!.autoRetry, null);
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(status(task.id), "failed");
  assert.equal(main.prompts().length, 1);
  assert.match(messages(task.id, "system").join("\n"), /已取消自动重试/);
});

test("retrying by hand while it waits runs once, not twice", async () => {
  const main = agent("busy-1");
  const task = start(main);
  await waiting(task.id);
  taskManager.retryTask(task.id, undefined, "test");
  await wait(() => status(task.id) === "review", "manual retry");
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(main.prompts().length, 2);
});

test("other failures are not retried, but the notification says why", async () => {
  const quota = start(agent("quota"));
  const code = start(agent("code-error"));
  await settled(quota.id);
  await settled(code.id);
  assert.deepEqual([quota, code].map((task) => listTaskRuns(task.id).length), [1, 1]);
  assert.equal((failures(quota.id)[0] as any).detail, "画一张图：账号或模型额度不足");
  assert.match((failures(code.id)[0] as any).detail, /TypeError: ordinary business logic error/);
});

test("turned off: a busy provider fails right away", async () => {
  process.env.AGENTHUB_AUTO_RETRY = "0";
  const main = agent("busy-1");
  const task = start(main);
  await settled(task.id);
  assert.equal(main.prompts().length, 1);
  assert.equal(failures(task.id).length, 1);
});

test("one step of a split task is retried alone; the steps after it and the summary still run", async () => {
  const flaky = agent("busy-1"), root = agent("ok");
  const task = taskManager.createTask({
    agentId: root.id, workspaceId: workspace().id, title: "拆开做", prompt: "原始需求", permissionMode: "full", autoAdvancePlan: true, actor: "test",
    multiAgentPlan: { prompt: "原始需求", source: "llm", plannerAgentId: root.id, reasoning: "", warnings: [], subtasks: [
      { index: 1, title: "会遇到忙的一步", description: "", dependsOn: [], targetAgentId: flaky.id, skillIds: [], prompt: "第一步的指令" },
      { index: 2, title: "独立的一步", description: "", dependsOn: [], targetAgentId: root.id, skillIds: [], prompt: "第二步的指令" },
      { index: 3, title: "后面的一步", description: "", dependsOn: [1], targetAgentId: root.id, skillIds: [], prompt: "第三步的指令" },
    ] },
  });
  await wait(() => listSubtasks(task.id).filter((step) => step.parentSubtaskId).every((step) => ["review", "done"].includes(step.status)), "all steps finished");
  await settled(task.id);
  assert.equal(flaky.prompts().length, 2);
  assert.match(flaky.prompts()[1]!, /第一步的指令[\s\S]*这是自动重试/);
  assert.equal(root.prompts().filter((prompt) => prompt.includes("第二步的指令")).length, 1);
  assert.equal(root.prompts().filter((prompt) => prompt.includes("总负责人收尾")).length, 1);
  assert.deepEqual(failures(task.id), []);
});

test("with a list to switch to: rate limits switch at once, a busy provider only after its retries", async () => {
  const limited = agent("rate-limit"), busy = agent("busy"), one = agent("ok"), two = agent("ok");
  const policy = (id: string) => ({ mode: "manual", targets: [], coordinatorTargets: [{ agentId: id, model: null }], maxSwitches: 1 });
  const a = start(limited, policy(one.id)), b = start(busy, policy(two.id));
  await wait(() => one.prompts().length && two.prompts().length, "both switched");
  await settled(a.id);
  await settled(b.id);
  assert.equal(limited.prompts().length, 1);
  assert.equal(busy.prompts().length, 3);
  assert.deepEqual([status(a.id), status(b.id)], ["review", "review"]);
});

test("Xgent closed while waiting: the retry is dropped and the failure is reported", async () => {
  process.env.AGENTHUB_AUTO_RETRY = "30";
  const task = start(agent("busy"));
  await waiting(task.id);
  await wait(() => listTaskRuns(task.id).every((run) => run.finishedAt), "run finished");
  assert.deepEqual(failures(task.id), []);
  taskManager.recoverInterruptedWork();
  assert.equal(taskManager.getTask(task.id)!.autoRetry, null);
  assert.match((failures(task.id)[0] as any).detail, /对方服务器正忙（Xgent 重启过，没有自动重试）/);
  assert.match(messages(task.id, "system").at(-1)!, /自动重试没有做/);
});
