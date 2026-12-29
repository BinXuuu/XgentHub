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

export interface TaskFailure {
  kind: "eligibility" | "quota" | "rate_limit" | "authentication" | "model" | "time_limit" | "not_running" | "busy" | "network" | "other";
  /** 写给用户看的一句话 */
  reason: string;
}

/** 过一会儿再试多半就好的失败。额度、登录、模型不对、跑满时限这些，再试只会再失败一次或白花额度。 */
export function isTemporaryFailure(failure: TaskFailure): boolean {
  return failure.kind === "busy" || failure.kind === "network" || failure.kind === "rate_limit";
}

/** 换个 Agent / 模型可能就好的失败；认不出来的（代码写错之类）返回 null，不换。 */
export function classifyFailoverError(text: string): TaskFailure | null {
  const failure = classifyFailure(text);
  return failure && failure.kind !== "time_limit" && failure.kind !== "not_running" ? failure : null;
}

function classifyFailure(text: string): TaskFailure | null {
  // Xgent 自己到时限结束的（「命令超时（6000s），已终止进程」）；模型服务那边的 idle timeout 算网络问题，在后面
  const limit = /超时（(\d+)\s*s）/.exec(text);
  if (limit) return { kind: "time_limit", reason: `跑满了单次时限（${durationLabel(Number(limit[1]))}），被停了下来` };
  if (/user location is not supported|location[^\n]{0,40}not eligible|LOCATION_NOT_ELIGIBLE/i.test(text)) return { kind: "eligibility", reason: "平台拒绝当前地区或账号资格" };
  if (/insufficient_quota|quota[_\s-]*(?:exceeded|exhausted)|exceeded (?:your )?(?:current )?quota|usage_limit_reached|usage limit (?:reached|exceeded)|resource_exhausted|you[’']?ve hit your[^\n]*(?:limit)|you have hit your[^\n]*limit|(?:credits?|balance)[^\n]*(?:insufficient|exhausted)|额度[^\n]{0,12}(?:不足|耗尽|用完)|余额不足|已达到使用限额/i.test(text)) return { kind: "quota", reason: "账号或模型额度不足" };
  if (/rate_limit_exceeded|too many requests|rate limit|HTTP\s*429/i.test(text)) return { kind: "rate_limit", reason: "平台请求限流" };
  if (/Verification Required|VALIDATION_REQUIRED|authentication required|login_required|需要先登录|尚未登录|登录已失效/i.test(text)) return { kind: "authentication", reason: "账号需要登录或验证" };
  if (/model_not_found|model_not_in_accessible_catalog|unknown model id|model[^\n]{0,60}not supported/i.test(text)) return { kind: "model", reason: "所选模型不可用" };
  if (/ECONNREFUSED|对方没有开着|没找到正在运行的/i.test(text)) return { kind: "not_running", reason: "连不上：对方没有开着，或者地址、端口填错了" };
  if (/overloaded|high traffic|no capacity available|at capacity|\(code 503\)|service unavailable|bad gateway|gateway time-?out|internal server error|server_error|(?:HTTP|status|API Error:?|code)\s*:?\s*5(?:0[0234]|2\d)\b|(?:服务|系统|服务器|模型)(?:正|当前)?(?:繁忙|过载)/i.test(text)) return { kind: "busy", reason: "对方服务器正忙" };
  if (/network (?:issue|error)|fetch failed|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|UND_ERR_|socket hang up|stream (?:idle timeout|disconnected|closed|error)|connection (?:reset|closed|aborted|error|timed out|lost)|error sending request|context deadline exceeded|的连接断了|一直没有回应|回到一半停住了|连不上[^\n]{0,60}(?:没有响应|找不到这个地址)/i.test(text)) return { kind: "network", reason: "网络断了，或者对方一直没有回应" };
  return null;
}

function durationLabel(seconds: number): string {
  return seconds >= 60 ? `${Math.round(seconds / 60)} 分钟` : `${seconds} 秒`;
}

/** 看着像在说「为什么没成」；不像的话多半只是 Agent 平常说的话，不能当成失败原因。 */
const LOOKS_LIKE_ERROR = /失败|报错|错误|无法|不能|没有(?:指定|登录|找到|收到|完成)|尚未|还没(?:登录|装|有)|找不到|不存在|超时|中途退出|超过|拒绝|error|fail|exception|denied|not found|invalid/i;

/** 这一轮为什么失败，一句话。error 是程序给的错误；没有的话看 Agent 失败前说的最后一段话。 */
export function explainFailure(error: string | null | undefined, lastReply = ""): TaskFailure {
  const clean = (error?.trim() || lastReply).replace(/^【[^】\n]*】\s*/, "").trim();
  const known = classifyFailure(clean);
  if (known) return known;
  if (!error?.trim() && !LOOKS_LIKE_ERROR.test(clean.slice(0, 400))) return { kind: "other", reason: "Agent 没说原因，可以看对话和「终端」里最后的内容" };
  const line = clean.split("\n").map((part) => part.trim()).filter(Boolean).slice(0, 2).join(" ");
  return { kind: "other", reason: line.length > 160 ? `${line.slice(0, 160)}…` : line };
}

/** 自动重试前各等多少秒，有几个就最多重试几次。AGENTHUB_AUTO_RETRY=0 关掉。 */
export function autoRetryDelays(value = process.env.AGENTHUB_AUTO_RETRY): number[] {
  const delays = (value?.trim() || "60,180").split(",").map(Number);
  return delays.every((seconds) => seconds > 0 && seconds <= 3600) ? delays : [];
}

/** 对方忙、断网时的自动重试，记在子任务的 failover_state 里。at 是下次重试的时间，null 表示没在等。 */
export interface AutoRetryState {
  count: number;
  /** 哪一次失败安排的 */
  runId: string;
  /** 第一次失败的那一轮：重试时把它的原话再发一遍 */
  sourceRunId: string;
  at: string | null;
  reason: string;
}

/** 这个任务里正等着自动重试的那一步（有几个就取最早的）。 */
export function pendingAutoRetry(taskId: string): AutoRetryState | null {
  const rows = db.prepare(`SELECT id FROM subtasks WHERE task_id = ? AND ${PENDING_AUTO_RETRY_SQL}`).all(taskId) as { id: string }[];
  const waiting = rows.map((row) => readFailoverState(row.id).retry).filter((retry): retry is AutoRetryState => Boolean(retry?.at));
  return waiting.sort((a, b) => a.at!.localeCompare(b.at!))[0] ?? null;
}

/** subtasks 表里正等着自动重试的行 */
export const PENDING_AUTO_RETRY_SQL = `failover_state LIKE '%"at":"%'`;

export interface FailoverState { switches: number; attempted: string[]; sourceRunId: string | null; handledRunId: string | null; reason: string | null; retry?: AutoRetryState }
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
