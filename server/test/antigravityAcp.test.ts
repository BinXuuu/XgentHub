import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

// Antigravity 走 ACP（agy acp）：用假 agy（按真实协议应答，见 fixtures/fake-agy.cjs）验证
// 权限询问进 Xgent 审批队列、「帮我批准」只拦高风险、续接不重复显示历史、停止、老版本退回 agy -p。
const env = setupIsolatedDb("antigravity-acp");
const fakeScript = path.resolve(import.meta.dirname, "fixtures", "fake-agy.cjs");
const logFile = path.join(env.root, "agy-calls.jsonl");
const shim = path.join(env.root, process.platform === "win32" ? "fake-agy.cmd" : "fake-agy.sh");
if (process.platform === "win32") fs.writeFileSync(shim, `@"${process.execPath}" "${fakeScript}" %*\r\n`);
else fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
process.env.ANTIGRAVITY_BIN = shim;
process.env.FAKE_AGY_LOG = logFile;

const { db } = await import("../src/db/index.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const { listTaskRuns } = await import("../src/services/coreModelService.ts");
const { describeAcpPermission, pickAcpOption, toAcpMcpServers } = await import("../src/adapters/antigravityAcp.ts");

after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 300));
  await waitForSnapshotsIdle();
  db.close();
  env.cleanup();
});

const calls = (): any[] => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

function newTask(title: string, prompt: string, permissionMode: "supervised" | "auto" | "full" = "supervised") {
  const dir = path.join(env.root, `ws-${title}`);
  fs.mkdirSync(dir, { recursive: true });
  const workspace = createWorkspace({ name: title, path: dir, allowedAgentKinds: [] });
  return taskManager.createTask({ agentId: "antigravity", workspaceId: workspace.id, title, prompt, permissionMode, actor: "test" });
}
const waitDone = (taskId: string, status = "review") =>
  waitFor(() => (taskManager.getTask(taskId)?.status === status && listTaskRuns(taskId).at(-1)?.finishedAt ? true : null), { timeoutMs: 15_000, description: `task to reach ${status}` });
const waitPending = (taskId: string) =>
  waitFor(() => taskManager.listApprovals(taskId).find((a) => a.status === "pending") ?? null, { timeoutMs: 15_000, description: "a pending approval" });
const messages = (taskId: string) => taskManager.listMessages(taskId).filter((m) => m.role === "agent").map((m) => m.content).join("\n");

test("verification gate with a normal end_turn is failed instead of successful", async () => {
  const task = newTask("verification", "模拟账号验证", "full");
  await waitDone(task.id, "failed");
  assert.match(messages(task.id), /要求完成账号验证/);
  assert.equal(listTaskRuns(task.id).at(-1)?.status, "failed");
});

test("permission requests read like the other agents' approvals; decisions pick agy's own option ids", () => {
  // 按当前系统拼路径：Linux / macOS 上 path.relative 认不得 C:\ 开头的路径
  const ws = path.resolve(path.sep, "work", "site");
  assert.deepEqual(describeAcpPermission({ kind: "execute", title: "rm -rf build", rawInput: { CommandLine: "rm -rf build" } }, ws).riskLevel, "high");
  assert.equal(describeAcpPermission({ kind: "edit", title: "File a.txt", rawInput: { Path: path.join(ws, "src", "a.txt") } }, ws).command, `修改文件 ${path.join("src", "a.txt")}`);
  assert.match(describeAcpPermission({ kind: "other", name: "mcp_x_secret", title: "Run mcp_x_secret" }, ws).reason, /使用 mcp_x_secret/);
  const options = [
    { optionId: "allow", kind: "allow_once" },
    { optionId: "deny", kind: "reject_once" },
  ];
  assert.equal(pickAcpOption(options, "approve_once"), "allow");
  assert.equal(pickAcpOption(options, "approve_always"), "allow", "no allow_always offered: fall back to allow once");
  assert.equal(pickAcpOption(options, "deny"), "deny");
  assert.deepEqual(toAcpMcpServers([
    { name: "agenthub-a", transport: "stdio", command: "node", args: ["x.js"], env: { K: "v" } },
    { name: "agenthub-b", transport: "http", url: "http://127.0.0.1/mcp" },
  ]), [{ name: "agenthub-a", command: "node", args: ["x.js"], env: [{ name: "K", value: "v" }] }]);
});

