import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodexQuotaCache, type CodexRateLimitSnapshot } from "../src/adapters/codexQuota.ts";

const snapshot = (remaining: number): CodexRateLimitSnapshot => ({ timestamp: new Date().toISOString(), rateLimits: {
  primary: { used_percent: 100 - remaining, resets_at: Math.floor(Date.now() / 1000) + 3600 },
} });

test("quota opens from local data, merges concurrent refreshes and persists live results per account", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xgent-quota-"));
  try {
    const homes = [path.join(root, "a"), path.join(root, "b")];
    for (const home of homes) { fs.mkdirSync(home); fs.writeFileSync(path.join(home, "auth.json"), "{}"); }
    let calls = 0;
    let finish!: (value: CodexRateLimitSnapshot) => void;
    const cache = new CodexQuotaCache(async () => { calls++; return new Promise((resolve) => { finish = resolve; }); });
    const first = await cache.get(homes[0]!, () => snapshot(44));
    assert.equal(first.snapshot?.rateLimits.primary?.used_percent, 56);
    assert.equal(first.refreshing, true);
    const refreshA = cache.get(homes[0]!, () => null, true);
    const refreshB = cache.get(homes[0]!, () => null, true);
    assert.equal(calls, 1);
    finish(snapshot(100));
    assert.equal((await refreshA).snapshot?.rateLimits.primary?.used_percent, 0);
    await refreshB;
    assert.equal(JSON.parse(fs.readFileSync(path.join(homes[0]!, "xgent-quota.json"), "utf8")).rateLimits.primary.used_percent, 0);
    const other = await cache.get(homes[1]!, () => snapshot(70));
    assert.equal(other.snapshot?.rateLimits.primary?.used_percent, 30);
    assert.equal(calls, 2);
    finish(snapshot(80));
    await cache.get(homes[1]!, () => null, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("failed queries retain the old snapshot, mark it stale and do not retry on every read", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xgent-quota-"));
  try {
    fs.writeFileSync(path.join(root, "auth.json"), "{}");
    let calls = 0;
    const cache = new CodexQuotaCache(async () => { calls++; throw new Error("offline"); });
    const old = snapshot(44);
    old.rateLimits.primary!.resets_at = 1;
    const result = await cache.get(root, () => old, true);
    assert.equal(result.stale, true);
    assert.equal(result.snapshot, old);
    await cache.get(root, () => null);
    assert.equal(calls, 1);
    await cache.get(root, () => null, true);
    assert.equal(calls, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
