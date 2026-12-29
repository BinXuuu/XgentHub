import { nanoid } from "nanoid";
import { db } from "../db/index.ts";
import { bus } from "../eventBus.ts";
import type { CoreStatus, DomainEvent, DomainEventName, EventType, TaskEvent } from "../types.ts";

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

function rowToDomainEvent(row: any): DomainEvent {
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    taskId: row.task_id,
    runId: row.run_id,
    legacyType: row.legacy_type,
    payload: safeJsonParse(row.payload, {}),
    createdAt: row.created_at,
  };
}

function taskExists(taskId: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(taskId));
}

function normalizeDomainEventRefs(taskId?: string | null, runId?: string | null): { taskId: string | null; runId: string | null } {
  const run = runId ? (db.prepare("SELECT id, task_id FROM task_runs WHERE id = ?").get(runId) as any) : null;
  const validTaskId = taskId && taskExists(taskId) ? taskId : run?.task_id && taskExists(run.task_id) ? run.task_id : null;
  const validRunId = run && (!validTaskId || run.task_id === validTaskId) ? run.id : null;
  return { taskId: validTaskId, runId: validRunId };
}

export function domainNameForLegacyEvent(type: EventType): DomainEventName {
  switch (type) {
    case "log":
      return "task.log.created";
    case "status":
      return "task.status.changed";
    case "terminal":
      return "task.terminal.chunk";
    case "file":
      return "task.file.changed";
    case "diff":
      return "task.diff.created";
    case "message":
      return "task.message.created";
    case "approval_requested":
      return "approval.requested";
    case "approval_resolved":
      return "approval.resolved";
    case "queue_updated":
      return "queue.updated";
  }
}

export function recordDomainEvent(input: {
  name: DomainEventName;
  taskId?: string | null;
  runId?: string | null;
  legacyType?: EventType | null;
  payload?: unknown;
  createdAt?: string;
  version?: number;
}): DomainEvent {
  const id = nanoid();
  const createdAt = input.createdAt ?? now();
  const refs = normalizeDomainEventRefs(input.taskId ?? null, input.runId ?? null);
  if (refs.taskId) flushTaskOutput(refs.taskId, createdAt);
  db.prepare(
    "INSERT INTO domain_events (id, name, version, task_id, run_id, legacy_type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(
    id,
    input.name,
    input.version ?? 1,
    refs.taskId,
    refs.runId,
    input.legacyType ?? null,
    JSON.stringify(input.payload ?? {}),
    createdAt
  );
  return rowToDomainEvent(db.prepare("SELECT * FROM domain_events WHERE id = ?").get(id));
}

/** 过程输出攒多久写一次库 */
export const OUTPUT_FLUSH_MS = 500;

/** 还没写库的过程输出：任务 → 这几轮各自的文字。并行的几轮分开攒，不会一个词一个词地交错。 */
const pendingOutput = new Map<string, { byRun: Map<string | null, string>; timer: ReturnType<typeof setTimeout> }>();

/** 动作行，页面按每条记录的第一行认「正在做什么」（web/src/utils/liveActivity.ts），所以要单独成条 */
export const ACTION_LINE = /^\s*(\$ |【(调用工具|工具结果|已拒绝)】)/;

/** 正文里单独吐出来的「$」：排在一条的开头时也要自成一条，和后面的字拼成「$ 某某」会被页面当成一条命令 */
export const RECORD_MARK = /^\s*[$【]/;

/** 旧的碎记录合并过的标记（app_migrations），见 outputMergeService */
export const OUTPUT_MERGE_ID = "2026-12-27-merge-task-output";

/**
 * 记一段过程输出。模型一个词一个词地吐，每个词写一次库会把数据库撑大、别的请求也跟着卡，
 * 所以半秒合成一条再写；这个任务要记别的事件时会先把攒着的写掉，先后顺序不变。
 */
