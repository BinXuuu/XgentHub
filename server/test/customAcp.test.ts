import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

// 通用 ACP Agent（自定义 Agent 的 acp 模式）：用照规范应答的假 Agent（fixtures/fake-acp.cjs）验证
// 按握手时报的能力办事（接续会话、图片、HTTP MCP、选模型、计划模式）、审批进 Xgent 的队列、登录提示、探测不发提示词。
const env = setupIsolatedDb("custom-acp");
const fakeScript = path.resolve(import.meta.dirname, "fixtures", "fake-acp.cjs");
const logFile = path.join(env.root, "acp-calls.jsonl");
const shim = path.join(env.root, process.platform === "win32" ? "fake-acp.cmd" : "fake-acp.sh");
if (process.platform === "win32") fs.writeFileSync(shim, `@"${process.execPath}" "${fakeScript}" %*\r\n`);
else fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
process.env.FAKE_ACP_LOG = logFile;

const { db } = await import("../src/db/index.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const { listTaskRuns } = await import("../src/services/coreModelService.ts");
const { createCustomAgent, customAgentFields, getCustomAgent, updateCustomAgent } = await import("../src/services/customAgentService.ts");
const { probeAcpAgent, formatAcpHistory } = await import("../src/adapters/customAcp.ts");
const { acpPrefersCmdShim, describeAcpPermission } = await import("../src/adapters/antigravityAcp.ts");
const { getAdapter } = await import("../src/adapters/registry.ts");
const { diagnoseAgent } = await import("../src/services/agentDiagnosticsService.ts");
const { ensureAlwaysAllowRule } = await import("../src/services/approvalRuleService.ts");

after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 300));
  await waitForSnapshotsIdle();
  db.close();
  env.cleanup();
});

const calls = (): any[] => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
/** 某个 Agent（按环境变量里的 FAKE_ACP_TAG 区分）收到的请求。 */
const rpcCalls = (method: string, since = 0) => calls().slice(since).filter((c) => c.rpc === method);
/** 从第 since 条记录起，最后一次发给它的提示词文字。 */
const promptText = (since: number) => String(rpcCalls("session/prompt", since).at(-1)?.params.prompt[0].text ?? "");

let agentCount = 0;
function makeAgent(envLines: string[], extra: { authMethod?: string; defaultModel?: string; args?: string } = {}) {
  agentCount += 1;
  return createCustomAgent({
    template: "acp",
    name: `测试 ACP ${agentCount}`,
    command: shim,
    args: extra.args ?? "--acp",
    env: [`FAKE_ACP_TAG=${agentCount}`, ...envLines].join("\n"),
    authMethod: extra.authMethod,
    defaultModel: extra.defaultModel,
  });
}

function newTask(agentId: string, title: string, prompt: string, opts: { permissionMode?: "supervised" | "auto" | "full"; planMode?: boolean; model?: string } = {}) {
  const dir = path.join(env.root, `ws-${title}`);
  fs.mkdirSync(dir, { recursive: true });
  const workspace = createWorkspace({ name: title, path: dir, allowedAgentKinds: [] });
  return taskManager.createTask({
    agentId,
    workspaceId: workspace.id,
    title,
    prompt,
    permissionMode: opts.permissionMode ?? "supervised",
    planMode: opts.planMode,
    model: opts.model,
    actor: "test",
  });
}
const waitDone = (taskId: string, status = "review", runs = 1) =>
  waitFor(
    () => (listTaskRuns(taskId).length >= runs && taskManager.getTask(taskId)?.status === status && listTaskRuns(taskId).at(-1)?.finishedAt ? true : null),
    { timeoutMs: 20_000, description: `task to reach ${status}` }
  );
const waitPending = (taskId: string) =>
  waitFor(() => taskManager.listApprovals(taskId).find((a) => a.status === "pending") ?? null, { timeoutMs: 20_000, description: "a pending approval" });
