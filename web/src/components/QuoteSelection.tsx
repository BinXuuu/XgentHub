import { useEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Quote } from "lucide-react";

interface Props {
  /** 消息列表的外框 */
  containerRef: RefObject<HTMLElement | null>;
  /** 哪些消息里的文字可以引用（Agent 的回复） */
  selector: string;
  onQuote: (text: string) => void;
}

/** 把一段文字变成引用格式：每行前面加「> 」，后面空一行，接着写你的问题。 */
export function quoteBlock(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").trim().split("\n");
  return `${lines.map((line) => (line.trim() ? `> ${line}` : ">")).join("\n")}\n\n`;
}

/** 把引用加到输入框里已经写的内容后面（空的就直接放进去）。 */
export function appendQuote(current: string, text: string): string {
  const quoted = quoteBlock(text);
  return current.trim() ? `${current.replace(/\s*$/, "")}\n\n${quoted}` : quoted;
}

/**
 * 在 Agent 的回复里选中一段文字，旁边出来一个「引用」按钮，点了把这段带进输入框接着问。
 * 只认完全落在同一条 Agent 回复里的选区。
 */
export function QuoteSelection({ containerRef, selector, onQuote }: Props) {
  const [pick, setPick] = useState<{ text: string; top: number; left: number } | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const read = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        setPick(null);
        return;
      }
      const range = selection.getRangeAt(0);
      const startNode = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
      const endNode = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement;
      const message = startNode?.closest(selector);
      if (!message || !container.contains(message) || endNode?.closest(selector) !== message) {
        setPick(null);
        return;
      }
      const text = selection.toString().trim();
      if (!text) {
        setPick(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      let top: number;
      if (touch) {
        // 手机上系统的「复制 / 全选」菜单在选区上方，按钮放到下方，再让开选区两头的拖动把手
        top = rect.bottom + 34 < window.innerHeight - 60 ? rect.bottom + 34 : Math.max(8, rect.top - 84);
      } else {
        // 电脑上放在选区上方正中；太靠上就放到下面
        top = rect.top > 48 ? rect.top - 38 : rect.bottom + 8;
      }
      setPick({ text, top, left: Math.min(Math.max(8, rect.left + rect.width / 2 - 36), window.innerWidth - 90) });
    };
    // 手机、平板：长按选字、拖把手调整都不一定有 touchend，所以跟着选区变化走（停一下再看，免得拖的时候按钮乱跳）
    const touch = window.matchMedia("(hover: none) and (pointer: coarse)").matches;
    let timer = 0;
    const later = (delay = 0) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(read, delay);
    };
    const onMouseUp = () => later();
    const onKey = (event: KeyboardEvent) => {
      if (event.shiftKey || event.key === "Shift") later();
    };
    const hide = () => setPick(null);
    const onSelectionChange = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) {
        window.clearTimeout(timer);
        setPick(null);
      } else if (touch) {
        later(350);
      }
    };
    container.addEventListener("mouseup", onMouseUp);
    container.addEventListener("keyup", onKey);
    container.addEventListener("scroll", hide, { passive: true });
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      window.clearTimeout(timer);
      container.removeEventListener("mouseup", onMouseUp);
      container.removeEventListener("keyup", onKey);
      container.removeEventListener("scroll", hide);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [containerRef, selector]);

  if (!pick) return null;
  const apply = () => {
    onQuote(pick.text);
    window.getSelection()?.removeAllRanges();
    setPick(null);
  };
  return createPortal(
    <button
      type="button"
      className="quote-selection-button"
      style={{ top: pick.top, left: pick.left }}
      // 一按下就引用：手机上手指一碰，系统会先把选区清掉，等到 click 时按钮可能已经没了
      onPointerDown={(event) => {
        event.preventDefault();
        apply();
      }}
      // 键盘（Tab 到按钮再按回车 / 空格）
      onClick={(event) => {
        if (event.detail === 0) apply();
      }}
    >
      <Quote size={13} aria-hidden="true" />
      引用
    </button>,
    document.body
  );
}
