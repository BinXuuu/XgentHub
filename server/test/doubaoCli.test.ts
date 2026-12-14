import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("doubao-cli");
const fixture = path.resolve(import.meta.dirname, "fixtures/fake-doubao.cjs");
const shim = path.join(env.root, process.platform === "win32" ? "doubao.cmd" : "doubao.sh");
fs.writeFileSync(shim, process.platform === "win32" ? `@"${process.execPath}" "${fixture}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
process.env.DOUBAO_CLI_BIN = shim;
process.env.FAKE_AGY_LOG = path.join(env.root, "calls.jsonl");
const { db } = await import("../src/db/index.ts");
const { DoubaoCliAdapter } = await import("../src/adapters/doubaoCli.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { listTaskRuns } = await import("../src/services/coreModelService.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const { startBrowserLogin, getBrowserLogin } = await import("../src/services/browserLogin.ts");

after(async () => { await waitForSnapshotsIdle(); await new Promise(r => setTimeout(r, 300)); db.close(); env.cleanup(); });

test("Doubao usage reports verified login without inventing a balance or remaining percentage", async () => {
  const summary = await new DoubaoCliAdapter().getUsageSummary({ refresh: true });
  assert.match(summary!, /账号：已登录/);
  assert.match(summary!, /未提供自动额度查询/);
  assert.doesNotMatch(summary!, /剩余\s*\d+(?:\.\d+)?%|余额：\d/);
});

test("Doubao CLI has its own model list and ACP arguments; approval and resume work through Xgent", async () => {
  const adapter = new DoubaoCliAdapter();
  assert.deepEqual(await adapter.listModels(), [{ id: "doubao-test", label: "Doubao test" }]);
  assert.equal(adapter.account().loggedIn, true);
  const workspace = createWorkspace({ name: "doubao", path: env.root, allowedAgentKinds: [] });
  const task = await taskManager.createTask({ agentId: "doubao-cli", workspaceId: workspace.id, title: "test", prompt: "需要审批，npm test", permissionMode: "supervised", actor: "test" });
  const approval = await waitFor(() => taskManager.listApprovals(task.id).find(a => a.status === "pending"), { timeoutMs: 15000 });
  assert.match(approval.reason, /豆包 CLI/);
  taskManager.approveAction(task.id, approval.id, "approve_once", undefined, "test");
  await waitFor(() => taskManager.getTask(task.id)?.status === "review" && listTaskRuns(task.id).at(-1)?.finishedAt ? true : null, { timeoutMs: 15000 });
  assert.equal(taskManager.getTask(task.id)?.sessionKey, "fake-session");
  await taskManager.sendMessage(task.id, "继续", [], "test");
  await waitFor(() => taskManager.getTask(task.id)?.status === "review" && listTaskRuns(task.id).at(-1)?.finishedAt ? true : null, { timeoutMs: 15000 });
  const messages = taskManager.listMessages(task.id).filter(m => m.role === "agent").map(m => m.content).join("\n");
  assert.match(messages, /完成/);
  assert.doesNotMatch(messages, /旧的历史/);
});

test("Doubao QR login is shown inside Xgent and cleared when login ends", async () => {
  const session = startBrowserLogin({ agentId: "doubao-cli", label: "豆包 CLI", exe: shim, args: ["login", "--qr=png"], openBrowser: false });
  await waitFor(() => getBrowserLogin(session.id)?.qrImage, { timeoutMs: 5000 });
  assert.match(session.qrImage!, /^data:image\/png;base64,/);
  assert.equal(session.openedBrowser, false);
  await waitFor(() => session.status === "succeeded" ? true : null, { timeoutMs: 5000 });
  assert.equal(session.qrImage, null);
});