const messages = (taskId: string) => taskManager.listMessages(taskId).filter((m) => m.role === "agent").map((m) => m.content).join("\n");
const logs = (taskId: string) => taskManager.listEvents(taskId).filter((e) => e.type === "log").map((e) => String((e.payload as { message?: string }).message)).join("\n");
const terminal = (taskId: string) => taskManager.listEvents(taskId).filter((e) => e.type === "terminal").map((e) => String((e.payload as { chunk?: string }).chunk)).join("");

test("ACP agent settings: env values with secret-looking names are masked and kept when saved back unchanged", () => {
  const agent = makeAgent(["FAKE_ACP_ECHO=hi", "MY_API_KEY=secret-1"]);
  assert.equal(agent.mode, "acp");
  assert.equal(getAdapter(agent.id)?.kind, "custom-acp");
  const envField = customAgentFields(agent).find((field) => field.key === "CUSTOM_ACP_ENV")!;
  assert.equal(envField.value, `FAKE_ACP_TAG=${agentCount}\nFAKE_ACP_ECHO=hi\nMY_API_KEY=******`);

  updateCustomAgent(agent.id, { CUSTOM_ACP_ENV: `${envField.value}\nNEW_VAR="quoted value"` });
  assert.equal(getCustomAgent(agent.id)?.acp?.env, `FAKE_ACP_TAG=${agentCount}\nFAKE_ACP_ECHO=hi\nMY_API_KEY=secret-1\nNEW_VAR=quoted value`);
  updateCustomAgent(agent.id, { CUSTOM_ACP_ENV: "MY_API_KEY=secret-2" });
  assert.equal(getCustomAgent(agent.id)?.acp?.env, "MY_API_KEY=secret-2");

  assert.throws(() => updateCustomAgent(agent.id, { CUSTOM_ACP_ENV: "not a pair" }), /第 1 行要写成「名字=值」/);
  assert.throws(() => updateCustomAgent(agent.id, { CUSTOM_ACP_ENV: "OTHER_TOKEN=******" }), /OTHER_TOKEN 还没填值/);
  assert.throws(() => updateCustomAgent(agent.id, { CUSTOM_ACP_COMMAND: " " }), /启动命令不能为空/);
  assert.throws(() => createCustomAgent({ template: "acp", name: "没命令" }), /请填写启动命令/);
});

test("probe: handshake, capabilities, models and modes, without sending a prompt", async () => {
  const before = calls().length;
  const agent = makeAgent(['FAKE_ACP_CAPS={"loadSession":true,"promptCapabilities":{"image":true}}', "FAKE_ACP_MODELS=config", "FAKE_ACP_MODES=plan"]);
  const probe = await probeAcpAgent(agent.acp!);
  assert.equal(probe.ok, true, probe.error ?? "");
  assert.equal(probe.stage, "done");
  assert.equal(probe.agentName, "Fake ACP");
  assert.equal(probe.agentVersion, "0.0.1");
  assert.deepEqual(probe.capabilities, { loadSession: true, resume: false, image: true, httpMcp: false, additionalDirectories: false });
  assert.deepEqual(probe.models, [
    { id: "fast-1", label: "Fast One" },
    { id: "smart-2", label: "Smart Two" },
  ]);
  assert.equal(probe.currentModel, "fast-1");
  assert.equal(probe.modelControl, "config");
  assert.equal(probe.hasPlanMode, true);
  assert.equal(rpcCalls("session/prompt", before).length, 0, "probing never sends a prompt");
  assert.equal(rpcCalls("session/new", before).length, 1);

  // 记下来了：再问（比如任务里选模型）不再启动它
  assert.deepEqual(await getAdapter(agent.id)!.listModels!(), probe.models);
  assert.equal(rpcCalls("initialize", before).length, 1);
});

