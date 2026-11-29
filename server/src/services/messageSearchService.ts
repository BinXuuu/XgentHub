// 在任务 / 聊天的消息正文里查关键词（列表顶上的「查找」框用）。
// 消息量不大（个人用，几万条以内），直接逐条比对就够快，也不用像全文索引那样要求至少三个字——中文常常两个字就够了。
import { db } from "../db/index.ts";

export type MessageSearchScope = "tasks" | "chats";

export interface MessageSearchHit {
  /** 命中的任务或聊天 ID */
  id: string;
  /** 这个任务 / 聊天里一共有几条消息命中 */
  hits: number;
  /** 最近一条命中消息的 ID，点开后跳到这条 */
  messageId: string;
  role: string;
  createdAt: string;
  /** 命中位置前后的一小段原文 */
  snippet: string;
}

const MAX_QUERY_LENGTH = 100;
const MAX_TERMS = 5;
// 最多看最近这么多条命中消息，再按任务 / 聊天归并；够列表用，也防止一个字的查询把整库都翻出来。
const MAX_MESSAGE_ROWS = 2000;
const MAX_RESULTS = 200;
const SNIPPET_BEFORE = 24;
const SNIPPET_AFTER = 56;

// SQLite 的 lower() 只管英文字母，这里也只把英文字母变小写，两边才对得上。
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/** 把查询拆成关键词：按空格分开，每个词都要出现在同一条消息里。 */
export function parseSearchTerms(query: string): string[] {
  const trimmed = query.trim().slice(0, MAX_QUERY_LENGTH);
  if (!trimmed) return [];
  const terms = Array.from(new Set(trimmed.split(/\s+/).map(asciiLower).filter(Boolean)));
  return terms.slice(0, MAX_TERMS);
}

/** 截出第一个关键词附近的一小段原文，多余空白合并成一个空格。 */
export function buildSnippet(content: string, terms: string[]): string {
  const flat = content.replace(/\s+/g, " ").trim();
  const lower = asciiLower(flat);
  let at = -1;
  let termLength = 0;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (at < 0 || idx < at)) {
      at = idx;
      termLength = term.length;
    }
  }
  if (at < 0) return flat.slice(0, SNIPPET_BEFORE + SNIPPET_AFTER);
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(flat.length, at + termLength + SNIPPET_AFTER);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

export function searchMessages(scope: MessageSearchScope, query: string): MessageSearchHit[] {
  const terms = parseSearchTerms(query);
  if (!terms.length) return [];
  const table = scope === "tasks" ? "task_messages" : "chat_messages";
  const owner = scope === "tasks" ? "task_id" : "chat_id";
  const parent = scope === "tasks" ? "tasks" : "chats";
  const where = terms.map(() => "instr(lower(m.content), ?) > 0").join(" AND ");
  const rows = db
    .prepare(
      `SELECT m.id, m.${owner} AS owner_id, m.role, m.content, m.created_at
         FROM ${table} m JOIN ${parent} p ON p.id = m.${owner}
        WHERE ${where}
        ORDER BY m.created_at DESC, m.rowid DESC
        LIMIT ${MAX_MESSAGE_ROWS}`,
    )
    .all(...terms) as Array<{ id: string; owner_id: string; role: string; content: string; created_at: string }>;

  const byOwner = new Map<string, MessageSearchHit>();
  for (const row of rows) {
    const existing = byOwner.get(row.owner_id);
    if (existing) {
      existing.hits += 1;
      continue;
    }
    if (byOwner.size >= MAX_RESULTS) continue;
    byOwner.set(row.owner_id, {
      id: row.owner_id,
      hits: 1,
      messageId: row.id,
      role: row.role,
      createdAt: row.created_at,
      snippet: buildSnippet(row.content, terms),
    });
  }
  return Array.from(byOwner.values());
}
