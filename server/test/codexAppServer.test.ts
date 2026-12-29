import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

// Codex 走 `codex app-server`：用假 codex（按真实 JSON-RPC 格式应答，见 fixtures/fake-codex.cjs）验证
// 审批进 Xgent 审批队列、改文件带 diff、用量、停止、续接。
const env = setupIsolatedDb("codex-app-server");
const home = path.join(env.root, "codex-home");
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-test-0000" }));
process.env.CODEX_HOME = home;
process.env.CODEX_ACCOUNTS_DIR = path.join(env.root, "codex-accounts");
const fakeScript = path.resolve(import.meta.dirname, "fixtures", "fake-codex.cjs");
const logFile = path.join(env.root, "codex-calls.jsonl");
const shim = path.join(env.root, process.platform === "win32" ? "fake-codex.cmd" : "fake-codex.sh");
if (process.platform === "win32") fs.writeFileSync(shim, `@"${process.execPath}" "${fakeScript}" %*\r\n`);
else fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
process.env.CODEX_BIN = shim;
process.env.FAKE_CODEX_LOG = logFile;

const { config } = await import("../src/config.ts");
const { db } = await import("../src/db/index.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const { listTaskRuns } = await import("../src/services/coreModelService.ts");
const { codexAppServerPolicy, toUnifiedDiff } = await import("../src/adapters/codexAppServer.ts");

after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 300));
  await waitForSnapshotsIdle();
  db.close();
  env.cleanup();
});

const rpcCalls = (): any[] => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.rpc) : []);

function newTask(title: string, prompt: string, permissionMode: "supervised" | "auto" | "full" = "supervised") {
  const dir = path.join(env.root, `ws-${title}`);
  fs.mkdirSync(dir, { recursive: true });
  const workspace = createWorkspace({ name: title, path: dir, allowedAgentKinds: [] });
  return { dir, task: taskManager.createTask({ agentId: "codex", workspaceId: workspace.id, title, prompt, permissionMode, actor: "test" }) };
}

const waitDone = (taskId: string, status = "review") =>
  waitFor(() => (taskManager.getTask(taskId)?.status === status && listTaskRuns(taskId).at(-1)?.finishedAt ? true : null), { timeoutMs: 15_000, description: `task to reach ${status}` });
const waitPending = (taskId: string) =>
  waitFor(() => taskManager.listApprovals(taskId).find((a) => a.status === "pending") ?? null, { timeoutMs: 15_000, description: "a pending approval" });
const messages = (taskId: string) => taskManager.listMessages(taskId).map((m) => m.content).join("\n");

test("permission levels map to Codex approval policy / sandbox", () => {
  assert.deepEqual(codexAppServerPolicy("supervised", false), { approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "workspace-write" });
  assert.deepEqual(codexAppServerPolicy("auto", false), { approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: "workspace-write" });
  assert.deepEqual(codexAppServerPolicy("full", false), { approvalPolicy: "never", approvalsReviewer: "user", sandbox: "danger-full-access" });
  assert.equal(codexAppServerPolicy("full", true).sandbox, "read-only", "plan mode wins over full access");
});

test("a new file's diff (Codex sends the whole content) becomes a unified diff; real diffs stay as they are", () => {
  assert.equal(toUnifiedDiff("a.txt", { type: "add" }, "x\ny\n"), "--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1,2 @@\n+x\n+y\n");
  const real = "@@ -1 +1 @@\n-a\n+b\n";
  assert.equal(toUnifiedDiff("a.txt", { type: "update" }, real), real);
});

test("请求批准: Codex's command approval waits in Xgent's queue; approving lets it run; thread/start carries the policy", async () => {
  const { task } = newTask("approve", "需要审批 清理 build");
  const approval = await waitPending(task.id);
  assert.equal(approval.command, "rm -rf build");
  assert.equal(approval.riskLevel, "high");
  assert.match(approval.reason, /Codex 请求执行命令/);
  assert.equal(taskManager.getTask(task.id)?.status, "needs_approval");

  taskManager.approveAction(task.id, approval.id, "approve_once", undefined, "test");
  await waitDone(task.id);
  assert.match(messages(task.id), /审批=accept/);
  const start = rpcCalls().filter((c) => c.rpc === "thread/start").at(-1);
  assert.equal(start.params.approvalPolicy, "untrusted");
  assert.equal(start.params.sandbox, "workspace-write");
  assert.equal(taskManager.getTask(task.id)?.sessionKey, "fake-thread");
});