test("probe: explains a missing command, a command not in ACP mode, a protocol mismatch and a login requirement", async () => {
  const missing = await probeAcpAgent({ command: path.join(env.root, "no-such-agent.exe"), args: "", env: "" });
  assert.equal(missing.stage, "start");
  assert.match(missing.error ?? "", /找不到命令/);

  const notAcp = await probeAcpAgent({ command: shim, args: "", env: "FAKE_ACP_NO_ACP=1" });
  assert.equal(notAcp.stage, "initialize");
  assert.match(notAcp.error ?? "", /握手失败.*ACP 模式/);

  const v2 = await probeAcpAgent({ command: shim, args: "--acp", env: "FAKE_ACP_PROTOCOL=2" });
  assert.equal(v2.stage, "initialize");
  assert.match(v2.error ?? "", /协议版本是 2/);

  const locked = await probeAcpAgent({ command: shim, args: "--acp", env: "FAKE_ACP_AUTH=required" });
  assert.equal(locked.stage, "session");
  assert.equal(locked.authRequired, true);
  assert.match(locked.error ?? "", /需要先登录/);
  assert.match(locked.error ?? "", /「Use API key」（ID：api-key/);
  assert.deepEqual(locked.authMethods.map((m) => m.id), ["browser", "api-key"]);

  const unlocked = await probeAcpAgent({ command: shim, args: "--acp", env: "FAKE_ACP_AUTH=required\nFAKE_ACP_KEY=k", authMethod: "api-key" });
  assert.equal(unlocked.ok, true, unlocked.error ?? "");
});

test("请求批准: the agent's permission request waits in Xgent's approval queue; its env and usage come through", async () => {
  const agent = makeAgent(["FAKE_ACP_ECHO=hello-env"]);
  const task = newTask(agent.id, "approve", "需要审批 删除 build");
  const approval = await waitPending(task.id);
  assert.equal(approval.command, "rm -rf build", "a command given as an array is shown joined");
  assert.equal(approval.riskLevel, "high");
  assert.match(approval.reason, /测试 ACP \d+ 请求执行命令/);
  taskManager.approveAction(task.id, approval.id, "approve_once", undefined, "test");
  await waitDone(task.id);
  assert.match(messages(task.id), /审批=yes/);
  assert.match(messages(task.id), /环境=hello-env/);
  assert.doesNotMatch(messages(task.id), /想一想/, "thinking is not shown as a reply");
  assert.match(terminal(task.id), /\$ rm -rf build\nran ok/);
  assert.match(taskManager.getTask(task.id)?.sessionKey ?? "", /^acp-session-\d+$/);
  assert.equal(listTaskRuns(task.id).at(-1)?.usage?.inputTokens, 50);
});

test("完全访问 allows the agent's permission requests without asking (not in plan mode); 帮我批准 still asks for a high-risk one", async () => {
  const agent = makeAgent([]);
  const full = newTask(agent.id, "full", "需要审批 删除 build", { permissionMode: "full" });
  await waitDone(full.id);
  assert.match(messages(full.id), /审批=yes/);
  assert.equal(taskManager.listApprovals(full.id).length, 0);

  // 计划模式下哪怕是完全访问也要问人（和 Grok 一样）
  const planned = newTask(agent.id, "full-plan", "需要审批 删除 build", { permissionMode: "full", planMode: true });
  const asked = await waitPending(planned.id);
  taskManager.approveAction(planned.id, asked.id, "deny", undefined, "test");
  await waitDone(planned.id);
  assert.match(messages(planned.id), /审批=no/);

  const auto = newTask(agent.id, "auto", "需要审批 删除 build", { permissionMode: "auto" });
  const approval = await waitPending(auto.id);
  taskManager.approveAction(auto.id, approval.id, "deny", undefined, "test");
  await waitDone(auto.id);
  assert.match(messages(auto.id), /审批=no/);
});

test("an approval says what step the agent was on when it doesn't give the command (like Doubao CLI); a request that only refers to an earlier tool call uses that call's command", async () => {
  const agent = makeAgent([]);
  const vague = newTask(agent.id, "vague", "看不见命令");
  const asked = await waitPending(vague.id);
  assert.equal(asked.command, "Bash");
  assert.match(asked.reason, /请求执行命令（没给出具体命令，这一步在做：新建文件并写入内容）/);
  taskManager.approveAction(vague.id, asked.id, "deny", undefined, "test");
  await waitDone(vague.id);
  assert.match(messages(vague.id), /审批=no/);

  const partial = newTask(agent.id, "partial", "先报后问");
  const approval = await waitPending(partial.id);
  assert.equal(approval.command, "make build");
  assert.doesNotMatch(approval.reason, /没给出具体/);
  taskManager.approveAction(partial.id, approval.id, "approve_once", undefined, "test");
  await waitDone(partial.id);
  assert.match(messages(partial.id), /审批=yes/);
});

