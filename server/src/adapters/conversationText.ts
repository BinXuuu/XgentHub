// 「接上旧对话」两边（Claude Code / Codex）共用的小工具。
import path from "node:path";
import type { PastMessage } from "./types.ts";

/** 搬进 Xgent 的文字记录最多这么多条、每条最多这么多字；完整历史底座自己还记着。 */
export const IMPORT_MESSAGE_LIMIT = 60;
const IMPORT_MESSAGE_CHARS = 4000;

/** cwd 是不是这个文件夹或它的子文件夹（Windows 不分大小写：Codex 记的盘符有时是小写）。 */
export function isInsideFolder(cwd: string, folder: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const child = normalize(cwd);
  const parent = normalize(folder);
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

/**
 * 用户消息里只留用户自己说的话：客户端自动塞进去的提醒、斜杠命令的回显、后台任务通知都去掉。
 * 整条都是这些时返回 null（不搬）。
 */
export function cleanUserText(raw: string): string | null {
  let text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
  text = text.replace(/<pasted_content\b[^>]*>\n?([\s\S]*?)\n?<\/pasted_content[^>]*>/g, "$1");
  // VS Code 里的 Codex 把编辑器情况拼在前面，用户的话在这一节后面
  const request = /^##\s*My request for Codex:\s*$/m.exec(text);
  if (request) text = text.slice(request.index + request[0].length);
  text = text.trim();
  if (!text) return null;
  if (/^(<(command-name|command-message|local-command-|task-notification|scheduled-task|user_instructions|environment_context)|\[Request interrupted|# AGENTS\.md instructions)/.test(text)) return null;
  return text;
}

/** 只留最近的一批，太长的消息截掉中间之后的部分。omitted：前面还有没搬过来的。 */
export function capMessages(messages: PastMessage[], alreadyOmitted = false): { messages: PastMessage[]; omitted: boolean } {
  const kept = messages.slice(-IMPORT_MESSAGE_LIMIT).map((message) =>
    message.content.length > IMPORT_MESSAGE_CHARS ? { ...message, content: `${message.content.slice(0, IMPORT_MESSAGE_CHARS)}\n……（太长，后面省略）` } : message
  );
  return { messages: kept, omitted: alreadyOmitted || messages.length > kept.length };
}

/** 列表里的标题：第一行，最长 80 字。 */
export function conversationTitle(text: string): string {
  const line = text.trim().split("\n")[0]!.trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}
