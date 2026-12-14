import test from "node:test";
import assert from "node:assert/strict";
import { isQuotaAccountEligible } from "../../web/src/utils/quotaAccounts.ts";

test("home quota excludes installed but unsigned-in CLIs, local services and role aliases", () => {
  const base = { supportsUsage: true, configured: true, role: null };
  const check = (value: object) => isQuotaAccountEligible({ ...base, ...value } as any);
  assert.equal(check({ kind: "codebuddy", account: { loggedIn: false } }), false);
  assert.equal(check({ kind: "deepseek-harness", account: { loggedIn: true } }), true);
  assert.equal(check({ kind: "doubao-cli", account: { loggedIn: true } }), true);
  assert.equal(check({ kind: "ollama", account: null }), false);
  assert.equal(check({ kind: "hermes", account: null }), false);
  assert.equal(check({ kind: "custom-cli", account: null }), false);
  assert.equal(check({ kind: "custom-api", account: null }), true);
  assert.equal(check({ kind: "tokenezgo", account: null, configured: false }), false);
  assert.equal(check({ kind: "codex", account: { loggedIn: true }, role: {} }), false);
  assert.equal(check({ kind: "codex", account: { loggedIn: true }, showQuotaOnDashboard: false }), false);
  assert.equal(check({ kind: "codex", account: { loggedIn: true }, showQuotaOnDashboard: true }), true);
  assert.equal(check({ kind: "codex", account: { loggedIn: false }, showQuotaOnDashboard: true }), false);
});