test("an approval that doesn't say what it will run can only be allowed once: no always-allow rule, an old rule for its title doesn't match, 帮我批准 asks", async () => {
  const agent = makeAgent([]);
  const task = newTask(agent.id, "once-only", "看不见命令");
  const first = await waitPending(task.id);
  assert.equal(first.onceOnly, true);
  // 界面上没有「总是允许」；旧页面或接口送来的只当允许一次，不建规则
  const resolved = taskManager.approveAction(task.id, first.id, "approve_always", undefined, "test");
  assert.equal(resolved.status, "approved");
  assert.match(resolved.note ?? "", /只允许了这一次/);
  await waitDone(task.id);
  assert.match(messages(task.id), /审批=yes/);
  assert.equal(taskManager.listAlwaysAllowRules().filter((rule) => rule.agentId === agent.id).length, 0);

  // 修好之前对「Bash」点过总是允许留下的规则，也不拿来放行它
  ensureAlwaysAllowRule({ workspaceId: task.workspaceId, agentId: agent.id, command: "Bash" });
  taskManager.sendMessage(task.id, "再来：看不见命令", [], "test");
  const second = await waitFor(() => taskManager.listApprovals(task.id).find((a) => a.status === "pending") ?? null, {
    timeoutMs: 20_000,
    description: "a second pending approval",
  });
  assert.equal(second.onceOnly, true);
  taskManager.approveAction(task.id, second.id, "deny", undefined, "test");
  await waitDone(task.id, "review", 2);
  assert.match(messages(task.id), /审批=no/);

  // 帮我批准：看不出风险高低，也问你
  const auto = newTask(agent.id, "once-only-auto", "看不见命令", { permissionMode: "auto" });
  const asked = await waitPending(auto.id);
  assert.equal(asked.onceOnly, true);
  assert.match(logs(auto.id), /帮我批准：它没说具体要做什么，看不出风险，这次问你/);
  taskManager.approveAction(auto.id, asked.id, "approve_once", undefined, "test");
  await waitDone(auto.id);
  assert.match(messages(auto.id), /审批=yes/);

  // 说清楚了要做什么的照常可以总是允许
  const clear = newTask(agent.id, "clear", "先报后问");
  const known = await waitPending(clear.id);
  assert.equal(known.onceOnly, undefined);
  assert.equal(taskManager.approveAction(clear.id, known.id, "approve_always", undefined, "test").status, "always_allowed");
  await waitDone(clear.id);
});

test("plan mode switches to the agent's own plan mode; turning it off switches back", async () => {
  const agent = makeAgent(['FAKE_ACP_CAPS={"loadSession":true}', "FAKE_ACP_MODES=plan"]);
  const before = calls().length;
  const task = newTask(agent.id, "plan", "先出个计划", { planMode: true });
  await waitDone(task.id);
  assert.deepEqual(rpcCalls("session/set_mode", before).map((c) => c.params.modeId), ["plan"]);
  assert.match(messages(task.id), /模式=plan/);
  assert.match(logs(task.id), /已切到它自己的「Plan Mode」模式/);

  // 接着之前的会话：它重播时说自己还在 plan 模式；计划模式关掉后要切回 default
  process.env.FAKE_ACP_RESUMED_MODE = "plan";
  try {
    taskManager.setTaskPlanMode(task.id, false, "test");
    const mark = calls().length;
    taskManager.sendMessage(task.id, "开始改吧", [], "test");
    await waitDone(task.id, "review", 2);
    assert.deepEqual(rpcCalls("session/set_mode", mark).map((c) => c.params.modeId), ["default"]);
    assert.match(messages(task.id), /模式=default/);
  } finally {
    delete process.env.FAKE_ACP_RESUMED_MODE;
  }

  // 已经不在计划模式了：不用再切
  const third = calls().length;
  taskManager.sendMessage(task.id, "再改一处", [], "test");
  await waitDone(task.id, "review", 3);
  assert.equal(rpcCalls("session/set_mode", third).length, 0);
});