test("denying the approval tells Codex to decline (the command is not run)", async () => {
  const { task } = newTask("deny", "需要审批 清理 build");
  const approval = await waitPending(task.id);
  taskManager.approveAction(task.id, approval.id, "deny", "不要删", "test");
  await waitDone(task.id);
  assert.match(messages(task.id), /审批=decline/);
});

test("file changes come with their diff, token usage is reported, and a follow-up resumes the same thread", async () => {
  const { task } = newTask("edit", "改文件", "full");
  await waitDone(task.id);
  const events = taskManager.listEvents(task.id).filter((e) => e.type === "file");
  const payload = events.at(-1)?.payload as { path: string; action: string; diff: string };
  assert.equal(payload.path, "made-by-codex.txt");
  assert.equal(payload.action, "created");
  assert.match(payload.diff, /^\+hello$/m);
  const run = listTaskRuns(task.id).at(-1)!;
  assert.deepEqual([run.usage?.inputTokens, run.usage?.cachedTokens, run.usage?.outputTokens], [60, 40, 7]);
  assert.equal(rpcCalls().filter((c) => c.rpc === "thread/start").at(-1).params.sandbox, "danger-full-access");

  taskManager.sendMessage(task.id, "再说一句", [], "test");
  await waitFor(() => (listTaskRuns(task.id).length === 2 && listTaskRuns(task.id).at(-1)?.finishedAt ? true : null), { timeoutMs: 15_000, description: "second turn" });
  const resume = rpcCalls().filter((c) => c.rpc === "thread/resume").at(-1);
  assert.equal(resume.params.threadId, "fake-thread");
  assert.equal(resume.params.sandbox, "danger-full-access", "resume keeps this turn's permissions (exec resume did not)");
});

test("stopping sends turn/interrupt and the task ends as stopped", async () => {
  const { task } = newTask("stop", "慢一点");
  await waitFor(() => (rpcCalls().some((c) => c.rpc === "turn/start" && c.params.input?.[0]?.text?.includes("慢一点")) ? true : null), { timeoutMs: 15_000, description: "turn started" });
  await taskManager.stopTask(task.id, "test");
  await waitFor(() => (rpcCalls().some((c) => c.rpc === "turn/interrupt") ? true : null), { timeoutMs: 10_000, description: "turn/interrupt sent" });
  await waitDone(task.id, "stopped");
});

test("running past the time limit ends as failed with the reason, not stuck on running, and is not retried", async () => {
  const before = config.codex.timeoutSec;
  config.codex.timeoutSec = 3;
  try {
    const { task } = newTask("time-limit", "慢一点 跑很久");
    await waitDone(task.id, "failed");
    assert.match(listTaskRuns(task.id).at(-1)!.error!, /跑满了单次时限（3 秒）/);
    assert.equal(taskManager.getTask(task.id)!.autoRetry, null);
  } finally {
    config.codex.timeoutSec = before;
  }
});

test("排队消息：干活时能改文字；点马上发就用 turn/steer 插进正在跑的这一轮，不打断", async () => {
  const { task } = newTask("steer", "慢一点 先做着");
  // 等 Codex 回了这一轮的编号、开始说话（之前插话会被告知「这一轮刚好在开始」）
  await waitFor(() => (/来自 /.test(messages(task.id)) ? true : null), { timeoutMs: 15_000, description: "turn running" });
  const first = taskManager.enqueueMessage(task.id, "顺便加注释", [], "test");
  const second = taskManager.enqueueMessage(task.id, "第二条", [], "test");
  assert.equal(taskManager.listQueue(task.id).length, 2, "still running, so both wait in the queue");

  const edited = taskManager.updateQueueItem(task.id, first.id, "  顺便加中文注释 ", "test");
  assert.equal(edited.content, "顺便加中文注释");
  assert.throws(() => taskManager.updateQueueItem(task.id, first.id, "   ", "test"), /不能为空/);

  assert.deepEqual(await taskManager.sendQueuedNow(task.id, first.id, "test"), { mode: "steered" });
  const steer = rpcCalls().find((c) => c.rpc === "turn/steer");
  assert.ok(steer, "turn/steer sent");
  assert.equal(steer.params.expectedTurnId, "fake-turn");
  assert.equal(steer.params.input[0].text, "顺便加中文注释");
  assert.deepEqual(taskManager.listQueue(task.id).map((item) => item.id), [second.id], "the steered message left the queue");
  assert.ok(taskManager.listMessages(task.id).some((m) => m.role === "user" && m.content === "顺便加中文注释"), "shown in the chat as your message");

  // 插话不打断：这一轮照常做完，然后队列里的第二条自动发出
  await waitFor(() => (rpcCalls().filter((c) => c.rpc === "turn/start").some((c) => /用户任务：\s*第二条$/.test(c.params.input?.[0]?.text ?? "")) ? true : null), { timeoutMs: 15_000, description: "queued message sent after the turn" });
  assert.match(messages(task.id), /收到插话：顺便加中文注释/);
  await waitDone(task.id);
  await assert.rejects(taskManager.sendQueuedNow(task.id, "gone", "test"), /已经发出去或删掉/);
});

