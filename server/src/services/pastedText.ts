import fs from "node:fs";
import { isAttachmentPath } from "./attachmentService.ts";

// 一次粘贴几千行日志时，网页把它存成附件里的一个 .txt，输入框和对话记录里只留一行标记：
//   [粘贴的长文本 1234 行：C:\...\attachments\pending\xxxx-粘贴的文本.txt]
// 真正发给 Agent 的时候再把内容放回去。
// - 能自己读本机文件的 Agent（Claude Code、Codex 这类）：不太长的照样整段放回去；特别长的只放开头、结尾和文件路径，
//   让它需要时自己去读，免得一次塞几万字、而且之后每一轮都背着它。
// - 读不了文件的纯对话 Agent：整段放回去，但不超过模型一次大概装得下的量，超出的截掉并说明。

export const PASTED_TEXT_RE = /^\[粘贴的长文本(?: (\d+) 行)?：(.+)\]$/gm;

/** 读不了文件的 Agent：单个文件最多放回去多少字（原来是 40 万字，远超大多数模型的上下文，会直接失败）。 */
export const MAX_EXPANDED_CHARS = 80_000;
/** 能读文件的 Agent：超过这么多字就只放开头结尾和路径。 */
export const FILE_AGENT_INLINE_MAX_CHARS = 60_000;
/** 只放开头结尾时，两头各放多少字。 */
export const PREVIEW_EDGE_CHARS = 4_000;

export interface ExpandPastedTextOptions {
  /** 这个 Agent 能不能自己读本机文件（能执行命令 / 读文件的 CLI Agent）。 */
  canReadFiles?: boolean;
}

export function expandPastedText(text: string, options: ExpandPastedTextOptions = {}): string {
  if (!text.includes("[粘贴的长文本")) return text;
  return text.replace(PASTED_TEXT_RE, (_whole, _lines: string | undefined, rawPath: string) => {
    const file = rawPath.trim();
    if (!isAttachmentPath(file) || !fs.existsSync(file)) return "（这里原本是一段粘贴的长文本，文件已经找不到了）";
    const content = fs.readFileSync(file, "utf8").replace(/\s+$/, "");
    const lineCount = content.split("\n").length;
    if (options.canReadFiles && content.length > FILE_AGENT_INLINE_MAX_CHARS) {
      const head = content.slice(0, PREVIEW_EDGE_CHARS);
      const tail = content.slice(-PREVIEW_EDGE_CHARS);
      const omitted = content.length - head.length - tail.length;
      return [
        `----- 下面是粘贴的长文本（${lineCount} 行，${content.length} 字，太长了只放开头和结尾）-----`,
        `完整内容在本机文件：${file}`,
        "需要中间的内容时请直接读取这个文件（可以按关键词搜索或分段读），不要凭开头结尾猜。",
        "----- 开头 -----",
        head,
        `……（中间省略约 ${omitted} 字）……`,
        "----- 结尾 -----",
        tail,
        "----- 粘贴的长文本结束 -----",
      ].join("\n");
    }
    let body = content;
    let note = "";
    if (body.length > MAX_EXPANDED_CHARS) {
      body = body.slice(0, MAX_EXPANDED_CHARS);
      note = `\n（太长了，只放了前 ${MAX_EXPANDED_CHARS} 个字，后面的模型一次装不下；完整内容在 ${file}）`;
    }
    return `----- 下面是粘贴的长文本（${lineCount} 行）-----\n${body}\n----- 粘贴的长文本结束 -----${note}`;
  });
}
