import test, { after } from "node:test";
import assert from "node:assert/strict";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("quota-priority");
const {
  parseResetTime, parseQuotaWindows, rankByQuota, autoPickPreference, setAutoPickPreference, usageSaysLoggedOut, usageHasBalance,
  rememberQuotaText, cachedQuotaWindows, clearQuotaCacheForTests,
} = await import("../src/services/quotaPriorityService.ts");
const { orderTargetsByQuota, parseFailoverPolicy } = await import("../src/services/taskFailoverService.ts");
const { getAdapter, toDescriptor } = await import("../src/adapters/registry.ts");
const { db } = await import("../src/db/index.ts");
after(() => { db.close(); env.cleanup(); });

// 2026-12-18 12:00 北京时间
const NOW = Date.UTC(2026, 11, 18, 4, 0);
const bj = (month: number, day: number, hour: number, minute = 0, year = 2026) => Date.UTC(year, month - 1, day, hour - 8, minute);

test("reset times in both written forms are read as Beijing time, year picked closest to now", () => {
  assert.equal(parseResetTime("2026/12/21 13:00", NOW), bj(12, 21, 13));
  assert.equal(parseResetTime("12月21日 13:00（Asia/Shanghai）", NOW), bj(12, 21, 13));
  // 12 月看到「1月2日」是明年
  assert.equal(parseResetTime("1月2日 09:30（Asia/Shanghai）", NOW), bj(1, 2, 9, 30, 2027));
  // 别的时区照样换算：东京比北京快 1 小时
  assert.equal(parseResetTime("12月21日 14:00（Asia/Tokyo）", NOW), bj(12, 21, 13));
  assert.equal(parseResetTime("重置时间未知", NOW), null);
  assert.equal(parseResetTime("12月21日 13:00（Not/AZone）", NOW), null);
});

test("quota windows come out of every provider's summary text; already-reset windows count as full", () => {
  const claude = "Claude Code 额度\n当前会话：剩余 45%，12月18日 17:40（Asia/Shanghai） 重置\n本周额度（全部模型）：剩余 91%，12月21日 13:00（Asia/Shanghai） 重置";
  assert.deepEqual(parseQuotaWindows(claude, NOW), [
    { label: "当前会话", remaining: 45, resetsAt: bj(12, 18, 17, 40) },
    { label: "本周额度（全部模型）", remaining: 91, resetsAt: bj(12, 21, 13) },
  ]);
  const codex = "Codex 额度\n5 小时额度：剩余 55.5%，2026/12/18 11:00 重置\n每周额度：剩余 20%，2026/12/24 09:00 重置\n额度状态：正常";
  assert.deepEqual(parseQuotaWindows(codex, NOW), [
    { label: "5 小时额度", remaining: 100, resetsAt: null },
    { label: "每周额度", remaining: 20, resetsAt: bj(12, 24, 9) },
  ]);
  assert.deepEqual(parseQuotaWindows("Gemini 模型：本周额度剩余 99%，2026/12/22 08:00 重置", NOW), [{ label: "Gemini 模型 本周额度", remaining: 99, resetsAt: bj(12, 22, 8) }]);
  assert.deepEqual(parseQuotaWindows("余额：¥12.30", NOW), []);
  assert.deepEqual(parseQuotaWindows(null, NOW), []);
});

test("ranking: expiring subscription first, then earliest weekly reset, then balance accounts, nearly-empty ones last", () => {
  const ranking = rankByQuota([
    { agentId: "relay", name: "中转站", windows: null, expiresOn: null },
    { agentId: "codex", name: "Codex", windows: [{ label: "5 小时额度", remaining: 80, resetsAt: bj(12, 18, 15) }, { label: "每周额度", remaining: 70, resetsAt: bj(12, 24, 9) }], expiresOn: null },
    { agentId: "claude", name: "Claude", windows: [{ label: "当前会话", remaining: 60, resetsAt: bj(12, 18, 17) }, { label: "本周额度", remaining: 90, resetsAt: bj(12, 21, 13) }], expiresOn: null },
    { agentId: "claude-2", name: "Claude 2", windows: [{ label: "当前会话", remaining: 5, resetsAt: bj(12, 18, 14) }, { label: "本周额度", remaining: 95, resetsAt: bj(12, 20, 8) }], expiresOn: null },
    { agentId: "codex-2", name: "Codex 2", windows: [{ label: "每周额度", remaining: 50, resetsAt: bj(12, 25, 9) }], expiresOn: "2026-12-23" },
    { agentId: "relay-2", name: "中转站 2", windows: [], expiresOn: null },
  ], NOW);
  assert.deepEqual(ranking.map(entry => entry.agentId), ["codex-2", "claude", "codex", "relay", "relay-2", "claude-2"]);
  assert.deepEqual(ranking.map(entry => entry.tier), ["expiring", "quota", "quota", "balance", "balance", "low"]);
  assert.equal(ranking.at(-1)!.usable, false);
  assert.match(ranking[0]!.reason, /订阅 2026-12-23 到期/);
  assert.match(ranking[1]!.reason, /本周额度剩 90%，12\/21 13:00 重置/);
  assert.match(ranking.at(-1)!.reason, /当前会话只剩 5%，12\/18 14:00 恢复/);
});

test("an expiry date that is far away or already past does not jump the queue", () => {
  const windows = [{ label: "本周额度", remaining: 50, resetsAt: bj(12, 22, 9) }];
  const later = [{ label: "本周额度", remaining: 50, resetsAt: bj(12, 23, 9) }];
  const ranking = rankByQuota([
    { agentId: "a", name: "A", windows, expiresOn: "2027-03-01" },
    { agentId: "b", name: "B", windows: later, expiresOn: "2026-12-01" },
  ], NOW);
  assert.deepEqual(ranking.map(entry => [entry.agentId, entry.tier]), [["a", "quota"], ["b", "quota"]]);
});