test("计划模式下 Codex 停下来问你：任务页出问答卡片，回答原样交回 Codex；turn/start 明说协作模式", async () => {
  const dir = path.join(env.root, "ws-ask");
  fs.mkdirSync(dir, { recursive: true });
  const workspace = createWorkspace({ name: "ask", path: dir, allowedAgentKinds: [] });
  const task = taskManager.createTask({ agentId: "codex", workspaceId: workspace.id, title: "ask", prompt: "问我 喜欢的颜色", permissionMode: "supervised", planMode: true, actor: "test" });
  const question = await waitPending(task.id);
  assert.equal(question.questions?.[0]?.id, "color");
  assert.deepEqual(question.questions?.[0]?.options.map((o) => o.label), ["红", "蓝"]);
  assert.equal(question.questions?.[0]?.allowOther, true);
  assert.equal(taskManager.getTask(task.id)?.status, "needs_approval");
  assert.throws(() => taskManager.approveAction(task.id, question.id, "approve_once", undefined, "test", { other: ["x"] }).questions, /还没回答|喜欢哪个颜色/, "只有一个问题时不能交白卷"); 
  const answered = taskManager.approveAction(task.id, question.id, "approve_once", undefined, "test", { color: ["蓝"] });
  assert.deepEqual(answered.answers, { color: ["蓝"] });
  await waitDone(task.id);
  assert.match(messages(task.id), /回答=\{"answers":\{"color":\{"answers":\["蓝"\]\}\}\}/);
  const turn = rpcCalls().filter((c) => c.rpc === "turn/start").at(-1);
  assert.equal(turn.params.collaborationMode.mode, "plan");
  assert.equal(turn.params.collaborationMode.settings.model, "gpt-fake");
  const init = rpcCalls().filter((c) => c.rpc === "initialize").at(-1);
  assert.equal(init.params.capabilities.experimentalApi, true, "提问要打开 experimentalApi 才会发过来");
});

test("跳过提问：Codex 收到空回答，按自己的判断继续", async () => {
  const { task } = newTask("ask-skip", "问我 喜欢的颜色");
  const question = await waitPending(task.id);
  taskManager.approveAction(task.id, question.id, "deny", undefined, "test");
  await waitDone(task.id);
  assert.match(messages(task.id), /回答=\{"answers":\{\}\}/);
  assert.equal(rpcCalls().filter((c) => c.rpc === "turn/start").at(-1).params.collaborationMode.mode, "default");
});

test("MCP 要你填表：按字段类型换回数字、选项值、是否", async () => {
  const { task } = newTask("form", "填表 部署");
  const form = await waitPending(task.id);
  assert.deepEqual(form.questions?.map((q) => q.id), ["port", "env", "confirm"]);
  assert.equal(form.questions?.[0]?.numeric, true);
  assert.equal(form.questions?.[0]?.required, true);
  assert.deepEqual(form.questions?.[1]?.options.map((o) => o.label), ["开发", "正式"]);
  assert.throws(() => taskManager.approveAction(task.id, form.id, "approve_once", undefined, "test", { port: ["八千"] }), /要填数字/);
  taskManager.approveAction(task.id, form.id, "approve_once", undefined, "test", { port: ["8080"], env: ["正式"], confirm: ["是"] });
  await waitDone(task.id);
  assert.match(messages(task.id), /表单=\{"action":"accept","content":\{"port":8080,"env":"prod","confirm":true\},"_meta":null\}/);
});

test("平时 Codex 把问题附在回复里：消息带上问题和选项（界面做成按钮）", async () => {
  const { task } = newTask("async-question", "带选项");
  await waitDone(task.id);
  const asked = taskManager.listMessages(task.id).find((m) => m.content.startsWith("选哪个？"));
  assert.deepEqual(asked?.questions, [{ title: "选哪个？", options: ["A", "B"] }]);
});
