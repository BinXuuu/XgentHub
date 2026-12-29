import { db } from "../db/index.ts";
import { ACTION_LINE, OUTPUT_FLUSH_MS, OUTPUT_MERGE_ID, RECORD_MARK } from "./eventService.ts";
import { cleanupStorage } from "./storageService.ts";

// 以前模型每吐一个词就存一条过程输出，数据库大半是这种碎记录。升级后第一次启动时，按现在的存法
// （eventService 的 appendTaskOutput）合并一次：只把连着的文字并到一条里，字一个不少，别的记录不动。
// 在启动备份成功之后才做；一小批一小批地写，中间照常响应；中途关掉也没事，下次启动接着合并。

/** 一批最多动这么多行 */
const BATCH_ROWS = 2000;

const TABLES = [
  { name: "task_events", type: "type", run: "NULL" },
  { name: "domain_events", type: "legacy_type", run: "run_id" },
] as const;

/** payload 只有过程输出才取，别的事件是 null */
interface Row {
  id: string;
  run: string | null;
  at: string;
  payload: string | null;
}

/** 连着的一段文字：都并到最后一条上，时间和先后不变 */
interface Group {
  rows: Row[];
  text: string;
  since: number;
}

function chunkOf(payload: string | null): string | null {
  if (payload === null) return null;
  try {
    const data = JSON.parse(payload) as Record<string, unknown>;
    return typeof data.chunk === "string" && Object.keys(data).length === 1 ? data.chunk : null;
  } catch {
    return null;
  }
}

/** 找出能并的：同一轮里半秒内连着的文字。动作行单独留着，中间隔了别的事件就断开。 */
function planMerges(rows: Row[]): Group[] {
  const merges: Group[] = [];
  const open = new Map<string | null, Group>();
  const close = (run: string | null) => {
    const group = open.get(run);
    open.delete(run);
    if (group && group.rows.length > 1) merges.push(group);
  };
  const closeAll = () => [...open.keys()].forEach(close);
  for (const row of rows) {
    const chunk = chunkOf(row.payload);
    if (chunk === null || ACTION_LINE.test(chunk)) {
      closeAll();
      continue;
    }
    const at = Date.parse(row.at);
    const group = open.get(row.run);
    if (group && at - group.since <= OUTPUT_FLUSH_MS && (!RECORD_MARK.test(chunk) || group.text.trim())) {
      group.rows.push(row);
      group.text += chunk;
      continue;
    }
    close(row.run);
    if (!RECORD_MARK.test(chunk)) open.set(row.run, { rows: [row], text: chunk, since: at });
  }
  closeAll();
  return merges;
}

async function mergeTask(table: (typeof TABLES)[number], taskId: string): Promise<number> {
  const rows = db
    .prepare(
      `SELECT id, ${table.run} AS run, created_at AS at, CASE WHEN ${table.type} = 'terminal' THEN payload END AS payload
       FROM ${table.name} WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`
    )
    .all(taskId) as unknown as Row[];
  const update = db.prepare(`UPDATE ${table.name} SET payload = ? WHERE id = ? AND payload = ?`);
  const remove = db.prepare(`DELETE FROM ${table.name} WHERE id = ?`);
  const merges = planMerges(rows);
  let removed = 0;
  for (let next = 0; next < merges.length; ) {
    db.exec("BEGIN");
    try {
      for (let touched = 0; next < merges.length && touched < BATCH_ROWS; next++) {
        const { rows: group, text } = merges[next]!;
        const last = group.at(-1)!;
        // 两批之间任务可能被删、数据可能被恢复成别的备份：最后一条不是刚才读到的样子，这一段就不动
        if (Number(update.run(JSON.stringify({ chunk: text }), last.id, last.payload).changes) !== 1) continue;
        for (const row of group.slice(0, -1)) removed += Number(remove.run(row.id).changes);
        touched += group.length;
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return removed;
}

export async function mergeOldTaskOutput(log: (message: string) => void): Promise<void> {
  if (db.prepare("SELECT 1 FROM app_migrations WHERE id = ?").get(OUTPUT_MERGE_ID)) return;
  try {
    let removed = 0;
    for (const { id } of db.prepare("SELECT id FROM tasks").all() as { id: string }[]) {
      for (const table of TABLES) removed += await mergeTask(table, id);
    }
    if (removed) await cleanupStorage("database");
    db.prepare("INSERT OR IGNORE INTO app_migrations (id, applied_at) VALUES (?, ?)").run(OUTPUT_MERGE_ID, new Date().toISOString());
    if (removed) log(`旧的过程记录合并好了：少了 ${removed} 条，文字都在`);
  } catch (err) {
    log(`旧的过程记录这次没合并完，下次启动接着来：${(err as Error).message}`);
  }
}
