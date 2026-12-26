import path from "node:path";
import { config } from "../config.ts";
import { readJsonFile, writeJsonAtomic } from "./jsonStore.ts";

// 「自动挑选」：有好几个账号时，先用快作废的额度。
// 订阅账号的额度按窗口重置（Claude / Codex 的 5 小时和每周），没用完的到点就清零，所以：
//   1. 自己填了订阅到期日、7 天内到期的，最先用；
//   2. 其余还有额度的，按「最长那个窗口（一般是每周）什么时候重置」排，早重置的先用；
//   3. 没有百分比额度的（中转站、API Key 按余额扣钱，不会作废）排在订阅账号后面，保持左边栏的顺序；
//   4. 某个窗口只剩不到 10% 的，排到最后，按哪个先恢复排。
// 额度数据就是各家 getUsageSummary 拼好的文字（「xxx：剩余 N%，<时间> 重置」），这里只解析，不再去查一遍。

export const LOW_REMAINING_PERCENT = 10;
export const EXPIRY_PRIORITY_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIME_ZONE = "Asia/Shanghai";

export interface QuotaWindow {
  label: string;
  remaining: number;
  /** 毫秒时间戳；读不出来时为 null。 */
  resetsAt: number | null;
}

export interface QuotaRankInput {
  agentId: string;
  name: string;
  /** null：这个账号没有百分比额度（按余额扣钱）或者暂时读不到。 */
  windows: QuotaWindow[] | null;
  /** 订阅到期日 YYYY-MM-DD，用户自己填的。 */
  expiresOn: string | null;
  /** 额度文字里有余额（中转站、DeepSeek 钱包之类）：按余额扣钱，不会作废。 */
  balance?: boolean;
  /** 现在用不了的原因（比如登录已失效）：排到最后，不会被选中。 */
  unavailable?: string | null;
  /** 这次是现查的（点了「重新读取」）：还是没有百分比，就是这个账号查不到，不是还在后台刷新。 */
  refreshed?: boolean;
}

export type QuotaRankTier = "expiring" | "quota" | "balance" | "low";

export interface QuotaRankEntry {
  agentId: string;
  name: string;
  tier: QuotaRankTier;
  /** 低于 10% 的排在最后，自动挑选不会选它。 */
  usable: boolean;
  reason: string;
}

// ---- 解析时间 ----

function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find(part => part.type === type)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - utcMs;
}

/** 某个时区里的「年月日 时:分」换成时间戳；时区不认识就返回 null。 */
export function zonedTime(year: number, month: number, day: number, hour: number, minute: number, timeZone = DEFAULT_TIME_ZONE): number | null {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  try {
    const first = guess - zoneOffsetMs(guess, timeZone);
    // 夏令时切换附近偏移会变，再校一次。
    return guess - zoneOffsetMs(first, timeZone);
  } catch { return null; }
}

/**
 * 「2026/12/21 13:00」（Codex / Antigravity / Grok，按北京时间写的）或
 * 「12月21日 13:00（Asia/Shanghai）」（Claude Code，没写年份，括号里是时区）。
 */
export function parseResetTime(raw: string, now = Date.now()): number | null {
  const text = raw.trim();
  const full = text.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (full) return zonedTime(Number(full[1]), Number(full[2]), Number(full[3]), Number(full[4]), Number(full[5]));
  const short = text.match(/^(\d{1,2})月(\d{1,2})日\s+(\d{1,2}):(\d{2})(?:\s*[（(]([^）)]+)[）)])?/);
  if (!short) return null;
  const [month, day, hour, minute] = [1, 2, 3, 4].map(index => Number(short[index]));
  const timeZone = short[5]?.trim() || DEFAULT_TIME_ZONE;
  // 没写年份：取离现在最近的那一年（12 月看到「1月2日」是明年）。
  const year = new Date(now).getUTCFullYear();
  const options = [year - 1, year, year + 1].map(y => zonedTime(y, month!, day!, hour!, minute!, timeZone)).filter((value): value is number => value !== null);
  if (!options.length) return null;
  return options.reduce((best, value) => Math.abs(value - now) < Math.abs(best - now) ? value : best);
}

