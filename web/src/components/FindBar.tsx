import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";

// 对话里查找（Ctrl+F / ⌘F）：在消息列表里找文字，所有命中标黄、当前这一处标橙，回车 / Shift+回车 跳下一处 / 上一处。
// 用浏览器的文字高亮（CSS Custom Highlight），不改消息本身的显示；浏览器不支持时只跳转、不标颜色。

const HIGHLIGHT_ALL = "xgent-find";
const HIGHLIGHT_CURRENT = "xgent-find-current";

type HighlightRegistry = { set(name: string, value: unknown): void; delete(name: string): void };
function highlights(): HighlightRegistry | null {
  const registry = (globalThis.CSS as unknown as { highlights?: HighlightRegistry } | undefined)?.highlights;
  return registry && typeof (globalThis as { Highlight?: unknown }).Highlight === "function" ? registry : null;
}
function makeHighlight(ranges: Range[]): unknown {
  const Ctor = (globalThis as unknown as { Highlight: new (...ranges: Range[]) => unknown }).Highlight;
  return new Ctor(...ranges);
}

/** 在容器里找出所有命中（不分大小写）。 */
export function findRanges(root: HTMLElement, query: string): Range[] {
  const needle = query.toLocaleLowerCase();
  if (!needle) return [];
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest(".find-bar, script, style, textarea, input")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.nodeValue ?? "").toLocaleLowerCase();
    let from = text.indexOf(needle);
    while (from !== -1) {
      const range = document.createRange();
      range.setStart(node, from);
      range.setEnd(node, from + needle.length);
      ranges.push(range);
      from = text.indexOf(needle, from + needle.length);
    }
  }
  return ranges;
}

interface Props {
  /** 要搜的消息列表。 */
  containerRef: RefObject<HTMLElement | null>;
  /** 消息有变化时换一个值，重新找。 */
  version: unknown;
  /** 这一页现在没显示（比如切到了别的标签）时不响应 Ctrl+F。 */
  enabled?: boolean;
}

export function FindBar({ containerRef, version, enabled = true }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [count, setCount] = useState(0);
  const [current, setCurrent] = useState(0);
  const rangesRef = useRef<Range[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);

  // Ctrl+F：打开（已经打开就选中输入框里的字）
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setOpen(true);
        requestAnimationFrame(() => inputRef.current?.select());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);

  const clearHighlights = useCallback(() => {
    highlights()?.delete(HIGHLIGHT_ALL);
    highlights()?.delete(HIGHLIGHT_CURRENT);
  }, []);

  const show = useCallback(
    (index: number, scroll: boolean) => {
      const ranges = rangesRef.current;
      const registry = highlights();
      if (!ranges.length) {
        clearHighlights();
        return;
      }
      const target = ranges[index]!;
      if (registry) {
        registry.set(HIGHLIGHT_ALL, makeHighlight(ranges));
        registry.set(HIGHLIGHT_CURRENT, makeHighlight([target]));
      }
      if (scroll) target.startContainer.parentElement?.scrollIntoView({ block: "center", behavior: "smooth" });
    },
    [clearHighlights]
  );

  // 查找词或消息变了：重新找；消息变了时尽量停在原来那一处附近，不乱跳
  useEffect(() => {
    if (!open || !containerRef.current) {
      rangesRef.current = [];
      setCount(0);
      clearHighlights();
      return;
    }
    rangesRef.current = findRanges(containerRef.current, query.trim());
    const total = rangesRef.current.length;
    setCount(total);
    setCurrent((index) => {
      const next = total ? Math.min(index, total - 1) : 0;
      show(next, false);
      return next;
    });
  }, [open, query, version, containerRef, show, clearHighlights]);

  // 查找词变了：从第一处开始并跳过去
  useEffect(() => {
    if (!open || !rangesRef.current.length) return;
    setCurrent(0);
    show(0, true);
  }, [query, open, show]);

  useEffect(() => clearHighlights, [clearHighlights]);

  function step(delta: number) {
    const total = rangesRef.current.length;
    if (!total) return;
    const next = (current + delta + total) % total;
    setCurrent(next);
    show(next, true);
  }

  function close() {
    setOpen(false);
    setQuery("");
    clearHighlights();
  }

  if (!open) return null;
  return (
    <div className="find-bar" role="search">
      <input
        ref={inputRef}
        className="field"
        value={query}
        autoFocus
        placeholder="在对话里查找"
        aria-label="在对话里查找"
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          }
          if (event.key === "Escape") {
            event.preventDefault();
            close();
          }
        }}
      />
      <span className="find-count">{query.trim() ? (count ? `${current + 1} / ${count}` : "没找到") : ""}</span>
      <button className="btn btn-ghost btn-sm" type="button" title="上一处（Shift+回车）" aria-label="上一处" disabled={!count} onClick={() => step(-1)}>
        <ChevronUp size={14} aria-hidden="true" />
      </button>
      <button className="btn btn-ghost btn-sm" type="button" title="下一处（回车）" aria-label="下一处" disabled={!count} onClick={() => step(1)}>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <button className="btn btn-ghost btn-sm" type="button" title="关闭（Esc）" aria-label="关闭查找" onClick={close}>
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