test("an agent whose plan can only be approved in its own UI (Doubao CLI) is never switched into its plan mode: Xgent's plan mode works by the prompt, a session left in it is switched out", async () => {
  const agent = makeAgent(['FAKE_ACP_CAPS={"loadSession":true}', "FAKE_ACP_MODES=plan", "FAKE_ACP_AGENT_NAME=doubao"]);
  const probe = await probeAcpAgent(agent.acp!);
  assert.equal(probe.hasPlanMode, true);
  assert.equal(probe.planApprovalOwnUiOnly, true);

  const before = calls().length;
  const task = newTask(agent.id, "plan-own-ui", "先出个计划", { planMode: true });
  await waitDone(task.id);
  assert.equal(rpcCalls("session/set_mode", before).length, 0);
  assert.match(messages(task.id), /模式=default/);
  assert.match(logs(task.id), /它的计划只能在它自己的界面里批准/);
  assert.match(promptText(before), /【计划模式】/, "the plan-mode instructions are in the prompt");

  // 改之前切进去过、还停在它的计划模式里的会话：切出来，不然它的计划在 Xgent 里批不了
  process.env.FAKE_ACP_RESUMED_MODE = "plan";
  try {
    const mark = calls().length;
    taskManager.sendMessage(task.id, "计划再细一点", [], "test");
    await waitDone(task.id, "review", 2);
    assert.deepEqual(rpcCalls("session/set_mode", mark).map((c) => c.params.modeId), ["default"]);
    assert.match(logs(task.id), /它还在自己的计划模式里：切回「/);
  } finally {
    delete process.env.FAKE_ACP_RESUMED_MODE;
  }

  // 批准：照常发「计划已批准」，不用再切模式
  const approve = calls().length;
  taskManager.approvePlan(task.id, "test");
  await waitDone(task.id, "review", 3);
  assert.equal(rpcCalls("session/set_mode", approve).length, 0);
  assert.match(promptText(approve), /计划已批准/);
  assert.doesNotMatch(promptText(approve), /【计划模式】/);
});

test("a follow-up continues the same session when the agent can load it, without re-showing the replayed history", async () => {
  const agent = makeAgent(['FAKE_ACP_CAPS={"loadSession":true}', "FAKE_ACP_MODELS=config"]);
  const task = newTask(agent.id, "resume-load", "第一句");
  await waitDone(task.id);
  const sessionKey = taskManager.getTask(task.id)?.sessionKey;
  const mark = calls().length;
  taskManager.sendMessage(task.id, "第二句", [], "test");
  await waitDone(task.id, "review", 2);
  assert.equal(rpcCalls("session/load", mark).at(-1)?.params.sessionId, sessionKey);
  assert.equal(rpcCalls("session/new", mark).length, 0);
  assert.doesNotMatch(messages(task.id), /旧的历史/);
  assert.doesNotMatch(messages(task.id), /带了之前的对话/);
  assert.equal(taskManager.getTask(task.id)?.sessionKey, sessionKey);
});

test("an agent that can't continue sessions gets a new one with the earlier conversation in the prompt", async () => {
  for (const [title, lines] of [
    ["no-resume", []],
    ["load-fails", ['FAKE_ACP_CAPS={"loadSession":true}', "FAKE_ACP_LOAD_FAILS=1"]],
  ] as const) {
    const agent = makeAgent([...lines]);
    const task = newTask(agent.id, title, "第一句：记住暗号 4711");
    await waitDone(task.id);
    const mark = calls().length;
    taskManager.sendMessage(task.id, "第二句：暗号是多少", [], "test");
    await waitDone(task.id, "review", 2);
    assert.equal(rpcCalls("session/new", mark).length, 1, title);
    const prompt = rpcCalls("session/prompt", mark)[0]!.params.prompt[0].text as string;
    assert.match(prompt, /之前的对话/, title);
    assert.match(prompt, /用户：第一句：记住暗号 4711/, title);
    assert.match(prompt, /你（Agent）：收到/, title);
    assert.match(messages(task.id), /带了之前的对话/, title);
    assert.match(logs(task.id), title === "no-resume" ? /它不支持接着之前的对话/ : /接不上之前的对话（Session not found）/, title);
  }
});

