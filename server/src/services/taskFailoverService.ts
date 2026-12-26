import { db } from "../db/index.ts";
import { getAdapter } from "../adapters/registry.ts";
import type { TaskFailoverPolicy, TaskFailoverTarget, Workspace } from "../types.ts";
import { cachedQuotaWindows, rankByQuota } from "./quotaPriorityService.ts";

export const DEFAULT_FAILOVER_POLICY: TaskFailoverPolicy = { mode: "manual", targets: [], maxSwitches: 2, coordinatorTargets: [] };
/** 一份名单最多多少个 Agent / 模型组合：全选模型时一个 Agent 就可能有几十个，名单只是授权范围，按顺序试，不会都跑 */
const MAX_TARGETS = 400;
const isTargetList = (list: unknown): list is TaskFailoverTarget[] =>
  Array.isArray(list) && list.length <= MAX_TARGETS && list.every((item: TaskFailoverTarget) => item && typeof item.agentId === "string" && (item.model === null || typeof item.model === "string"));
export function parseFailoverPolicy(value: unknown): TaskFailoverPolicy {
  try {
    const policy = value ? JSON.parse(String(value)) : null;
    if (policy && ["manual", "auto"].includes(policy.mode) && isTargetList(policy.targets) && Number.isInteger(policy.maxSwitches) && policy.maxSwitches >= 1 && policy.maxSwitches <= 3) {
      // 旧数据只有一个「总管家也换」开关，用的是同一份名单
      const coordinatorTargets = isTargetList(policy.coordinatorTargets) ? policy.coordinatorTargets : policy.coordinator === true ? policy.targets : [];
      return { mode: policy.mode, targets: policy.targets, maxSwitches: policy.maxSwitches, coordinatorTargets, ...(policy.orderByQuota === true && { orderByQuota: true }) };
    }
    return { ...DEFAULT_FAILOVER_POLICY, targets: [], coordinatorTargets: [] };
  }
  catch { return { ...DEFAULT_FAILOVER_POLICY, targets: [], coordinatorTargets: [] }; }
}

function normalizeTargets(list: unknown, workspace: Workspace, mustBeUsable: boolean): TaskFailoverTarget[] {
  if (!Array.isArray(list)) throw new Error("接续策略格式不正确");
  if (list.length > MAX_TARGETS) throw new Error(`一份名单最多 ${MAX_TARGETS} 个 Agent / 模型组合`);
  const targets: TaskFailoverTarget[] = [];
  for (const target of list as TaskFailoverTarget[]) {
    if (!target || typeof target.agentId !== "string" || (target.model != null && typeof target.model !== "string")) throw new Error("接续目标格式不正确");
    const adapter = getAdapter(target.agentId);
    if (mustBeUsable) {
      if (!adapter?.isConfigured()) throw new Error(`接续 Agent 未配置：${target.agentId}`);
      if (workspace.allowedAgentKinds.length && !workspace.allowedAgentKinds.includes(adapter.kind)) throw new Error(`工作区未授权 ${adapter.name}`);
    }
    const normalized = { agentId: target.agentId, model: target.model?.trim() || null };
    if (!targets.some(item => routeKey(item) === routeKey(normalized))) targets.push(normalized);
  }
  return targets;
}

export function validateFailoverPolicy(value: unknown, workspace: Workspace): TaskFailoverPolicy {
  const input = value as TaskFailoverPolicy;
  if (!input || !["manual", "auto"].includes(input.mode) || !Array.isArray(input.targets)) throw new Error("接续策略格式不正确");
  const maxSwitches = Number(input.maxSwitches);
  if (!Number.isInteger(maxSwitches) || maxSwitches < 1 || maxSwitches > 3) throw new Error("每步自动切换次数应为 1～3 次");
  const targets = normalizeTargets(input.targets, workspace, input.mode === "auto");
  if (input.mode === "auto" && !targets.length) throw new Error("自动接续需要至少授权一个 Agent / 模型组合");
  // 总管家的名单勾了就是自动换，所以里面的都得现在能用
  const coordinatorTargets = normalizeTargets(input.coordinatorTargets ?? [], workspace, true);
  return { mode: input.mode, targets, maxSwitches, coordinatorTargets, ...(input.orderByQuota === true && { orderByQuota: true }) };
}

