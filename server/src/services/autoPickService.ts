import { listAdapters } from "../adapters/registry.ts";
import type { AgentAdapter } from "../adapters/types.ts";
import { isAgentHidden } from "./agentVisibilityService.ts";
import { isDisconnected } from "./agentConnectionService.ts";
import { autoPickPreference, rankByQuota, rememberQuotaText, usageHasBalance, usageSaysLoggedOut, type QuotaRankEntry, type QuotaRankInput } from "./quotaPriorityService.ts";

// 新建任务里的「自动挑选」：把参加的账号读一遍额度，交给 rankByQuota 排队。

/** 一个账号读额度最多等多久：Claude Code 第一次读要跑一下 CLI，慢的话先按「读不到」排。 */
const USAGE_TIMEOUT_MS = 8_000;
/** 这几种没有登录这一说，配好 API Key 就算能用（和工作台额度那边一致）。 */
const API_KEY_KINDS = new Set(["tokenezgo", "doubao", "custom-api"]);

function agentIdOf(adapter: AgentAdapter): string { return adapter.id ?? adapter.kind; }

/** 能参加自动挑选：能查额度、配好了、登录了、不是角色、没被隐藏、没断开、没在账号设置里关掉。 */
export function autoPickEligible(adapter: AgentAdapter): boolean {
  const id = agentIdOf(adapter);
  if (adapter.roleInfo || !adapter.getUsageSummary || !adapter.isConfigured() || isAgentHidden(id) || isDisconnected(adapter)) return false;
  if (!autoPickPreference(id).autoPick) return false;
  const account = adapter.account?.();
  if (account) return account.loggedIn;
  return API_KEY_KINDS.has(adapter.kind);
}

async function readUsage(adapter: AgentAdapter, refresh: boolean): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      adapter.getUsageSummary!({ refresh }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), USAGE_TIMEOUT_MS); }),
    ]);
  } catch { return null; }
  finally { if (timer) clearTimeout(timer); }
}

export interface AutoPickResult {
  ranking: QuotaRankEntry[];
  /** 第一个能用的；一个都没有就是 null。 */
  pick: QuotaRankEntry | null;
}

/** order：左边栏的顺序（存在浏览器里，由页面传过来），同一档里分不出先后时按它排。 */
export async function rankAutoPickAgents(order: string[] = [], refresh = false): Promise<AutoPickResult> {
  const position = new Map(order.map((id, index) => [id, index]));
  const adapters = listAdapters()
    .filter(autoPickEligible)
    .map((adapter, index) => ({ adapter, index }))
    .sort((a, b) => (position.get(agentIdOf(a.adapter)) ?? Number.MAX_SAFE_INTEGER) - (position.get(agentIdOf(b.adapter)) ?? Number.MAX_SAFE_INTEGER) || a.index - b.index)
    .map(item => item.adapter);
  const inputs: QuotaRankInput[] = await Promise.all(adapters.map(async (adapter) => {
    const id = agentIdOf(adapter);
    const text = await readUsage(adapter, refresh);
    const windows = rememberQuotaText(id, text);
    const account = adapter.account?.();
    const label = account?.email;
    const loggedOut = adapter.usageAuthenticated?.() === false || usageSaysLoggedOut(text);
    return {
      agentId: id,
      name: label ? `${adapter.name}（${label}）` : adapter.name,
      windows: windows.length ? windows : text === null ? null : [],
      expiresOn: autoPickPreference(id).expiresOn,
      balance: !windows.length && usageHasBalance(text),
      unavailable: loggedOut ? "登录已失效，需要先在 Agent 页重新登录" : null,
      refreshed: refresh,
    };
  }));
  const ranking = rankByQuota(inputs);
  return { ranking, pick: ranking.find(entry => entry.usable) ?? null };
}
