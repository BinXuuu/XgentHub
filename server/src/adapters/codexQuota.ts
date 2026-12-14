import fs from "node:fs";
import path from "node:path";
import { config } from "../config.ts";
import { codexEnvForHome } from "../services/codexAccountService.ts";
import { writeJsonAtomic } from "../services/jsonStore.ts";
import { StdioRpc } from "./jsonRpcStdio.ts";
import { spawnCli, killProcessTree } from "./winSpawn.ts";

export interface CodexRateLimitSnapshot {
  timestamp: string;
  rateLimits: {
    primary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
    secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
    credits?: { has_credits?: boolean; unlimited?: boolean; balance?: string | null } | null;
    plan_type?: string | null;
  };
}

/** Only account metadata is requested; no thread or model turn is started. */
export async function readCodexQuota(home: string): Promise<CodexRateLimitSnapshot> {
  const child = spawnCli(config.codex.bin, ["app-server"], { preferCmdShim: true, env: codexEnvForHome(home) });
  const rpc = new StdioRpc(child, "Codex 额度查询");
  let exited = false;
  child.stderr?.resume();
  child.on("error", (error) => rpc.fail(error.message));
  child.on("close", () => { exited = true; rpc.fail("Codex 额度查询已结束"); });
  try {
    await rpc.request("initialize", { clientInfo: { name: "xgent_quota", version: "1" } }, 15_000);
    rpc.notify("initialized");
    const result = await rpc.request("account/rateLimits/read", {}, 15_000);
    const limits = result.rateLimitsByLimitId?.codex ?? result.rateLimits;
    if (!limits || (limits.limitId && limits.limitId !== "codex")) throw new Error("没有可用的 Codex 额度");
    const window = (value: any) => value && typeof value.usedPercent === "number" && Number.isFinite(value.usedPercent)
      ? { used_percent: value.usedPercent, window_minutes: value.windowDurationMins, resets_at: value.resetsAt }
      : undefined;
    const primary = window(limits.primary);
    const secondary = window(limits.secondary);
    if (!primary && !secondary) throw new Error("账号未返回额度窗口");
    return {
      timestamp: new Date().toISOString(),
      rateLimits: { primary, secondary, plan_type: limits.planType,
        credits: limits.credits && { has_credits: limits.credits.hasCredits, unlimited: limits.credits.unlimited, balance: limits.credits.balance } },
    };
  } finally {
    rpc.fail("额度查询结束");
    child.stdin?.end();
    setTimeout(() => { if (!exited) killProcessTree(child); }, 1500).unref();
  }
}

const TTL = 120_000;

/** Per-account cache and in-flight deduplication, including a retry cooldown after failures. */
export class CodexQuotaCache {
  private entries = new Map<string, { snapshot: CodexRateLimitSnapshot | null; checked: number; failed: boolean; pending?: Promise<void> }>();
  private read: typeof readCodexQuota;
  constructor(read = readCodexQuota) { this.read = read; }

  async get(home: string, fallback: () => CodexRateLimitSnapshot | null, refresh = false) {
    const resolved = path.resolve(home);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    let entry = this.entries.get(key);
    if (!entry) {
      let saved: CodexRateLimitSnapshot | null = null;
      try {
        const value = JSON.parse(fs.readFileSync(path.join(home, "xgent-quota.json"), "utf8"));
        if (value.rateLimits && Number.isFinite(Date.parse(value.timestamp))) saved = value;
      } catch { /* Missing cache is normal on first use. */ }
      const local = fallback();
      const snapshot = saved && (!local || Date.parse(saved.timestamp) >= Date.parse(local.timestamp)) ? saved : local;
      entry = { snapshot, checked: 0, failed: false };
      this.entries.set(key, entry);
    }
    // Test/empty homes cannot authenticate. Do not start a login or console window.
    const authenticated = fs.existsSync(path.join(home, "auth.json"));
    const expired = [entry.snapshot?.rateLimits.primary, entry.snapshot?.rateLimits.secondary]
      .some((window) => window?.resets_at && window.resets_at * 1000 <= Date.now());
    if (authenticated && !entry.pending && (refresh || Date.now() - entry.checked >= TTL || (expired && !entry.failed))) {
      const state = entry;
      state.pending = (async () => {
        try {
          state.snapshot = await this.read(home);
          state.failed = false;
          try { writeJsonAtomic(path.join(home, "xgent-quota.json"), state.snapshot); } catch { /* Keep the live result even on a read-only home. */ }
        } catch { state.failed = true; }
        finally { state.checked = Date.now(); state.pending = undefined; }
      })();
    }
    if (refresh) await entry.pending;
    return { snapshot: entry.snapshot, stale: entry.failed || !entry.checked, refreshing: !!entry.pending };
  }
}

export const codexQuotaCache = new CodexQuotaCache();
