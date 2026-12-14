import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("grok");
const fixture = path.resolve(import.meta.dirname, "fixtures/fake-grok.cjs");
const shim = path.join(env.root, process.platform === "win32" ? "grok.ps1" : "grok.sh");
fs.writeFileSync(shim, process.platform === "win32" ? `$basedir = Split-Path $MyInvocation.MyCommand.Definition -Parent\r\n& "${process.execPath}" "${fixture}" $args\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
process.env.GROK_BUILD_BIN = shim;
process.env.GROK_BOT_BIN = shim;
process.env.FAKE_GROK_LOG = path.join(env.root, "calls.jsonl");
process.env.FAKE_GROK_BOT_STATE = path.join(env.root, "bot.json");
process.env.FAKE_AGY_LOG = path.join(env.root, "acp.jsonl");
const { db } = await import("../src/db/index.ts");
const { GrokBuildAdapter, formatGrokBuildUsage } = await import("../src/adapters/grokBuild.ts");
const { GrokBotAdapter, botReply, botThreadEntries, readBotSession } = await import("../src/adapters/grokBot.ts");
const { toAcpMcpServers } = await import("../src/adapters/antigravityAcp.ts");
const { refreshGrokLogin } = await import("../src/adapters/grokCli.ts");
const { getAdapter, toDescriptor } = await import("../src/adapters/registry.ts");
const { getAgentConfig } = await import("../src/services/agentConfigService.ts");
const { diagnoseAgent } = await import("../src/services/agentDiagnosticsService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { listTaskRuns } = await import("../src/services/coreModelService.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");

after(async () => { await waitForSnapshotsIdle(); await new Promise(resolve => setTimeout(resolve, 300)); db.close(); env.cleanup(); });
const workspace = createWorkspace({ name: "grok", path: env.root, allowedAgentKinds: [] });
const finished = (id: string) => waitFor(() => taskManager.getTask(id)?.status === "review" && listTaskRuns(id).at(-1)?.finishedAt ? true : null, { timeoutMs: 15000 });
const calls = () => fs.readFileSync(process.env.FAKE_GROK_LOG!, "utf8").trim().split("\n").map(line => JSON.parse(line));

test("Grok providers have truthful local/cloud capabilities, config and verified login diagnostics", async () => {
  for (const kind of ["grok-build", "grok-bot"] as const) {
    await refreshGrokLogin(kind, true);
    const descriptor = toDescriptor(getAdapter(kind)!);
    assert.equal(descriptor.configured, true);
    assert.equal(descriptor.account?.loggedIn, true);
    assert.equal(descriptor.account?.supportsMultiple, false);
    assert.equal(descriptor.runtime.canReadWorkspace, kind === "grok-build");
    assert.ok(getAgentConfig(kind).fields.some(field => field.key === (kind === "grok-build" ? "GROK_BUILD_BIN" : "GROK_BOT_BIN")));
    const diagnosis = await diagnoseAgent(kind);
    assert.ok(diagnosis.setupSteps?.length);
    assert.ok(diagnosis.checks.some(check => check.label === "Grok 账号" && check.status === "ok"));
  }
  assert.deepEqual(await new GrokBuildAdapter().listModels(), [{ id: "grok-test", label: "grok-test" }, { id: "composer-test", label: "composer-test" }]);
  assert.equal(new GrokBuildAdapter().account().email, "build@example.test");
  assert.deepEqual((await new GrokBotAdapter().listSubAgents()).map(bot => bot.id), ["bot-1"]);
  assert.match((await new GrokBuildAdapter().getUsageSummary())!, /剩余 95%/);
  assert.doesNotMatch((await new GrokBotAdapter().getUsageSummary())!, /剩余\s*\d|余额[:：]\s*\d/);
});

test("Grok Build runs official ACP args, routes approvals, and resumes the same session", async () => {
  const task = await taskManager.createTask({ agentId: "grok-build", workspaceId: workspace.id, title: "build", prompt: "需要审批，npm test", permissionMode: "supervised", actor: "test" });
  const approval = await waitFor(() => taskManager.listApprovals(task.id).find(item => item.status === "pending"), { timeoutMs: 15000 });
  assert.match(approval.reason, /Grok Build/);
  taskManager.approveAction(task.id, approval.id, "approve_once", undefined, "test");
  await finished(task.id);
  assert.equal(taskManager.getTask(task.id)?.sessionKey, "fake-session");
  await taskManager.sendMessage(task.id, "继续", [], "test");
  await finished(task.id);
  const args = calls().find(call => call.acpArgs)?.acpArgs;
  assert.deepEqual(args, ["agent", "--no-leader", "stdio"]);
  const rpc = fs.readFileSync(process.env.FAKE_AGY_LOG!, "utf8");
  assert.match(rpc, /session\/load/);
  assert.equal(listTaskRuns(task.id).length, 2);
});

test("Grok Bot waits for an actual reply, filters user/tool entries, and continues the rooted cloud conversation", async () => {
  const task = await taskManager.createTask({ agentId: "grok-bot", workspaceId: workspace.id, title: "bot", prompt: "research", permissionMode: "supervised", actor: "test" });
  await waitFor(() => calls().some(call => call.args?.[0] === "thread") ? true : null, { timeoutMs: 10000 });
  assert.equal(taskManager.getTask(task.id)?.status, "running", "a delivery receipt is not a finished task");
  await finished(task.id);
  const session = readBotSession(taskManager.getTask(task.id)!.sessionKey);
  assert.deepEqual(session, { botId: "bot-1", rootId: "u1" });
  await taskManager.sendMessage(task.id, "follow up", [], "test");
  await finished(task.id);
  const messages = taskManager.listMessages(task.id).filter(message => message.role === "agent").map(message => message.content).join("\n");
  assert.match(messages, /cloud reply 1/);
  assert.match(messages, /cloud reply 2/);
  assert.doesNotMatch(messages, /tool output/);
  const send = calls().filter(call => call.args?.[0] === "send");
  assert.equal(send.length, 2);
  assert.match(send[0].args[2], /\n\n用户任务：\nresearch/);
  assert.equal(send[1].args[send[1].args.indexOf("--reply-to") + 1], "u1");
});

test("an unknown Grok Bot delivery is not retried or reported as successful", async () => {
  const count = calls().filter(call => call.args?.[0] === "send").length;
  const task = await taskManager.createTask({ agentId: "grok-bot", workspaceId: workspace.id, title: "unknown", prompt: "unknown receipt", permissionMode: "supervised", actor: "test" });
  await waitFor(() => taskManager.getTask(task.id)?.status === "failed" ? true : null, { timeoutMs: 10000 });
  assert.equal(calls().filter(call => call.args?.[0] === "send").length, count + 1);
  assert.match(listTaskRuns(task.id).at(-1)!.error!, /未确认消息送达/);
});

test("stopping a cloud wait prevents further polling and does not claim to stop the cloud Bot", async () => {
  const task = await taskManager.createTask({ agentId: "grok-bot", workspaceId: workspace.id, title: "stop", prompt: "slow cloud", permissionMode: "supervised", actor: "test" });
  await waitFor(() => taskManager.getTask(task.id)?.sessionKey ? true : null, { timeoutMs: 10000 });
  await taskManager.stopTask(task.id, "test");
  await waitFor(() => listTaskRuns(task.id).at(-1)?.finishedAt ? true : null, { timeoutMs: 10000 });
  assert.equal(taskManager.getTask(task.id)?.status, "stopped");
  assert.match(taskManager.listMessages(task.id).map(message => message.content).join("\n"), /云端.*可能仍在工作/);
});

test("expired login, mismatched sessions, and arbitrary tool output are not accepted as a Bot reply", async () => {
  assert.throws(() => readBotSession("not-json"), /无效/);
  assert.throws(() => botThreadEntries({ target: { id: "other" }, thread: { entries: [] } }, "bot-1"), /不同/);
  assert.equal(botReply([{ id: "tool", kind: "tool-call", text: "done" }, { id: "user", role: "user", text: "echo" }], new Set()), null);
  assert.equal(botReply([{ id: "old", kind: "send-message", message: { content: "old answer" } }], new Set(["old"])), null);
  process.env.FAKE_GROK_BOT_AUTH = "0";
  await refreshGrokLogin("grok-bot", true);
  assert.equal(new GrokBotAdapter().account().loggedIn, false);
  delete process.env.FAKE_GROK_BOT_AUTH;
  await refreshGrokLogin("grok-bot", true);
});

test("Grok quota preserves real zero, unknown values, and Shanghai reset time; HTTP MCP stays opt-in", () => {
  assert.match(formatGrokBuildUsage({ status: "ok", usedPercent: 100 }), /剩余 0%/);
  assert.doesNotMatch(formatGrokBuildUsage({ status: "ok" }), /剩余 \d/);
  assert.doesNotMatch(formatGrokBuildUsage({ status: "ok", usedPercent: -1 }), /剩余 \d/);
  assert.doesNotMatch(formatGrokBuildUsage({ status: "error", usedPercent: 5 }), /剩余 \d/);
  assert.match(formatGrokBuildUsage({ status: "ok", usedPercent: 5, resetsAt: "2027-01-10T04:01:17Z" }), /2027\/1\/10 12:01/);
  const servers = [{ name: "remote", transport: "http" as const, url: "https://example.test/mcp", headers: { Authorization: "Bearer test" } }];
  assert.deepEqual(toAcpMcpServers(servers), []);
  assert.deepEqual(toAcpMcpServers(servers, true), [{ type: "http", name: "remote", url: "https://example.test/mcp", headers: [{ name: "Authorization", value: "Bearer test" }] }]);
});

test("Grok Bot entitlement failure is shown as a plan restriction instead of zero quota or a login instruction", async () => {
  process.env.FAKE_GROK_BOT_DENIED = "1";
  try {
    await refreshGrokLogin("grok-bot", true);
    const adapter = new GrokBotAdapter();
    assert.match(adapter.account().statusMessage!, /套餐不支持/);
    const text = await adapter.getUsageSummary();
    assert.match(text, /Ultra/);
    assert.doesNotMatch(text, /剩余\s*0|尚未登录/);
  } finally { delete process.env.FAKE_GROK_BOT_DENIED; await refreshGrokLogin("grok-bot", true); }
});