/** 从额度文字里取出每个窗口：剩余百分比和重置时间。已经过了重置时间的窗口当作满的。 */
export function parseQuotaWindows(text: string | null | undefined, now = Date.now()): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const m = raw.trim().match(/^(.+?)：(.*?)剩余\s*(\d+(?:\.\d+)?)%(?:，(.+?)\s*重置)?/);
    if (!m) continue;
    const label = `${m[1]!}${m[2] ? ` ${m[2]}` : ""}`.replace(/剩余$/, "").trim();
    const resetsAt = m[4] ? parseResetTime(m[4], now) : null;
    const expired = resetsAt !== null && resetsAt <= now;
    windows.push({ label, remaining: expired ? 100 : Math.max(0, Math.min(100, Number(m[3]))), resetsAt: expired ? null : resetsAt });
  }
  return windows;
}

// ---- 排序 ----

function formatTime(ms: number): string {
  return new Intl.DateTimeFormat("zh-CN", { timeZone: DEFAULT_TIME_ZONE, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
}

function expiryTime(expiresOn: string | null): number | null {
  const m = expiresOn?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  // 到期日当天还能用：按那天北京时间结束算。
  return m ? zonedTime(Number(m[1]), Number(m[2]), Number(m[3]), 23, 59) : null;
}

/** 剩得最多的那段额度会在什么时候作废：在知道重置时间的窗口里取重置最晚的（一般是每周额度）；一个都不知道就随便取一个。 */
function wasteWindow(windows: QuotaWindow[]): QuotaWindow {
  const known = windows.filter(window => window.resetsAt !== null);
  if (!known.length) return windows[0]!;
  return known.reduce((best, window) => window.resetsAt! > best.resetsAt! ? window : best);
}

const TIER_ORDER: Record<QuotaRankTier, number> = { expiring: 0, quota: 1, balance: 2, low: 3 };

/** inputs 的顺序当作左边栏顺序：同一档里分不出先后的，保持原来的顺序。 */
export function rankByQuota(inputs: QuotaRankInput[], now = Date.now()): QuotaRankEntry[] {
  const scored = inputs.map((input, index) => {
    const windows = input.windows?.length ? input.windows : null;
    const expiry = expiryTime(input.expiresOn);
    const expiringSoon = expiry !== null && expiry >= now && expiry - now <= EXPIRY_PRIORITY_DAYS * DAY_MS;
    if (input.unavailable) return { input, index, tier: "low" as const, key: Infinity, remaining: -1, reason: input.unavailable };
    if (windows) {
      const lowest = windows.reduce((a, b) => (b.remaining < a.remaining ? b : a));
      if (lowest.remaining < LOW_REMAINING_PERCENT) {
        const back = lowest.resetsAt ? `，${formatTime(lowest.resetsAt)} 恢复` : "";
        return { input, index, tier: "low" as const, key: lowest.resetsAt ?? Infinity, remaining: lowest.remaining, reason: `${lowest.label}只剩 ${lowest.remaining}%${back}` };
      }
      const waste = wasteWindow(windows);
      const wasteText = waste.resetsAt ? `${waste.label}剩 ${waste.remaining}%，${formatTime(waste.resetsAt)} 重置` : `${waste.label}剩 ${waste.remaining}%`;
      if (expiringSoon) return { input, index, tier: "expiring" as const, key: expiry!, remaining: waste.remaining, reason: `订阅 ${input.expiresOn} 到期，先用完；${wasteText}` };
      return { input, index, tier: "quota" as const, key: waste.resetsAt ?? Infinity, remaining: waste.remaining, reason: wasteText };
    }
    if (expiringSoon) return { input, index, tier: "expiring" as const, key: expiry!, remaining: 0, reason: `订阅 ${input.expiresOn} 到期，先用完` };
    const reason = input.balance ? "按余额扣钱，不会作废，排在订阅账号后面"
      : input.windows === null ? "暂时读不到额度，排在订阅账号后面"
      : input.refreshed ? "这个账号查不到额度百分比，排在订阅账号后面"
      : "没有读到额度百分比（可能还在后台刷新，稍后点「重新读取」），排在订阅账号后面";
    return { input, index, tier: "balance" as const, key: 0, remaining: 0, reason };
  });
  scored.sort((a, b) =>
    TIER_ORDER[a.tier] - TIER_ORDER[b.tier]
    || a.key - b.key
    || (a.tier === "balance" ? 0 : b.remaining - a.remaining)
    || a.index - b.index);
  return scored.map(item => ({ agentId: item.input.agentId, name: item.input.name, tier: item.tier, usable: item.tier !== "low", reason: item.reason }));
}

/** 额度文字说账号登录失效了（和工作台额度那边认的说法一致）。 */
export function usageSaysLoggedOut(text: string | null | undefined): boolean {
  return /未登录|尚未登录|登录已失效|login_required|authentication required/i.test(text ?? "");
}

/** 额度文字里有余额这一行。 */
export function usageHasBalance(text: string | null | undefined): boolean {
  return (text ?? "").split(/\r?\n/).some(line => /^(?:余额|剩余点数)：/.test(line.trim()) || /^点数余额：(?!0\s*$)/.test(line.trim()));
}

// ---- 每个账号的设置：参不参加自动挑选、订阅到期日 ----

export interface AutoPickPreference {
  /** 默认参加。 */
  autoPick: boolean;
  expiresOn: string | null;
}

const storePath = () => path.join(config.dataDir, "agent-auto-pick.json");

function readAll(): Record<string, Partial<AutoPickPreference>> {
  return readJsonFile<Record<string, Partial<AutoPickPreference>>>(storePath(), {}, value => Boolean(value) && typeof value === "object" && !Array.isArray(value));
}

export function autoPickPreference(agentId: string): AutoPickPreference {
  const raw = readAll()[agentId] ?? {};
  return {
    autoPick: raw.autoPick !== false,
    expiresOn: typeof raw.expiresOn === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.expiresOn) ? raw.expiresOn : null,
  };
}

export function setAutoPickPreference(agentId: string, patch: { autoPick?: unknown; expiresOn?: unknown }): AutoPickPreference {
  const next = autoPickPreference(agentId);
  if (patch.autoPick !== undefined) {
    if (typeof patch.autoPick !== "boolean") throw new Error("自动挑选开关必须为布尔值");
    next.autoPick = patch.autoPick;
  }
  if (patch.expiresOn !== undefined) {
    if (patch.expiresOn === null || patch.expiresOn === "") next.expiresOn = null;
    else if (typeof patch.expiresOn === "string" && /^\d{4}-\d{2}-\d{2}$/.test(patch.expiresOn) && expiryTime(patch.expiresOn) !== null) next.expiresOn = patch.expiresOn;
    else throw new Error("到期日格式应为 YYYY-MM-DD");
  }
  writeJsonAtomic(storePath(), { ...readAll(), [agentId]: next });
  return next;
}

// ---- 最近读到的额度：接续换人时要同步排序，用上一次读到的 ----

const lastWindows = new Map<string, { windows: QuotaWindow[]; at: number }>();

export function rememberQuotaText(agentId: string, text: string | null | undefined): QuotaWindow[] {
  const windows = parseQuotaWindows(text);
  if (windows.length) lastWindows.set(agentId, { windows, at: Date.now() });
  return windows;
}

/** 6 小时内读到过的额度；没有就是 null。 */
export function cachedQuotaWindows(agentId: string, maxAgeMs = 6 * 60 * 60 * 1000): QuotaWindow[] | null {
  const hit = lastWindows.get(agentId);
  if (!hit || Date.now() - hit.at > maxAgeMs) return null;
  return parseQuotaWindowsFromCache(hit.windows);
}

/** 缓存里的窗口过了重置时间就当作满的。 */
function parseQuotaWindowsFromCache(windows: QuotaWindow[], now = Date.now()): QuotaWindow[] {
  return windows.map(window => window.resetsAt !== null && window.resetsAt <= now ? { ...window, remaining: 100, resetsAt: null } : window);
}

export function clearQuotaCacheForTests(): void { lastWindows.clear(); }