test("请求批准: a command waits in Xgent's approval queue; approving lets it run; usage and session are recorded", async () => {
  const task = newTask("approve", "需要审批 删除 build");
  const approval = await waitPending(task.id);
  assert.equal(approval.command, "rm -rf build");
  assert.equal(approval.riskLevel, "high");
  assert.match(approval.reason, /Antigravity 请求执行命令/);
  assert.equal(taskManager.getTask(task.id)?.status, "needs_approval");

  taskManager.approveAction(task.id, approval.id, "approve_once", undefined, "test");
  await waitDone(task.id);
  assert.match(messages(task.id), /完成 审批=allow/);
  assert.doesNotMatch(messages(task.id), /想一想/, "thinking is not shown as a reply");
  const run = listTaskRuns(task.id).at(-1)!;
  assert.deepEqual([run.usage?.inputTokens, run.usage?.cachedTokens, run.usage?.outputTokens], [100, 40, 7]);
  assert.equal(run.model, "gemini-fake");
  assert.equal(taskManager.getTask(task.id)?.sessionKey, "fake-session");
  const launch = calls().filter((c) => c.args?.[0] === "acp").at(-1);
  assert.ok(launch.args.includes("--log-file"));
  assert.equal(launch.args.includes("--dangerously-skip-permissions"), false);
});

test("denying makes agy skip the command", async () => {
  const task = newTask("deny", "需要审批 删除 build");
  const approval = await waitPending(task.id);
  taskManager.approveAction(task.id, approval.id, "deny", "别删", "test");
  await waitDone(task.id);
  assert.match(messages(task.id), /审批=deny/);

  // agy 被拒绝后一句话不说就结束：Xgent 替它说明，不然对话里像什么都没发生。
  const silent = newTask("deny-silent", "需要审批 删除 build 沉默");
  const second = await waitPending(silent.id);
  taskManager.approveAction(silent.id, second.id, "deny", undefined, "test");
  await waitDone(silent.id);
  assert.match(messages(silent.id), /你拒绝了「rm -rf build」/);
});

test("帮我批准: a low/medium-risk command is allowed without asking; 完全访问 starts agy with --dangerously-skip-permissions", async () => {
  const auto = newTask("auto", "需要审批 跑测试", "auto");
  await waitDone(auto.id);
  assert.match(messages(auto.id), /审批=allow/);
  assert.equal(taskManager.listApprovals(auto.id).length, 0);

  const full = newTask("full", "随便说一句", "full");
  await waitDone(full.id);
  assert.ok(calls().filter((c) => c.args?.[0] === "acp").at(-1).args.includes("--dangerously-skip-permissions"));
});

test("a follow-up resumes the same session without re-showing its history", async () => {
  const task = newTask("resume", "第一句");
  await waitDone(task.id);
  taskManager.sendMessage(task.id, "第二句", [], "test");
  await waitFor(() => (listTaskRuns(task.id).length === 2 && listTaskRuns(task.id).at(-1)?.finishedAt ? true : null), { timeoutMs: 15_000, description: "second turn" });
  assert.equal(calls().filter((c) => c.rpc === "session/load").at(-1).params.sessionId, "fake-session");
  assert.doesNotMatch(messages(task.id), /旧的历史/);
});

test("stopping sends session/cancel and the task ends as stopped", async () => {
  const task = newTask("stop", "慢一点");
  await waitFor(() => (calls().some((c) => c.rpc === "session/prompt" && JSON.stringify(c.params).includes("慢一点")) ? true : null), { timeoutMs: 15_000, description: "prompt sent" });
  await taskManager.stopTask(task.id, "test");
  await waitFor(() => (calls().some((c) => c.rpc === "session/cancel") ? true : null), { timeoutMs: 10_000, description: "session/cancel sent" });
  await waitDone(task.id, "stopped");
});

test("an agy without acp falls back to the old headless mode (agy -p)", async () => {
  process.env.FAKE_AGY_NO_ACP = "1";
  try {
    const task = newTask("fallback", "说一句");
    await waitDone(task.id);
    assert.match(messages(task.id), /来自 -p/);
    const logs = taskManager.listEvents(task.id).filter((e) => e.type === "log").map((e) => String((e.payload as { message?: string }).message));
    assert.ok(logs.some((m) => m.includes("ACP 模式用不了") && m.includes("agy -p")), logs.join("\n"));
  } finally {
    delete process.env.FAKE_AGY_NO_ACP;
  }
});
