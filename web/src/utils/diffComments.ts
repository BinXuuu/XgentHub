// 改动页的逐行意见：解析 diff 拿到每行的行号，意见先存成草稿（这台设备的浏览器里），
// 写完一起整理成一条消息发给 Agent（带文件、行号和那一行代码）。

export type DiffLineKind = "add" | "del" | "ctx" | "hunk" | "meta";

export interface DiffLineInfo {
  kind: DiffLineKind;
  text: string;
  /** 改动前的行号（删除行、上下文行有） */
  oldLine: number | null;
  /** 改动后的行号（新增行、上下文行有） */
  newLine: number | null;
}

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function parseDiffLines(diff: string): DiffLineInfo[] {
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  const lines = diff.replace(/\r\n/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.map((text) => {
    const hunk = HUNK_RE.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      return { kind: "hunk", text, oldLine: null, newLine: null };
    }
    if (text.startsWith("+++ ") || text.startsWith("--- ") || text.startsWith("diff --git") || text.startsWith("index ") || text.startsWith("\\")) {
      return { kind: "meta", text, oldLine: null, newLine: null };
    }
    // 没有 @@ 行号头的简化 diff：还能写意见，只是不知道行号
    if (!inHunk) {
      if (text.startsWith("+")) return { kind: "add", text, oldLine: null, newLine: null };
      if (text.startsWith("-")) return { kind: "del", text, oldLine: null, newLine: null };
      return { kind: "meta", text, oldLine: null, newLine: null };
    }
    if (text.startsWith("+")) return { kind: "add", text, oldLine: null, newLine: newLine++ };
    if (text.startsWith("-")) return { kind: "del", text, oldLine: oldLine++, newLine: null };
    return { kind: "ctx", text, oldLine: oldLine++, newLine: newLine++ };
  });
}

export interface DiffComment {
  id: string;
  /** 哪一条文件改动记录（同一个文件改过几轮会有几条） */
  fileId: string;
  path: string;
  /** 在这条 diff 里的第几行（从 0 开始），用来把意见放回原位 */
  lineIndex: number;
  kind: DiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  /** 那一行的内容（带 +/- 前缀） */
  code: string;
  body: string;
  createdAt: string;
}

export function commentableLine(line: DiffLineInfo): boolean {
  return line.kind === "add" || line.kind === "del" || line.kind === "ctx";
}

function where(comment: DiffComment): string {
  if (comment.kind === "add") return comment.newLine ? `第 ${comment.newLine} 行（新加的）` : "新加的这一行";
  if (comment.kind === "del") return comment.oldLine ? `原第 ${comment.oldLine} 行（删掉的）` : "删掉的这一行";
  return comment.newLine ? `第 ${comment.newLine} 行` : "这一行";
}

function fence(code: string): string {
  const longest = Math.max(2, ...Array.from(code.matchAll(/`+/g), (match) => match[0].length));
  return "`".repeat(longest + 1);
}

/**
 * 把意见整理成发给 Agent 的一条消息：按文件分组、按行号排好。
 * withHeader=false：不要开头那句「请按下面……修改」（按「要求修改」发时，服务端会自己加一句）。
 */
export function formatDiffComments(comments: DiffComment[], summary = "", withHeader = true): string {
  const sorted = [...comments].sort((a, b) => a.path.localeCompare(b.path) || (a.newLine ?? a.oldLine ?? 0) - (b.newLine ?? b.oldLine ?? 0));
  const parts: string[] = withHeader ? ["请按下面对改动的逐行意见修改："] : [];
  let currentPath = "";
  let index = 0;
  for (const comment of sorted) {
    if (comment.path !== currentPath) {
      currentPath = comment.path;
      parts.push("", `### ${comment.path}`);
    }
    index += 1;
    const marks = fence(comment.code);
    parts.push("", `${index}. ${where(comment)}：`, marks, comment.code, marks, `意见：${comment.body.trim()}`);
  }
  const extra = summary.trim();
  if (extra) parts.push("", `整体说明：${extra}`);
  return parts.join("\n").replace(/^\n+/, "");
}

const storageKey = (taskId: string) => `xgent.diffComments.${taskId}`;

export function loadDiffComments(taskId: string): DiffComment[] {
  try {
    const raw = window.localStorage.getItem(storageKey(taskId));
    const list = raw ? (JSON.parse(raw) as DiffComment[]) : [];
    return Array.isArray(list) ? list.filter((item) => item && typeof item.body === "string" && typeof item.fileId === "string") : [];
  } catch {
    return [];
  }
}

export function saveDiffComments(taskId: string, comments: DiffComment[]): void {
  try {
    if (comments.length) window.localStorage.setItem(storageKey(taskId), JSON.stringify(comments));
    else window.localStorage.removeItem(storageKey(taskId));
  } catch {
    // 浏览器不让存（隐私模式等）：这次会话里照样能用，只是刷新后草稿没了
  }
}

const summaryKey = (taskId: string) => `xgent.diffCommentsSummary.${taskId}`;

/** 「整体说明」也存草稿，和逐行意见一起保留到发出去为止。 */
export function loadDiffSummary(taskId: string): string {
  try {
    return window.localStorage.getItem(summaryKey(taskId)) ?? "";
  } catch {
    return "";
  }
}

export function saveDiffSummary(taskId: string, summary: string): void {
  try {
    if (summary) window.localStorage.setItem(summaryKey(taskId), summary);
    else window.localStorage.removeItem(summaryKey(taskId));
  } catch {
    // 存不了就算了
  }
}
