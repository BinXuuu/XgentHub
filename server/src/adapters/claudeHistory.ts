// 读 Claude Code 自己存的对话记录（<账号目录>/projects/<按文件夹起的名>/<会话编号>.jsonl），给「接上旧对话」用。
// 这里只读；接着聊时用 `--resume <编号> --fork-session` 复制一份，原对话不动。
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { capMessages, cleanUserText, conversationTitle, isInsideFolder } from "./conversationText.ts";
import type { ConversationSource, PastConversation, PastMessage } from "./types.ts";

const SESSION_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const LIST_LIMIT = 50;
/** 列表只看每个文件开头和结尾的这么多：有的对话上百 MB。 */
const HEAD_BYTES = 4 * 1024 * 1024;
const TAIL_BYTES = 256 * 1024;

/** Claude Code 按工作目录起文件夹名：字母数字以外的字符都换成 -；太长的会截断，所以按开头比。 */
function projectDirs(home: string, folder: string): string[] {
  const projects = path.join(home, "projects");
  const prefix = path.resolve(folder).replace(/[^a-zA-Z0-9]/g, "-").slice(0, 200).toLowerCase();
  try {
    return fs
      .readdirSync(projects, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.toLowerCase().startsWith(prefix))
      .map((entry) => path.join(projects, entry.name));
  } catch {
    return [];
  }
}

/** 这个文件夹下的这个对话还在吗：`--resume` 只在工作目录对应的那个项目里找。 */
export function claudeHasSession(home: string, folder: string, sessionId: string): boolean {
  if (!sessionId || path.basename(sessionId) !== sessionId) return false;
  const name = path.resolve(folder).replace(/[^a-zA-Z0-9]/g, "-");
  // 太长的路径 Claude Code 会截断再加一段，只能按开头找
  const dirs = name.length <= 200 ? [path.join(home, "projects", name)] : projectDirs(home, folder);
  return dirs.some((dir) => fs.existsSync(path.join(dir, `${sessionId}.jsonl`)));
}

function parse(line: string): any {
  if (!line.startsWith("{")) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** 用户亲自发的一条消息的正文；工具结果、自动插入的内容、子任务的对话返回 null。 */
function humanText(entry: any): string | null {
  if (entry?.type !== "user" || entry.isMeta || entry.isSidechain || entry.isCompactSummary || entry.isVisibleInTranscriptOnly) return null;
  const origin = entry.origin?.kind ?? entry.origin;
  if (origin && origin !== "human") return null;
  const content = entry.message?.content;
  if (typeof content === "string") return cleanUserText(content);
  if (!Array.isArray(content) || content.some((part) => part?.type === "tool_result")) return null;
  const text = content.filter((part) => part?.type === "text").map((part) => part.text ?? "").join("\n");
  if (text.trim()) return cleanUserText(text);
  return content.some((part) => part?.type === "image") ? "（图片）" : null;
}

function readChunk(file: string, start: number, length: number): string {
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, "r");
  try {
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, length, start)).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

interface Summary {
  cwd: string;
  entrypoint: string;
  firstText: string;
  title: string | null;
}

/** 从开头找工作目录、从哪个客户端开的、第一句话；从结尾找最新的标题。找不到第一句话的文件不列。 */
function summarize(file: string, size: number): Summary | null {
  let cwd = "";
  let entrypoint = "";
  let firstText = "";
  for (const line of readChunk(file, 0, Math.min(size, HEAD_BYTES)).split("\n")) {
    const entry = parse(line);
    if (!entry) continue;
    cwd ||= typeof entry.cwd === "string" ? entry.cwd : "";
    entrypoint ||= typeof entry.entrypoint === "string" ? entry.entrypoint : "";
    firstText ||= humanText(entry) ?? "";
    if (cwd && firstText) break;
  }
  if (!cwd || !firstText) return null;
  let custom: string | null = null;
  let generated: string | null = null;
  const start = Math.max(0, size - TAIL_BYTES);
  for (const line of readChunk(file, start, size - start).split("\n")) {
    const entry = parse(line);
    if (entry?.type === "custom-title") custom = entry.customTitle || custom;
    else if (entry?.type === "ai-title") generated = entry.aiTitle || generated;
  }
  return { cwd, entrypoint, firstText, title: custom ?? generated };
}

const CLIENT_NAMES: Record<string, string> = { "claude-desktop": "桌面版", cli: "终端", "claude-vscode": "VS Code" };

function describe(id: string, updatedAt: Date, summary: Summary): PastConversation {
  return {
    id,
    title: conversationTitle(summary.title ?? summary.firstText),
    updatedAt: updatedAt.toISOString(),
    from: CLIENT_NAMES[summary.entrypoint] ?? "其他",
    folder: summary.cwd,
  };
}

/** 完整读一遍：用户的话照搬，Agent 每一轮只留最后的回复（中间边做边说的不搬）。 */
async function readMessages(file: string): Promise<PastMessage[]> {
  const messages: PastMessage[] = [];
  let reply: string[] = [];
  let narration: string[] = [];
  let replyAt = "";
  const flush = () => {
    const text = (reply.length ? reply : narration).join("\n\n").trim();
    if (text) messages.push({ role: "agent", content: text, createdAt: replyAt });
    reply = [];
    narration = [];
  };
  const lines = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) {
    // 大文件里大部分行是附件和请求记录，先按文字筛一遍，不用每行都解析
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    const entry = parse(line);
    if (!entry) continue;
    const text = humanText(entry);
    if (text) {
      flush();
      messages.push({ role: "user", content: text, createdAt: entry.timestamp ?? "" });
    } else if (entry.type === "assistant" && !entry.isSidechain && !entry.isApiErrorMessage && Array.isArray(entry.message?.content)) {
      for (const part of entry.message.content) {
        if (part?.type === "text" && part.text?.trim()) {
          reply.push(part.text.trim());
          replyAt = entry.timestamp ?? replyAt;
        } else if (part?.type === "tool_use" && reply.length) {
          narration = reply;
          reply = [];
        }
      }
    }
  }
  flush();
  return messages;
}

/** home：账号目录（CLAUDE_CONFIG_DIR），每次现取。 */
export function claudeConversations(home: () => string): ConversationSource {
  const find = (folder: string) => {
    const found: Array<{ id: string; file: string; size: number; updatedAt: Date }> = [];
    for (const dir of projectDirs(home(), folder)) {
      for (const name of fs.readdirSync(dir)) {
        const match = SESSION_FILE.exec(name);
        if (!match) continue;
        const file = path.join(dir, name);
        const stat = fs.statSync(file);
        found.push({ id: match[1]!, file, size: stat.size, updatedAt: stat.mtime });
      }
    }
    return found.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  };

  return {
    async list(folder) {
      const result: PastConversation[] = [];
      for (const item of find(folder)) {
        const summary = summarize(item.file, item.size);
        // sdk-cli 是无界面跑的：Xgent 自己的任务和别的脚本，不是用户聊过的对话
        if (!summary || summary.entrypoint === "sdk-cli" || !isInsideFolder(summary.cwd, folder)) continue;
        result.push(describe(item.id, item.updatedAt, summary));
        if (result.length >= LIST_LIMIT) break;
      }
      return result;
    },
    async read(folder, id) {
      const item = find(folder).find((candidate) => candidate.id === id);
      const summary = item && summarize(item.file, item.size);
      if (!item || !summary || !isInsideFolder(summary.cwd, folder)) throw new Error("这个文件夹下找不到这个 Claude Code 对话");
      return { ...describe(id, item.updatedAt, summary), ...capMessages(await readMessages(item.file)) };
    },
  };
}
