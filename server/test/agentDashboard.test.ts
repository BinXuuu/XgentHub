import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("agent-dashboard");
const { dashboardQuotaVisible, setDashboardQuotaVisible } = await import("../src/services/agentDashboardService.ts");
const { getAdapter, toDescriptor } = await import("../src/adapters/registry.ts");
const { db } = await import("../src/db/index.ts");
after(() => { db.close(); env.cleanup(); });

test("dashboard quota visibility defaults on, persists per account and leaves usage capability intact", () => {
  const adapter = getAdapter("codex")!;
  const before = toDescriptor(adapter);
  assert.equal(before.showQuotaOnDashboard, true);
  setDashboardQuotaVisible("codex", false);
  assert.equal(toDescriptor(adapter).showQuotaOnDashboard, false);
  assert.equal(toDescriptor(adapter).supportsUsage, before.supportsUsage);
  assert.equal(dashboardQuotaVisible("codex:another-account"), true);
  setDashboardQuotaVisible("codex:another-account", false);
  setDashboardQuotaVisible("codex", true);
  assert.equal(dashboardQuotaVisible("codex:another-account"), false);
  const saved = JSON.parse(fs.readFileSync(path.join(env.root, "agent-dashboard-preferences.json"), "utf8"));
  assert.deepEqual(saved, { codex: true, "codex:another-account": false });
  assert.throws(() => setDashboardQuotaVisible("codex", "false" as any), /布尔值/);
  assert.equal(dashboardQuotaVisible("codex"), true);
});