test("models: a config option picks the model (also after a resume that doesn't re-report options); an unknown model fails with the list", async () => {
  const agent = makeAgent(['FAKE_ACP_CAPS={"loadSession":true}', "FAKE_ACP_MODELS=config"]);
  const task = newTask(agent.id, "model", "第一句", { model: "smart-2" });
  await waitDone(task.id);
  assert.match(messages(task.id), /模型=smart-2/);
  assert.equal(listTaskRuns(task.id).at(-1)?.model, "smart-2");
  const set = rpcCalls("session/set_config_option").at(-1)!;
  assert.deepEqual([set.params.configId, set.params.value], ["model-picker", "smart-2"]);

  // 第二轮 session/load 不再报选项：用新建会话时记下的 configId；
  // 换回它新建会话时的默认模型 fast-1 也要真的设一次（接着的会话里当前是 smart-2，记下的「当前」不能当真）
  taskManager.setTaskModel(task.id, "fast-1", "test");
  const mark = calls().length;
  taskManager.sendMessage(task.id, "第二句", [], "test");
  await waitDone(task.id, "review", 2);
  assert.equal(rpcCalls("session/load", mark).length, 1);
  const second = rpcCalls("session/set_config_option", mark).at(-1)!;
  assert.deepEqual([second.params.configId, second.params.value], ["model-picker", "fast-1"]);
  assert.equal(listTaskRuns(task.id).at(-1)?.model, "fast-1");

  const bad = newTask(agent.id, "bad-model", "说句话", { model: "nope-9" });
  await waitDone(bad.id, "failed");
  assert.match(messages(bad.id), /没有模型 nope-9，能用的有：fast-1、smart-2/);

  const legacy = makeAgent(["FAKE_ACP_MODELS=legacy"]);
  const old = newTask(legacy.id, "legacy-model", "说句话", { model: "smart-2" });
  await waitDone(old.id);
  assert.equal(rpcCalls("session/set_model").at(-1)?.params.modelId, "smart-2");
  assert.match(messages(old.id), /模型=smart-2/);

  const none = makeAgent([]);
  const plain = newTask(none.id, "no-model-control", "说句话", { model: "smart-2" });
  await waitDone(plain.id);
  assert.match(logs(plain.id), /它没有提供选模型的办法/);
});

test("a login requirement fails the task with the agent's login methods; a configured login method is used first", async () => {
  const locked = makeAgent(["FAKE_ACP_AUTH=required"]);
  const task = newTask(locked.id, "auth", "说句话");
  await waitDone(task.id, "failed");
  assert.match(messages(task.id), /需要先登录/);
  assert.match(messages(task.id), /「Log in with browser」（ID：browser/);

  const withKey = makeAgent(["FAKE_ACP_AUTH=required", "FAKE_ACP_KEY=k"], { authMethod: "api-key" });
  const ok = newTask(withKey.id, "auth-ok", "说句话");
  await waitDone(ok.id);
  assert.equal(rpcCalls("authenticate").at(-1)?.params.methodId, "api-key");
});