test("auto-pick preference defaults on, persists and rejects bad dates; descriptors carry it, roles do not", () => {
  assert.deepEqual(autoPickPreference("claude-code"), { autoPick: true, expiresOn: null });
  setAutoPickPreference("claude-code", { expiresOn: "2026-12-25" });
  setAutoPickPreference("claude-code", { autoPick: false });
  assert.deepEqual(autoPickPreference("claude-code"), { autoPick: false, expiresOn: "2026-12-25" });
  assert.throws(() => setAutoPickPreference("claude-code", { expiresOn: "12/25" }), /YYYY-MM-DD/);
  assert.throws(() => setAutoPickPreference("claude-code", { autoPick: "no" }), /布尔值/);
  const descriptor = toDescriptor(getAdapter("claude-code")!);
  assert.equal(descriptor.autoPick, false);
  assert.equal(descriptor.subscriptionExpiresOn, "2026-12-25");
  setAutoPickPreference("claude-code", { autoPick: true, expiresOn: "" });
  assert.deepEqual(autoPickPreference("claude-code"), { autoPick: true, expiresOn: null });
});

test("failover list reordered by the last quota seen keeps each agent's models together in their order", () => {
  clearQuotaCacheForTests();
  const soon = new Date(Date.now() + 2 * 86_400_000);
  const later = new Date(Date.now() + 5 * 86_400_000);
  const fmt = (d: Date) => new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
  rememberQuotaText("codex", `每周额度：剩余 70%，${fmt(later)} 重置`);
  rememberQuotaText("claude-code", `本周额度：剩余 60%，${fmt(soon)} 重置`);
  rememberQuotaText("codex:second", "每周额度：剩余 3%，" + fmt(soon) + " 重置");
  assert.equal(cachedQuotaWindows("codex")?.[0]?.remaining, 70);
  const targets = [
    { agentId: "codex:second", model: null },
    { agentId: "codex", model: "gpt-a" },
    { agentId: "tokenezgo", model: "m1" },
    { agentId: "claude-code", model: null },
    { agentId: "codex", model: "gpt-b" },
  ];
  assert.deepEqual(orderTargetsByQuota(targets).map(t => `${t.agentId}/${t.model ?? ""}`), [
    "claude-code/", "codex/gpt-a", "codex/gpt-b", "tokenezgo/m1", "codex:second/",
  ]);
  // 开关只在明确为 true 时保留，旧数据照旧按名单顺序
  const base = { mode: "auto", targets: [{ agentId: "codex", model: null }], maxSwitches: 2, coordinatorTargets: [] };
  assert.equal(parseFailoverPolicy(JSON.stringify({ ...base, orderByQuota: true })).orderByQuota, true);
  assert.equal(parseFailoverPolicy(JSON.stringify(base)).orderByQuota, undefined);
});

test("logged-out accounts go last and are never picked; balance and unreadable accounts say why", () => {
  const ranking = rankByQuota([
    { agentId: "buddy", name: "WorkBuddy", windows: [], expiresOn: null, unavailable: "登录已失效，需要先在 Agent 页重新登录" },
    { agentId: "relay", name: "中转站", windows: [], expiresOn: null, balance: true },
    { agentId: "slow", name: "Claude", windows: null, expiresOn: null },
    { agentId: "pending", name: "Antigravity", windows: [], expiresOn: null },
  ], NOW);
  assert.deepEqual(ranking.map(entry => [entry.agentId, entry.usable]), [["relay", true], ["slow", true], ["pending", true], ["buddy", false]]);
  assert.match(ranking[0]!.reason, /按余额扣钱/);
  assert.match(ranking[1]!.reason, /暂时读不到/);
  assert.match(ranking[2]!.reason, /后台刷新/);
  assert.match(ranking[3]!.reason, /登录已失效/);
  // 点过「重新读取」还是没有百分比（豆包 CLI、Ark CLI 本来就查不到）：不再说「还在后台刷新」
  const refreshed = rankByQuota([{ agentId: "doubao-cli", name: "豆包 CLI", windows: [], expiresOn: null, refreshed: true }], NOW);
  assert.equal(refreshed[0]!.reason, "这个账号查不到额度百分比，排在订阅账号后面");
  assert.equal(usageSaysLoggedOut("额度状态：登录已失效，请重新登录 WorkBuddy / CodeBuddy"), true);
  assert.equal(usageSaysLoggedOut("余额：无限额度"), false);
  assert.equal(usageHasBalance("余额：9.98 CNY / 0 USD"), true);
  assert.equal(usageHasBalance("点数余额：0\n套餐类型：plus"), false);
  assert.equal(usageHasBalance("点数余额：120"), true);
});

test("a window without a reset time does not push the account behind ones that do have one", () => {
  const ranking = rankByQuota([
    { agentId: "agy", name: "Antigravity", windows: [
      { label: "Claude/GPT 5 小时", remaining: 100, resetsAt: null },
      { label: "Gemini 本周", remaining: 100, resetsAt: bj(12, 21, 21) },
    ], expiresOn: null },
    { agentId: "codex", name: "Codex", windows: [{ label: "7 天", remaining: 99, resetsAt: bj(12, 24, 15) }], expiresOn: null },
  ], NOW);
  assert.deepEqual(ranking.map(entry => entry.agentId), ["agy", "codex"]);
  assert.match(ranking[0]!.reason, /Gemini 本周剩 100%，12\/21 21:00 重置/);
});
