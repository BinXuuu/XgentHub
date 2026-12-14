import type { ClipboardEvent } from "react";
import { api } from "../api/client";

// 一次粘贴很长的文字（几千行日志）：存成附件里的一个 .txt，输入框里只放一行标记，
// 发给 Agent 时服务端再把全文放回去（见 server/src/services/pastedText.ts）。
// 想原样贴进去就按 Ctrl+Shift+V。

export const LONG_PASTE_CHARS = 20_000;
export const LONG_PASTE_LINES = 400;

/** 一行标记：[粘贴的长文本 1234 行：C:\...\xxx.txt] */
export const PASTED_MARKER_LINE = /^\[粘贴的长文本(?: (\d+) 行)?：(.+)\]$/;

let lastPlainPasteAt = 0;
if (typeof window !== "undefined") {
  window.addEventListener(
    "keydown",
    (event) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "v") lastPlainPasteAt = Date.now();
    },
    true
  );
}

export function isLongText(text: string): boolean {
  if (text.length >= LONG_PASTE_CHARS) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10 && ++lines >= LONG_PASTE_LINES) return true;
  return false;
}

function utf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function stamp(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/**
 * 输入框的粘贴：贴的是很长的纯文字就接手，存成文件后在光标处插入一行标记，返回 true。
 * insert(标记, 选区开始, 选区结束) 由输入框自己更新内容。存文件失败就照常把原文贴进去。
 */
export function handleLongTextPaste(event: ClipboardEvent<HTMLTextAreaElement>, insert: (text: string, start: number, end: number) => void): boolean {
  const data = event.clipboardData;
  if (!data || data.files.length > 0) return false;
  const text = data.getData("text/plain");
  if (!text || !isLongText(text)) return false;
  if (Date.now() - lastPlainPasteAt < 1000) return false; // Ctrl+Shift+V：原样贴
  event.preventDefault();
  const box = event.currentTarget;
  const start = box.selectionStart ?? box.value.length;
  const end = box.selectionEnd ?? start;
  const before = box.value.slice(0, start);
  const after = box.value.slice(end);
  const normalized = text.replace(/\r\n/g, "\n");
  const lineCount = normalized.replace(/\n$/, "").split("\n").length;
  api
    .uploadAttachment(`粘贴的文本-${stamp()}.txt`, utf8Base64(normalized))
    .then(({ path }) => {
      // 标记要单独占一行，服务端才认
      const lead = before && !before.endsWith("\n") ? "\n" : "";
      const tail = after.startsWith("\n") ? "" : "\n";
      insert(`${lead}[粘贴的长文本 ${lineCount} 行：${path}]${tail}`, start, end);
    })
    .catch(() => insert(text, start, end));
  return true;
}

export function pastedTextUrl(path: string): string {
  return `/api/attachments/file?path=${encodeURIComponent(path)}`;
}