/**
 * 名单按额度重新排：同一个 Agent 的几个模型挨在一起、保持原来的先后，Agent 之间按 rankByQuota 排。
 * 没读到过额度的 Agent 当作「按余额计费」那一档。只用最近一次读到的额度，不在这里现查（换人要马上决定）。
 */
export function orderTargetsByQuota(targets: TaskFailoverTarget[], expiresOn: (agentId: string) => string | null = () => null): TaskFailoverTarget[] {
  const agentIds = [...new Set(targets.map(target => target.agentId))];
  const ranking = rankByQuota(agentIds.map(agentId => ({ agentId, name: agentId, windows: cachedQuotaWindows(agentId), expiresOn: expiresOn(agentId) })));
  const position = new Map(ranking.map((entry, index) => [entry.agentId, index]));
  return targets.map((target, index) => ({ target, index }))
    .sort((a, b) => position.get(a.target.agentId)! - position.get(b.target.agentId)! || a.index - b.index)
    .map(item => item.target);
}

export function routeKey(target: TaskFailoverTarget): string { return JSON.stringify([target.agentId, target.model || ""]); }

export function classifyFailoverError(text: string): { kind: string; reason: string } | null {
  if (/user location is not supported|location[^\n]{0,40}not eligible|LOCATION_NOT_ELIGIBLE/i.test(text)) return { kind: "eligibility", reason: "平台拒绝当前地区或账号资格" };
  if (/insufficient_quota|quota[_\s-]*(?:exceeded|exhausted)|exceeded (?:your )?(?:current )?quota|usage_limit_reached|usage limit (?:reached|exceeded)|resource_exhausted|you[’']?ve hit your[^\n]*(?:limit)|you have hit your[^\n]*limit|(?:credits?|balance)[^\n]*(?:insufficient|exhausted)|额度[^\n]{0,12}(?:不足|耗尽|用完)|余额不足|已达到使用限额/i.test(text)) return { kind: "quota", reason: "账号或模型额度不足" };
  if (/rate_limit_exceeded|too many requests|rate limit|HTTP\s*429/i.test(text)) return { kind: "rate_limit", reason: "平台请求限流" };
  if (/Verification Required|VALIDATION_REQUIRED|authentication required|login_required|需要先登录|尚未登录|登录已失效/i.test(text)) return { kind: "authentication", reason: "账号需要登录或验证" };
  if (/model_not_found|model_not_in_accessible_catalog|unknown model id|model[^\n]{0,60}not supported/i.test(text)) return { kind: "model", reason: "所选模型不可用" };
  return null;
}

export interface FailoverState { switches: number; attempted: string[]; sourceRunId: string | null; handledRunId: string | null; reason: string | null }
export function readFailoverState(subtaskId: string): FailoverState {
  const row = db.prepare("SELECT failover_state FROM subtasks WHERE id = ?").get(subtaskId) as { failover_state?: string } | undefined;
  try {
    if (row?.failover_state) {
      const state = JSON.parse(row.failover_state);
      if (!Number.isInteger(state.switches) || state.switches < 0 || !Array.isArray(state.attempted) || !state.attempted.every((key: unknown) => typeof key === "string")) throw new Error("Invalid state");
      return state;
    }
  } catch { return { switches: 3, attempted: [], sourceRunId: null, handledRunId: null, reason: "接续状态损坏，需手动处理" }; }
  return { switches: 0, attempted: [], sourceRunId: null, handledRunId: null, reason: null };
}
export function writeFailoverState(subtaskId: string, state: FailoverState): void {
  db.prepare("UPDATE subtasks SET failover_state = ? WHERE id = ?").run(JSON.stringify(state), subtaskId);
}
export function clearFailoverState(subtaskId: string): void { db.prepare("UPDATE subtasks SET failover_state = NULL WHERE id = ?").run(subtaskId); }
