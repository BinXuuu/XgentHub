import { forgetAutoModel } from "./autoModelService.ts";
import { DEFAULT_FAILOVER_POLICY, autoRetryDelays, explainFailure, isTemporaryFailure, pendingAutoRetry, PENDING_AUTO_RETRY_SQL, type AutoRetryState, type TaskFailure, parseFailoverPolicy, validateFailoverPolicy, classifyFailoverError, routeKey, readFailoverState, writeFailoverState, clearFailoverState, orderTargetsByQuota, type FailoverState } from "./taskFailoverService.ts";
import { autoPickPreference } from "./quotaPriorityService.ts";
import type { TaskFailoverPolicy, TaskFailoverTarget, TaskRun } from "../types.ts";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.ts";
import { createTaskWorktree, deleteLeftoverWorktree, listLeftoverWorktrees, removeTaskWorktree, type LeftoverWorktree } from "./gitService.ts";
import crypto from "node:crypto";
import { nanoid } from "nanoid";
import { db } from "../db/index.ts";
import { bus } from "../eventBus.ts";
import { replyDrafts } from "./replyDrafts.ts";
import { getAdapter, isProtectedAgent, listAdapters, toDescriptor } from "../adapters/registry.ts";
import { getRuntimeProfile, runtimeKindFromAgentKind } from "../adapters/runtimeMetadata.ts";
import { recordAudit } from "./auditService.ts";
import {
  addRunUsage,
  ensurePrimarySubtask,
  listArtifacts,
  listSubtasks,
  listTaskRuns,
  recordArtifact,
  syncAgentDescriptor,
  syncRunSessionKey,
} from "./coreModelService.ts";
import { orchestrator } from "../orchestrator/orchestratorService.ts";
import { normalizeUsage } from "../adapters/tokenUsage.ts";
import { getWorkspace, getWorkspacePrompt, listWorkspaces as listWorkspaceRecords } from "./workspaceService.ts";
import * as queueDb from "./queueService.ts";
import { deleteAttachmentFile } from "./attachmentService.ts";
import { expandPastedText } from "./pastedText.ts";
import { isAgentHidden, unhideAgent } from "./agentVisibilityService.ts";
import { assertConnected, disconnectedMessage, isDisconnected } from "./agentConnectionService.ts";
import { appendTaskOutput, emitTaskEvent, emitTaskStatusChanged, flushTaskOutput, recordDomainEvent } from "./eventService.ts";
import {
  deleteAlwaysAllowRule,
  ensureAlwaysAllowRule,
  findMatchingAlwaysAllowRule,
  listAlwaysAllowRules,
} from "./approvalRuleService.ts";
import { createTaskSummaryMemory } from "./memoryService.ts";
import { selectTurnKnowledge } from "./knowledgeService.ts";
import { describeTaskResources, resolveEffectiveResources, type TaskResourcesView } from "./taskResourceService.ts";
import { createNotification, markNotificationReadBySourceKey } from "./notificationService.ts";
import { createRecoveryAction, listRecoveryActions as listTaskRecoveryActions } from "./recoveryService.ts";
import { createReviewDecision, listReviewDecisions as listTaskReviewDecisions } from "./reviewService.ts";
import { createPlannedSubtasks, createPlannedSubtasksFromPlan, isPlanSummarySubtask, planSubtasks } from "./subtaskPlannerService.ts";
import { resolveMcpServers } from "./mcpServerService.ts";
import { buildLibraryContext } from "./resourceLibraryService.ts";
import { buildSkillReadAccess } from "./skillAccessService.ts";
import { isImageFile, type PreviewFolders } from "./filePreviewService.ts";
import {
  createSnapshot,
  deleteTaskSnapshots,
  diffSinceSnapshot,
  getSnapshot,
  linkSnapshotMessage,
  listTaskSnapshots,
  previewRestore,
  restoreSnapshot,
  snapshotForRun,
  SnapshotSkippedError,
  type RestorePreview,
  type SnapshotFileChange,
  type WorkspaceSnapshot,
} from "./workspaceSnapshotService.ts";
import type { AgentAdapter, PastConversation, PastMessage, TaskRuntimeContext } from "../adapters/types.ts";
import type {
  AgentDescriptor,
  AgentKind,
  AgentRequestSource,
  Approval,
  ApprovalDecision,
  AlwaysAllowRule,
  EventType,
  FileChange,
  KnowledgeEntry,
  ModelOption,
  PermissionMode,
  QueuedMessage,
  MessageQuestion,
  Task,
  UserQuestion,
  TaskEvent,
  TaskFlowSnapshot,
  TaskMessage,
  TaskRecoveryAction,
  TaskReviewDecision,
  Subtask,
  SubtaskDispatchResult,
  TaskStatus,
  Workspace,
  DomainEvent,
  MultiAgentPlan,
} from "../types.ts";

function now(): string {
  return new Date().toISOString();
}

function safeJsonParse(value: string, fallback: unknown): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function parseSplitAgentPool(raw: unknown): string[] | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : null;
  } catch {
    return null;
  }
}

function hasConversation(taskId: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM task_messages WHERE task_id = ? AND role <> 'system' AND imported = 0 LIMIT 1").get(taskId));
}

/** 新建任务时接上的旧对话（在 Xgent 外面聊的）。agentId：拥有这个对话的底座，只有它能接。 */
export type ImportedConversation = PastConversation & { agentId: string; messages: PastMessage[]; omitted: boolean };

/** 这个任务还没从旧对话复制出新对话时，返回要复制的那个对话编号。 */
function pendingImportSession(taskId: string): string | null {
  const row = db.prepare("SELECT import_source, agent_id, base_agent_id FROM tasks WHERE id = ?").get(taskId) as
    | { import_source: string | null; agent_id: string; base_agent_id: string | null }
    | undefined;
  if (!row?.import_source) return null;
  const source = safeJsonParse(row.import_source, null) as { agentId?: string; sessionId?: string; forked?: boolean } | null;
  // 换过底座的接不了，走正常的「之前对话摘要」
  if (!source?.sessionId || source.forked || source.agentId !== (row.base_agent_id ?? row.agent_id)) return null;
  return source.sessionId;
}

function savedAgentSessions(taskId: string): Record<string, string> {
  const row = db.prepare("SELECT agent_sessions FROM tasks WHERE id = ?").get(taskId) as { agent_sessions: string | null } | undefined;
  return row?.agent_sessions ? (safeJsonParse(row.agent_sessions, {}) as Record<string, string>) : {};
}

/**
 * 换 Agent 时用：这个 Agent 以前在这个任务里聊过、现在还接得上的会话。
 * since 是它上次停下的时间，之后发生的事它不知道，要补给它。
 */
function resumableSession(taskId: string, adapter: AgentAdapter, workDir: string): { sessionKey: string; since: string } | null {
  const agentId = adapter.id ?? adapter.kind;
  const sessionKey = savedAgentSessions(taskId)[agentId];
  if (!sessionKey || !adapter.hasSession?.(sessionKey, workDir)) return null;
  const last = db
    .prepare("SELECT COALESCE(finished_at, started_at) AS at FROM task_runs WHERE task_id = ? AND agent_id = ? AND session_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1")
    .get(taskId, agentId, sessionKey) as { at: string } | undefined;
  return last ? { sessionKey, since: last.at } : null;
}

/** 换 Agent：记下原来那个的会话，任务的当前会话换成接手这个的（没有就清空，不能把别人的会话交给它）。 */
function switchAgentSession(task: Task, workDir: string, nextSessionKey: string | null): void {
  const sessions = savedAgentSessions(task.id);
  // 只记确实存在的会话：占位编号、别的 Agent 留下的编号不记
  if (task.sessionKey && getAdapter(task.agentId)?.hasSession?.(task.sessionKey, workDir)) sessions[task.agentId] = task.sessionKey;
  db.prepare("UPDATE tasks SET session_key = ?, agent_sessions = ? WHERE id = ?").run(nextSessionKey, JSON.stringify(sessions), task.id);
}

/** 复制出来了：以后接着任务自己的会话聊，不再从旧对话复制。 */
function markImportForked(taskId: string): void {
  db.prepare("UPDATE tasks SET import_source = json_set(import_source, '$.forked', json('true')) WHERE id = ? AND import_source IS NOT NULL").run(taskId);
}

function autoRetryView(taskId: string): Task["autoRetry"] {
  const retry = pendingAutoRetry(taskId);
  return retry ? { at: retry.at!, attempt: retry.count, max: autoRetryDelays().length, reason: retry.reason } : null;
}

