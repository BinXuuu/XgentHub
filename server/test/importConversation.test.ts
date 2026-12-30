import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

// 接上在 Xgent 外面聊过的对话：读两家的记录、搬进任务、第一轮复制一份接着聊（原对话不动）。
const env = setupIsolatedDb("import-conversation");
const claudeHome = path.join(env.root, "claude-home");
const codexHome = path.join(env.root, "codex-home");
const ws = path.join(env.root, "ws");
for (const dir of [claudeHome, codexHome, ws, path.join(ws, "server")]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-test-0000" }));
process.env.CLAUDE_CONFIG_DIR = claudeHome;
process.env.CLAUDE_ACCOUNTS_DIR = path.join(env.root, "claude-accounts");
process.env.CODEX_HOME = codexHome;
process.env.CODEX_ACCOUNTS_DIR = path.join(env.root, "codex-accounts");

function shim(name: string, script: string): string {
  const file = path.join(env.root, process.platform === "win32" ? `${name}.cmd` : `${name}.sh`);
  const target = path.resolve(import.meta.dirname, "fixtures", script);
  if (process.platform === "win32") fs.writeFileSync(file, `@"${process.execPath}" "${target}" %*\r\n`);
  else fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n`, { mode: 0o755 });
  return file;
}
const claudeArgs = path.join(env.root, "claude-args.jsonl");
const codexLog = path.join(env.root, "codex-calls.jsonl");
const codexThreads = path.join(env.root, "codex-threads.json");
process.env.CLAUDE_CODE_BIN = shim("fake-claude", "fake-claude.cjs");
process.env.CLAUDE_CODE_ARGS = "--print --output-format stream-json --verbose";
process.env.FAKE_CLAUDE_ARGS_FILE = claudeArgs;
process.env.CODEX_BIN = shim("fake-codex", "fake-codex.cjs");
process.env.FAKE_CODEX_LOG = codexLog;
process.env.FAKE_CODEX_THREADS = codexThreads;

// —— Claude Code 的旧记录 ——
const CLAUDE_ID = "11111111-1111-4111-8111-111111111111";
const SUBFOLDER_ID = "22222222-2222-4222-8222-222222222222";

function claudeFile(cwd: string, id: string, records: Array<Record<string, unknown>>, minutesAgo: number) {
  const dir = path.join(claudeHome, "projects", path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  const at = new Date(Date.now() - minutesAgo * 60_000);
  fs.utimesSync(file, at, at);
}
const entry = (cwd: string, entrypoint: string) => (type: "user" | "assistant", content: unknown, extra: Record<string, unknown> = {}) => ({
  type, cwd, entrypoint, timestamp: "2026-09-01T08:00:00.000Z", message: { role: type, content }, ...extra,
});

const main = entry(ws, "cli");
claudeFile(ws, CLAUDE_ID, [
  { type: "mode", mode: "normal" },
  main("user", "<system-reminder>客户端塞的提醒</system-reminder>帮我做记账小程序"),
  main("assistant", [{ type: "text", text: "我先看看目录" }, { type: "tool_use", id: "t1", name: "Read", input: {} }]),
  main("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
  main("assistant", [{ type: "text", text: "首页做好了" }]),
  main("user", "<task-notification>后台任务结束</task-notification>", { origin: { kind: "task-notification" } }),
  main("user", "自动插入的内容", { isMeta: true }),
  main("user", [{ type: "image", source: {} }]),
  main("assistant", [{ type: "text", text: "图片收到了" }]),
  { type: "ai-title", aiTitle: "自动起的标题" },
  { type: "custom-title", customTitle: "记账小程序" },
], 30);
// 子文件夹里聊的也算这个工作区的
claudeFile(path.join(ws, "server"), SUBFOLDER_ID, [entry(path.join(ws, "server"), "claude-desktop")("user", "修一下接口")], 90);
// 不该列：无界面跑的（Xgent 自己和脚本）、名字前缀一样的别的文件夹
claudeFile(ws, "33333333-3333-4333-8333-333333333333", [entry(ws, "sdk-cli")("user", "脚本跑的")], 10);
claudeFile(`${ws}-other`, "44444444-4444-4444-8444-444444444444", [entry(`${ws}-other`, "cli")("user", "别的项目")], 5);

// —— Codex 的旧记录（假 app-server 照这个回）——
const rollout = path.join(env.root, "rollout.jsonl");
fs.writeFileSync(rollout, "{}\n");
fs.writeFileSync(path.join(env.root, "old.jsonl.zst"), "compressed");
const thread = (id: string, extra: Record<string, unknown> = {}) => ({
  id, originator: "Codex Desktop", cwd: ws, preview: `旧对话 ${id}`, name: null, path: rollout, updatedAt: 1_780_000_000, ephemeral: false, ...extra,
});
const turn = (user: string, replies: Array<[string, string]>, startedAt: number) => ({
  startedAt,
  items: [{ type: "userMessage", content: [{ type: "text", text: user }] }, ...replies.map(([phase, text]) => ({ type: "agentMessage", phase, text }))],
});
fs.writeFileSync(codexThreads, JSON.stringify({
  threads: [
    thread("t-desk", { name: "旅游网站" }),
    thread("t-zst", { path: path.join(env.root, "old.jsonl"), originator: "codex_vscode" }),
    thread("t-xgent", { originator: "xgent_hub" }),
    thread("t-old-xgent", { preview: "Xgent Hub 已为本次任务指定本机工作区。" }),
    thread("t-gone", { path: path.join(env.root, "deleted.jsonl") }),
    thread("t-elsewhere", { cwd: `${ws}-other` }),
    thread("forked-thread"),
  ],
  turns: {
    // 最新的在前，和真的接口一样
    "t-desk": [
      turn("首页加地图", [["commentary", "我看一下"], ["final_answer", "地图加好了"]], 1_780_000_100),
      turn("## Files\n\n## My request for Codex:\n做一个旅游打卡网站", [["final_answer", "网站建好了"]], 1_780_000_000),
    ],
  },
}));

const { db, backfillCoreRecords } = await import("../src/db/index.ts");
const { config } = await import("../src/config.ts");
const { createWorkspace, updateWorkspaceAccessPaths } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { createRole } = await import("../src/services/roleService.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const { listTaskRuns, recordArtifact } = await import("../src/services/coreModelService.ts");
const { listAgentRequests } = await import("../src/orchestrator/orchestratorService.ts");
const { createCustomAgent } = await import("../src/services/customAgentService.ts");

after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 500));
  await waitForSnapshotsIdle();
  db.close();
  env.cleanup();
});

const workspace = createWorkspace({ name: "接旧对话", path: ws, allowedAgentKinds: [] });
const lines = (file: string): any[] => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const lastClaudeArgs = (): string[] => lines(claudeArgs).at(-1) ?? [];
const sessionKey = (taskId: string) => taskManager.getTask(taskId)?.sessionKey ?? null;

async function importTask(agentId: string, conversationId: string) {
  const imported = await taskManager.readPastConversation(agentId, workspace.id, conversationId);
  return taskManager.createTask({ agentId, workspaceId: workspace.id, title: "", permissionMode: "full", imported, actor: "test" });
}

async function send(taskId: string, text: string) {
  const runs = listTaskRuns(taskId).length;
  taskManager.sendMessage(taskId, text, [], "test");
  await waitFor(() => (listTaskRuns(taskId).length > runs && listTaskRuns(taskId).at(-1)?.finishedAt && taskManager.getTask(taskId)?.status === "review" ? true : null), {
    timeoutMs: 15_000,
    description: `the turn “${text}” to finish`,
  });
}

test("Claude Code: lists the folder's own conversations and reads only what was actually said", async () => {
  const list = await taskManager.listPastConversations("claude-code", workspace.id);
  assert.deepEqual(list.map((item) => [item.id, item.from, item.title]), [[CLAUDE_ID, "终端", "记账小程序"], [SUBFOLDER_ID, "桌面版", "修一下接口"]]);

  const read = await taskManager.readPastConversation("claude-code", workspace.id, CLAUDE_ID);
  assert.equal(read.agentId, "claude-code");
  assert.equal(read.omitted, false);
  assert.deepEqual(read.messages.map((m) => [m.role, m.content]), [["user", "帮我做记账小程序"], ["agent", "首页做好了"], ["user", "（图片）"], ["agent", "图片收到了"]]);
});

test("Codex: skips Xgent's own, deleted and other-folder threads; compressed ones still count", async () => {
  const list = await taskManager.listPastConversations("codex", workspace.id);
  assert.deepEqual(list.map((item) => [item.id, item.from]), [["t-desk", "桌面版"], ["t-zst", "VS Code"], ["forked-thread", "桌面版"]]);

  const read = await taskManager.readPastConversation("codex", workspace.id, "t-desk");
  assert.equal(read.title, "旅游网站");
  assert.deepEqual(read.messages.map((m) => [m.role, m.content]), [["user", "做一个旅游打卡网站"], ["agent", "网站建好了"], ["user", "首页加地图"], ["agent", "地图加好了"]]);
});

test("importing: the history shows up, the task has not started, and the first turn forks the old Claude session", async () => {
  const task = await importTask("claude-code", CLAUDE_ID);
  assert.equal(task.title, "记账小程序");
  assert.equal(task.status, "stopped");
  assert.equal(task.notStarted, true);
  assert.equal(task.sessionKey, null);
  assert.deepEqual(taskManager.listMessages(task.id).map((m) => m.role), ["user", "agent", "user", "agent", "system"]);
  // 重启时给老数据补运行记录，不能给只有搬来记录的任务补一条
  backfillCoreRecords();
  assert.equal(listTaskRuns(task.id).length, 0);

  await send(task.id, "接着做统计页");
  assert.ok(lastClaudeArgs().join(" ").includes(`--resume ${CLAUDE_ID} --fork-session`), lastClaudeArgs().join(" "));
  assert.equal(sessionKey(task.id), "fake-session");
  assert.equal(taskManager.getTask(task.id)?.notStarted, false);

  await send(task.id, "图标呢");
  assert.ok(lastClaudeArgs().join(" ").includes("--resume fake-session"));
  assert.ok(!lastClaudeArgs().includes("--fork-session"), "only the first turn forks");
});

test("if the CLI ever answers with the old session id, it is never adopted as the task's session", async () => {
  process.env.FAKE_CLAUDE_SESSION_ID = CLAUDE_ID;
  try {
    const task = await importTask("claude-code", CLAUDE_ID);
    await send(task.id, "第一句");
    assert.equal(sessionKey(task.id), null);
    await send(task.id, "第二句");
    assert.ok(lastClaudeArgs().includes("--fork-session"), "still forking, never writing into the original");
  } finally {
    delete process.env.FAKE_CLAUDE_SESSION_ID;
  }
});

test("Codex forks the old thread on the first turn, and the fork is not offered for import again", async () => {
  const task = await importTask("codex", "t-desk");
  await send(task.id, "接着做");
  const calls = lines(codexLog).filter((call) => call.rpc);
  const fork = calls.filter((call) => call.rpc === "thread/fork").at(-1);
  assert.equal(fork.params.threadId, "t-desk");
  assert.equal(fork.params.cwd, ws);
  assert.equal(calls.filter((call) => call.rpc === "turn/start").at(-1).params.threadId, "forked-thread");
  assert.equal(sessionKey(task.id), "forked-thread");

  const list = await taskManager.listPastConversations("codex", workspace.id);
  assert.ok(!list.some((item) => item.id === "forked-thread"), "the task's own thread is hidden");
  assert.ok(list.some((item) => item.id === "t-desk"), "the original stays importable");

  await send(task.id, "再来");
  assert.equal(lines(codexLog).filter((call) => call.rpc === "thread/resume").at(-1).params.threadId, "forked-thread");
});

test("Codex over `codex exec`: forks first, then resumes the copy", async () => {
  const before = config.codex.transport;
  config.codex.transport = "exec";
  try {
    const task = await importTask("codex", "t-desk");
    await send(task.id, "接着做");
    const exec = lines(codexLog).filter((call) => call.args?.[0] === "exec").at(-1);
    assert.ok(exec.args.includes("forked-thread") && exec.args.includes("resume"), exec.args.join(" "));
    assert.equal(sessionKey(task.id), "forked-thread");
  } finally {
    config.codex.transport = before;
  }
});

test("an Agent built on Claude Code can import too; other bases and smart split are refused", async () => {
  const role = createRole({ name: "接手人", baseAgentId: "claude-code", baseAgentKind: "claude-code" });
  const roleAgentId = `role:${role.id}`;
  assert.equal((await taskManager.listPastConversations(roleAgentId, workspace.id))[0]?.id, CLAUDE_ID);
  const task = await importTask(roleAgentId, CLAUDE_ID);
  await send(task.id, "开始");
  assert.ok(lastClaudeArgs().includes("--fork-session"));

  await assert.rejects(async () => taskManager.listPastConversations("openclaw", workspace.id), /只有 Claude Code 和 Codex/);
  await assert.rejects(() => taskManager.readPastConversation("codex", workspace.id, CLAUDE_ID), /找不到|no rollout/);
  const imported = await taskManager.readPastConversation("claude-code", workspace.id, CLAUDE_ID);
  assert.throws(() => taskManager.createTask({ agentId: "claude-code", workspaceId: workspace.id, title: "", splitAgentPool: ["codex"], imported, actor: "test" }), /智能拆分/);
  assert.throws(() => taskManager.createTask({ agentId: "codex", workspaceId: workspace.id, title: "", imported, actor: "test" }), /底座对不上/);
});

async function handoff(taskId: string, agentId: string, prompt: string) {
  const runs = listTaskRuns(taskId).length;
  taskManager.dispatchAgentHandoff(taskId, { agentId, prompt }, "test");
  await waitFor(() => (listTaskRuns(taskId).length > runs && listTaskRuns(taskId).at(-1)?.finishedAt && taskManager.getTask(taskId)?.status === "review" ? true : null), {
    timeoutMs: 15_000,
    description: `handing “${prompt}” to ${agentId}`,
  });
}
/** 刚才那次转交发给 Agent 的整段话。 */
const handedPrompt = (taskId: string): string => listAgentRequests(taskId).find((request) => request.targetRunId === listTaskRuns(taskId).at(-1)!.id)!.prompt;
const FRESH = "之前的对话（你是新接手的";
const RESUMED = "你上次在这个任务里停下以后";

/** 假 claude 不写记录文件：补一份，相当于它这个会话还在。entrypoint 是 sdk-cli，不会出现在可接列表里。 */
const transcript = path.join(claudeHome, "projects", path.resolve(ws).replace(/[^a-zA-Z0-9]/g, "-"), "fake-session.jsonl");

test("switching to another agent and back continues the original conversation, with only what happened since", async () => {
  const task = await importTask("claude-code", CLAUDE_ID);
  await send(task.id, "首页先做出来");
  claudeFile(ws, "fake-session", [entry(ws, "sdk-cli")("user", "首页先做出来")], 0);

  await handoff(task.id, "codex", "给它做个图标");
  assert.ok(handedPrompt(task.id).startsWith(FRESH), "Codex has never seen this task");
  const codexSession = sessionKey(task.id);
  assert.ok(codexSession && codexSession !== "fake-session");
  // 假 codex 不改文件：记一条它画出来的图
  recordArtifact({ taskId: task.id, runId: listTaskRuns(task.id).at(-1)!.id, kind: "file", name: "icons/logo.png", path: "icons/logo.png" });

  await handoff(task.id, "claude-code", "把图标接进首页");
  const args = lastClaudeArgs().join(" ");
  assert.ok(args.includes("--resume fake-session"), args);
  assert.ok(!args.includes("--fork-session"), args);
  const prompt = handedPrompt(task.id);
  assert.ok(prompt.startsWith(RESUMED), prompt);
  assert.ok(prompt.includes("给它做个图标") && prompt.includes("把图标接进首页"), prompt);
  assert.ok(prompt.includes("icons/logo.png"), "what the other agent produced is named");
  assert.ok(!prompt.includes("首页先做出来") && !prompt.includes("帮我做记账小程序"), "it already remembers the earlier part");
  assert.equal(sessionKey(task.id), "fake-session");
  assert.equal(listTaskRuns(task.id).at(-1)!.sessionKey, "fake-session");

  // 追问接着同一个会话
  await send(task.id, "再小一点");
  assert.ok(lastClaudeArgs().join(" ").includes("--resume fake-session"));
});

test("if the old conversation is gone, or the folders changed, switching back starts fresh with the full recap", async () => {
  const task = await importTask("claude-code", CLAUDE_ID);
  await send(task.id, "先做首页");
  claudeFile(ws, "fake-session", [entry(ws, "sdk-cli")("user", "先做首页")], 0);
  await handoff(task.id, "codex", "做图标");

  fs.rmSync(transcript);
  await handoff(task.id, "claude-code", "接进去");
  assert.ok(!lastClaudeArgs().includes("--resume"), lastClaudeArgs().join(" "));
  assert.ok(handedPrompt(task.id).startsWith(FRESH), handedPrompt(task.id));

  claudeFile(ws, "fake-session", [entry(ws, "sdk-cli")("user", "接进去")], 0);
  await handoff(task.id, "codex", "再改一版图标");
  updateWorkspaceAccessPaths(workspace.id, [ws]);
  await handoff(task.id, "claude-code", "换上新图标");
  assert.ok(!lastClaudeArgs().includes("--resume"), lastClaudeArgs().join(" "));
  assert.ok(handedPrompt(task.id).startsWith(FRESH), handedPrompt(task.id));
  fs.rmSync(transcript);
});

test("Codex gets its own thread back after someone else had the task", async () => {
  const task = await importTask("codex", "t-desk");
  await send(task.id, "接着做");
  const sessions = path.join(codexHome, "sessions", "2026", "09", "01");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, "rollout-2026-09-01T08-00-00-forked-thread.jsonl.zst"), "compressed");

  await handoff(task.id, "claude-code", "写一下说明");
  assert.ok(!lastClaudeArgs().includes("--resume"), "Claude has never seen this task and must not get Codex's thread id");

  const before = lines(codexLog).length;
  await handoff(task.id, "codex", "继续改地图");
  const calls = lines(codexLog).slice(before).filter((call) => call.rpc);
  assert.equal(calls.find((call) => call.rpc === "thread/resume")?.params.threadId, "forked-thread");
  assert.ok(!calls.some((call) => call.rpc === "thread/start" || call.rpc === "thread/fork"));
  assert.ok(handedPrompt(task.id).startsWith(RESUMED), handedPrompt(task.id));
});

test("an agent that resumes whatever it is given is never handed another agent's session", async () => {
  const acpLog = path.join(env.root, "acp-calls.jsonl");
  process.env.FAKE_ACP_LOG = acpLog;
  const other = createCustomAgent({ template: "acp", name: "画图的", command: shim("fake-acp", "fake-acp.cjs"), args: "--acp", env: 'FAKE_ACP_CAPS={"loadSession":true}' });
  const task = await importTask("claude-code", CLAUDE_ID);
  await send(task.id, "开个头");
  await handoff(task.id, other.id, "画个图标");
  const methods = lines(acpLog).map((call) => call.rpc);
  assert.ok(methods.includes("session/new"), methods.join(" "));
  assert.ok(!methods.includes("session/load"), methods.join(" "));
});