export function appendTaskOutput(input: { taskId: string; runId?: string | null; chunk: string }): void {
  const { taskId, chunk } = input;
  const runId = input.runId ?? null;
  if (!chunk) return;
  if (ACTION_LINE.test(chunk)) flushTaskOutput(taskId);
  const pending = pendingOutput.get(taskId);
  const before = pending?.byRun.get(runId) ?? "";
  if (RECORD_MARK.test(chunk) && !before.trim()) {
    pending?.byRun.delete(runId);
    writeTaskOutput(taskId, runId, before + chunk, now());
    return;
  }
  if (pending) pending.byRun.set(runId, before + chunk);
  else pendingOutput.set(taskId, { byRun: new Map([[runId, chunk]]), timer: setTimeout(() => flushTaskOutput(taskId), OUTPUT_FLUSH_MS) });
}

/** 把这个任务攒着的过程输出写掉。createdAt：紧跟着要记的那件事的时间，输出不能排到它后面去。 */
export function flushTaskOutput(taskId: string, createdAt = now()): void {
  const pending = pendingOutput.get(taskId);
  if (!pending) return;
  pendingOutput.delete(taskId);
  clearTimeout(pending.timer);
  for (const [runId, text] of pending.byRun) writeTaskOutput(taskId, runId, text, createdAt);
}

/** 过程输出写不进去不影响任务本身（回复另外存），记到服务日志里 */
function writeTaskOutput(taskId: string, runId: string | null, chunk: string, createdAt: string): void {
  try {
    if (taskExists(taskId)) emitTaskEvent({ taskId, type: "terminal", payload: { chunk }, runId, createdAt });
  } catch (err) {
    console.error(`[过程记录] 任务 ${taskId} 的一段输出没写进数据库：${(err as Error).message}`);
  }
}

export function emitTaskEvent(input: {
  taskId: string;
  type: EventType;
  payload: unknown;
  runId?: string | null;
  domainName?: DomainEventName;
  createdAt?: string;
  touchTask?: boolean;
}): TaskEvent {
  const id = nanoid();
  const createdAt = input.createdAt ?? now();
  flushTaskOutput(input.taskId, createdAt);
  db.prepare("INSERT INTO task_events (id, task_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)").run(
    id,
    input.taskId,
    input.type,
    JSON.stringify(input.payload),
    createdAt
  );

  const event: TaskEvent = { id, taskId: input.taskId, type: input.type, payload: input.payload, createdAt };
  recordDomainEvent({
    name: input.domainName ?? domainNameForLegacyEvent(input.type),
    taskId: input.taskId,
    runId: input.runId ?? null,
    legacyType: input.type,
    payload: input.payload,
    createdAt,
  });

  bus.publishTaskEvent(input.taskId, event);
  if (input.touchTask ?? true) db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(createdAt, input.taskId);
  return event;
}

export function emitTaskStatusChanged(input: {
  taskId: string;
  status: CoreStatus;
  runId?: string | null;
  payload?: unknown;
  createdAt?: string;
}): DomainEvent {
  const createdAt = input.createdAt ?? now();
  const event = recordDomainEvent({
    name: "task.status.changed",
    taskId: input.taskId,
    runId: input.runId ?? null,
    legacyType: "status",
    payload: input.payload ?? { status: input.status },
    createdAt,
  });
  bus.publishTaskStatus(input.taskId, input.status);
  return event;
}

export function listDomainEvents(taskId?: string): DomainEvent[] {
  const rows = taskId
    ? (db.prepare("SELECT * FROM domain_events WHERE task_id = ? ORDER BY created_at ASC, rowid ASC").all(taskId) as any[])
    : (db.prepare("SELECT * FROM domain_events ORDER BY created_at DESC, rowid DESC").all() as any[]);
  return rows.map(rowToDomainEvent);
}

export function listDomainEventsForRun(runId: string): DomainEvent[] {
  const rows = db.prepare("SELECT * FROM domain_events WHERE run_id = ? ORDER BY created_at ASC, rowid ASC").all(runId) as any[];
  return rows.map(rowToDomainEvent);
}