test("images go to the agent only if it accepts them; HTTP MCP only if it supports it; a tool call that arrives finished is shown", async () => {
  const png = path.join(env.root, "dot.png");
  fs.writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
  const mcpServers = [
    { name: "agenthub-local", transport: "stdio" as const, command: "node", args: ["x.js"], env: { K: "v" } },
    { name: "agenthub-remote", transport: "http" as const, url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer t" } },
  ];

  async function runDirect(agentId: string, text: string, images: string[]) {
    const out: { messages: string[]; logs: string[]; terminal: string; status: string } = { messages: [], logs: [], terminal: "", status: "" };
    const workspace = path.join(env.root, "ws-direct");
    fs.mkdirSync(workspace, { recursive: true });
    const ctx = {
      taskId: `direct-${Math.random()}`,
      runtimeKey: "",
      workspacePath: workspace,
      workspaceAccessPaths: [workspace],
      permissionMode: "full",
      planMode: false,
      model: null,
      sessionKey: null,
      workspacePrompt: null,
      workspaceKnowledge: [],
      mcpServers,
      agentMessage: (m: string) => out.messages.push(m),
      log: (m: string) => out.logs.push(m),
      terminal: (chunk: string) => (out.terminal += chunk),
      fileChange: () => {},
      setSessionKey: () => {},
      setStatus: (s: string) => (out.status = s),
      requestApproval: async () => ({ decision: "approve_once" }),
    };
    await getAdapter(agentId)!.run(ctx as never, { text, images });
    return out;
  }

  const rich = makeAgent(['FAKE_ACP_CAPS={"promptCapabilities":{"image":true},"mcpCapabilities":{"http":true}}']);
  let mark = calls().length;
  const a = await runDirect(rich.id, "看图 改文件", [png]);
  assert.equal(a.status, "review", a.messages.join("\n"));
  assert.match(a.messages.join("\n"), /图片=1/);
  assert.deepEqual(
    rpcCalls("session/new", mark)[0].params.mcpServers,
    [
      { name: "agenthub-local", command: "node", args: ["x.js"], env: [{ name: "K", value: "v" }] },
      { type: "http", name: "agenthub-remote", url: "http://127.0.0.1:9/mcp", headers: [{ name: "Authorization", value: "Bearer t" }] },
    ]
  );
  assert.match(a.terminal, /\[测试 ACP \d+:tool\] Edit notes\.txt\n（改动 notes\.txt）/);

  const plain = makeAgent([]);
  mark = calls().length;
  const b = await runDirect(plain.id, "看图", [png]);
  assert.match(b.messages.join("\n"), /图片=0/);
  assert.match(b.logs.join("\n"), /它不直接收图片/);
  assert.match(b.logs.join("\n"), /它不支持 HTTP 类型的 MCP，这些这一轮没挂上：agenthub-remote/);
  assert.deepEqual(rpcCalls("session/new", mark)[0].params.mcpServers.map((s: { name: string }) => s.name), ["agenthub-local"]);
});

test("stopping sends session/cancel and the task ends as stopped", async () => {
  const agent = makeAgent([]);
  const task = newTask(agent.id, "stop", "慢一点");
  await waitFor(() => (rpcCalls("session/prompt").some((c) => JSON.stringify(c.params).includes("慢一点")) ? true : null), { timeoutMs: 20_000, description: "prompt sent" });
  await taskManager.stopTask(task.id, "test");
  await waitFor(() => (rpcCalls("session/cancel").length ? true : null), { timeoutMs: 10_000, description: "session/cancel sent" });
  await waitDone(task.id, "stopped");
});

test("running past the time limit ends as failed with the reason, not stuck on running", async () => {
  const agent = makeAgent([]);
  updateCustomAgent(agent.id, { CUSTOM_ACP_TIMEOUT: "3" });
  const task = newTask(agent.id, "time-limit", "慢一点 跑很久");
  await waitDone(task.id, "failed");
  assert.match(listTaskRuns(task.id).at(-1)!.error!, /跑满了单次时限（3 秒）/);
});

test("one-off questions (chat) run in plan mode and come back as text", async () => {
  const agent = makeAgent(["FAKE_ACP_MODES=plan"]);
  const answer = await getAdapter(agent.id)!.ask!("你好", { model: null });
  assert.match(answer ?? "", /收到 模型=fast-1 模式=plan/);
});

test("diagnostics: handshake, login and capability checks, plus the models it reports", async () => {
  const agent = makeAgent(['FAKE_ACP_CAPS={"loadSession":true}', "FAKE_ACP_MODELS=config", "FAKE_ACP_MODES=plan"]);
  const report = await diagnoseAgent(agent.id, { refresh: true });
  const check = (label: string) => report.checks.find((c) => c.label === label);
  assert.equal(check("启动命令")?.status, "ok");
  assert.equal(check("ACP 握手")?.status, "ok");
  assert.match(check("ACP 握手")?.detail ?? "", /Fake ACP 0\.0\.1，协议版本 1/);
  assert.equal(check("登录")?.status, "ok");
  assert.match(check("能力")?.detail ?? "", /能接着之前的对话；不收图片/);
  assert.equal(report.models?.count, 2);
  assert.equal(report.status, "ok");

  const locked = makeAgent(["FAKE_ACP_AUTH=required"]);
  const lockedReport = await diagnoseAgent(locked.id);
  assert.equal(lockedReport.checks.find((c) => c.label === "登录")?.status, "error");
  assert.equal(lockedReport.status, "error");
});

test("history for a new session keeps the latest turns and says when older ones were left out", () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", content: `第 ${i} 句` }));
  const text = formatAcpHistory(many);
  assert.match(text, /更早的已省略/);
  assert.match(text, /第 29 句/);
  assert.doesNotMatch(text, /第 9 句/);
  assert.equal(formatAcpHistory([]), "");
});

