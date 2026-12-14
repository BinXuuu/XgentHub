import { FileText } from "lucide-react";
import { PASTED_MARKER_LINE, pastedTextUrl } from "../utils/pastedText";

/** 你发的消息：照原样显示，粘贴的长文本那一行显示成一个可以点开看全文的小块。 */
export function UserText({ text }: { text: string }) {
  if (!text.includes("[粘贴的长文本")) return <div>{text}</div>;
  const parts: { kind: "text" | "file"; value: string; lines?: string }[] = [];
  let buffer: string[] = [];
  for (const line of text.split("\n")) {
    const match = PASTED_MARKER_LINE.exec(line);
    if (match) {
      if (buffer.length) parts.push({ kind: "text", value: buffer.join("\n") });
      buffer = [];
      parts.push({ kind: "file", value: match[2]!, lines: match[1] });
    } else {
      buffer.push(line);
    }
  }
  if (buffer.length) parts.push({ kind: "text", value: buffer.join("\n") });
  return (
    <div>
      {parts.map((part, index) =>
        part.kind === "text" ? (
          part.value.trim() ? <div key={index}>{part.value.replace(/^\n+|\n+$/g, "")}</div> : null
        ) : (
          <a key={index} className="pasted-text-chip" href={pastedTextUrl(part.value)} target="_blank" rel="noreferrer" title={part.value}>
            <FileText size={14} aria-hidden="true" />
            粘贴的长文本{part.lines ? ` · ${part.lines} 行` : ""}
            <span>点开看全文</span>
          </a>
        )
      )}
    </div>
  );
}