function rowToTask(row: any): Task {
  return {
    id: row.id,
    agentId: row.agent_id,
    agentKind: row.agent_kind,
    workspaceId: row.workspace_id,
    title: row.title,
    prompt: row.prompt,
    status: row.status,
    notStarted: row.status === "stopped" && !hasConversation(row.id),
    autoRetry: row.status === "failed" ? autoRetryView(row.id) : null,
    sessionKey: row.session_key,
    model: row.model ?? null,
    permissionMode: row.permission_mode ?? "supervised",
    subAgentId: row.sub_agent_id ?? null,
    budgetLimitCny: typeof row.budget_limit_cny === "number" ? row.budget_limit_cny : row.budget_limit_cny == null ? null : Number(row.budget_limit_cny),
    autoAdvancePlan: Boolean(row.auto_advance_plan),
    failoverPolicy: parseFailoverPolicy(row.failover_policy),
    splitAgentPool: parseSplitAgentPool(row.split_agent_pool),
    // plan_mode 存的是开启时刻的毫秒时间戳，0 表示关闭。
    planMode: Number(row.plan_mode) > 0,
    planModeSince: Number(row.plan_mode) > 0 ? new Date(Number(row.plan_mode)).toISOString() : null,
    worktreePath: row.worktree_path ?? null,
    worktreeBranch: row.worktree_branch ?? null,
    worktreeBase: row.worktree_base ?? null,
    pinnedAt: row.pinned_at ?? null,
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToEvent(row: any): TaskEvent {
  return { id: row.id, taskId: row.task_id, type: row.type, payload: JSON.parse(row.payload), createdAt: row.created_at };
}

function rowToMessage(row: any): TaskMessage {
  return {
    id: row.id,
    taskId: row.task_id,
    role: row.role,
    content: row.content,
    images: safeJsonParse(row.images ?? "[]", []) as string[],
    createdAt: row.created_at,
    questions: parseJsonColumn<MessageQuestion[]>(row.questions),
  };
}

function rowToFileChange(row: any): FileChange {
  return { id: row.id, taskId: row.task_id, path: row.path, action: row.action, diff: row.diff, createdAt: row.created_at };
}

function rowToApproval(row: any): Approval {
  return {
    id: row.id,
    taskId: row.task_id,
    command: row.command,
    cwd: row.cwd,
    riskLevel: row.risk_level,
    reason: row.reason,
    status: row.status,
    note: row.note,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    questions: parseJsonColumn<UserQuestion[]>(row.questions),
    answers: parseJsonColumn<Record<string, string[]>>(row.answers),
    ...(row.once_only ? { onceOnly: true } : {}),
  };
}

/** 只留有标题的问题、只要字符串选项，最多 5 个问题、每个 8 个选项。 */
function cleanMessageQuestions(raw: unknown): MessageQuestion[] | null {
  if (!Array.isArray(raw)) return null;
  const list = raw
    .map((item) => ({
      title: String(item?.title ?? "").trim().slice(0, 500),
      options: Array.isArray(item?.options)
        ? item.options.map((o: unknown) => String(o ?? "").trim().slice(0, 200)).filter(Boolean).slice(0, 8)
        : null,
    }))
    .filter((item) => item.title)
    .slice(0, 5);
  return list.length ? list : null;
}

function parseJsonColumn<T>(text: unknown): T | null {
  if (typeof text !== "string" || !text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** 把回答整理干净：只留问过的问题、只要字符串、去空；密码类的另存一份打码的给记录用。 */
export function normalizeAnswers(questions: UserQuestion[], raw: unknown): { real: Record<string, string[]>; stored: Record<string, string[]> } {
  const real: Record<string, string[]> = {};
  const stored: Record<string, string[]> = {};
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  for (const question of questions) {
    const value = input[question.id];
    const list = (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])
      .map((item) => String(item).trim())
      .filter(Boolean)
      .slice(0, question.multiple ? 50 : 1)
      .map((item) => item.slice(0, 4000));
    const name = question.header || question.question;
    if (question.required && list.length === 0) throw new Error(`「${name}」还没回答`);
    if (question.numeric && list.some((item) => !Number.isFinite(Number(item)))) throw new Error(`「${name}」要填数字`);
    real[question.id] = list;
    stored[question.id] = question.secret && list.length ? ["（已填写，不保存）"] : list;
  }
  return { real, stored };
}

const PLAN_MODE_INSTRUCTION = [
  "【计划模式】这一轮只做调研和规划：",
  "- 可以读文件、搜索代码、运行只读命令来了解现状；",
  "- 不要创建、修改、删除任何文件，不要安装依赖，不要执行任何有副作用的命令；",
  "- 最后输出一份分步骤的执行计划（要改哪些文件、怎么改、怎么验证），然后停下，等用户批准后再动手。",
].join("\n");

/**
 * 会续接自己会话的 Agent（CLI 自己记得前文）：接着聊时，工作区长期上下文 / Skill / 工具说明没变就不再整段重发，
 * 知识条目只补发这个会话里没发过的。每隔 CONTEXT_FULL_RESEND_EVERY 轮完整重发一次，防止 CLI 自动压缩历史后忘了约束。
 * 设 AGENTHUB_CONTEXT_RESEND=always 可以退回每轮都整段发。DeepSeek 只有会话号是 session- 开头时才真的续接。
 */
const SESSION_CONTEXT_KINDS = new Set<string>(["claude-code", "codebuddy", "codex", "antigravity", "openclaw", "deepseek-harness", "mock"]);
const CONTEXT_FULL_RESEND_EVERY = 5;
const SAME_CONTEXT_NOTE = "（和本对话前面发过的一样：工作区长期上下文、Skill / 工具说明都没有变化，这里不再重复，请继续照它们执行。）";
const MAX_SENT_CONTEXT_RECORDS = 500;

interface SentContextRecord {
  fingerprint: string;
  knowledge: Set<string>;
  turnsSinceFull: number;
}

export const PLAN_APPROVED_MESSAGE = "计划已批准，请按上面的计划开始执行。";

/**
 * AI 智能拆分建任务时，第一轮不再调用总管家 Agent（原来让它「只统筹、说几句对齐要点」，
 * 那几句子任务收不到，白花一整轮额度，子任务还得等它跑完才开始）。现在直接在对话里记一条计划说明，
 * 然后按计划派发子任务；拆分思路来自规划那一次调用。
 */
function buildPlanStartNote(plan: MultiAgentPlan, allSubtasks: Subtask[], coordinatorName: string): string {
  const subtasks = allSubtasks.filter((subtask) => !isPlanSummarySubtask(subtask));
  const hasSummary = allSubtasks.some((subtask) => isPlanSummarySubtask(subtask));
  const lines = subtasks.map((subtask, index) => {
    const agentName = subtask.assignedAgentId ? getAdapter(subtask.assignedAgentId)?.name ?? subtask.assignedAgentId : "未指定";
    return `${index + 1}. ${subtask.title}（${agentName}）`;
  });
  return [
    `已拆成 ${subtasks.length} 个子任务，依赖满足的会同时派给各自的 Agent 去做${hasSummary ? `，全部完成后交给 ${coordinatorName} 汇总` : ""}：`,
    ...lines,
    plan.reasoning ? `\n拆分思路：${plan.reasoning}` : null,
  ]
    .filter((line) => line !== null)
    .join("\n");
}

/** 一个任务里最多同时跑几个子任务；0 / 不设 = 不限制。 */
const MAX_PARALLEL_SUBTASKS = Math.max(0, Math.floor(Number(process.env.AGENTHUB_MAX_PARALLEL_SUBTASKS) || 0));
const IN_PROGRESS_RUN_STATUSES = new Set(["queued", "waiting", "running", "needs_approval"]);

interface ActiveRun {
  adapter: AgentAdapter;
  ctx: TaskRuntimeContext;
}

function clipText(text: string, length: number): string {
  return text.length > length ? `${text.slice(0, length)}\n…（后面省略）` : text;
}

/** 建任务没写名称也没写需求时的名称：工作区名字；已经有同名任务就依次试「名字 1」「名字 2」…… */
function uniqueTaskTitle(base: string): string {
  const name = base.trim() || "新任务";
  const taken = new Set((db.prepare("SELECT title FROM tasks WHERE title = ? OR title LIKE ?").all(name, `${name} %`) as { title: string }[]).map((row) => row.title));
  if (!taken.has(name)) return name;
  for (let index = 1; ; index += 1) if (!taken.has(`${name} ${index}`)) return `${name} ${index}`;
}

/** 长粘贴放回去的方式看 Agent 能不能自己读本机文件（能执行命令的 CLI Agent 都能）。 */
function pasteOptions(adapter: AgentAdapter): { canReadFiles: boolean } {
  return { canReadFiles: getRuntimeProfile(adapter.kind).canExecuteCommands };
}

/** Xgent 自己以用户身份记下的提示（派发子任务、交给汇总、重启后接着做），不是用户真的说的话。 */
function isDispatchNotice(content: string): boolean {
  return /^(派发子任务给 |所有子任务都完成了，交给 |（Xgent 服务刚才重启了|自动重试（第 )/.test(content.trim());
}

function clipTitle(text: string, length = 72): string {
  const clean = text.trim().replace(/\s+/g, " ");
  return clean.length > length ? `${clean.slice(0, length - 3)}...` : clean;
}

interface PendingApproval {
  taskId: string;
  resolve: (v: { decision: ApprovalDecision; note: string | null; answers?: Record<string, string[]> }) => void;
}

interface CachedOptions {
  value: ModelOption[];
  expiresAt: number;
  promise?: Promise<ModelOption[]>;
}

const OPTION_CACHE_TTL_MS = 5 * 60 * 1000;
const EMPTY_OPTION_CACHE_TTL_MS = 15 * 1000;
const OPTION_LOAD_TIMEOUT_MS = 45_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`${label} 加载超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (err) => {
        clearTimeout(timeout);
        reject(err);
      }
    );
  });
}

/** 任务原来用的 Agent 不在了（账号或自定义 Agent 被删）：告诉用户可以换一个，而不是只报"未知 agent"。 */
function missingAgentMessage(agentId: string): string {
  return `这个任务原来用的 Agent（${agentId}）已经被删除了。可以在任务页点「切换 Agent」，换一个 Agent 继续。`;
}

/** 本机 CLI 类 Agent 要在工作区文件夹里跑；文件夹不在了就返回给用户看的说明，否则返回 null。纯 API 类 Agent 不受影响。 */
function missingWorkspaceMessage(kind: AgentKind, workspacePath: string): string | null {
  const runtime = runtimeKindFromAgentKind(kind);
  if (runtime !== "cli" && runtime !== "custom") return null;
  if (fs.existsSync(workspacePath)) return null;
  return `工作区文件夹不存在：${workspacePath}。它可能被移动、改名或删除了。请把文件夹放回原处，或在左侧工作区里删掉它、用新路径重新添加后再试。`;
}

class TaskManager {
  private pendingApprovals = new Map<string, PendingApproval>();
  /** 每个任务当前正在跑的每一轮（并行子任务会有好几轮）：停止时逐个停，算任务状态时看还有没有别的在跑。 */
  private activeRuns = new Map<string, Map<string, ActiveRun>>();
  private stoppers = new Map<string, () => void>();
  private modelCache = new Map<string, CachedOptions>();
  private subAgentCache = new Map<string, CachedOptions>();
  /** 重试 / 重做拆分任务时要附在子任务指令后面的话（恢复说明、修改要求）：按子任务 id 记着，下次派发时附上，用一次就清掉。 */
  private retryNotes = new Map<string, string>();
  /** 会话号 → 这个会话里已经发过的背景（见 SESSION_CONTEXT_KINDS）。只在内存里：服务重启后第一轮会完整重发。 */
  private sentContext = new Map<string, SentContextRecord>();
  private skillReaders = new Map<string, { taskId: string; close(): void }>();
  /** 服务重启时还在跑的拆分子任务（任务 id → 子任务 id），给「重启后自动接着做」逐个接上用。 */
  private interruptedSubtasks = new Map<string, string[]>();
  /** 用户点了停止、还没停完的那些轮 */
  private stoppingRuns = new Set<string>();

  // ---- listAgents / listWorkspaces：与 adapter registry / workspace store 对接 ----
  listAgents(): AgentDescriptor[] {
    const descriptors = listAdapters().filter((adapter) => {
      const agentId = adapter.id ?? adapter.kind;
      return isProtectedAgent(agentId) || !isAgentHidden(agentId);
    }).map(toDescriptor);
    for (const descriptor of descriptors) syncAgentDescriptor(descriptor);
    return descriptors;
  }

  /** 被删掉（隐藏）的内置 Agent，给「新增 Agent」页显示恢复按钮。 */
  listHiddenAgents(): AgentDescriptor[] {
    return listAdapters()
      .filter((adapter) => !adapter.id && !isProtectedAgent(adapter.kind) && isAgentHidden(adapter.kind))
      .map(toDescriptor);
  }

  restoreAgent(agentId: string): AgentDescriptor {
    const adapter = this.listHiddenAgents().find((agent) => agent.id === agentId);
    if (!adapter) throw new Error("这个内置底座没有被删除，不需要恢复");
    unhideAgent(agentId);
    this.invalidateOptions(agentId);
    const restored = this.listAgents().find((agent) => agent.id === agentId);
    if (!restored) throw new Error("恢复失败");
    return restored;
  }

  private async cachedOptions(
    cache: Map<string, CachedOptions>,
    key: string,
    refresh: boolean,
    load: () => Promise<ModelOption[]>
  ): Promise<ModelOption[]> {
    const nowMs = Date.now();
    const cached = cache.get(key);
    if (!refresh && cached && cached.expiresAt > nowMs) return cached.value;
    if (!refresh && cached?.promise) return cached.promise;

    const promise = withTimeout(load(), OPTION_LOAD_TIMEOUT_MS, key)
      .then((value) => {
        cache.set(key, { value, expiresAt: Date.now() + (value.length > 0 ? OPTION_CACHE_TTL_MS : EMPTY_OPTION_CACHE_TTL_MS) });
        return value;
      })
      .catch((err) => {
        cache.set(key, { value: cached?.value ?? [], expiresAt: Date.now() + EMPTY_OPTION_CACHE_TTL_MS });
        throw err;
      });

    cache.set(key, { value: cached?.value ?? [], expiresAt: 0, promise });
    return promise;
  }

  async listModels(agentId: string, refresh = false): Promise<ModelOption[]> {
    const adapter = getAdapter(agentId);
    if (!adapter?.listModels) return [];
    return this.cachedOptions(this.modelCache, agentId, refresh, () => adapter.listModels!()).catch(() => []);
  }

  async listSubAgents(agentId: string, refresh = false): Promise<ModelOption[]> {
    const adapter = getAdapter(agentId);
    if (!adapter?.listSubAgents) return [];
    return this.cachedOptions(this.subAgentCache, agentId, refresh, () => adapter.listSubAgents!()).catch(() => []);
  }

  invalidateOptions(agentId: string): void {
    this.modelCache.delete(agentId);
    forgetAutoModel(agentId);
    this.subAgentCache.delete(agentId);
  }

  async getUsageSummary(agentId: string, refresh = false): Promise<string | null> {
    const adapter = getAdapter(agentId);
    if (!adapter?.getUsageSummary) return null;
    try {
      return await adapter.getUsageSummary({ refresh });
    } catch {
      return null;
    }
  }

  listWorkspaces(): Workspace[] {
    return listWorkspaceRecords();
  }

  listTasks(): Task[] {
    const rows = db.prepare("SELECT * FROM tasks ORDER BY updated_at DESC, rowid DESC").all() as any[];
    return rows.map(rowToTask);
  }

  getTask(taskId: string): Task | undefined {
    const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
    return row ? rowToTask(row) : undefined;
  }

  renameTask(taskId: string, title: string, actor: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    const nextTitle = title.trim().slice(0, 160);
    if (!nextTitle) throw new Error("任务名称不能为空");
    if (nextTitle === task.title) return task;

    const updatedAt = now();
    db.prepare("UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?").run(nextTitle, updatedAt, taskId);
    recordAudit({ actor, agentId: task.agentId, taskId, action: "rename_task", detail: { from: task.title, to: nextTitle } });
    bus.emit("dashboard", { kind: "task_updated", taskId, title: nextTitle, updatedAt });
    return this.getTask(taskId)!;
  }

  /**
   * 置顶 / 取消置顶、归档 / 取消归档。归档会顺带取消置顶；正在跑或等审批的任务不能归档。
   * 不改 updated_at：列表按最近活动排序，点一下置顶不该让它跳到最上面以外的位置。
   */
  setTaskFlags(taskId: string, flags: { pinned?: boolean; archived?: boolean }, actor: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    let pinnedAt = task.pinnedAt;
    let archivedAt = task.archivedAt;
    if (flags.archived === true && !archivedAt) {
      if (task.status === "running" || task.status === "needs_approval") throw new Error("任务还在跑，先停下或等它做完再归档");
      archivedAt = now();
      pinnedAt = null;
    } else if (flags.archived === false) {
      archivedAt = null;
    }
    if (flags.pinned === true && !pinnedAt) {
      pinnedAt = now();
      archivedAt = null;
    } else if (flags.pinned === false) {
      pinnedAt = null;
    }
    if (pinnedAt === task.pinnedAt && archivedAt === task.archivedAt) return task;
    db.prepare("UPDATE tasks SET pinned_at = ?, archived_at = ? WHERE id = ?").run(pinnedAt, archivedAt, taskId);
    recordAudit({ actor, agentId: task.agentId, taskId, action: "set_task_flags", detail: { pinned: Boolean(pinnedAt), archived: Boolean(archivedAt) } });
    bus.emit("dashboard", { kind: "task_updated", taskId, pinnedAt, archivedAt });
    return this.getTask(taskId)!;
  }

  listMessages(taskId: string): TaskMessage[] {
    const rows = db.prepare("SELECT * FROM task_messages WHERE task_id = ? ORDER BY created_at ASC, rowid ASC").all(taskId) as any[];
    return rows.map(rowToMessage);
  }

  listEvents(taskId: string): TaskEvent[] {
    flushTaskOutput(taskId);
    const rows = db.prepare("SELECT * FROM task_events WHERE task_id = ? ORDER BY created_at ASC, rowid ASC").all(taskId) as any[];
    return rows.map(rowToEvent);
  }

  listDomainEvents(taskId: string): DomainEvent[] {
    flushTaskOutput(taskId);
    const rows = db.prepare("SELECT * FROM domain_events WHERE task_id = ? ORDER BY created_at ASC, rowid ASC").all(taskId) as any[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      version: row.version,
      taskId: row.task_id,
      runId: row.run_id,
      legacyType: row.legacy_type,
      payload: JSON.parse(row.payload),
      createdAt: row.created_at,
    }));
  }

  getFlowSnapshot(taskId: string): TaskFlowSnapshot | undefined {
    const task = this.getTask(taskId);
    if (!task) return undefined;
    const runs = listTaskRuns(taskId);
    return {
      task,
      subtasks: listSubtasks(taskId),
      runs,
      artifacts: listArtifacts(taskId),
      agentRequests: orchestrator.listAgentRequests(taskId),
      recoveryActions: listTaskRecoveryActions(taskId),
      reviewDecisions: listTaskReviewDecisions(taskId),
      runCheckpoints: Object.fromEntries(runs.map((run) => [run.id, orchestrator.listRunCheckpoints(run.id)])),
      domainEvents: this.listDomainEvents(taskId),
    };
  }

  listApprovals(taskId?: string): Approval[] {
    const rows = taskId
      ? (db.prepare("SELECT * FROM approvals WHERE task_id = ? ORDER BY created_at ASC, rowid ASC").all(taskId) as any[])
      : (db.prepare("SELECT * FROM approvals ORDER BY created_at DESC, rowid DESC").all() as any[]);
    return rows.map(rowToApproval);
  }

  listAlwaysAllowRules(): AlwaysAllowRule[] {
    return listAlwaysAllowRules();
  }

  listRecoveryActions(taskId?: string): TaskRecoveryAction[] {
    return listTaskRecoveryActions(taskId);
  }

  listReviewDecisions(taskId?: string): TaskReviewDecision[] {
    return listTaskReviewDecisions(taskId);
  }

  deleteAlwaysAllowRule(ruleId: string, actor: string): AlwaysAllowRule {
    const rule = deleteAlwaysAllowRule(ruleId);
    if (!rule) throw new Error(`未知总是允许规则: ${ruleId}`);
    recordAudit({
      actor,
      agentId: rule.agentId,
      taskId: null,
      action: "delete_always_allow_rule",
      detail: { ruleId: rule.id, workspaceId: rule.workspaceId, pattern: rule.pattern },
    });
    return rule;
  }

  // ---- getDiff / getFiles：统一从 file_changes 表读取，不关心具体 adapter ----
  getFiles(taskId: string): FileChange[] {
    const rows = db.prepare("SELECT * FROM file_changes WHERE task_id = ? ORDER BY created_at ASC, rowid ASC").all(taskId) as any[];
    return rows.map(rowToFileChange);
  }

  getDiff(taskId: string): string {
    const files = this.getFiles(taskId);
    return files
      .filter((f) => f.diff)
      .map((f) => f.diff)
      .join("\n");
  }

  private createCtx(
    task: Task,
    runId?: string,
    turnText?: string,
    /** continuing：这一轮是接着任务原来的会话聊（continueTask），背景没变时可以不重发。 */
    opts: { subtask?: Subtask; agentName?: string; continuing?: boolean } = {}
  ): TaskRuntimeContext {
    // 并行子任务各用各的运行标识和会话，不能共用、也不能改写主任务的会话（汇总那一轮还要接着主任务的会话聊）。
    const subtaskRun = opts.subtask ?? null;
    const forkSessionId = !subtaskRun && !task.sessionKey ? pendingImportSession(task.id) : null;
    const taskStillExists = () => Boolean(db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(task.id));
    const workspace = getWorkspace(task.workspaceId);
    const workDir = task.worktreePath ?? workspace?.path ?? process.cwd();
    let workspacePrompt: string | null = null;
    try {
      const prompt = getWorkspacePrompt(task.workspaceId).content.trim();
      workspacePrompt = prompt || null;
    } catch {
      workspacePrompt = null;
    }
    // 知识组 / MCP / 工具 / Skill 统一取"工作区配置 ∪ 角色默认"；Skill/工具跟工作区长期上下文放在一起，
    // 所有走 buildWorkspacePrompt 的 adapter 都能自动带上。
    const turnQuery = turnText?.trim() || task.prompt;
    const resources = resolveEffectiveResources(task);
    const skillAccess = runId && getAdapter(task.agentId)?.supportsMcp ? buildSkillReadAccess(resources.skillIds) : null;
    if (runId && skillAccess) {
      this.skillReaders.get(runId)?.close();
      this.skillReaders.set(runId, { taskId: task.id, close: skillAccess.close });
    }
    const libraryContext = buildLibraryContext(resources, turnQuery);
    if (libraryContext) workspacePrompt = [workspacePrompt, libraryContext].filter(Boolean).join("\n\n");
    let workspaceKnowledge = selectTurnKnowledge(resources.knowledgeGroupIds, turnQuery, 5);
    const sentContext = subtaskRun ? null : this.dedupeSessionContext(task, opts.continuing === true, workspacePrompt, workspaceKnowledge);
    if (sentContext) {
      workspacePrompt = sentContext.workspacePrompt;
      workspaceKnowledge = sentContext.knowledge;
      if (opts.continuing && task.sessionKey) this.rememberSentContext(task.sessionKey, sentContext.record);
    }
    // Per-turn capabilities must always be fresh without defeating background-context deduplication.
    if (skillAccess?.prompt) workspacePrompt = [workspacePrompt, skillAccess.prompt].filter(Boolean).join("\n\n");
    // 计划模式的要求每轮都发（不参与上面的去重）：只靠提示词约束的 Agent 每轮都得看到。
    if (task.planMode) workspacePrompt = [workspacePrompt, PLAN_MODE_INSTRUCTION].filter(Boolean).join("\n\n");

    const insertEvent = (type: EventType, payload: unknown) => {
      if (!taskStillExists()) return;
      try {
        emitTaskEvent({ taskId: task.id, type, payload, runId });
      } catch (err) {
        if (!taskStillExists()) return;
        throw err;
      }
    };

    // 「正在写的回复」按这一轮区分，并行子任务各写各的
    const draftChannel = `task:${task.id}`;
    const draftKey = runId ?? task.id;
    const draftLabel = subtaskRun ? `${subtaskRun.title} · ${opts.agentName ?? task.agentId}` : undefined;

    const addMessage = (role: "user" | "agent" | "system", content: string, images: string[] = [], questions: MessageQuestion[] | null = null) => {
      if (!taskStillExists()) return;
      const id = nanoid();
      const createdAt = now();
      try {
        db.prepare("INSERT INTO task_messages (id, task_id, role, content, images, questions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
          id,
          task.id,
          role,
          content,
          JSON.stringify(images),
          questions?.length ? JSON.stringify(questions) : null,
          createdAt
        );
      } catch (err) {
        if (!taskStillExists()) return;
        throw err;
      }
      insertEvent("message", { id, role, content, images, ...(questions?.length ? { questions } : {}) });
    };

    if (runId && skillAccess) {
      for (const message of skillAccess.warnings) insertEvent("log", { message });
      if (skillAccess.server) insertEvent("log", { message: "已为工作区和 Agent 勾选的 Skill 开启专用只读文件工具；未增加可写目录" });
    }

    if (task.planMode && runId && !getAdapter(task.agentId)?.enforcesPlanMode) {
      insertEvent("log", { message: "计划模式：这个 Agent 没有原生只读机制，只能靠指令约束它这一轮不改文件，不能完全保证" });
    }

    return {
      taskId: task.id,
      runtimeKey: subtaskRun ? `${task.id}:${subtaskRun.id}` : task.id,
      agentId: task.agentId,
      workspaceId: task.workspaceId,
      workspacePath: workDir,
      // 单独分支目录：把工作区本身换成这个目录，额外开放的目录照旧
      workspaceAccessPaths: task.worktreePath
        ? [workDir, ...(workspace?.accessPaths ?? []).filter((item) => item !== workspace?.path)]
        : workspace?.accessPaths ?? (workspace?.path ? [workspace.path] : [process.cwd()]),
      workspacePrompt,
      workspaceKnowledge,
      sessionKey: subtaskRun ? null : task.sessionKey,
      forkSessionId,
      model: task.model,
      permissionMode: task.permissionMode,
      planMode: task.planMode,
      subAgentId: task.subAgentId,
      budgetLimitCny: task.budgetLimitCny,
      mcpServers: [...resolveMcpServers(resources.mcpServerIds, { workspacePath: workDir }), ...(skillAccess?.server ? [skillAccess.server] : [])],

      log: (message: string) => insertEvent("log", { message }),
      terminal: (chunk: string) => appendTaskOutput({ taskId: task.id, runId, chunk }),
      // 并行时几个子任务的回复会交错出现在对话里，前面标上是哪个子任务、哪个 Agent。
      replyDelta: (delta: string, options?: { restart?: boolean }) => {
        if (taskStillExists()) replyDrafts.push(draftChannel, draftKey, delta, { ...options, label: draftLabel });
      },
      agentMessage: (content: string, extra?: { questions?: MessageQuestion[] }) => {
        addMessage(
          "agent",
          subtaskRun ? `【${subtaskRun.title} · ${opts.agentName ?? task.agentId}】\n${content}` : content,
          [],
          // 并行子任务里的提问不做成按钮：点了会发给主任务，对不上是哪个子任务问的。
          subtaskRun ? null : cleanMessageQuestions(extra?.questions)
        );
        // 整段消息先到，再撤掉正在写的气泡，页面上不会闪一下空白
        replyDrafts.take(draftChannel, draftKey);
      },
      fileChange: (path: string, action: FileChange["action"], diff?: string) => {
        if (!taskStillExists()) return;
        try {
          this.saveFileChange(task.id, runId, { path, action, diff });
        } catch (err) {
          if (!taskStillExists()) return;
          throw err;
        }
      },

      requestApproval: ({ command, cwd, riskLevel, reason, onceOnly }) => {
        if (!taskStillExists()) return Promise.resolve({ decision: "deny" as ApprovalDecision, note: "任务已删除" });
        const id = nanoid();
        const createdAt = now();
        // 没说具体要做什么的请求（只有「Bash」这种标题）不拿规则去匹配：哪怕以前有人对「Bash」点过总是允许
        const matchedRule = onceOnly ? undefined : findMatchingAlwaysAllowRule({ workspaceId: task.workspaceId, agentId: task.agentId, command });
        if (matchedRule) {
          const note = `命中总是允许规则：${matchedRule.pattern}`;
          try {
            db.prepare(
              "INSERT INTO approvals (id, task_id, command, cwd, risk_level, reason, status, note, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, 'always_allowed', ?, ?, ?)"
            ).run(id, task.id, command, cwd, riskLevel, reason, note, createdAt, createdAt);
          } catch (err) {
            if (!taskStillExists()) return Promise.resolve({ decision: "deny" as ApprovalDecision, note: "任务已删除" });
            throw err;
          }
          const approval: Approval = {
            id,
            taskId: task.id,
            command,
            cwd,
            riskLevel,
            reason,
            status: "always_allowed",
            note,
            createdAt,
            resolvedAt: createdAt,
          };
          insertEvent("approval_resolved", approval);
          bus.publishApproval(task.id, approval);
          recordAudit({
            actor: "system",
            agentId: task.agentId,
            taskId: task.id,
            action: "approval_auto_allowed",
            detail: { approvalId: id, ruleId: matchedRule.id, pattern: matchedRule.pattern, command },
          });
          return Promise.resolve({ decision: "approve_always" as ApprovalDecision, note });
        }
        try {
          db.prepare(
            "INSERT INTO approvals (id, task_id, command, cwd, risk_level, reason, status, created_at, once_only) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)"
          ).run(id, task.id, command, cwd, riskLevel, reason, createdAt, onceOnly ? 1 : 0);
        } catch (err) {
          if (!taskStillExists()) return Promise.resolve({ decision: "deny" as ApprovalDecision, note: "任务已删除" });
          throw err;
        }
        this.setStatus(task.id, "needs_approval", runId);
        const approval: Approval = {
          id,
          taskId: task.id,
          command,
          cwd,
          riskLevel,
          reason,
          status: "pending",
          note: null,
          createdAt,
          resolvedAt: null,
          ...(onceOnly ? { onceOnly: true } : {}),
        };
        insertEvent("approval_requested", approval);
        bus.publishApproval(task.id, approval);
        createNotification({
          level: riskLevel === "high" ? "danger" : "warn",
          title: riskLevel === "high" ? "高风险命令待审批" : "命令待审批",
          detail: command,
          taskId: task.id,
          source: "approval",
          sourceKey: `approval:${id}`,
        });

        return new Promise((resolve) => {
          this.pendingApprovals.set(id, { taskId: task.id, resolve });
        });
      },

      cancelPendingApprovals: (note: string) => this.cancelPendingApprovals(task.id, note),

      // Agent 问你问题：存成一条带问题的审批，界面上显示成问答卡片。
      askUser: ({ title, reason, questions }) => {
        if (!taskStillExists() || questions.length === 0) return Promise.resolve(null);
        const id = nanoid();
        const createdAt = now();
        const command = title.slice(0, 500) || "Agent 想问你几个问题";
        const cwd = workspace?.path ?? "";
        try {
          db.prepare(
            "INSERT INTO approvals (id, task_id, command, cwd, risk_level, reason, status, questions, created_at) VALUES (?, ?, ?, ?, 'low', ?, 'pending', ?, ?)"
          ).run(id, task.id, command, cwd, reason, JSON.stringify(questions), createdAt);
        } catch (err) {
          if (!taskStillExists()) return Promise.resolve(null);
          throw err;
        }
        this.setStatus(task.id, "needs_approval", runId);
        const approval: Approval = {
          id,
          taskId: task.id,
          command,
          cwd,
          riskLevel: "low",
          reason,
          status: "pending",
          note: null,
          createdAt,
          resolvedAt: null,
          questions,
          answers: null,
        };
        insertEvent("approval_requested", approval);
        bus.publishApproval(task.id, approval);
        createNotification({
          level: "warn",
          title: "Agent 在问你问题",
          detail: questions.map((q) => q.question).join(" / ").slice(0, 300),
          taskId: task.id,
          source: "approval",
          sourceKey: `approval:${id}`,
        });
        return new Promise((resolve) => {
          this.pendingApprovals.set(id, {
            taskId: task.id,
            resolve: ({ decision, answers }) => resolve(decision === "deny" ? null : answers ?? {}),
          });
        });
      },
      setStatus: (status, reason) => this.setStatus(task.id, status, runId, status === "failed" ? reason : null),
      setSessionKey: (sessionKey: string) => {
        // 复制旧对话时如果回报的还是原编号，不能记成任务的会话：下一轮会直接改到原对话上
        if (forkSessionId && sessionKey === forkSessionId) return;
        if (sentContext) this.rememberSentContext(sessionKey, sentContext.record);
        if (!subtaskRun) db.prepare("UPDATE tasks SET session_key = ? WHERE id = ?").run(sessionKey, task.id);
        if (forkSessionId) markImportForked(task.id);
        syncRunSessionKey(task.id, sessionKey, runId);
      },
      reportModel: (model: string) => {
        if (!runId || !model.trim() || !taskStillExists()) return;
        db.prepare("UPDATE task_runs SET model = ? WHERE id = ? AND (model IS NULL OR model = '')").run(model.trim(), runId);
      },
      reportUsage: (raw: unknown) => {
        const usage = normalizeUsage(raw);
        if (!runId || !usage || !taskStillExists()) return;
        addRunUsage(runId, usage);
      },
      // 并行子任务各开各的会话，不拿主任务的对话去重建。
      previousMessages: subtaskRun ? undefined : () => this.previousConversation(task.id),
    };
  }

  /**
   * 会续接会话的 Agent：算出这一轮真正要发的背景。接着同一个会话、背景指纹没变、离上次完整发不到 CONTEXT_FULL_RESEND_EVERY 轮时，
   * 长期上下文换成一句「同前」，知识条目只留这个会话里没发过的；否则整段发。不适用的 Agent 返回 null（照原样发）。
   */
  private dedupeSessionContext(
    task: Task,
    continuing: boolean,
    workspacePrompt: string | null,
    knowledge: KnowledgeEntry[]
  ): { workspacePrompt: string | null; knowledge: KnowledgeEntry[]; record: SentContextRecord } | null {
    if (process.env.AGENTHUB_CONTEXT_RESEND === "always") return null;
    const kind = getAdapter(task.agentId)?.kind;
    if (!kind || !SESSION_CONTEXT_KINDS.has(kind)) return null;
    const fingerprint = crypto.createHash("sha1").update(workspacePrompt ?? "").digest("hex");
    const keys = knowledge.map((entry) => `${entry.id}:${entry.updatedAt}`);
    const resumes = Boolean(task.sessionKey) && (kind !== "deepseek-harness" || task.sessionKey!.startsWith("session-"));
    const previous = continuing && resumes ? this.sentContext.get(task.sessionKey!) : undefined;
    if (previous && previous.fingerprint === fingerprint && previous.turnsSinceFull < CONTEXT_FULL_RESEND_EVERY) {
      return {
        workspacePrompt: workspacePrompt ? SAME_CONTEXT_NOTE : null,
        knowledge: knowledge.filter((_entry, index) => !previous.knowledge.has(keys[index]!)),
        record: { fingerprint, knowledge: new Set([...previous.knowledge, ...keys]), turnsSinceFull: previous.turnsSinceFull + 1 },
      };
    }
    return { workspacePrompt, knowledge, record: { fingerprint, knowledge: new Set(keys), turnsSinceFull: 0 } };
  }

  private rememberSentContext(sessionKey: string, record: SentContextRecord): void {
    this.sentContext.delete(sessionKey);
    this.sentContext.set(sessionKey, record);
    while (this.sentContext.size > MAX_SENT_CONTEXT_RECORDS) {
      const oldest = this.sentContext.keys().next().value;
      if (oldest === undefined) break;
      this.sentContext.delete(oldest);
    }
  }

  /**
   * 纯对话类 Agent 重建历史用：用户说的话和 Agent 的回复（不含 Xgent 自己代用户记的派发提示），
   * 去掉末尾还没有回复的用户消息（就是这一轮刚发的那条）。条数、字数由 Agent 那边再截。
   */
  private previousConversation(taskId: string): Array<{ role: "user" | "assistant"; content: string }> {
    const items = this.listMessages(taskId)
      .filter((message) => (message.role === "user" && !isDispatchNotice(message.content)) || message.role === "agent")
      .map((message) => ({ role: message.role === "user" ? ("user" as const) : ("assistant" as const), content: message.content }));
    while (items.length && items[items.length - 1]!.role === "user") items.pop();
    return items.slice(-60);
  }

  private setStatus(taskId: string, status: TaskStatus, runId?: string, error?: string | null) {
    if (["review", "done", "failed", "stopped"].includes(status)) {
      for (const [id, access] of this.skillReaders) {
        if (access.taskId === taskId && (!runId || id === runId)) { access.close(); this.skillReaders.delete(id); }
      }
    }
    if (runId && (status === "review" || status === "done")) {
      const reply = this.lastAgentReply(runId).replace(/^【[^】]+】\s*/, "").trim();
      // Some CLIs return an end_turn/exit 0 with only a quota error. Do not
      // accept that short provider rejection as a completed subtask.
      if (reply.length < 1200 && /^(?:⚠️?\s*)?(?:you[’']?ve hit your|you have hit your|you exceeded your current quota|insufficient_quota|quota (?:exceeded|exhausted)|resource_exhausted|Verification Required|FAILED_PRECONDITION|PERMISSION_DENIED)/i.test(reply)) {
        const rejection = classifyFailoverError(reply);
        if (rejection) { status = "failed"; error = reply; }
      }
    }
    if (runId && status === "failed") {
      const failure = explainFailure(error, this.lastAgentReply(runId));
      const retries = this.planAutoRetry(taskId, runId, failure);
      error = retries ? `${failure.reason}（已自动重试 ${retries} 次）` : failure.reason;
    }
    orchestrator.updateRunStatus({ taskId, status, runId, error });

    // 还有别的子任务在跑：任务整体仍是"运行中"（有在等审批的就是"待审批"），不能因为其中一个跑完就进复核；
    // 但这一个跑完可能让后面的子任务依赖满足了，马上派出去。
    const others = this.otherActiveRunStatuses(taskId, runId);
    if (others.length > 0) {
      const effective: TaskStatus = status === "needs_approval" || others.includes("needs_approval") ? "needs_approval" : "running";
      db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?").run(effective, now(), taskId);
      emitTaskStatusChanged({
        taskId,
        status: effective,
        runId,
        payload: error ? { status: effective, runStatus: status, error } : { status: effective, runStatus: status },
      });
      if (status === "review" || status === "done") this.maybeAutoAdvancePlan(taskId);
      return;
    }

    const aggregate = this.resolveAggregateStatus(taskId, status);
    db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?").run(aggregate.status, now(), taskId);
    emitTaskStatusChanged({
      taskId,
      status: aggregate.status,
      runId,
      payload: error ? { status: aggregate.status, runStatus: status, error } : { status: aggregate.status, runStatus: status },
    });
    if (aggregate.nextRunnableSubtask) this.recordSubtaskReady(taskId, aggregate.nextRunnableSubtask, runId);
    this.recordStatusSideEffects(taskId, aggregate.status, error, aggregate.nextRunnableSubtask);
    if (aggregate.nextRunnableSubtask) this.maybeAutoAdvancePlan(taskId);
  }

  /** 失败的这一步能换成谁：拆分任务的子任务用子 Agent 名单（要开自动换）；总管家和没拆分的任务里「转交」出来的那一步用总管家名单。 */
  private failoverCandidates(task: Task, subtask?: Subtask): TaskFailoverTarget[] {
    const policy = task.failoverPolicy ?? DEFAULT_FAILOVER_POLICY;
    if (subtask?.parentSubtaskId && task.autoAdvancePlan) return policy.mode === "auto" ? policy.targets : [];
    return policy.coordinatorTargets ?? [];
  }

  /**
   * 对方忙、断网这类过一会儿就好的失败：排一次自动重试，任务先不通知「失败」。
   * 返回在这之前已经自动重试过几次（刚失败、不该重试的都是 0）。
   */
  private planAutoRetry(taskId: string, runId: string, failure: TaskFailure): number {
    const task = this.getTask(taskId);
    const run = listTaskRuns(taskId).find((item) => item.id === runId);
    if (!task || !run) return 0;
    const subtask = listSubtasks(taskId).find((item) => item.id === run.subtaskId) ?? ensurePrimarySubtask(task);
    const state = readFailoverState(subtask.id);
    if (state.retry?.runId === runId) return state.retry.count - 1;
    const done = state.retry?.count ?? 0;
    const delay = autoRetryDelays()[done];
    if (
      delay === undefined ||
      !isTemporaryFailure(failure) ||
      // 用户已经点了停止，只是 Agent 收尾时又报了个错
      run.status === "stopped" ||
      this.stoppingRuns.has(runId) ||
      // Grok Bot 的消息可能已经送到云端，重发会让它再做一遍
      run.agentKind === "grok-bot" ||
      // 限流有别的 Agent 可换就直接换，不用等
      (failure.kind === "rate_limit" && this.failoverCandidates(task, subtask).length > 0)
    ) return done;
    const retry: AutoRetryState = {
      count: done + 1,
      runId,
      sourceRunId: state.retry?.sourceRunId ?? runId,
      at: new Date(Date.now() + delay * 1000).toISOString(),
      reason: failure.reason,
    };
    writeFailoverState(subtask.id, { ...state, retry });
    const what = subtask.parentSubtaskId ? `「${subtask.title}」` : "这一轮";
    this.recordSystemMessage(
      taskId,
      `${what}没做完：${failure.reason}。${delay >= 60 ? `${Math.round(delay / 60)} 分钟` : `${delay} 秒`}后自动重试（第 ${retry.count}/${autoRetryDelays().length} 次）。`
    );
    setTimeout(() => {
      try {
        this.runAutoRetry(taskId, subtask.id, runId);
      } catch (err) {
        console.warn(`[task ${taskId}] 自动重试出错：${(err as Error).message}`);
      }
    }, delay * 1000).unref();
    return done;
  }

  /** 时间到了：用户期间没有取消、没有自己重试或发消息（那些都会清掉 at），就接着做。 */
  private runAutoRetry(taskId: string, subtaskId: string, runId: string): void {
    const task = this.getTask(taskId);
    const subtask = listSubtasks(taskId).find((item) => item.id === subtaskId);
    const state = readFailoverState(subtaskId);
    const retry = state.retry;
    if (!task || !subtask || !retry?.at || retry.runId !== runId) return;
    writeFailoverState(subtaskId, { ...state, retry: { ...retry, at: null } });
    const label = `自动重试（第 ${retry.count}/${autoRetryDelays().length} 次）`;
    const caution =
      `上一轮因为「${retry.reason}」中断了，这是自动重试。先看一下现在做到哪了：已经做完的不要重做，只把没做完的做完；` +
      "不要重复执行已经成功的发送、发布、支付、提交或部署，拿不准是否执行过就先问用户。";
    recordAudit({ actor: "system:auto_retry", agentId: task.agentId, taskId, action: "auto_retry", detail: { subtaskId, fromRunId: runId, reason: retry.reason, attempt: retry.count } });
    try {
      // 拆分出来的步骤按原来的指令重做；主 Agent 和「转交」出来的那一步接着任务自己的会话做
      if (subtask.parentSubtaskId && !subtask.title.startsWith("转交：")) {
        this.retryNotes.set(subtaskId, caution);
        db.prepare("UPDATE subtasks SET status = 'queued', updated_at = ? WHERE id = ?").run(now(), subtaskId);
        this.recordSystemMessage(taskId, `${label}：「${subtask.title}」`);
        if (task.autoAdvancePlan) this.dispatchRunnableSubtasks(taskId, "system:auto_retry");
        else this.startSubtask(task, { ...subtask, status: "queued" }, {}, "system:auto_retry");
        return;
      }
      if (this.activeRunCount(taskId) > 0) return;
      const request = db.prepare("SELECT prompt, images FROM agent_requests WHERE target_run_id = ?").get(retry.sourceRunId) as { prompt: string; images: string | null } | undefined;
      const prompt = request ? `${caution}\n\n上一轮的要求：\n${request.prompt}` : caution;
      this.dispatchContinue(taskId, prompt, parseJsonColumn<string[]>(request?.images) ?? [], "system:auto_retry", "retry", runId, `${label}：接着把上一轮没做完的做完`);
    } catch (err) {
      const reason = (err as Error).message;
      this.recordSystemMessage(taskId, `${label}没能开始：${reason}`);
      this.recordStatusSideEffects(taskId, "failed", `${retry.reason}，自动重试也没能开始：${reason}`);
    }
  }

  /** 用户自己接手了（发消息、重试、换人、停止）：不再自动重试，次数也重新算。返回刚才有没有在等。 */
  private cancelAutoRetry(taskId: string): boolean {
    const waiting = pendingAutoRetry(taskId) !== null;
    for (const subtask of listSubtasks(taskId)) {
      const { retry, ...state } = readFailoverState(subtask.id);
      if (retry) writeFailoverState(subtask.id, state);
    }
    return waiting;
  }

  setFailoverPolicy(taskId: string, value: unknown, actor: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error("任务不存在");
    const workspace = getWorkspace(task.workspaceId);
    if (!workspace) throw new Error("工作区不存在");
    const policy = validateFailoverPolicy(value, workspace);
    db.prepare("UPDATE tasks SET failover_policy = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(policy), now(), taskId);
    // 拆分任务只有一份名单：能分给的 Agent 就是名单里的这些（第一条需求还没拆时，改了马上按新的分）
    const poolAgents = [...new Set(policy.targets.map((target) => target.agentId))];
    if (task.splitAgentPool && poolAgents.length) db.prepare("UPDATE tasks SET split_agent_pool = ? WHERE id = ?").run(JSON.stringify(poolAgents), taskId);
    recordAudit({ actor, agentId: task.agentId, taskId, action: "set_task_failover_policy", detail: policy });
    emitTaskEvent({ taskId, type: "log", payload: { message: policy.mode === "auto" ? `已启用授权范围内自动接续：${policy.targets.length} 个组合，每步最多 ${policy.maxSwitches} 次` : "已改为失败后手动选择其他 Agent / 模型" } });
    return this.getTask(taskId)!;
  }

  private recoverQuotaFailure(taskId: string, runId: string): void {
    const task = this.getTask(taskId);
    const run = listTaskRuns(taskId).find(item => item.id === runId);
    if (!task || !run) return;
    const subtask = run.subtaskId ? listSubtasks(taskId).find(item => item.id === run.subtaskId) : undefined;
    // 总管家（任务主 Agent）这一轮：不是拆出来的子任务
    if (!subtask?.parentSubtaskId) {
      this.recoverCoordinatorFailure(task, run);
      return;
    }
    const state = readFailoverState(subtask.id);
    if (["done", "review"].includes(run.status) && state.retry) writeFailoverState(subtask.id, { ...state, retry: undefined });
    if (run.status !== "failed" || subtask.status !== "failed") return;
    const failure = classifyFailoverError(`${run.error || ""}\n${this.lastAgentReply(runId)}`);
    if (!failure || state.handledRunId === runId || state.retry?.at) return;
    this.markFailoverAttempt(state, run, subtask.model ?? null, failure);
    writeFailoverState(subtask.id, state);
    const policy = task.failoverPolicy ?? DEFAULT_FAILOVER_POLICY;
    const hint = `子任务「${subtask.title}」因${failure.reason}失败。可在流程中选中这一步，选择其他 Agent / 模型后重做；已完成的其他步骤会保留。`;
    const candidates = this.failoverCandidates(task, subtask);
    if (!candidates.length) { this.recordSystemMessage(taskId, hint); return; }
    if (state.switches >= policy.maxSwitches) {
      this.recordSystemMessage(taskId, `${hint} 已达到每步 ${policy.maxSwitches} 次自动切换上限，停止自动尝试。`);
      return;
    }
    const { target, skipped } = this.pickFailoverTarget(task, candidates, state, run);
    if (!target) { this.recordSystemMessage(taskId, `${hint} 授权名单中没有尚未尝试且当前可用的组合，不会调用名单之外的 Agent。${skipped.length ? `跳过原因：${skipped.slice(0, 5).join("；")}` : ""}`); return; }
    state.switches += 1;
    state.attempted.push(routeKey(target));
    state.sourceRunId = runId;
    writeFailoverState(subtask.id, state);
    db.prepare("UPDATE subtasks SET status = 'queued', assigned_agent_id = ?, model = ?, updated_at = ? WHERE id = ?").run(target.agentId, target.model || "", now(), subtask.id);
    const action = createRecoveryAction({ taskId, runId, kind: "retry", status: "dispatched", note: `自动接续：${failure.reason} → ${target.agentId} / ${target.model || "默认"}` });
    recordDomainEvent({ name: "recovery.action.created", taskId, runId, payload: { actionId: action.id, kind: "retry", automatic: true, subtaskId: subtask.id, fromAgentId: run.agentId, targetAgentId: target.agentId, model: target.model, reason: failure.reason, attempt: state.switches } });
    this.recordSystemMessage(taskId, `子任务「${subtask.title}」因${failure.reason}，已自动切换至 ${getAdapter(target.agentId)?.name ?? target.agentId} / ${target.model || "Agent 默认模型"} 接续（${state.switches}/${policy.maxSwitches}）。其它已完成步骤保留，接续成功后继续依赖步骤并汇总。`);
    recordAudit({ actor: "system:failover", taskId, agentId: target.agentId, action: "subtask_failover", detail: { subtaskId: subtask.id, fromRunId: runId, reason: failure.reason, model: target.model } });
    this.dispatchRunnableSubtasks(taskId, "system:failover");
  }

  /** 记下这次失败用过的 Agent / 模型 / 账号，换人时不再选它们。 */
  private markFailoverAttempt(state: FailoverState, run: TaskRun, plannedModel: string | null, failure: { kind: string; reason: string }): void {
    state.handledRunId = run.id;
    state.attempted = [...new Set([...state.attempted, routeKey({ agentId: run.agentId, model: run.model }), routeKey({ agentId: run.agentId, model: plannedModel })])];
    const sourceAdapter = getAdapter(run.agentId);
    const sourceAccount = sourceAdapter?.account?.().id ?? sourceAdapter?.roleInfo?.baseAgentId ?? run.agentId;
    const sourceModel = run.model ?? sourceAdapter?.roleInfo?.model ?? sourceAdapter?.defaultModel?.() ?? null;
    state.attempted.push(JSON.stringify(["account", sourceAccount, sourceModel]));
    if (failure.kind === "authentication" || failure.kind === "eligibility") state.attempted.push(JSON.stringify(["authentication", sourceAccount]));
    state.reason = failure.reason;
  }

  /**
   * 总管家这一轮因额度、限流、登录等失败：总管家自己的名单不空，就按顺序换下一个能用的，
   * 走和手动「切换 Agent」一样的转交（会带上之前的对话），连续换的次数受「每步最多换几次」限制；成功跑完一轮就清零。
   */
  private recoverCoordinatorFailure(task: Task, run: TaskRun): void {
    const primary = ensurePrimarySubtask(task);
    if (run.status !== "failed") {
      const before = readFailoverState(primary.id);
      if (["done", "review"].includes(run.status) && (before.switches > 0 || before.retry)) clearFailoverState(primary.id);
      return;
    }
    const failure = classifyFailoverError(`${run.error || ""}\n${this.lastAgentReply(run.id)}`);
    if (!failure) return;
    const policy = task.failoverPolicy ?? DEFAULT_FAILOVER_POLICY;
    const candidates = this.failoverCandidates(task);
    if (!candidates.length) return;
    if (this.activeRunCount(task.id) > 0) return;
    const state = readFailoverState(primary.id);
    if (state.handledRunId === run.id || state.retry?.at) return;
    this.markFailoverAttempt(state, run, task.model ?? null, failure);
    writeFailoverState(primary.id, state);
    const name = getAdapter(run.agentId)?.name ?? run.agentId;
    const hint = `总管家 ${name} 因${failure.reason}没跑完这一轮。`;
    if (state.switches >= policy.maxSwitches) {
      this.recordSystemMessage(task.id, `${hint} 已连续自动换了 ${policy.maxSwitches} 次，停止自动尝试，可以在上方「Agent」里手动换。`);
      return;
    }
    const { target, skipped } = this.pickFailoverTarget(task, candidates, state, run);
    if (!target) {
      this.recordSystemMessage(task.id, `${hint} 名单里没有还没试过、现在能用的 Agent / 模型，不会调用名单之外的。${skipped.length ? `跳过原因：${skipped.slice(0, 5).join("；")}` : ""}`);
      return;
    }
    state.switches += 1;
    state.attempted.push(routeKey(target));
    state.sourceRunId = run.id;
    writeFailoverState(primary.id, state);
    const targetName = getAdapter(target.agentId)?.name ?? target.agentId;
    this.recordSystemMessage(task.id, `${hint} 已自动换成 ${targetName} / ${target.model || "默认模型"} 接着做（${state.switches}/${policy.maxSwitches}）。`);
    recordAudit({ actor: "system:failover", taskId: task.id, agentId: target.agentId, action: "coordinator_failover", detail: { fromRunId: run.id, fromAgentId: run.agentId, reason: failure.reason, model: target.model } });
    try {
      this.dispatchAgentHandoff(
        task.id,
        { agentId: target.agentId, model: target.model, prompt: `上一位 ${name} 因${failure.reason}没能做完。请接着把用户最近要求的事做完：先看工作区现状，已经做完的不要重做；不要重复执行已经成功的发送、发布、支付、提交或部署，拿不准是否执行过就先问用户。` },
        "system:failover"
      );
    } catch (err) {
      this.recordSystemMessage(task.id, `自动换成 ${targetName} 失败：${(err as Error).message}`);
    }
  }

  /** 按名单顺序找下一个还没试过、现在能用的 Agent / 模型；同时记下每个被跳过的原因。 */
  private pickFailoverTarget(task: Task, candidates: TaskFailoverTarget[], state: FailoverState, run: TaskRun): { target: TaskFailoverTarget | undefined; skipped: string[] } {
    const workspace = getWorkspace(task.workspaceId);
    const skipped: string[] = [];
    const ordered = task.failoverPolicy?.orderByQuota ? orderTargetsByQuota(candidates, (agentId) => autoPickPreference(agentId).expiresOn) : candidates;
    const target = ordered.find(candidate => {
      const skip = (reason: string) => { skipped.push(`${candidate.agentId} / ${candidate.model || "默认"}：${reason}`); return false; };
      if (state.attempted.includes(routeKey(candidate))) return skip("本轮接续已尝试");
      if (candidate.agentId === run.agentId && (!candidate.model || candidate.model === run.model)) return skip("与刚失败的模型相同或默认模型不确定");
      const adapter = getAdapter(candidate.agentId);
      if (!adapter?.isConfigured()) return skip("Agent 不存在或未配置");
      if (isDisconnected(adapter)) return skip("已断开连接");
      if (workspace?.allowedAgentKinds.length && !workspace.allowedAgentKinds.includes(adapter.kind)) return skip("工作区未授权");
      const account = adapter.account?.();
      if (account && !account.loggedIn) return skip("账号未登录");
      if (account?.accessIssue) return skip(account.accessIssue.code === "VALIDATION_REQUIRED" ? "账号尚未通过平台验证，请在 Agent 页面检查连接" : "账号最近连接异常，请先检查连接");
      const accountId = account?.id ?? adapter.roleInfo?.baseAgentId ?? candidate.agentId;
      const candidateModel = candidate.model ?? adapter.roleInfo?.model ?? adapter.defaultModel?.() ?? null;
      if (state.attempted.includes(JSON.stringify(["account", accountId, candidateModel])) || state.attempted.includes(JSON.stringify(["authentication", accountId]))) return skip("同一账号的该模型已失败或账号验证未通过");
      return true;
    });
    return { target, skipped };
  }

  private trackRun(taskId: string, runId: string, adapter: AgentAdapter, ctx: TaskRuntimeContext): void {
    let runs = this.activeRuns.get(taskId);
    if (!runs) {
      runs = new Map();
      this.activeRuns.set(taskId, runs);
    }
    runs.set(runId, { adapter, ctx });
  }

  private untrackRun(taskId: string, runId: string): void {
    const runs = this.activeRuns.get(taskId);
    if (!runs) return;
    runs.delete(runId);
    if (runs.size === 0) this.activeRuns.delete(taskId);
  }

  /** 这个任务里除了 runId 之外、还没结束的那些轮的状态。 */
  private otherActiveRunStatuses(taskId: string, runId?: string): string[] {
    const runs = this.activeRuns.get(taskId);
    if (!runs) return [];
    const statuses: string[] = [];
    for (const id of runs.keys()) {
      if (id === runId) continue;
      const row = db.prepare("SELECT status FROM task_runs WHERE id = ?").get(id) as { status: string } | undefined;
      if (row && IN_PROGRESS_RUN_STATUSES.has(row.status)) statuses.push(row.status);
    }
    return statuses;
  }

  private activeRunCount(taskId: string): number {
    return this.otherActiveRunStatuses(taskId).length;
  }

  /** 启动一轮：登记为正在跑，结束后注销并处理排队消息。所有启动 Agent 的地方都走这里，停止才能停全。 */
  private launch(taskId: string, runId: string, adapter: AgentAdapter, ctx: TaskRuntimeContext, start: () => Promise<void>, failLabel: string): void {
    this.trackRun(taskId, runId, adapter, ctx);
    // 工作区文件夹被移走或删掉时，CLI 一启动就报 ENOENT，各个 Agent 会把它说成"找不到 codex，请安装"，误导人。先拦下来说清楚。
    const missing = missingWorkspaceMessage(adapter.kind, ctx.workspacePath) ?? (isDisconnected(adapter) ? disconnectedMessage(adapter) : null);
    const run = missing
      ? async () => {
          ctx.agentMessage(missing);
          ctx.setStatus("failed");
        }
      : start;
    void run()
      .catch((err) => {
        ctx.log(`${failLabel}：${(err as Error).message}`);
        this.setStatus(taskId, "failed", runId, (err as Error).message);
      })
      .finally(() => {
        // 中途停了 / 出错退出时，还没发成正式消息的那段文字留下来
        try {
          const partial = replyDrafts.take(`task:${taskId}`, runId);
          if (partial.trim()) ctx.agentMessage(`${partial}\n\n> 这一轮中途停了，上面是停下之前已经写出来的部分。`);
        } catch (err) {
          console.warn(`[task ${taskId}] 保存没写完的回复失败：${(err as Error).message}`);
        }
        // 不等它：算 diff 要跑 git，不能拖住后面的排队消息派发。它排在同一工作区的快照锁里，
        // 下一轮的快照一定在它之后才拍，所以算出来的仍是这一轮的改动。
        void this.recordRunFileChanges(taskId, runId);
        this.untrackRun(taskId, runId);
        // 一轮结束得晚（比如停止后 Agent 还在收尾）时任务可能已被删、服务可能正在关闭：这里出错只记日志，不能变成没人接的异常。
        try {
          // Agent 已经退出了却没说这一轮怎么样：不收尾的话任务会一直显示「运行中」
          const left = db.prepare("SELECT status FROM task_runs WHERE id = ?").get(runId) as { status: string } | undefined;
          if (left && IN_PROGRESS_RUN_STATUSES.has(left.status) && !this.stoppingRuns.has(runId)) this.setStatus(taskId, "failed", runId, "Agent 中途退出了，没有说明原因");
          this.recoverQuotaFailure(taskId, runId);
          this.tryAdvanceQueue(taskId);
        } catch (err) {
          console.warn(`[task ${taskId}] 处理排队消息失败：${(err as Error).message}`);
        }
      });
  }

  /**
   * 智能多 Agent 规划确认时如果勾选了"自动依次执行"（task.autoAdvancePlan），
   * 下一个依赖已就绪的子任务已经带着 assignedAgentId（规划阶段选好的 Agent），
   * 不需要再等人工点一次"执行下个子任务"——直接按计划派发。
   * 单条子任务内部的风险审批闸门（scanRisk/shouldGate/requestApproval）不受影响，照常生效。
   */
  private maybeAutoAdvancePlan(taskId: string): void {
    const task = this.getTask(taskId);
    if (!task || !task.autoAdvancePlan) return;
    this.dispatchRunnableSubtasks(taskId, "auto_advance_plan");
  }

  /**
   * 把依赖已满足的子任务全部派出去，同时跑（受 AGENTHUB_MAX_PARALLEL_SUBTASKS 限制）。
   * 已经在跑的子任务状态是 running，不会被重复派发。
   */
  private dispatchRunnableSubtasks(taskId: string, actor: string): number {
    let started = 0;
    for (const subtask of this.listRunnableSubtasks(taskId)) {
      if (!subtask.assignedAgentId) continue;
      if (MAX_PARALLEL_SUBTASKS > 0 && this.activeRunCount(taskId) >= MAX_PARALLEL_SUBTASKS) break;
      const task = this.getTask(taskId);
      if (!task) break;
      const handover = readFailoverState(subtask.id);
      if (handover.sourceRunId) {
        const policy = task.failoverPolicy ?? DEFAULT_FAILOVER_POLICY;
        const stillAuthorized = policy.mode === "auto" && handover.switches <= policy.maxSwitches
          && policy.targets.some(target => target.agentId === subtask.assignedAgentId && (target.model || "") === (subtask.model || ""));
        if (!stillAuthorized) {
          db.prepare("UPDATE subtasks SET status = 'failed', updated_at = ? WHERE id = ?").run(now(), subtask.id);
          this.recordSystemMessage(taskId, `「${subtask.title}」的自动接续授权已变更，已取消排队中的自动尝试。可手动选择 Agent / 模型重做。`);
          if (this.activeRunCount(taskId) === 0) {
            db.prepare("UPDATE tasks SET status = 'failed', updated_at = ? WHERE id = ?").run(now(), taskId);
            emitTaskStatusChanged({ taskId, status: "failed", payload: { status: "failed" } });
          }
          continue;
        }
      }
      try {
        this.startSubtask(task, subtask, {}, actor);
        started += 1;
      } catch (err) {
        this.recordMessage(taskId, "system", `自动派发子任务「${subtask.title}」失败：${(err as Error).message}`);
      }
    }
    return started;
  }

  /**
   * 暂停/恢复自动依次执行，不影响正在跑的当次 run——只改变下一个子任务跑完后要不要自动继续派发。
   * 暂停后仍然可以用"执行下个子任务"手动继续，恢复后下一次有子任务就绪时会自动接着跑。
   */
  setAutoAdvancePlan(taskId: string, enabled: boolean, actor: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    if (task.autoAdvancePlan === enabled) return task;

    db.prepare("UPDATE tasks SET auto_advance_plan = ?, updated_at = ? WHERE id = ?").run(enabled ? 1 : 0, now(), taskId);
    this.recordSystemMessage(taskId, enabled ? "已重新开启子任务自动依次执行。" : "已暂停子任务自动依次执行，后续子任务需要手动点「执行下个子任务」。");
    recordAudit({ actor, agentId: task.agentId, taskId, action: "set_auto_advance_plan", detail: { enabled } });

    // 恢复时如果已经有一个依赖就绪的子任务在等（比如暂停期间上一个 run 刚好跑完），
    // 不能指望"下一次状态变化"才触发——那一次状态变化已经发生过了。这里主动补一次检查，
    // 不然用户点了"恢复"却发现什么都没发生，还得再手动点一次"执行下个子任务"。
    if (enabled) this.dispatchRunnableSubtasks(taskId, actor);
    return this.getTask(taskId)!;
  }

  /** 任务实际能用的知识组 / MCP / 工具 / Skill（工作区配置 + 角色默认），只读，改要去工作区。 */
  getTaskResources(taskId: string): TaskResourcesView {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    return describeTaskResources(task);
  }

  setTaskPlanMode(taskId: string, enabled: boolean, actor: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    if (enabled === task.planMode) return task;
    db.prepare("UPDATE tasks SET plan_mode = ?, updated_at = ? WHERE id = ?").run(enabled ? Date.now() : 0, now(), taskId);
    recordAudit({ actor, agentId: task.agentId, taskId, action: "set_task_plan_mode", detail: { enabled } });
    return this.getTask(taskId)!;
  }

  /** 批准计划：先退出计划模式，再让 Agent 按刚才的计划执行（续接同一个会话，计划还在上下文里）。 */
  approvePlan(taskId: string, actor: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    if (!task.planMode) throw new Error("这个任务当前不在计划模式");
    if (["running", "needs_approval", "waiting", "queued"].includes(task.status)) throw new Error("Agent 还在处理中，等这一轮结束再批准");
    const since = task.planModeSince ?? "";
    if (!this.listMessages(taskId).some((message) => message.role === "agent" && message.createdAt > since)) {
      throw new Error("开启计划模式后 Agent 还没给出方案，先发一条需求让它出方案");
    }
    this.setTaskPlanMode(taskId, false, actor);
    recordAudit({ actor, agentId: task.agentId, taskId, action: "approve_plan", detail: {} });
    this.sendMessage(taskId, PLAN_APPROVED_MESSAGE, [], actor);
    return this.getTask(taskId)!;
  }

  /** 只改 task.model 这个字段，不碰当前正在跑的 run，下一次 createCtx() 重新读到新值，从下一轮对话开始生效。 */
  setTaskModel(taskId: string, model: string | null, actor: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    const normalized = model?.trim() || null;
    db.prepare("UPDATE tasks SET model = ?, updated_at = ? WHERE id = ?").run(normalized, now(), taskId);
    recordAudit({ actor, agentId: task.agentId, taskId, action: "set_task_model", detail: { model: normalized } });
    return this.getTask(taskId)!;
  }

  private assignTaskAgent(taskId: string, adapter: AgentAdapter, model: string | null) {
    db.prepare(
      "UPDATE tasks SET agent_id = ?, agent_kind = ?, model = ?, sub_agent_id = NULL, base_agent_id = ?, updated_at = ? WHERE id = ?"
    ).run(adapter.id ?? adapter.kind, adapter.kind, model, adapter.roleInfo?.baseAgentId ?? null, now(), taskId);
  }

  private taskHasWorkspaceBoundHistory(taskId: string): boolean {
    const tables = ["task_runs", "file_changes", "approvals", "artifacts"] as const;
    for (const table of tables) {
      if (db.prepare(`SELECT 1 FROM ${table} WHERE task_id = ? LIMIT 1`).get(taskId)) return true;
    }
    return Boolean(db.prepare("SELECT 1 FROM task_messages WHERE task_id = ? LIMIT 1").get(taskId));
  }

  private resolveAggregateStatus(
    taskId: string,
    status: TaskStatus
  ): { status: TaskStatus; nextRunnableSubtask: Subtask | null } {
    if (status !== "done" && status !== "review") return { status, nextRunnableSubtask: null };

    const subtasks = listSubtasks(taskId);
    const childSubtasks = subtasks.filter((subtask) => subtask.parentSubtaskId);
    if (childSubtasks.length === 0) return { status, nextRunnableSubtask: null };

    // 并行时某个子任务失败了，其他的会继续跑完；全部停下来以后，任务整体算失败，不进汇总。
    if (childSubtasks.some((subtask) => ["failed", "timed_out", "cancelled"].includes(subtask.status))) {
      return { status: "failed", nextRunnableSubtask: null };
    }
    if (childSubtasks.some((subtask) => subtask.status === "stopped")) return { status: "stopped", nextRunnableSubtask: null };

    const successful = new Set(["done", "review"]);
    const allChildrenSuccessful = childSubtasks.every((subtask) => successful.has(subtask.status));
    if (allChildrenSuccessful) return { status, nextRunnableSubtask: null };

    const runnable = orchestrator.listRunnableSubtasksForTask(taskId).find((subtask) => Boolean(subtask.parentSubtaskId)) ?? null;
    return { status: "review", nextRunnableSubtask: runnable };
  }

  private recordSubtaskReady(taskId: string, subtask: Subtask, runId?: string): void {
    emitTaskEvent({
      taskId,
      type: "log",
      runId: runId ?? null,
      domainName: "subtask.ready",
      payload: {
        message: `子任务「${subtask.title}」已满足依赖，可以派发`,
        subtaskId: subtask.id,
        title: subtask.title,
        assignedAgentId: subtask.assignedAgentId,
        dependencyIds: subtask.dependencyIds,
      },
      touchTask: false,
    });
    createNotification({
      level: "info",
      title: "下个子任务可派发",
      detail: subtask.title,
      taskId,
      source: "subtask_ready",
      sourceKey: `subtask_ready:${taskId}:${subtask.id}`,
    });
  }

  private recordStatusSideEffects(taskId: string, status: TaskStatus, error?: string | null, nextRunnableSubtask?: Subtask | null): void {
    const task = this.getTask(taskId);
    if (!task) return;
    // 通知按「任务 + 状态 + 第几轮」去重：同一轮里状态重复写不会重复通知，追问后的新一轮做完会再通知一次
    // （第一轮保持原来的写法，旧数据和旧记录照样对得上）。
    const rounds = listTaskRuns(taskId).length;
    const statusKey = (value: string) => `task:${taskId}:status:${value}${rounds > 1 ? `:round${rounds}` : ""}`;
    if (status === "done" || status === "review") {
      createTaskSummaryMemory(taskId);
      createNotification({
        level: "success",
        title: nextRunnableSubtask ? "任务等待下个子任务" : status === "done" ? "任务已完成" : "任务进入复核",
        detail: nextRunnableSubtask ? `${task.title}：${nextRunnableSubtask.title}` : task.title,
        taskId,
        source: nextRunnableSubtask ? "subtask_ready_status" : "task_status",
        sourceKey: nextRunnableSubtask ? `task:${taskId}:subtask-ready:${nextRunnableSubtask.id}` : statusKey(status),
      });
      return;
    }
    if (status === "failed") {
      // 过会儿会自动重试，还不算失败；重试也不行时那一轮会再走到这里
      if (pendingAutoRetry(taskId)) return;
      // 并行时最后结束的那一步可能是成功的：原因从失败的那一步取
      error ??= listTaskRuns(taskId).findLast((run) => run.status === "failed")?.error;
      createNotification({
        level: "danger",
        title: "任务失败",
        detail: error ? `${task.title}：${error}` : task.title,
        taskId,
        source: "task_status",
        sourceKey: statusKey("failed"),
      });
      return;
    }
    if (status === "stopped") {
      createNotification({
        level: "info",
        title: "任务已停止",
        detail: task.title,
        taskId,
        source: "task_status",
        sourceKey: statusKey("stopped"),
      });
    }
  }

  createTask(input: {
    agentId: string;
    workspaceId: string;
    title?: string;
    prompt?: string;
    images?: string[];
    model?: string;
    permissionMode?: PermissionMode;
    subAgentId?: string;
    budgetLimitCny?: number | null;
    autoPlanSubtasks?: boolean;
    /** 用户在"AI 智能拆分并分配 Agent"里确认（可能编辑过）的多 Agent 规划；带了这个字段就不走本地启发式拆分。 */
    multiAgentPlan?: MultiAgentPlan;
    /** 配合 multiAgentPlan：子任务跑完一个自动派发下一个，不需要逐步人工点确认。 */
    autoAdvancePlan?: boolean;
    /** 先建任务、后说需求的 AI 智能拆分：第一条需求到了再拆，只分给这些 Agent / 角色。 */
    splitAgentPool?: string[];
    failoverPolicy?: TaskFailoverPolicy;
    planMode?: boolean;
    /** 在单独的分支目录（git worktree）里干活，不碰工作区文件夹本身。 */
    useWorktree?: boolean;
    /** 接上一个在 Xgent 外面聊过的对话（先用 readPastConversation 读出来）。 */
    imported?: ImportedConversation | null;
    actor: string;
  }): Task {
    const adapter = getAdapter(input.agentId);
    if (!adapter) throw new Error(`找不到这个 Agent：${input.agentId}`);
    assertConnected(adapter);
    const agentId = adapter.id ?? adapter.kind;
    const workspace = getWorkspace(input.workspaceId);
    if (!workspace) throw new Error(`未知 workspace: ${input.workspaceId}`);
    if (workspace.allowedAgentKinds.length > 0 && !workspace.allowedAgentKinds.includes(adapter.kind)) {
      throw new Error(`工作区「${workspace.name}」不允许用底座「${adapter.name}」，可以在工作区的「可用底座」里打开`);
    }
    const failoverPolicy = validateFailoverPolicy(input.failoverPolicy ?? DEFAULT_FAILOVER_POLICY, workspace);
    const missing = missingWorkspaceMessage(adapter.kind, workspace.path);
    if (missing) throw new Error(missing);

    const imported = input.imported ?? null;
    if (imported) {
      if (imported.agentId !== (adapter.roleInfo?.baseAgentId ?? agentId)) throw new Error("旧对话和所选 Agent 的底座对不上，请重新选");
      if (input.splitAgentPool?.length || input.multiAgentPlan) throw new Error("接上旧对话时不能同时用 AI 智能拆分");
    }
    const images = input.images ?? [];
    const prompt = input.prompt?.trim() ?? "";
    // 名称空着：接旧对话就用它的标题；有需求就取需求开头；需求也没写就用工作区的名字，重名的往后加 1、2、3
    const title =
      (input.title?.trim() || imported?.title || (prompt.length > 60 ? prompt.slice(0, 57) + "..." : prompt)).trim() || uniqueTaskTitle(workspace.name);
    // 角色：没单独指定模型就用角色的默认模型，并记下当时的底座（角色的 MCP / 工具 / Skill 在运行时叠加）。
    const role = adapter.roleInfo ?? null;
    const model = input.model?.trim() || role?.model || null;
    const permissionMode: PermissionMode = input.permissionMode ?? "supervised";
    const subAgentId = input.subAgentId?.trim() || null;
    const budgetLimitCny =
      input.budgetLimitCny == null || !Number.isFinite(Number(input.budgetLimitCny)) || Number(input.budgetLimitCny) <= 0
        ? null
        : Math.round(Number(input.budgetLimitCny) * 100) / 100;
    const id = nanoid();
    const createdAt = now();
    const shouldStart = Boolean(prompt);
    const splitAgentPool = input.splitAgentPool?.length ? [...new Set(input.splitAgentPool.map((item) => item.trim()).filter(Boolean))] : null;
    const autoAdvancePlan = (Boolean(input.multiAgentPlan) && input.autoAdvancePlan !== false) || Boolean(splitAgentPool);
    // 先建好单独分支目录：建不出来（不是仓库、没提交过）就不建任务，直接告诉用户。
    const worktree = input.useWorktree ? createTaskWorktree(workspace.path, id, path.join(config.dataDir, "worktrees")) : null;
    db.prepare(
      `INSERT INTO tasks (id, agent_id, agent_kind, workspace_id, title, prompt, status, session_key, model, permission_mode, sub_agent_id, budget_limit_cny, auto_advance_plan, plan_mode, base_agent_id, split_agent_pool, worktree_path, worktree_root, worktree_branch, worktree_base, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      agentId,
      adapter.kind,
      input.workspaceId,
      title.slice(0, 160),
      prompt,
      shouldStart ? "running" : "stopped",
      model,
      permissionMode,
      subAgentId,
      budgetLimitCny,
      autoAdvancePlan ? 1 : 0,
      input.planMode ? Date.now() : 0,
      role?.baseAgentId ?? null,
      splitAgentPool ? JSON.stringify(splitAgentPool) : null,
      worktree?.workDir ?? null,
      worktree?.root ?? null,
      worktree?.branch ?? null,
      worktree?.base ?? null,
      createdAt,
      createdAt
    );

    db.prepare("UPDATE tasks SET failover_policy = ? WHERE id = ?").run(JSON.stringify(failoverPolicy), id);
    if (imported) this.copyPastConversation(id, imported, createdAt);
    const task = this.getTask(id)!;
    recordDomainEvent({
      name: "task.created",
      taskId: id,
      payload: {
        agentId,
        agentKind: adapter.kind,
        workspaceId: input.workspaceId,
        title,
        model,
        permissionMode,
        subAgentId,
        budgetLimitCny,
        imageCount: images.length,
        initialMessage: shouldStart,
      },
    });
    syncAgentDescriptor(toDescriptor(adapter));
    if (splitAgentPool) {
      emitTaskEvent({
        taskId: id,
        type: "log",
        payload: { message: `已开启 AI 智能拆分：第一条需求会由 ${adapter.name} 拆成子任务，分给这 ${splitAgentPool.length} 个 Agent / 底座` },
      });
    }
    if (!shouldStart) {
      recordAudit({ actor: input.actor, agentId, taskId: id, action: "create_task", detail: { title, prompt, images, initialMessage: false } });
      return task;
    }
    recordAudit({ actor: input.actor, agentId, taskId: id, action: "create_task", detail: { title, prompt, images, initialMessage: true } });
    if (splitAgentPool && !input.multiAgentPlan) {
      void this.splitAndStart(id, prompt, images, input.actor);
      return task;
    }
    // 接着旧对话干活，不按关键词自动拆子任务
    this.beginFirstTurn(task, adapter, prompt, images, input.actor, input.multiAgentPlan, imported ? false : input.autoPlanSubtasks);
    return task;
  }

  /** 能接的旧对话：所选 Agent 的底座在这个工作区文件夹里聊过的。 */
  async listPastConversations(agentId: string, workspaceId: string): Promise<PastConversation[]> {
    const { source, folder } = this.conversationSource(agentId, workspaceId);
    const found = await source.list(folder);
    // Xgent 任务自己用着的会话（包括复制出来的那份）不再列：在原任务里接着发消息就行
    const own = new Set(
      (db.prepare("SELECT session_key AS id FROM tasks WHERE session_key IS NOT NULL UNION SELECT session_key FROM task_runs WHERE session_key IS NOT NULL").all() as Array<{ id: string }>).map((row) => row.id)
    );
    return found.filter((conversation) => !own.has(conversation.id));
  }

  async readPastConversation(agentId: string, workspaceId: string, conversationId: string): Promise<ImportedConversation> {
    const { source, folder, baseAgentId } = this.conversationSource(agentId, workspaceId);
    return { ...(await source.read(folder, conversationId)), agentId: baseAgentId };
  }

  private conversationSource(agentId: string, workspaceId: string) {
    const adapter = getAdapter(agentId);
    if (!adapter) throw new Error(`找不到这个 Agent：${agentId}`);
    if (!adapter.conversations) throw new Error(`「${adapter.name}」不能接旧对话，只有 Claude Code 和 Codex 可以`);
    const workspace = getWorkspace(workspaceId);
    if (!workspace) throw new Error(`未知 workspace: ${workspaceId}`);
    return { source: adapter.conversations, folder: workspace.path, baseAgentId: adapter.roleInfo?.baseAgentId ?? adapter.id ?? adapter.kind };
  }

  /** 把旧对话的文字记录搬进任务（按原来的时间），后面加一条说明。 */
  private copyPastConversation(taskId: string, imported: ImportedConversation, fallbackAt: string): void {
    db.prepare("UPDATE tasks SET import_source = ? WHERE id = ?").run(
      JSON.stringify({ agentId: imported.agentId, sessionId: imported.id, title: imported.title }),
      taskId
    );
    const insert = db.prepare("INSERT INTO task_messages (id, task_id, role, content, images, created_at, imported) VALUES (?, ?, ?, ?, '[]', ?, 1)");
    for (const message of imported.messages) insert.run(nanoid(), taskId, message.role, message.content, message.createdAt || fallbackAt);
    const name = getAdapter(imported.agentId)?.name ?? imported.agentId;
    // 这条说明也算搬来的：任务在用户发话之前仍然是「没开始」
    const note =
      `以上是从 ${name} 的对话「${imported.title}」搬过来的文字记录${imported.omitted ? "（只搬了最近一部分，更早的它自己还记得）" : ""}。` +
      `接下来在这里发的话会接着那个对话聊，用的是复制出来的一份，原对话不会变。`;
    insert.run(nanoid(), taskId, "system", note, fallbackAt);
  }

  /** 任务的第一轮：按需建子任务计划，然后交给 Agent。建任务时带了需求、或者「先建任务后说需求」的第一条消息都走这里。 */
  private beginFirstTurn(
    task: Task,
    adapter: AgentAdapter,
    prompt: string,
    images: string[],
    actor: string,
    multiAgentPlan?: MultiAgentPlan,
    autoPlanSubtasks?: boolean,
    /** 先记过的用户消息（拆分前就显示出来了），不用再记一遍。 */
    recordedMessageId?: string
  ): void {
    const id = task.id;
    const agentId = task.agentId;
    const input = { multiAgentPlan, autoPlanSubtasks, actor };
    const subtaskPlan = input.multiAgentPlan || input.autoPlanSubtasks === false ? null : planSubtasks(prompt);
    const { run } = orchestrator.startRun({ task, prompt, images, source: "create_task" });
    const plannedSubtasks = input.multiAgentPlan
      ? createPlannedSubtasksFromPlan(task, input.multiAgentPlan)
      : subtaskPlan
        ? createPlannedSubtasks(task, subtaskPlan)
        : [];
    const planSummary = input.multiAgentPlan
      ? { confidence: 1, reasons: [input.multiAgentPlan.reasoning].filter(Boolean) }
      : subtaskPlan
        ? { confidence: subtaskPlan.confidence, reasons: subtaskPlan.reasons }
        : null;
    if (planSummary && plannedSubtasks.length > 0) {
      emitTaskEvent({
        taskId: id,
        type: "log",
        runId: run.id,
        domainName: "subtask.plan.created",
        payload: {
          message: `已生成 ${plannedSubtasks.length} 个计划子任务${input.multiAgentPlan ? "（AI 智能分配 Agent）" : ""}`,
          confidence: planSummary.confidence,
          reasons: planSummary.reasons,
          subtasks: plannedSubtasks.map((subtask) => ({
            id: subtask.id,
            title: subtask.title,
            dependencyIds: subtask.dependencyIds,
            assignedAgentId: subtask.assignedAgentId,
          })),
        },
      });
      recordAudit({
        actor: input.actor,
        agentId,
        taskId: id,
        action: "create_subtask_plan",
        detail: {
          subtaskCount: plannedSubtasks.length,
          confidence: planSummary.confidence,
          reasons: planSummary.reasons,
          source: input.multiAgentPlan?.source ?? "heuristic",
        },
      });
    }
    const ctx = this.createCtx(task, run.id, prompt);
    const messageId = recordedMessageId ?? this.recordUserMessage(id, prompt, images);
    // 有 AI 拆分计划时，第一轮不调用总管家：只拍工作区快照（撤回还能回到这条需求之前）、记一条计划说明，
    // 这一轮直接结束，子任务随即按计划派发。活都交给子任务，最后的汇总再由总管家来做。
    if (input.multiAgentPlan && plannedSubtasks.length > 0) {
      const note = buildPlanStartNote(input.multiAgentPlan, plannedSubtasks, adapter.name);
      this.launch(id, run.id, adapter, ctx, () => this.runTurn(task, ctx, run.id, messageId, async () => {
        this.recordSystemMessage(id, note);
        ctx.setStatus("review");
      }), "任务执行异常");
      return;
    }

    this.launch(id, run.id, adapter, ctx, () => this.runTurn(task, ctx, run.id, messageId, () => adapter.run(ctx, { text: expandPastedText(prompt, pasteOptions(adapter)), images })), "任务执行异常");
  }

  /** 正在为第一条需求做 AI 拆分的任务：拆分要调一次总管家 Agent，期间再来的消息先挡住。 */
  private splittingTasks = new Set<string>();

  /**
   * 「先建任务、后说需求」的 AI 智能拆分：第一条需求到了才让总管家拆分，只分给建任务时勾的那几个 Agent / 角色，
   * 拆完直接按计划开跑（子任务自动推进）。拆不出子任务或者拆分失败，就按普通任务交给总管家自己做。
   */
  private async splitAndStart(taskId: string, prompt: string, images: string[], actor: string): Promise<void> {
    const task = this.getTask(taskId);
    if (!task) return;
    const adapter = getAdapter(task.agentId);
    if (!adapter) return;
    this.splittingTasks.add(taskId);
    const stamp = now();
    db.prepare("UPDATE tasks SET status = 'running', prompt = CASE WHEN prompt = '' THEN ? ELSE prompt END, updated_at = ? WHERE id = ?").run(prompt, stamp, taskId);
    emitTaskEvent({ taskId, type: "status", payload: { status: "running" } });
    // 拆分要等一会儿，先把用户这条需求显示出来。
    const messageId = this.recordUserMessage(taskId, prompt, images);
    emitTaskEvent({ taskId, type: "log", payload: { message: `${adapter.name} 正在拆分需求、分配 Agent……` } });
    let plan: MultiAgentPlan | null = null;
    try {
      const { planMultiAgentTask } = await import("./multiAgentPlannerService.ts");
      plan = await planMultiAgentTask({ prompt, workspaceId: task.workspaceId, plannerAgentId: task.agentId, agentPool: task.splitAgentPool ?? [] });
    } catch (err) {
      emitTaskEvent({ taskId, type: "log", payload: { message: `AI 拆分失败，改由 ${adapter.name} 直接处理：${(err as Error).message}` } });
    } finally {
      this.splittingTasks.delete(taskId);
    }
    const current = this.getTask(taskId);
    if (!current) return;
    // 只规划出一条、而且就是交给总管家自己做的：等于不用拆，直接按用户原话做，省掉「子任务 + 汇总」两轮。
    const single = plan?.subtasks.length === 1 ? plan.subtasks[0] : null;
    if (single && (!single.targetAgentId || single.targetAgentId === current.agentId)) {
      emitTaskEvent({ taskId, type: "log", payload: { message: `这条需求不用拆分，由 ${adapter.name} 直接处理` } });
      this.beginFirstTurn(current, adapter, prompt, images, actor, undefined, false, messageId);
      return;
    }
    if (plan && plan.subtasks.length > 0) {
      db.prepare("UPDATE tasks SET auto_advance_plan = 1, updated_at = ? WHERE id = ?").run(now(), taskId);
      for (const warning of plan.warnings) emitTaskEvent({ taskId, type: "log", payload: { message: warning } });
      this.beginFirstTurn(this.getTask(taskId)!, adapter, prompt, images, actor, { ...plan, prompt }, undefined, messageId);
    } else {
      if (plan) emitTaskEvent({ taskId, type: "log", payload: { message: `这条需求不用拆分，由 ${adapter.name} 直接处理` } });
      this.beginFirstTurn(current, adapter, prompt, images, actor, undefined, false, messageId);
    }
  }

  /** 用户发起的一轮：先拍快照（供撤回和统计改动用）再跑 Agent。改了哪些文件由 launch 在结束时统一统计。 */
  private async runTurn(task: Task, ctx: TaskRuntimeContext, runId: string, messageId: string, start: () => Promise<void>): Promise<void> {
    if (await this.snapshotBeforeRun(task, ctx, runId, messageId)) await start();
  }

  /** 记一条文件改动：「文件 / Diff」页、图片墙和流程页都从这里来。at：改动算在什么时候，不传就是现在。 */
  private saveFileChange(taskId: string, runId: string | undefined, change: SnapshotFileChange, at = now()): void {
    const { action, diff, changedAt } = change;
    // Windows 上 Codex 报的是反斜杠、git 给的是斜杠，统一成斜杠，不然同一个文件会当成两个
    const path = process.platform === "win32" ? change.path.replaceAll("\\", "/") : change.path;
    db.prepare("INSERT INTO file_changes (id, task_id, path, action, diff, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(nanoid(), taskId, path, action, diff ?? null, at);
    recordArtifact({ taskId, runId, kind: "file", name: path, path, metadata: { action, hasDiff: Boolean(diff), changedAt } });
    emitTaskEvent({ taskId, type: "file", payload: { path, action, diff: diff ?? null }, runId });
  }

  /**
   * Claude Code、Antigravity、OpenClaw 这类 Agent 不会告诉我们改了哪些文件，"文件 / Diff"页和图片墙就一直是空的。
   * 这里在一轮结束后拿开始前的快照和现在的工作区比一下补上。Codex 会自己报改了哪些代码，但跑脚本画出来的图不报，所以只替它补图片。
   * 同一工作区同时有别的任务在改的话，它们的改动也会算进来。
   *
   * 停止之后 Agent 可能过几秒才真正退出，算 diff 也要一会儿，用户这时可能已经发了下一条。所以：
   * 改动的时间记成这一轮标为结束的时刻，不然会算到下一条要求头上；下一轮已经开始的话，只算到它开始之前。
   *
   * 并行的子任务都跟同一个快照比，先结束的那个会把别的刚画好的也记下来，Codex 还会自己先报一遍。
   * 所以记的时候留着文件最后变动的时间，记过之后没再动过的不重复记。
   */
  private async recordRunFileChanges(taskId: string, runId: string): Promise<void> {
    // 这一步在一轮结束之后才跑，任务可能已被删除、服务可能正在关闭（数据库已关），都只能安静跳过，不能再抛错。
    try {
      const task = this.getTask(taskId);
      const workspace = task ? getWorkspace(task.workspaceId) : null;
      const snapshot = snapshotForRun(runId);
      if (!task || !workspace || !snapshot) return;
      const run = db.prepare("SELECT finished_at FROM task_runs WHERE id = ?").get(runId) as { finished_at: string | null } | undefined;
      const endedAt = run?.finished_at ?? now();
      const reportsItself = Boolean(db.prepare("SELECT 1 FROM artifacts WHERE run_id = ? AND kind = 'file' LIMIT 1").get(runId));
      const lastRecord = db.prepare(
        "SELECT metadata, created_at FROM artifacts WHERE task_id = ? AND kind = 'file' AND path = ? AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT 1"
      );
      const wanted = (change: SnapshotFileChange) => {
        if (reportsItself && !isImageFile(change.path)) return false;
        const row = lastRecord.get(taskId, change.path, snapshot.createdAt) as { metadata: string; created_at: string } | undefined;
        if (!row) return true;
        const last = JSON.parse(row.metadata) as Pick<SnapshotFileChange, "action" | "changedAt">;
        if ((last.action === "deleted") !== (change.action === "deleted")) return true;
        // Agent 自己报的没有变动时间，用它报的时间
        return change.changedAt !== undefined && change.changedAt > (last.changedAt ?? Date.parse(row.created_at));
      };
      const changes = await diffSinceSnapshot(snapshot, task.worktreePath ?? workspace.path, wanted);
      if (!this.getTask(taskId)) return;
      for (const change of changes) this.saveFileChange(taskId, runId, change, endedAt);
    } catch (err) {
      try {
        if (this.getTask(taskId)) emitTaskEvent({ taskId, type: "log", payload: { message: `统计这一轮的文件改动失败：${(err as Error).message}` }, runId });
      } catch {
        // 数据库已关闭
      }
    }
  }

  /**
   * 派发前给工作区拍快照，供"撤回这一轮"用。拍失败不阻塞派发，只是这一轮不能撤回。
   * 返回拍完之后还要不要启动 Agent：拍快照期间用户点了停止 / 删了任务，就不能再启动。
   */
  private async snapshotBeforeRun(task: Task, ctx: TaskRuntimeContext, runId: string, messageId: string): Promise<boolean> {
    const workspace = getWorkspace(task.workspaceId);
    if (workspace) {
      try {
        await createSnapshot({ workspaceId: workspace.id, workspacePath: task.worktreePath ?? workspace.path, taskId: task.id, runId, messageId, kind: "before_run" });
        // 拍快照期间任务被删了：快照记录是删除之后才写进去的，清掉免得留下孤儿数据。
        if (!this.getTask(task.id)) deleteTaskSnapshots(task.id);
      } catch (err) {
        if (this.getTask(task.id)) {
          ctx.log(err instanceof SnapshotSkippedError ? err.message : `工作区快照失败，这一轮之后不能撤回：${(err as Error).message}`);
        }
      }
    }
    return this.getTask(task.id)?.status === "running";
  }

  listSnapshots(taskId: string): WorkspaceSnapshot[] {
    return listTaskSnapshots(taskId);
  }

  private resolveSnapshot(taskId: string, snapshotId: string) {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    const snapshot = getSnapshot(snapshotId);
    if (!snapshot || snapshot.taskId !== taskId) throw new Error("找不到这个快照");
    const workspace = getWorkspace(snapshot.workspaceId);
    if (!workspace) throw new Error("快照所在的工作区已经不存在");
    // 单独分支目录的任务：快照拍的是那个目录，撤回也回到那个目录
    return { task, snapshot, workspace, workDir: task.worktreePath ?? workspace.path };
  }

  previewSnapshotRestore(taskId: string, snapshotId: string): Promise<RestorePreview> {
    const { snapshot, workDir } = this.resolveSnapshot(taskId, snapshotId);
    return previewRestore(snapshot, workDir);
  }

  async restoreSnapshot(taskId: string, snapshotId: string, actor: string): Promise<{ preview: RestorePreview }> {
    const { task, snapshot, workspace, workDir } = this.resolveSnapshot(taskId, snapshotId);
    const busyStatuses = ["running", "needs_approval", "waiting", "queued"];
    const busyInWorkspace = (db.prepare("SELECT id, title, status FROM tasks WHERE workspace_id = ?").all(workspace.id) as {
      id: string;
      title: string;
      status: string;
    }[]).filter((row) => busyStatuses.includes(row.status));
    if (busyInWorkspace.length) {
      throw new Error(`工作区里还有任务在运行（${busyInWorkspace.map((row) => row.title).join("、")}），等它们停下再撤回`);
    }

    const { preview, safety } = await restoreSnapshot(snapshot, workDir);
    const anchor = snapshot.messageId
      ? this.listMessages(taskId).find((message) => message.id === snapshot.messageId)?.content ?? ""
      : "";
    const what = snapshot.kind === "before_restore" ? "上一次撤回之前的状态" : `「${clipTitle(anchor, 30) || "这一轮"}」发出之前`;
    const summary = [
      preview.restore.length ? `还原 ${preview.restore.length} 个` : null,
      preview.recreate.length ? `恢复 ${preview.recreate.length} 个被删的` : null,
      preview.remove.length ? `删除 ${preview.remove.length} 个新增的` : null,
    ]
      .filter(Boolean)
      .join("、");
    // 先把"撤回前"快照挂到这条系统消息上，再发出消息：前端一收到新消息就会去拉快照列表。
    const systemMessageId = nanoid();
    linkSnapshotMessage(safety.id, systemMessageId);
    this.recordMessage(
      taskId,
      "system",
      `已把工作区文件回退到${what}：${summary || "没有文件需要改动"}。对话记录不变；撤回前的文件已自动保存，点这条消息上的"恢复撤回前的文件"可以还原。`,
      [],
      systemMessageId
    );
    recordAudit({
      actor,
      agentId: task.agentId,
      taskId,
      action: "restore_workspace_snapshot",
      detail: { snapshotId, kind: snapshot.kind, safetySnapshotId: safety.id, ...preview },
    });
    return { preview };
  }

  private recordMessage(taskId: string, role: TaskMessage["role"], content: string, images: string[] = [], messageId = nanoid()): string {
    const createdAt = now();
    db.prepare("INSERT INTO task_messages (id, task_id, role, content, images, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      messageId,
      taskId,
      role,
      content,
      JSON.stringify(images),
      createdAt
    );
    emitTaskEvent({ taskId, type: "message", payload: { id: messageId, role, content, images }, createdAt });
    return messageId;
  }

  private recordUserMessage(taskId: string, content: string, images: string[] = []): string {
    return this.recordMessage(taskId, "user", content, images);
  }

  private recordSystemMessage(taskId: string, content: string): string {
    return this.recordMessage(taskId, "system", content, []);
  }

  /** 在任务对话里记一条系统说明（比如「已提交 abc123」），界面会实时收到。 */
  addSystemNote(taskId: string, content: string): string {
    if (!this.getTask(taskId)) throw new Error("任务不存在");
    return this.recordSystemMessage(taskId, content);
  }

  /** 删任务时因为有没提交的改动而留下来的单独分支目录。 */
  listLeftoverWorktrees(): LeftoverWorktree[] {
    const active = (db.prepare("SELECT worktree_root FROM tasks WHERE worktree_root IS NOT NULL").all() as { worktree_root: string }[]).map((row) => row.worktree_root);
    return listLeftoverWorktrees(path.join(config.dataDir, "worktrees"), new Set(active));
  }

  /** 删掉一个留下的单独分支目录（里面没提交的改动也一起删，分支保留）。 */
  deleteLeftoverWorktree(name: string, actor: string): void {
    const target = this.listLeftoverWorktrees().find((item) => item.name === name);
    if (!target) throw new Error("找不到这个留下的目录（可能已经删了，或者还有任务在用）");
    deleteLeftoverWorktree(path.join(config.dataDir, "worktrees"), name);
    recordAudit({ actor, agentId: null, taskId: null, action: "delete_leftover_worktree", detail: target });
  }

  /** 这个任务实际干活的文件夹：工作区本身。 */
  getTaskWorkDir(taskId: string): string {
    const task = this.getTask(taskId);
    if (!task) throw new Error("任务不存在");
    if (task.worktreePath) {
      if (!fs.existsSync(task.worktreePath)) throw new Error(`这个任务的单独分支目录不见了：${task.worktreePath}`);
      return task.worktreePath;
    }
    const workspace = getWorkspace(task.workspaceId);
    if (!workspace) throw new Error("找不到这个任务的工作区");
    return workspace.path;
  }

  /** 去哪些文件夹里找这个任务的文件，预览和图片墙用。 */
  getTaskFolders(taskId: string): PreviewFolders {
    const moves = (
      db
        .prepare("SELECT payload, created_at FROM domain_events WHERE task_id = ? AND name = 'task.workspace.changed' ORDER BY created_at ASC, rowid ASC")
        .all(taskId) as { payload: string; created_at: string }[]
    ).map((row) => ({ from: getWorkspace(JSON.parse(row.payload).previousWorkspaceId)?.path, at: row.created_at }));
    const slashes = (file: string) => file.replaceAll("\\", "/");
    const changedAt = new Map<string, string>();
    if (moves.length > 0) {
      const rows = db.prepare("SELECT path, created_at FROM file_changes WHERE task_id = ? ORDER BY created_at ASC, rowid ASC").all(taskId) as { path: string; created_at: string }[];
      for (const row of rows) changedAt.set(slashes(row.path), row.created_at);
    }
    return {
      current: this.getTaskWorkDir(taskId),
      earlier: moves.flatMap((move) => move.from ?? []).reverse(),
      madeIn: (file) => {
        const at = changedAt.get(slashes(file));
        return at && moves.find((move) => at <= move.at)?.from;
      },
    };
  }

  changeTaskWorkspace(taskId: string, workspaceId: string, confirmed: boolean, actor: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    if (task.workspaceId === workspaceId) return task;
    if (task.status === "running" || task.status === "needs_approval") {
      throw new Error("任务正在运行或等待审批，不能切换工作区");
    }
    if (task.worktreePath) {
      throw new Error(`这个任务在单独的分支目录（${task.worktreeBranch ?? "单独分支"}）里干活，不能换工作区；需要的话新建一个任务`);
    }

    const oldWorkspace = getWorkspace(task.workspaceId);
    const nextWorkspace = getWorkspace(workspaceId);
    if (!nextWorkspace) throw new Error(`未知 workspace: ${workspaceId}`);
    if (nextWorkspace.allowedAgentKinds.length > 0 && !nextWorkspace.allowedAgentKinds.includes(task.agentKind)) {
      throw new Error(`工作区「${nextWorkspace.name}」不允许用这个任务的底座，可以在工作区的「可用底座」里打开`);
    }

    const hasHistory = this.taskHasWorkspaceBoundHistory(taskId);
    if (hasHistory && !confirmed) {
      throw new Error("该任务已有运行记录或消息，切换工作区需要确认");
    }

    const updatedAt = now();
    db.prepare("UPDATE tasks SET workspace_id = ?, agent_sessions = NULL, updated_at = ? WHERE id = ?").run(workspaceId, updatedAt, taskId);
    this.recordSystemMessage(
      taskId,
      `工作区已从「${oldWorkspace?.name ?? task.workspaceId}」切换到「${nextWorkspace.name}」。后续 Agent 将在新工作区执行；历史消息、产物和文件记录仍属于切换前的上下文。`
    );
    recordDomainEvent({
      name: "task.workspace.changed",
      taskId,
      payload: {
        previousWorkspaceId: task.workspaceId,
        previousWorkspaceName: oldWorkspace?.name ?? null,
        workspaceId,
        workspaceName: nextWorkspace.name,
        confirmed,
        hadHistory: hasHistory,
      },
    });
    recordAudit({
      actor,
      agentId: task.agentId,
      taskId,
      action: "change_task_workspace",
      detail: {
        previousWorkspaceId: task.workspaceId,
        workspaceId,
        confirmed,
        hadHistory: hasHistory,
      },
    });
    return this.getTask(taskId)!;
  }

  sendMessage(taskId: string, message: string, images: string[], actor: string): void {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    const adapter = getAdapter(task.agentId);
    if (!adapter) throw new Error(missingAgentMessage(task.agentId));
    assertConnected(adapter);
    if (this.splittingTasks.has(taskId)) throw new Error("AI 正在拆分上一条需求，等拆完再发");
    // 开了 AI 智能拆分、还没拆过：这条就是第一条需求，先拆分再开跑。
    if (task.splitAgentPool && listSubtasks(taskId).length === 0 && listTaskRuns(taskId).length === 0) {
      recordAudit({ actor, agentId: task.agentId, taskId, action: "send_message", detail: { message, images, source: "split_first_message" } });
      void this.splitAndStart(taskId, message, images, actor);
      return;
    }
    this.cancelAutoRetry(taskId);
    this.dispatchContinue(taskId, message, images, actor);
  }

  /** 实际把一条消息交给 adapter.continueTask，sendMessage 和队列推进都走这里。 */
  private dispatchContinue(
    taskId: string,
    text: string,
    images: string[],
    actor: string,
    source?: AgentRequestSource,
    sourceRunId?: string | null,
    /** 对话里显示的话和发给 Agent 的不一样时传 */
    shownText = text
  ): void {
    const task = this.getTask(taskId);
    if (!task) return;
    const adapter = getAdapter(task.agentId);
    if (!adapter) return;
    syncAgentDescriptor(toDescriptor(adapter));
    const continuedSubtaskId = this.resolveContinueSubtaskId(taskId, sourceRunId ?? null, source);
    const { run } = orchestrator.startRun({
      task,
      prompt: text,
      images,
      source: source ?? (actor === "queue" ? "queue" : "user_message"),
      sourceRunId: sourceRunId ?? null,
      subtaskId: continuedSubtaskId,
    });

    const messageId = this.recordUserMessage(taskId, shownText, images);
    recordAudit({
      actor,
      agentId: task.agentId,
      taskId,
      action: source === "retry" ? "dispatch_retry" : "send_message",
      detail: {
        message: text,
        images,
        source: source ?? (actor === "queue" ? "queue" : "user_message"),
        sourceRunId: sourceRunId ?? null,
        continuedSubtaskId,
      },
    });
    this.setStatus(taskId, "running", run.id);

    const ctx = this.createCtx(task, run.id, text, { continuing: true });
    this.launch(taskId, run.id, adapter, ctx, () => this.runTurn(task, ctx, run.id, messageId, () => adapter.continueTask(ctx, { text: expandPastedText(text, pasteOptions(adapter)), images })), "任务执行异常");
  }

  private resolveContinueSubtaskId(taskId: string, sourceRunId?: string | null, source?: AgentRequestSource): string | null {
    const subtasks = listSubtasks(taskId);
    const childSubtaskIds = new Set(subtasks.filter((subtask) => subtask.parentSubtaskId).map((subtask) => subtask.id));
    if (childSubtaskIds.size === 0) return null;

    const runs = listTaskRuns(taskId);
    if (sourceRunId) {
      const sourceRun = runs.find((run) => run.id === sourceRunId);
      if (sourceRun?.subtaskId && childSubtaskIds.has(sourceRun.subtaskId)) return sourceRun.subtaskId;
    }

    const shouldResumeStoppedChild = !source || source === "user_message";
    if (!shouldResumeStoppedChild) return null;

    for (const run of [...runs].reverse()) {
      if (run.status !== "stopped") continue;
      if (!run.subtaskId || !childSubtaskIds.has(run.subtaskId)) continue;
      const subtask = subtasks.find((item) => item.id === run.subtaskId);
      if (subtask?.status === "stopped") return run.subtaskId;
    }
    return null;
  }

  private createAgentHandoffSubtask(task: Task, agentId: string, prompt: string): string {
    const primary = ensurePrimarySubtask(task);
    const id = nanoid();
    const createdAt = now();
    db.prepare(
      `INSERT INTO subtasks (id, task_id, parent_subtask_id, title, status, assigned_agent_id, dependency_ids, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', ?, '[]', ?, ?)`
    ).run(id, task.id, primary.id, `转交：${clipTitle(prompt, 58)}`, agentId, createdAt, createdAt);
    return id;
  }

  listRunnableSubtasks(taskId: string): Subtask[] {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    return orchestrator.listRunnableSubtasksForTask(taskId).filter((subtask) => Boolean(subtask.parentSubtaskId));
  }

  dispatchNextSubtask(
    taskId: string,
    input: { agentId?: string | null; prompt?: string | null; model?: string | null; images?: string[] },
    actor: string
  ): SubtaskDispatchResult {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    if (task.status === "running" || task.status === "needs_approval") {
      throw new Error("任务正在运行或等待审批，请先停止或处理审批后再派发子任务");
    }

    const [subtask] = this.listRunnableSubtasks(taskId);
    if (!subtask) throw new Error("当前没有依赖已满足的待执行子任务");
    return this.startSubtask(task, subtask, input, actor);
  }

  /** 派发一个子任务（不检查任务是否在跑：并行时别的子任务可能正在跑）。 */
  private startSubtask(
    task: Task,
    subtask: Subtask,
    input: { agentId?: string | null; prompt?: string | null; model?: string | null; images?: string[] },
    actor: string
  ): SubtaskDispatchResult {
    const taskId = task.id;
    const summary = isPlanSummarySubtask(subtask);
    const requestedAgentId = input.agentId?.trim() || subtask.assignedAgentId || task.agentId;
    const adapter = getAdapter(requestedAgentId);
    if (!adapter) throw new Error(`找不到这个 Agent：${requestedAgentId}`);
    const agentId = adapter.id ?? adapter.kind;
    if (!adapter.isConfigured()) throw new Error(`agent "${agentId}" 尚未配置，不能派发子任务`);
    assertConnected(adapter);

    const workspace = getWorkspace(task.workspaceId);
    if (!workspace) throw new Error(`未知 workspace: ${task.workspaceId}`);
    if (workspace.allowedAgentKinds.length > 0 && !workspace.allowedAgentKinds.includes(adapter.kind)) {
      throw new Error(`工作区「${workspace.name}」不允许用底座「${adapter.name}」，可以在工作区的「可用底座」里打开`);
    }

    const latestRun = listTaskRuns(taskId).at(-1);
    const note = input.prompt?.trim() || "";
    // 智能多 Agent 规划确认时已经为这条子任务拼好了带技能资料的最终 prompt（subtask.plannedPrompt）；
    // 没有显式调度说明覆盖时直接用它，不再套用通用模板——保留通用模板只是给手动/本地启发式拆分兜底。
    const basePrompt = summary
      ? this.buildPlanSummaryPrompt(task)
      : !note && subtask.plannedPrompt
        ? subtask.plannedPrompt
        : [
            `请执行计划子任务：「${subtask.title}」。`,
            note ? `调度说明：${note}` : "",
            "请结合当前任务上下文，只处理这个子任务范围；完成后说明结果、产物和需要复核的点。",
            `原始任务：${this.originalRequest(task)}`,
            this.conversationContext(taskId),
          ].filter(Boolean).join("\n\n");
    // 重试时用户写的恢复说明附在原指令后面（不替换掉规划好的指令）。
    const retryNote = this.retryNotes.get(subtask.id);
    this.retryNotes.delete(subtask.id);
    const withRetryNote = retryNote && !summary ? `${basePrompt}

${retryNote}` : basePrompt;
    // 依赖前面子任务的，把它们的最后回复附上：前一步的成果如果只写在回复里（没落成文件），后一步也能接着用。
    let prompt = summary ? withRetryNote : this.withUpstreamResults(task, subtask, withRetryNote);
    const handover = readFailoverState(subtask.id);
    if (handover.sourceRunId) {
      const previous = listTaskRuns(taskId).find(item => item.id === handover.sourceRunId);
      const paths = [...new Set((db.prepare("SELECT payload FROM domain_events WHERE task_id = ? AND run_id = ? AND legacy_type = 'file' LIMIT 30").all(taskId, handover.sourceRunId) as { payload: string }[]).flatMap(item => {
        try { const file = JSON.parse(item.payload); return typeof file.path === "string" ? [file.path] : []; } catch { return []; }
      }))];
      prompt += `\n\n接续交接（不是从头重做整个任务）：上一执行者 ${previous?.agentId ?? "未知"} / ${previous?.model ?? "默认模型"} 因${handover.reason ?? "平台访问限制"}中断。\n先检查工作区现状，保留已经完成的工作，只完成本子任务尚未完成的部分。不要重复执行已经成功的发送、发布、支付、提交或部署；无法确认是否执行过时先询问用户。无法继承其他 Agent 的内部会话。\n上一轮已记录的文件：${paths.join("、") || "无（不代表未发生改动，请检查现场）"}\n上一轮最后回复（仅供参考）：\n${this.lastAgentReply(handover.sourceRunId).slice(-4000)}`;
    }
    const images = input.images ?? [];
    const model = input.model !== undefined
      ? input.model?.trim() || null
      : subtask.model != null ? subtask.model.trim() || null : (agentId === task.agentId ? task.model : null);

    syncAgentDescriptor(toDescriptor(adapter));
    const { run, request } = orchestrator.startRun({
      task,
      prompt,
      images,
      source: "subtask_dispatch",
      sourceRunId: latestRun?.id ?? null,
      agentId,
      agentKind: adapter.kind,
      model,
      subtaskId: subtask.id,
    });
    const dispatchedSubtask = listSubtasks(taskId).find((item) => item.id === subtask.id) ?? subtask;

    this.recordUserMessage(
      taskId,
      summary
        ? `所有子任务都完成了，交给 ${adapter.name} 汇总结果`
        : `派发子任务给 ${adapter.name}：「${subtask.title}」${note ? ` - ${note}` : ""}`,
      images
    );
    emitTaskEvent({
      taskId,
      type: "log",
      runId: run.id,
      domainName: "subtask.dispatched",
      payload: {
        message: `已派发子任务「${subtask.title}」给 ${adapter.name}`,
        requestId: request.id,
        sourceRunId: latestRun?.id ?? null,
        targetRunId: run.id,
        subtaskId: subtask.id,
        targetAgentId: agentId,
        targetAgentKind: adapter.kind,
      },
    });
    createNotification({
      level: "info",
      title: "子任务已派发",
      detail: `${subtask.title} -> ${adapter.name}`,
      taskId,
      source: "subtask_dispatch",
      sourceKey: `subtask_dispatch:${request.id}`,
    });
    recordAudit({
      actor,
      agentId,
      taskId,
      action: "dispatch_subtask",
      detail: {
        requestId: request.id,
        sourceRunId: latestRun?.id ?? null,
        targetRunId: run.id,
        subtaskId: subtask.id,
        title: subtask.title,
        targetAgentKind: adapter.kind,
        prompt: note,
        images,
      },
    });
    this.setStatus(taskId, "running", run.id);

    // 汇总这一轮用主任务的会话（AI 拆分的任务第一轮不调 Agent，这时还没有会话，汇总就新开一个，之后追问接着它聊）；
    // 普通子任务各开各的会话。
    const reuseMain = summary && agentId === task.agentId && model === task.model;
    const continueMain = reuseMain && Boolean(task.sessionKey);
    const runtimeTask: Task = { ...task, agentId, agentKind: adapter.kind, model,
      subAgentId: reuseMain ? task.subAgentId : null, sessionKey: reuseMain ? task.sessionKey : null };
    const ctx = this.createCtx(runtimeTask, run.id, prompt, reuseMain ? { continuing: continueMain } : { subtask: dispatchedSubtask, agentName: adapter.name });
    this.launch(
      taskId,
      run.id,
      adapter,
      ctx,
      () => (continueMain ? adapter.continueTask(ctx, { text: prompt, images }) : adapter.run(ctx, { text: prompt, images })),
      "子任务执行异常"
    );

    return { subtask: dispatchedSubtask, run, request };
  }

  /** 汇总这一轮发给主任务 Agent 的内容：用户原始需求 + 每个子任务最后的回复。 */
  /** 一个子任务的结果段落：标题、哪个 Agent 做的、它最后的回复（去掉对话里加的【子任务 · Agent】标签）。 */
  private subtaskResultSection(task: Task, subtask: Subtask, heading: string, maxChars: number): string {
    const run = listTaskRuns(task.id).filter((item) => item.subtaskId === subtask.id).at(-1);
    const agentName = getAdapter(run?.agentId ?? subtask.assignedAgentId ?? "")?.name ?? run?.agentId ?? subtask.assignedAgentId ?? "未知 Agent";
    const reply = run ? this.lastAgentReply(run.id).replace(/^【[^】\n]*】\n/, "").trim() : "";
    return `### ${heading}（${agentName}）\n${reply ? clipText(reply, maxChars) : "（这个子任务没有留下文字结果，成果可能直接在工作区的文件里）"}`;
  }

  private withUpstreamResults(task: Task, subtask: Subtask, prompt: string): string {
    if (subtask.dependencyIds.length === 0) return prompt;
    const all = listSubtasks(task.id);
    const upstream = subtask.dependencyIds
      .map((id) => all.find((item) => item.id === id))
      .filter((item): item is Subtask => Boolean(item));
    if (upstream.length === 0) return prompt;
    return [
      prompt,
      "---",
      "这一步依赖前面的子任务，下面是它们完成后最后的回复（成果也可能已经写在工作区的文件里，需要时自己去看）：",
      ...upstream.map((item) => this.subtaskResultSection(task, item, item.title, 3000)),
    ].join("\n\n");
  }

  private buildPlanSummaryPrompt(task: Task): string {
    const subtasks = listSubtasks(task.id).filter((subtask) => subtask.parentSubtaskId && !isPlanSummarySubtask(subtask));
    const sections = subtasks.map((subtask, index) => this.subtaskResultSection(task, subtask, `${index + 1}. ${subtask.title}`, 4000));
    return [
      `用户最初的需求：${task.prompt}`,
      `这个需求拆成了 ${subtasks.length} 个子任务，由不同 Agent 在同一个工作区里并行完成。各子任务最后的回复如下：`,
      ...sections,
      [
        "现在由你作为总负责人收尾：",
        "1. 汇总每个子任务做了什么、结果怎样；",
        "2. 它们是同时改同一个文件夹的，可能互相覆盖或不一致，必要时直接看工作区里的文件确认，发现问题可以直接修；",
        "3. 用简洁的中文把最终结果交给用户，并说明还需要用户做什么。",
      ].join("\n"),
    ].join("\n\n");
  }

  /** 用户最初要做的事：建任务时写的需求；建任务时没写（先建空任务再在对话里说）就用用户的第一条消息。 */
  private originalRequest(task: Task): string {
    if (task.prompt.trim()) return task.prompt.trim();
    const first = this.listMessages(task.id).find((message) => message.role === "user" && !isDispatchNotice(message.content));
    return first?.content.trim() || "（建任务时没有写需求，见下面之前的对话）";
  }

  /**
   * 换了个 Agent 接手（转交、重做时换人、额度用完自动接续）时附上的「之前的对话」：
   * 新 Agent 读不到别的 Agent 的内部会话，只给它一句「重试」它不知道要重试什么。
   * 按时间顺序带上用户说过的话和 Agent 的回复（每条截短），总长有上限，超出时保留第一条需求和最近的部分。
   */
  private conversationContext(taskId: string, maxChars = 6000, since: string | null = null): string {
    const lines = this.listMessages(taskId)
      .filter((message) => !since || message.createdAt > since)
      .filter((message) => (message.role === "user" && !isDispatchNotice(message.content)) || message.role === "agent")
      .map((message) => {
        const text = message.content.trim().replace(/\n{3,}/g, "\n\n");
        return message.role === "user" ? `【用户】${clipText(text, 1500)}` : `【Agent 回复】${clipText(text, 800)}`;
      });
    if (!lines.length) return "";
    const kept: string[] = [];
    let used = lines[0]!.length;
    for (let index = lines.length - 1; index > 0; index -= 1) {
      if (used + lines[index]!.length > maxChars) {
        kept.unshift("……（中间较早的对话省略）");
        break;
      }
      used += lines[index]!.length;
      kept.unshift(lines[index]!);
    }
    return [
      since
        ? "你上次在这个任务里停下以后，又发生了下面这些（更早的你自己记得；别的 Agent 的内部会话你读不到，这里只有用户说过的话和它们的回复）："
        : "之前的对话（你是新接手的，读不到之前 Agent 的内部会话；下面按时间顺序附上用户说过的话和 Agent 的回复）：",
      lines[0]!,
      ...kept,
    ].join("\n");
  }

  /** 转回之前用过的 Agent：它自己记得到上次为止的内容，只补上这之后的对话和别人改过的文件。 */
  private contextSince(taskId: string, since: string): string {
    const talk = this.conversationContext(taskId, 6000, since);
    const rows = db
      .prepare(
        "SELECT DISTINCT a.path AS path FROM artifacts a JOIN task_runs r ON r.id = a.run_id WHERE a.task_id = ? AND a.kind = 'file' AND r.started_at > ? ORDER BY a.path"
      )
      .all(taskId, since) as Array<{ path: string }>;
    const files = rows.length
      ? ["这期间改过或新增的文件：", ...rows.slice(0, 40).map((row) => `- ${row.path}`), ...(rows.length > 40 ? [`- ……共 ${rows.length} 个`] : [])].join("\n")
      : "";
    return [talk, files].filter(Boolean).join("\n\n");
  }

  private lastAgentReply(runId: string): string {
    const rows = db
      .prepare("SELECT payload FROM domain_events WHERE run_id = ? AND legacy_type = 'message' ORDER BY created_at DESC, rowid DESC")
      .all(runId) as Array<{ payload: string }>;
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload) as { role?: string; content?: string };
        if (payload.role === "agent" && payload.content) return payload.content;
      } catch {
        // 跳过坏数据
      }
    }
    return "";
  }

  dispatchAgentHandoff(
    taskId: string,
    input: { agentId: string; prompt: string; subtaskId?: string | null; model?: string | null; images?: string[] },
    actor: string
  ): void {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    if (task.status === "running" || task.status === "needs_approval") {
      throw new Error("任务正在运行或等待审批，请先停止或处理审批后再转交 Agent");
    }

    if (actor !== "system:failover") this.cancelAutoRetry(taskId);
    // 说明可以不写：会带上之前的对话，接手的 Agent 知道要接着做什么
    const prompt = input.prompt?.trim() || "接着把刚才的工作做完。";

    const adapter = getAdapter(input.agentId);
    if (!adapter) throw new Error(`找不到这个 Agent：${input.agentId}`);
    const agentId = adapter.id ?? adapter.kind;
    if (!adapter.isConfigured()) throw new Error(`agent "${agentId}" 尚未配置，不能转交`);
    assertConnected(adapter);

    const workspace = getWorkspace(task.workspaceId);
    if (!workspace) throw new Error(`未知 workspace: ${task.workspaceId}`);
    if (workspace.allowedAgentKinds.length > 0 && !workspace.allowedAgentKinds.includes(adapter.kind)) {
      throw new Error(`工作区「${workspace.name}」不允许用底座「${adapter.name}」，可以在工作区的「可用底座」里打开`);
    }

    const cleanSubtaskId = input.subtaskId?.trim() || null;
    const targetSubtaskId = cleanSubtaskId ?? this.createAgentHandoffSubtask(task, agentId, prompt);
    if (cleanSubtaskId && !listSubtasks(taskId).some((subtask) => subtask.id === cleanSubtaskId)) {
      throw new Error(`未知子任务: ${cleanSubtaskId}`);
    }

    syncAgentDescriptor(toDescriptor(adapter));
    const latestRun = listTaskRuns(taskId).at(-1);
    const images = input.images ?? [];
    const model = input.model?.trim() || adapter.roleInfo?.model || null;
    // 换给别的 Agent：它以前在这个任务里聊过就接着那个会话，没有就新开（原来那个 Agent 的会话不能交给它）
    const switching = agentId !== task.agentId;
    const workDir = task.worktreePath ?? workspace.path;
    const resume = switching ? resumableSession(taskId, adapter, workDir) : null;
    const sessionKey = switching ? resume?.sessionKey ?? null : task.sessionKey;
    // 接手的 Agent 读不到别人的会话：转交说明前面附上之前的对话，不然只说「重试」它不知道重试什么
    const context = resume ? this.contextSince(taskId, resume.since) : this.conversationContext(taskId);
    const agentPrompt = context ? `${context}\n\n转交说明（现在请你接着做的）：${prompt}` : prompt;
    const { run, request } = orchestrator.startRun({
      task: { ...task, sessionKey },
      prompt: agentPrompt,
      images,
      source: "agent_handoff",
      sourceRunId: latestRun?.id ?? null,
      agentId,
      agentKind: adapter.kind,
      model,
      subtaskId: targetSubtaskId,
    });

    this.recordUserMessage(taskId, `转交给 ${adapter.name}：${prompt}`, images);
    emitTaskEvent({
      taskId,
      type: "log",
      runId: run.id,
      domainName: "agent.handoff.dispatched",
      payload: {
        message: `已转交给 ${adapter.name}${resume ? "（接着它之前在这个任务里的对话）" : ""}`,
        requestId: request.id,
        sourceRunId: latestRun?.id ?? null,
        targetRunId: run.id,
        targetAgentId: agentId,
        targetAgentKind: adapter.kind,
        subtaskId: targetSubtaskId,
      },
    });
    createNotification({
      level: "info",
      title: "Agent 转交已派发",
      detail: `${task.title} -> ${adapter.name}`,
      taskId,
      source: "agent_handoff",
      sourceKey: `agent_handoff:${request.id}`,
    });
    recordAudit({
      actor,
      agentId,
      taskId,
      action: "dispatch_agent_handoff",
      detail: {
        requestId: request.id,
        sourceRunId: latestRun?.id ?? null,
        targetRunId: run.id,
        targetAgentKind: adapter.kind,
        subtaskId: targetSubtaskId,
        prompt,
        images,
      },
    });
    if (switching) switchAgentSession(task, workDir, sessionKey);
    this.assignTaskAgent(taskId, adapter, model);
    this.setStatus(taskId, "running", run.id);

    const runtimeTask: Task = { ...(this.getTask(taskId) ?? task), agentId, agentKind: adapter.kind, model, subAgentId: null };
    const ctx = this.createCtx(runtimeTask, run.id, agentPrompt, { continuing: Boolean(resume) });
    const turn = { text: expandPastedText(agentPrompt, pasteOptions(adapter)), images };
    this.launch(taskId, run.id, adapter, ctx, () => (resume ? adapter.continueTask(ctx, turn) : adapter.run(ctx, turn)), "Agent 转交执行异常");
  }

  /** prompt：发给 Agent 的话（不传就用「请重试当前任务……」的默认说法）；note 照样记进恢复记录和通知。 */
  retryTask(taskId: string, note: string | undefined, actor: string, prompt?: string): TaskRecoveryAction {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    if (task.status === "running" || task.status === "needs_approval") {
      throw new Error("任务正在运行或等待审批，请先停止或处理审批后再重试");
    }
    if (!getAdapter(task.agentId)) throw new Error(missingAgentMessage(task.agentId));

    this.cancelAutoRetry(taskId);
    // 拆成多个子任务的任务：失败 / 停止的子任务各自用原来分配的 Agent 重新排队派发，而不是让总管家接着上一轮跑。
    const retryableSubtasks = listSubtasks(taskId).filter(
      (subtask) => subtask.parentSubtaskId && ["failed", "stopped", "timed_out", "cancelled"].includes(subtask.status)
    );
    if (retryableSubtasks.length > 0) return this.retryPlannedSubtasks(task, retryableSubtasks, note, actor);

    // A reviewed summary may have been reassigned. Retrying must retain that
    // subtask's Agent/model, rather than resume the original coordinator.
    const children = listSubtasks(taskId).filter(subtask => subtask.parentSubtaskId);
    const latestChildRun = listTaskRuns(taskId).findLast(run => children.some(subtask => subtask.id === run.subtaskId));
    const latestChild = children.find(subtask => subtask.id === latestChildRun?.subtaskId);
    if (latestChild && isPlanSummarySubtask(latestChild) && ["done", "review"].includes(latestChild.status)) {
      return this.retryPlannedSubtasks(task, [latestChild], note, actor);
    }

    const plan = orchestrator.planRetry(taskId, {
      maxAttempts: 50,
      retryStatuses: ["failed", "stopped", "review", "timed_out"],
    });
    if (!plan.shouldRetry) {
      throw new Error("当前任务没有可重试的终止运行");
    }
    assertConnected(getAdapter(task.agentId)!);

    const cleanNote = note?.trim() || null;
    const action = createRecoveryAction({
      taskId,
      runId: plan.sourceRunId,
      kind: "retry",
      status: "dispatched",
      note: cleanNote,
    });
    recordDomainEvent({
      name: "recovery.action.created",
      taskId,
      runId: plan.sourceRunId,
      payload: { actionId: action.id, kind: action.kind, status: action.status, note: action.note, nextAttempt: plan.nextAttempt },
    });
    emitTaskEvent({
      taskId,
      type: "log",
      payload: { message: cleanNote ? `发起重试：${cleanNote}` : "发起重试" },
      runId: plan.sourceRunId,
    });
    createNotification({
      level: "info",
      title: "任务已发起重试",
      detail: cleanNote ? `${task.title}：${cleanNote}` : task.title,
      taskId,
      source: "recovery",
      sourceKey: `recovery:${action.id}`,
    });
    recordAudit({
      actor,
      agentId: task.agentId,
      taskId,
      action: "retry_task",
      detail: { actionId: action.id, sourceRunId: plan.sourceRunId, nextAttempt: plan.nextAttempt, note: cleanNote },
    });

    const message =
      prompt?.trim() ||
      (cleanNote ? `请重试当前任务，并优先处理这条恢复说明：${cleanNote}` : "请重试当前任务。请参考上一轮失败或待复核的上下文，继续完成原始目标。");
    this.dispatchContinue(taskId, message, [], actor, "retry", plan.sourceRunId);
    return action;
  }

  /**
   * 重做拆分任务里的某一步：这一步重新排队（可以换 Agent、附修改要求），依赖它的后续步骤和最后的汇总也跟着重新排队，
   * 跟它无关的步骤保留原来的结果。打开自动执行后按依赖顺序派发。
   */
  redoSubtask(taskId: string, subtaskId: string, input: { note?: string | null; agentId?: string | null; model?: string | null }, actor: string): TaskRecoveryAction {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    const planned = listSubtasks(taskId).filter((subtask) => subtask.parentSubtaskId);
    const target = planned.find((subtask) => subtask.id === subtaskId);
    if (!target) throw new Error("这个任务里没有这一步（只有拆分出来的子任务可以单独重做）");

    // 依赖它的所有后续步骤（顺着依赖往下找），以及最后的汇总。
    const affected = new Set<string>([target.id]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const subtask of planned) {
        if (!affected.has(subtask.id) && subtask.dependencyIds.some((id) => affected.has(id))) {
          affected.add(subtask.id);
          grew = true;
        }
      }
    }
    for (const subtask of planned) if (isPlanSummarySubtask(subtask)) affected.add(subtask.id);
    const busy = planned.filter((subtask) => affected.has(subtask.id) && (subtask.status === "running" || subtask.status === "needs_approval"));
    if (busy.length > 0) throw new Error(`「${busy.map((subtask) => subtask.title).join("、")}」还在运行，等它结束或先停止再重做`);

    const agentId = input.agentId?.trim() || null;
    if (agentId) {
      const adapter = getAdapter(agentId);
      if (!adapter) throw new Error(missingAgentMessage(agentId));
      if (!adapter.isConfigured()) throw new Error(`${adapter.name} 还没有配置好，不能用来重做`);
    }
    const redoAdapter = getAdapter(agentId ?? target.assignedAgentId ?? task.agentId);
    if (redoAdapter) assertConnected(redoAdapter);

    if (input.model != null && typeof input.model !== "string") throw new Error("模型必须为字符串");
    const selectedModel = input.model?.trim() || "";
    const cleanNote = input.note?.trim() || null;
    const latestRun = listTaskRuns(taskId).filter((run) => run.subtaskId === target.id).at(-1) ?? null;
    const action = createRecoveryAction({ taskId, runId: latestRun?.id ?? null, kind: "retry", status: "dispatched", note: cleanNote });
    recordDomainEvent({
      name: "recovery.action.created",
      taskId,
      runId: latestRun?.id ?? null,
      payload: { actionId: action.id, kind: action.kind, status: action.status, note: action.note, redoSubtaskId: target.id, model: input.model, subtaskIds: [...affected] },
    });

    const stamp = now();
    const reset = db.prepare("UPDATE subtasks SET status = 'queued', updated_at = ? WHERE id = ? AND task_id = ?");
    for (const subtask of planned) {
      if (!affected.has(subtask.id)) continue;
      reset.run(stamp, subtask.id, taskId);
      clearFailoverState(subtask.id);
      if (subtask.id === target.id) {
        if (cleanNote) this.retryNotes.set(subtask.id, `重做这一步，修改要求：${cleanNote}`);
        else this.retryNotes.set(subtask.id, "重做这一步，请在上一轮的基础上重新完成，并说明这次改了什么。");
      } else if (!isPlanSummarySubtask(subtask)) {
        this.retryNotes.set(subtask.id, `上游步骤「${target.title}」刚重做过，请基于它的新结果重新完成这一步，并说明和上一轮相比有什么变化。`);
      }
    }
    if (agentId && agentId !== target.assignedAgentId) {
      db.prepare("UPDATE subtasks SET assigned_agent_id = ?, updated_at = ? WHERE id = ? AND task_id = ?").run(agentId, stamp, target.id, taskId);
    }
    if (input.model !== undefined) {
      db.prepare("UPDATE subtasks SET model = ?, updated_at = ? WHERE id = ? AND task_id = ?").run(selectedModel, stamp, target.id, taskId);
    } else if (agentId && agentId !== target.assignedAgentId) {
      db.prepare("UPDATE subtasks SET model = NULL WHERE id = ? AND task_id = ?").run(target.id, taskId);
    }
    if (!task.autoAdvancePlan) db.prepare("UPDATE tasks SET auto_advance_plan = 1, updated_at = ? WHERE id = ?").run(stamp, taskId);

    const followers = planned.filter((subtask) => affected.has(subtask.id) && subtask.id !== target.id).map((subtask) => `「${subtask.title}」`);
    const agentName = agentId ? getAdapter(agentId)?.name ?? agentId : null;
    this.recordSystemMessage(
      taskId,
      `重做「${target.title}」${agentName ? `（交给 ${agentName}）` : ""}${cleanNote ? `，修改要求：${cleanNote}` : ""}。${followers.length ? `依赖它的 ${followers.join("、")} 会在它完成后跟着重跑，` : ""}其它步骤保留原来的结果；已开启自动执行。`
    );
    emitTaskEvent({ taskId, type: "log", payload: { message: `重做子任务「${target.title}」${cleanNote ? `：${cleanNote}` : ""}` }, runId: latestRun?.id ?? null });
    recordAudit({ actor, agentId: task.agentId, taskId, action: "redo_subtask", detail: { actionId: action.id, subtaskId: target.id, agentId, model: input.model, note: cleanNote, subtaskIds: [...affected] } });

    this.dispatchRunnableSubtasks(taskId, actor);
    return action;
  }

  private retryPlannedSubtasks(task: Task, subtasks: Subtask[], note: string | undefined, actor: string): TaskRecoveryAction {
    const taskId = task.id;
    const cleanNote = note?.trim() || null;
    const latestRun = listTaskRuns(taskId).at(-1) ?? null;
    const action = createRecoveryAction({ taskId, runId: latestRun?.id ?? null, kind: "retry", status: "dispatched", note: cleanNote });
    recordDomainEvent({
      name: "recovery.action.created",
      taskId,
      runId: latestRun?.id ?? null,
      payload: { actionId: action.id, kind: action.kind, status: action.status, note: action.note, subtaskIds: subtasks.map((subtask) => subtask.id) },
    });

    const stamp = now();
    const reset = db.prepare("UPDATE subtasks SET status = 'queued', updated_at = ? WHERE id = ? AND task_id = ?");
    for (const subtask of subtasks) {
      reset.run(stamp, subtask.id, taskId);
      clearFailoverState(subtask.id);
      if (cleanNote) this.retryNotes.set(subtask.id, `这是一次重试，用户的恢复说明：${cleanNote}`);
      else this.retryNotes.delete(subtask.id);
    }
    // 重试就是要它接着跑：自动执行被「停止」关掉了的话重新打开。
    if (!task.autoAdvancePlan) db.prepare("UPDATE tasks SET auto_advance_plan = 1, updated_at = ? WHERE id = ?").run(stamp, taskId);

    const titles = subtasks.filter((subtask) => !isPlanSummarySubtask(subtask)).map((subtask) => `「${subtask.title}」`);
    this.recordSystemMessage(
      taskId,
      `重试：${titles.length ? titles.join("、") : "汇总"}重新排队，按各自分配的 Agent 重新执行，依赖满足的会同时开始；已重新开启自动执行。${cleanNote ? `恢复说明会附在每条子任务的指令后面：${cleanNote}` : ""}`
    );
    emitTaskEvent({ taskId, type: "log", payload: { message: cleanNote ? `发起重试：${cleanNote}` : "发起重试" }, runId: latestRun?.id ?? null });
    createNotification({
      level: "info",
      title: "任务已发起重试",
      detail: cleanNote ? `${task.title}：${cleanNote}` : task.title,
      taskId,
      source: "recovery",
      sourceKey: `recovery:${action.id}`,
    });
    recordAudit({ actor, agentId: task.agentId, taskId, action: "retry_task", detail: { actionId: action.id, subtaskIds: subtasks.map((subtask) => subtask.id), note: cleanNote } });

    this.dispatchRunnableSubtasks(taskId, actor);
    return action;
  }

  handoffToHuman(taskId: string, note: string | undefined, actor: string): TaskRecoveryAction {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    if (task.status === "running" || task.status === "needs_approval") {
      throw new Error("任务正在运行或等待审批，请先停止或处理审批后再转人工");
    }
    this.cancelAutoRetry(taskId);

    const latestRun = listTaskRuns(taskId).at(-1);
    const cleanNote = note?.trim() || null;
    const action = createRecoveryAction({
      taskId,
      runId: latestRun?.id ?? null,
      kind: "human_handoff",
      status: "open",
      note: cleanNote,
    });
    recordDomainEvent({
      name: "recovery.action.created",
      taskId,
      runId: latestRun?.id ?? null,
      payload: { actionId: action.id, kind: action.kind, status: action.status, note: action.note },
    });
    emitTaskEvent({
      taskId,
      type: "log",
      payload: { message: cleanNote ? `转人工复核：${cleanNote}` : "转人工复核" },
      runId: latestRun?.id ?? null,
    });
    createNotification({
      level: "warn",
      title: "任务已转人工复核",
      detail: cleanNote ? `${task.title}：${cleanNote}` : task.title,
      taskId,
      source: "recovery",
      sourceKey: `recovery:${action.id}`,
    });
    recordAudit({
      actor,
      agentId: task.agentId,
      taskId,
      action: "handoff_to_human",
      detail: { actionId: action.id, runId: latestRun?.id ?? null, note: cleanNote },
    });
    this.setStatus(taskId, "review", latestRun?.id ?? undefined);
    return action;
  }

  approveTaskReview(taskId: string, note: string | undefined, actor: string): TaskReviewDecision {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    if (task.status !== "review") throw new Error("只有待复核任务可以验收通过");

    const latestRun = listTaskRuns(taskId).at(-1);
    const cleanNote = note?.trim() || null;
    const decision = createReviewDecision({
      taskId,
      runId: latestRun?.id ?? null,
      decision: "approved",
      note: cleanNote,
    });
    recordDomainEvent({
      name: "review.decision.created",
      taskId,
      runId: latestRun?.id ?? null,
      payload: { decisionId: decision.id, decision: decision.decision, note: decision.note },
    });
    emitTaskEvent({
      taskId,
      type: "log",
      payload: { message: cleanNote ? `验收通过：${cleanNote}` : "验收通过" },
      runId: latestRun?.id ?? null,
    });
    recordAudit({
      actor,
      agentId: task.agentId,
      taskId,
      action: "approve_task_review",
      detail: { decisionId: decision.id, runId: latestRun?.id ?? null, note: cleanNote },
    });
    this.setStatus(taskId, "done", latestRun?.id ?? undefined);
    return decision;
  }

  requestTaskChanges(taskId: string, note: string | undefined, actor: string): TaskReviewDecision {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    if (task.status !== "review") throw new Error("只有待复核任务可以要求修改");
    const cleanNote = note?.trim();
    if (!cleanNote) throw new Error("要求修改时必须填写说明");

    const latestRun = listTaskRuns(taskId).at(-1);
    const decision = createReviewDecision({
      taskId,
      runId: latestRun?.id ?? null,
      decision: "changes_requested",
      note: cleanNote,
    });
    recordDomainEvent({
      name: "review.decision.created",
      taskId,
      runId: latestRun?.id ?? null,
      payload: { decisionId: decision.id, decision: decision.decision, note: decision.note },
    });
    emitTaskEvent({
      taskId,
      type: "log",
      payload: { message: `验收要求修改：${cleanNote}` },
      runId: latestRun?.id ?? null,
    });
    recordAudit({
      actor,
      agentId: task.agentId,
      taskId,
      action: "request_task_changes",
      detail: { decisionId: decision.id, runId: latestRun?.id ?? null, note: cleanNote },
    });
    // 发给 Agent 的话直接写修改意见（改动页的逐行意见是多行的，套在「重试说明」里读着别扭）。
    this.retryTask(taskId, `验收要求修改：${cleanNote}`, actor, `验收没通过，请按下面的修改意见继续改：\n\n${cleanNote}`);
    return decision;
  }

  // ---- 任务内消息队列：排队、拖拽重排、删除；任务自然完成（review/done）时自动派发下一条 ----
  listQueue(taskId: string): QueuedMessage[] {
    return queueDb.listQueue(taskId);
  }

  enqueueMessage(taskId: string, content: string, images: string[], actor: string): QueuedMessage {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    const item = queueDb.enqueue(taskId, content, images);
    recordAudit({ actor, agentId: task.agentId, taskId, action: "enqueue_message", detail: { content, images } });
    this.publishQueue(taskId);
    this.tryAdvanceQueue(taskId); // 任务当前空闲的话立刻处理，不用等下一次状态变化
    return item;
  }

  removeQueueItem(taskId: string, itemId: string, actor: string): void {
    queueDb.removeItem(taskId, itemId);
    recordAudit({ actor, agentId: null, taskId, action: "dequeue_message", detail: { itemId } });
    this.publishQueue(taskId);
  }

  reorderQueue(taskId: string, orderedIds: string[], actor: string): QueuedMessage[] {
    const items = queueDb.reorder(taskId, orderedIds);
    recordAudit({ actor, agentId: null, taskId, action: "reorder_queue", detail: { orderedIds } });
    this.publishQueue(taskId);
    return items;
  }

  /** 改排队中一条消息的文字。 */
  updateQueueItem(taskId: string, itemId: string, content: string, actor: string): QueuedMessage {
    const item = queueDb.getItem(taskId, itemId);
    if (!item) throw new Error("这条排队消息已经发出去或删掉了");
    const text = content.trim();
    if (!text && item.images.length === 0) throw new Error("消息不能为空");
    const updated = queueDb.updateItem(taskId, itemId, text)!;
    recordAudit({ actor, agentId: null, taskId, action: "edit_queued_message", detail: { itemId, content: text } });
    this.publishQueue(taskId);
    return updated;
  }

  /**
   * 排队中的一条「马上发」：
   * - Agent 空着：直接发出去，不用等；
   * - Agent 正在干活：Agent 支持插话（Codex）就塞进正在跑的这一轮，不打断它；不支持就报错，消息留在队列里。
   */
  async sendQueuedNow(taskId: string, itemId: string, actor: string): Promise<{ mode: "sent" | "steered" }> {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    const item = queueDb.getItem(taskId, itemId);
    if (!item) throw new Error("这条排队消息已经发出去或删掉了");
    const busy = task.status === "running" || task.status === "needs_approval";
    if (!busy) {
      const adapter = getAdapter(task.agentId);
      if (adapter) assertConnected(adapter);
      queueDb.removeItem(taskId, itemId);
      this.publishQueue(taskId);
      this.sendMessage(taskId, item.content, item.images, actor);
      return { mode: "sent" };
    }
    const active = [...(this.activeRuns.get(taskId)?.values() ?? [])];
    if (active.length !== 1) {
      throw new Error(active.length > 1 ? "好几个子任务在同时跑，不知道该插给哪一个；等这一轮做完会自动发出" : "Agent 这一轮正在收尾，等它做完会自动发出");
    }
    const [{ adapter, ctx }] = active;
    if (!adapter.steer) throw new Error("这个 Agent 不支持在干活时插话（目前只有 Codex 支持），等这一轮做完会自动发出");
    let steered = false;
    try {
      steered = await adapter.steer(ctx, { text: expandPastedText(item.content, pasteOptions(adapter)), images: item.images });
    } catch (err) {
      throw new Error(`没插进去：${(err as Error).message}。消息还在排队，这一轮做完会自动发出`);
    }
    if (!steered) throw new Error("Agent 这一轮刚好在开始或结束，没插进去；消息还在排队，做完会自动发出");
    queueDb.removeItem(taskId, itemId);
    this.publishQueue(taskId);
    this.recordUserMessage(taskId, item.content, item.images);
    recordAudit({ actor, agentId: task.agentId, taskId, action: "steer_message", detail: { content: item.content, images: item.images } });
    return { mode: "steered" };
  }

  private publishQueue(taskId: string): void {
    const items = queueDb.listQueue(taskId);
    emitTaskEvent({ taskId, type: "queue_updated", payload: items });
  }

  /** 任务自然完成时（review/done）才继续处理队列；needs_approval/failed/stopped 不自动往下走。 */
  private tryAdvanceQueue(taskId: string): void {
    const task = this.getTask(taskId);
    if (!task) return;
    if (!orchestrator.shouldAdvanceQueue(task.status)) return;
    const adapter = getAdapter(task.agentId);
    if (adapter && isDisconnected(adapter)) return; // 留在队列里，换了底座或重新连上再发
    const next = queueDb.dequeueNext(taskId);
    if (!next) return;
    this.publishQueue(taskId);
    this.dispatchContinue(taskId, next.content, next.images, "queue");
  }

  approveAction(
    taskId: string,
    approvalId: string,
    decision: ApprovalDecision,
    note: string | undefined,
    actor: string,
    rawAnswers?: unknown,
  ): Approval {
    const row = db.prepare("SELECT * FROM approvals WHERE id = ? AND task_id = ?").get(approvalId, taskId) as any;
    if (!row) throw new Error(`未知审批: ${approvalId}`);
    if (row.status !== "pending") throw new Error(`审批 ${approvalId} 已处理（状态: ${row.status}）`);

    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    const questions = parseJsonColumn<UserQuestion[]>(row.questions);
    if (questions) return this.answerQuestions(task, row, questions, decision, note, actor, rawAnswers);
    // 没说具体要做什么的请求只能一次一批：界面上没有「总是允许」，旧页面或接口送来的也只当允许一次
    if (row.once_only && decision === "approve_always") {
      decision = "approve_once";
      note = note ?? "它没说具体要做什么，只允许了这一次（没加总是允许规则）";
    }
    const rule = decision === "approve_always"
      ? ensureAlwaysAllowRule({ workspaceId: task.workspaceId, agentId: task.agentId, command: row.command })
      : null;
    const status = decision === "deny" ? "denied" : decision === "approve_always" ? "always_allowed" : "approved";
    const resolvedNote = note ?? (rule ? `已加入总是允许规则：${rule.pattern}` : null);
    const resolvedAt = now();
    db.prepare("UPDATE approvals SET status = ?, note = ?, resolved_at = ? WHERE id = ?").run(
      status,
      resolvedNote,
      resolvedAt,
      approvalId
    );

    const approval = rowToApproval({ ...row, status, note: resolvedNote, resolved_at: resolvedAt });

    emitTaskEvent({ taskId, type: "approval_resolved", payload: approval, createdAt: resolvedAt });
    bus.publishApproval(taskId, approval);
    markNotificationReadBySourceKey(`approval:${approvalId}`);

    recordAudit({
      actor,
      agentId: task.agentId,
      taskId,
      action: "approve_action",
      detail: { approvalId, decision, note: resolvedNote, ruleId: rule?.id, pattern: rule?.pattern },
    });

    const pending = this.pendingApprovals.get(approvalId);
    if (pending) {
      this.pendingApprovals.delete(approvalId);
      pending.resolve({ decision, note: resolvedNote });
    }

    return approval;
  }

  /** 回答 Agent 的提问（「跳过」就是 deny）。问题不会生成「总是允许」规则。 */
  private answerQuestions(
    task: Task,
    row: any,
    questions: UserQuestion[],
    decision: ApprovalDecision,
    note: string | undefined,
    actor: string,
    rawAnswers: unknown,
  ): Approval {
    const skipped = decision === "deny";
    const { real, stored } = skipped ? { real: {}, stored: {} } : normalizeAnswers(questions, rawAnswers);
    const status = skipped ? "denied" : "approved";
    const resolvedNote = note ?? (skipped ? "跳过了，让 Agent 自己判断" : null);
    const resolvedAt = now();
    const storedText = skipped ? null : JSON.stringify(stored);
    db.prepare("UPDATE approvals SET status = ?, note = ?, answers = ?, resolved_at = ? WHERE id = ?").run(
      status,
      resolvedNote,
      storedText,
      resolvedAt,
      row.id
    );
    const approval = rowToApproval({ ...row, status, note: resolvedNote, answers: storedText, resolved_at: resolvedAt });
    emitTaskEvent({ taskId: task.id, type: "approval_resolved", payload: approval, createdAt: resolvedAt });
    bus.publishApproval(task.id, approval);
    markNotificationReadBySourceKey(`approval:${row.id}`);
    recordAudit({
      actor,
      agentId: task.agentId,
      taskId: task.id,
      action: skipped ? "skip_agent_question" : "answer_agent_question",
      detail: { approvalId: row.id, answers: stored },
    });
    const pending = this.pendingApprovals.get(row.id);
    if (pending) {
      this.pendingApprovals.delete(row.id);
      pending.resolve({ decision: skipped ? "deny" : "approve_once", note: resolvedNote, answers: real });
    }
    return approval;
  }

  async stopTask(taskId: string, actor: string): Promise<void> {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    const adapter = getAdapter(task.agentId);
    recordAudit({ actor, agentId: task.agentId, taskId, action: "stop_task", detail: {} });
    // 停止要停全：并行子任务各自是不同的 Agent / 进程。同时暂停自动执行，不然一个停了又会派出下一个。
    if (task.autoAdvancePlan) {
      db.prepare("UPDATE tasks SET auto_advance_plan = 0, updated_at = ? WHERE id = ?").run(now(), taskId);
      this.recordSystemMessage(taskId, "已停止，子任务自动执行也已暂停；要继续的话重新开启自动执行。");
    }
    const wasWaiting = this.cancelAutoRetry(taskId);
    const active = [...(this.activeRuns.get(taskId)?.entries() ?? [])];
    if (active.length > 0) {
      for (const [runId, entry] of active) {
        this.stoppingRuns.add(runId);
        try {
          if (entry.adapter.stop) await entry.adapter.stop(entry.ctx);
          else this.setStatus(taskId, "stopped", runId);
        } finally {
          this.stoppingRuns.delete(runId);
        }
      }
    } else if (wasWaiting) {
      // 没有东西在跑，只是在等自动重试：取消就行，这一轮的结果还是「失败」
      this.recordSystemMessage(taskId, "已取消自动重试。");
      emitTaskStatusChanged({ taskId, status: task.status, payload: { status: task.status } });
    } else if (adapter?.stop) {
      const ctx = this.createCtx(task);
      await adapter.stop(ctx);
    } else {
      this.setStatus(taskId, "stopped");
    }
    this.cancelPendingApprovals(taskId, "任务已停止，这条审批自动取消");
  }

  /**
   * 服务启动时调用：上次服务停掉（关机、崩溃、Ctrl+C、更新重启）时还在跑的任务，Agent 进程已经没了，
   * 但数据库里还记着"运行中 / 等审批"，界面会一直转圈、审批按钮点了也没用。这里统一改成"已停止"并留一条说明。
   * 只改状态，不重新执行：中断的那一轮可能已经跑过一半命令，自动重放可能重复产生副作用，交给用户决定继续还是重试。
   * 排队中、还没开始的子任务和排队消息保持原样。
   */
  recoverInterruptedWork(): { tasks: number; runs: number; approvals: number; taskIds: string[] } {
    const reason = "Xgent 服务重启时这一轮还没跑完，已中断";
    const runs = db
      .prepare("SELECT id, task_id FROM task_runs WHERE status IN ('running', 'needs_approval', 'waiting') AND finished_at IS NULL")
      .all() as { id: string; task_id: string }[];
    // 先记下哪些拆分出来的子任务在跑：自动接着做时要逐个接上（几个并行的子任务一起被打断时，只发一句话只能接上其中一个）。
    const runningChildren = db
      .prepare("SELECT id, task_id FROM subtasks WHERE status IN ('running', 'needs_approval') AND parent_subtask_id IS NOT NULL")
      .all() as { id: string; task_id: string }[];
    this.interruptedSubtasks.clear();
    for (const child of runningChildren) {
      this.interruptedSubtasks.set(child.task_id, [...(this.interruptedSubtasks.get(child.task_id) ?? []), child.id]);
    }
    for (const run of runs) {
      orchestrator.stopRun({ taskId: run.task_id, runId: run.id, reason });
      // 被打断之前可能已经改了文件、画了图：照样统计，不然让用户去看的「文件 / Diff」里什么都没有
      void this.recordRunFileChanges(run.task_id, run.id);
    }
    // 子任务的运行记录可能已经结束、子任务本身却还挂着运行中（比如派发到一半）：一并改掉。
    db.prepare("UPDATE subtasks SET status = 'stopped', updated_at = ? WHERE status IN ('running', 'needs_approval')").run(now());

    const tasks = db.prepare("SELECT id, updated_at FROM tasks WHERE status IN ('running', 'needs_approval')").all() as { id: string; updated_at: string }[];
    let approvals = 0;
    for (const { id } of tasks) {
      approvals += (db.prepare("SELECT COUNT(*) AS c FROM approvals WHERE task_id = ? AND status = 'pending'").get(id) as { c: number }).c;
      this.cancelPendingApprovals(id, "Xgent 服务重启过，这条审批已失效；需要的话请重新发起");
      db.prepare("UPDATE tasks SET status = 'stopped', updated_at = ? WHERE id = ?").run(now(), id);
      this.recordSystemMessage(id, `${reason}。Agent 当时的进程已经不在了，做到一半的改动可能已经写进工作区。可以发消息让它接着做，或者看「文件 / Diff」确认后再决定。`);
    }
    // 不属于运行中任务、却还挂着的审批（理论上不该有）也清掉，免得审批页留着点不动的按钮。
    const orphanTaskIds = db.prepare("SELECT DISTINCT task_id FROM approvals WHERE status = 'pending'").all() as { task_id: string }[];
    for (const { task_id } of orphanTaskIds) {
      approvals += (db.prepare("SELECT COUNT(*) AS c FROM approvals WHERE task_id = ? AND status = 'pending'").get(task_id) as { c: number }).c;
      this.cancelPendingApprovals(task_id, "Xgent 服务重启过，这条审批已失效；需要的话请重新发起");
    }
    // 等着自动重试时服务停了：不补做，照常当失败告诉用户
    const waiting = db.prepare(`SELECT DISTINCT task_id FROM subtasks WHERE ${PENDING_AUTO_RETRY_SQL}`).all() as { task_id: string }[];
    for (const { task_id } of waiting) {
      const reason = pendingAutoRetry(task_id)?.reason;
      if (!this.cancelAutoRetry(task_id)) continue;
      this.recordSystemMessage(task_id, "Xgent 重启过，刚才说的自动重试没有做；需要的话点「重试」。");
      this.recordStatusSideEffects(task_id, "failed", `${reason}（Xgent 重启过，没有自动重试）`);
    }
    // 只把最近 24 小时内还在跑的算进「可以自动接着做」的名单，太久以前的不去动
    const recentSince = Date.now() - 24 * 60 * 60 * 1000;
    const taskIds = tasks.filter((task) => Date.parse(task.updated_at) >= recentSince).map((task) => task.id);
    return { tasks: tasks.length, runs: runs.length, approvals, taskIds };
  }

  /**
   * 「服务重启后自动接着跑」打开时：服务起来后给被中断的任务各发一句「接着做」，Agent 会接着原来的会话继续。
   * 中断的那一轮可能已经跑了一半命令，所以消息里让 Agent 先看看工作区现在的状态再继续，不是原样重放。
   */
  resumeInterruptedTasks(taskIds: string[]): string[] {
    const resumed: string[] = [];
    for (const id of taskIds) {
      const task = this.getTask(id);
      if (!task || task.status === "running" || task.status === "needs_approval") continue;
      // 拆分成子任务、被打断的是子任务：每个子任务各自接着做（各用各的 Agent），依赖它们的后续步骤照常等它们做完
      const childIds = new Set(this.interruptedSubtasks.get(id) ?? []);
      const children = listSubtasks(id).filter((subtask) => childIds.has(subtask.id) && subtask.status === "stopped");
      if (children.length > 0) {
        const started: string[] = [];
        const stamp = now();
        for (const subtask of children) {
          try {
            db.prepare("UPDATE subtasks SET status = 'queued', updated_at = ? WHERE id = ? AND task_id = ?").run(stamp, subtask.id, id);
            this.retryNotes.set(subtask.id, "（Xgent 服务刚才重启了，这一步上一轮做到一半被中断。）请先看一下工作区现在的状态，确认哪些已经做完，再接着把这一步做完。");
            this.startSubtask(this.getTask(id)!, { ...subtask, status: "queued" }, {}, "system:resume");
            started.push(`「${subtask.title}」`);
          } catch (err) {
            this.retryNotes.delete(subtask.id);
            this.recordSystemMessage(id, `服务重启后自动接着做「${subtask.title}」没有成功：${(err as Error).message}。可以在流程里重做这一步。`);
          }
        }
        if (started.length > 0) {
          this.recordSystemMessage(id, `Xgent 服务重启了，自动接着做被打断的 ${started.length} 个子任务：${started.join("、")}。`);
          resumed.push(id);
        }
        continue;
      }
      try {
        this.sendMessage(
          id,
          "（Xgent 服务刚才重启了，上一轮做到一半被中断。）请先看一下工作区现在的状态，确认哪些已经做完，再接着把刚才的工作做完。",
          [],
          "system:resume"
        );
        resumed.push(id);
      } catch (err) {
        this.recordSystemMessage(id, `服务重启后自动接着做没有成功：${(err as Error).message}。可以手动发消息让它继续。`);
      }
    }
    return resumed;
  }

  /**
   * 把任务还在等的审批标成拒绝（附说明），并通知界面刷新。故意不去唤醒等待中的 requestApproval：
   * 那边的 Agent 已经停了，唤醒反而会让它按"被拒绝"继续往下走、把"已停止"的状态改掉。
   */
  cancelPendingApprovals(taskId: string, note: string): void {
    const rows = db.prepare("SELECT * FROM approvals WHERE task_id = ? AND status = 'pending'").all(taskId) as any[];
    for (const row of rows) {
      const resolvedAt = now();
      db.prepare("UPDATE approvals SET status = 'denied', note = ?, resolved_at = ? WHERE id = ?").run(note, resolvedAt, row.id);
      const approval = rowToApproval({ ...row, status: "denied", note, resolved_at: resolvedAt });
      emitTaskEvent({ taskId, type: "approval_resolved", payload: approval, createdAt: resolvedAt });
      bus.publishApproval(taskId, approval);
      markNotificationReadBySourceKey(`approval:${row.id}`);
      this.pendingApprovals.delete(row.id);
    }
  }

  /**
   * 删除任务：清掉 AgentHub 自己记录的对话/事件/文件改动记录/审批/队列这些"缓存"，
   * 以及还没被消费、只属于这个任务排队消息的图片附件。绝不碰 workspace 里 agent 实际改过的
   * 真实文件——file_changes 表里存的只是 diff 文本记录，删记录不等于撤销改动。
   * 运行中的任务不允许直接删，得先停止，避免适配器还在写一个已经被删掉的任务。
   */
  deleteTask(taskId: string, actor: string): void {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`未知任务: ${taskId}`);
    if (task.status === "running" || task.status === "needs_approval") {
      throw new Error("任务正在运行，请先停止再删除");
    }

    for (const item of queueDb.listQueue(taskId)) {
      for (const img of item.images) deleteAttachmentFile(img);
    }

    db.prepare("DELETE FROM task_messages WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM api_conversation_summaries WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM task_events WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM file_changes WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM approvals WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM notifications WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM task_recovery_actions WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM task_review_decisions WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM message_queue WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM audit_log WHERE task_id = ?").run(taskId);
    deleteTaskSnapshots(taskId);
    // 运行记录会跟着任务删掉（外键级联）：用量先抄一份，「用量」页的统计不会因为删任务变少
    db.prepare(
      `INSERT OR IGNORE INTO deleted_task_usage (run_id, task_id, title, agent_id, model, started_at, input_tokens, output_tokens, cached_tokens)
       SELECT r.id, r.task_id, t.title, r.agent_id, COALESCE(NULLIF(r.model, ''), t.model), r.started_at, r.input_tokens, r.output_tokens, r.cached_tokens
       FROM task_runs r JOIN tasks t ON t.id = r.task_id WHERE r.task_id = ?`
    ).run(taskId);
    const worktreeRoot = (db.prepare("SELECT worktree_root FROM tasks WHERE id = ?").get(taskId) as { worktree_root?: string | null } | undefined)?.worktree_root;
    // 单独分支目录：删掉目录、保留分支；里面还有没提交的改动时目录原样留着，不丢东西
    const worktree = worktreeRoot ? removeTaskWorktree(worktreeRoot) : null;
    db.prepare("DELETE FROM tasks WHERE id = ?").run(taskId);

    recordAudit({
      actor,
      agentId: task.agentId,
      taskId: null,
      action: "delete_task",
      detail: { taskId, title: task.title, ...(worktree ? { worktreeRoot, worktreeBranch: task.worktreeBranch, worktreeRemoved: worktree.removed, worktreeKeptBecause: worktree.reason } : {}) },
    });
    bus.publishTaskDeleted(taskId);
  }
}

export const taskManager = new TaskManager();