test("permission text understands the different ways agents describe a command or a file", () => {
  const ws = path.resolve(path.sep, "work", "site");
  assert.equal(describeAcpPermission({ kind: "execute", title: "Run", rawInput: { command: ["git", "status"] } }, ws).command, "git status");
  assert.equal(describeAcpPermission({ kind: "execute", title: "Run", rawInput: { command: "npm test" } }, ws).command, "npm test");
  assert.equal(
    describeAcpPermission({ kind: "edit", title: "Edit", locations: [{ path: path.join(ws, "src", "a.ts") }] }, ws).command,
    `修改文件 ${path.join("src", "a.ts")}`
  );
  // 只给了标题：命令照样显示标题，原因里说明没给具体命令，有正在做的步骤就带上
  const vague = describeAcpPermission({ kind: "execute", title: "Bash", locations: [] }, ws, "豆包", "新建文件并写入内容");
  assert.equal(vague.command, "Bash");
  assert.equal(vague.reason, "豆包 请求执行命令（没给出具体命令，这一步在做：新建文件并写入内容）");
  assert.equal(vague.vague, true);
  assert.equal(describeAcpPermission({ kind: "execute", title: "Bash" }, ws, "豆包").reason, "豆包 请求执行命令（没给出具体命令）");
  const vagueEdit = describeAcpPermission({ kind: "edit", title: "Edit file", locations: [{ path: "" }] }, ws, "豆包", "改配置");
  assert.equal(vagueEdit.reason, "豆包 请求修改文件（没给出具体文件，这一步在做：改配置）");
  assert.equal(vagueEdit.vague, true);
  // 给了命令的照旧，不加说明
  const given = describeAcpPermission({ kind: "execute", title: "Run", rawInput: { command: "npm test" } }, ws, "豆包", "跑测试");
  assert.equal(given.reason, "豆包 请求执行命令");
  assert.equal(given.vague, false);
});

test("on Windows a .ps1 launcher that cannot be run directly goes through its .cmd twin instead of PowerShell", { skip: process.platform !== "win32" }, () => {
  const dir = path.join(env.root, "bin");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plainps.ps1"), "Write-Output hi\r\n");
  fs.writeFileSync(path.join(dir, "plainps.cmd"), "@echo hi\r\n");
  fs.writeFileSync(path.join(dir, "npmlike.ps1"), `$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\r\n& "node$exe" "$basedir/node_modules/x/cli.js" $args\r\n`);
  fs.mkdirSync(path.join(dir, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules", "x", "cli.js"), "");
  assert.equal(acpPrefersCmdShim(path.join(dir, "plainps")), true);
  assert.equal(acpPrefersCmdShim(path.join(dir, "npmlike")), false);
  assert.equal(acpPrefersCmdShim(shim), false, "a .cmd is already fine");
});
