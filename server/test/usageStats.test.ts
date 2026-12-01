import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("usage-stats");
const { db } = await import("../src/db/index.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { getUsageStats, setModelPrice, getModelPrices, UNKNOWN_MODEL } = await import("../src/services/usageStatsService.ts");
const Fastify = (await import("fastify")).default;
const cookie = (await import("@fastify/cookie")).default;
const { registerAuthRoutes } = await import("../src/routes/auth.ts");
const { registerUsageRoutes } = await import("../src/routes/usage.ts");

const app = Fastify();
await app.register(cookie);
registerAuthRoutes(app);
registerUsageRoutes(app);
await app.ready();

after(async () => {
  await app.close();
  db.close();
  env.cleanup();
});

const dir = path.join(env.root, "ws");
fs.mkdirSync(dir, { recursive: true });
const workspace = createWorkspace({ name: "ws", path: dir, allowedAgentKinds: [] });
const taskA = taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, title: "写首页", prompt: "", actor: "test" });
const taskB = taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, title: "修 bug", prompt: "", actor: "test" });

// 固定「现在」：2026-03-10 中午（本地时间）
const now = new Date(2026, 2, 10, 12, 0, 0);
const at = (daysAgo: number, hour = 10) => new Date(2026, 2, 10 - daysAgo, hour, 0, 0).toISOString();
let seq = 0;
function run(taskId: string, agentId: string, model: string | null, startedAt: string, usage: [number, number, number] | null) {
  seq += 1;
  db.prepare(
    `INSERT INTO task_runs (id, task_id, agent_id, agent_kind, model, status, started_at, input_tokens, cached_tokens, output_tokens)
     VALUES (?, ?, ?, 'codex', ?, 'done', ?, ?, ?, ?)`
  ).run(`run-${seq}`, taskId, agentId, model, startedAt, usage?.[0] ?? null, usage?.[1] ?? null, usage?.[2] ?? null);
}

run(taskA.id, "codex", "gpt-x", at(0), [1000, 4000, 500]);
run(taskA.id, "codex", "gpt-x", at(1), [2000, 0, 1000]);
run(taskB.id, "claude-code", "sonnet-y", at(2), [300, 700, 100]);
run(taskB.id, "claude-code", null, at(3), [10, 0, 5]); // 没报模型（任务也没设）
run(taskB.id, "antigravity", "gemini-z", at(1), null); // 这个 Agent 不报用量
run(taskA.id, "codex", "gpt-x", at(20), [99999, 0, 0]); // 30 天内、7 天外

test("totals, per day, per agent, per model and top tasks for the last 7 days", () => {
  const stats = getUsageStats(7, now);
  assert.equal(stats.days, 7);
  assert.deepEqual(
    [stats.totals.inputTokens, stats.totals.cachedTokens, stats.totals.outputTokens, stats.totals.totalTokens, stats.totals.runs],
    [3310, 4700, 1605, 9615, 4]
  );
  assert.equal(stats.totals.runsWithoutUsage, 1);
  assert.equal(stats.byDay.length, 7);
  assert.equal(stats.byDay.at(-1)!.date, "2026-03-10");
  assert.equal(stats.byDay.at(-1)!.totalTokens, 5500);
  assert.equal(stats.byDay.at(-2)!.totalTokens, 3000);
  assert.equal(stats.byDay[0]!.totalTokens, 0, "days without usage are listed as zero");

  assert.deepEqual(stats.byAgent.map((a) => [a.agentId, a.totalTokens, a.runsWithoutUsage]), [
    ["codex", 8500, 0],
    ["claude-code", 1115, 0],
    ["antigravity", 0, 1],
  ]);
  assert.deepEqual(stats.byModel.map((m) => [m.model, m.totalTokens]), [
    ["gpt-x", 8500],
    ["sonnet-y", 1100],
    [UNKNOWN_MODEL, 15],
  ]);
  assert.deepEqual(stats.topTasks.map((t) => [t.title, t.totalTokens]), [
    ["写首页", 8500],
    ["修 bug", 1115],
  ]);
  assert.equal(stats.totals.cost, null, "no prices yet");
  assert.equal(stats.totals.unpricedTokens, 9615);

  const month = getUsageStats(30, now);
  assert.equal(month.totals.totalTokens, 9615 + 99999);
  assert.equal(month.byDay.length, 30);
});

test("costs come only from the prices you enter (yuan per million tokens)", () => {
  setModelPrice("gpt-x", { input: 10, cached: 1, output: 40 });
  const stats = getUsageStats(7, now);
  // gpt-x：输入 3000、缓存 4000、输出 1500 → (3000*10 + 4000*1 + 1500*40) / 1e6 = 0.094
  const gpt = stats.byModel.find((m) => m.model === "gpt-x")!;
  assert.equal(gpt.priced, true);
  assert.ok(Math.abs(gpt.cost! - 0.094) < 1e-9, String(gpt.cost));
  assert.equal(stats.byModel.find((m) => m.model === "sonnet-y")!.cost, null);
  assert.ok(Math.abs(stats.totals.cost! - 0.094) < 1e-9);
  assert.equal(stats.totals.unpricedTokens, 1115);
  assert.ok(Math.abs(stats.byDay.at(-1)!.cost! - (1000 * 10 + 4000 + 500 * 40) / 1e6) < 1e-9);

  assert.throws(() => setModelPrice("gpt-x", { input: -1, cached: 0, output: 0 }), /0 或正数/);
  assert.throws(() => setModelPrice("  ", { input: 1, cached: 0, output: 0 }), /模型名不能为空/);
  setModelPrice("gpt-x", null);
  assert.deepEqual(getModelPrices(), {});
});

test("deleting a task keeps its usage in the statistics", () => {
  const before = getUsageStats(30, now);
  taskManager.deleteTask(taskB.id, "test");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task_runs WHERE task_id = ?").get(taskB.id)!.n, 0, "the runs themselves are gone with the task");
  const after = getUsageStats(30, now);
  assert.deepEqual(after.totals, before.totals);
  assert.deepEqual(after.byAgent, before.byAgent);
  assert.deepEqual(after.byModel, before.byModel);
  const deleted = after.topTasks.find((t) => t.taskId === taskB.id)!;
  assert.equal(deleted.title, "修 bug");
  assert.equal(deleted.deleted, true);
  assert.equal(after.topTasks.find((t) => t.taskId === taskA.id)!.deleted, false);
});

test("the usage routes need a login and save prices", async () => {
  assert.equal((await app.inject({ method: "GET", url: "/api/usage/stats" })).statusCode, 401);
  const login = await app.inject({ method: "POST", url: "/api/login", payload: { token: "test-token" } });
  const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };
  const stats = await app.inject({ method: "GET", url: "/api/usage/stats?days=90", headers });
  assert.equal(stats.statusCode, 200);
  assert.equal(stats.json().days, 90);
  assert.equal((await app.inject({ method: "GET", url: "/api/usage/stats?days=12", headers })).json().days, 30, "unknown spans fall back to 30 days");

  const saved = await app.inject({ method: "PUT", url: "/api/usage/prices", headers, payload: { model: "sonnet-y", price: { input: 21, cached: 2.1, output: 105 } } });
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.json(), { "sonnet-y": { input: 21, cached: 2.1, output: 105 } });
  const bad = await app.inject({ method: "PUT", url: "/api/usage/prices", headers, payload: { model: "x", price: { input: "a" } } });
  assert.equal(bad.statusCode, 400);
});
