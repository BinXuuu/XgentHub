import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, X } from "lucide-react";
import type { ModelOption } from "../api/types";

// 选模型：可以直接打字搜（模型多的时候不用在长长的下拉里翻），也可以点右边的箭头展开全部；
// 留空就是用默认模型。列表里没有的模型也可以手动输入（新出的模型还没进列表时）。

/** 不分大小写；空格隔开的几个词都要出现在模型 ID 或名字里。 */
export function modelMatches(option: ModelOption, query: string): boolean {
  const haystack = `${option.id} ${option.label}`.toLocaleLowerCase();
  return query
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}

interface Props {
  value: string;
  onChange: (value: string) => void;
  options: ModelOption[];
  loading?: boolean;
  disabled?: boolean;
  /** 留空时的说法，比如「默认」「用底座默认」。 */
  defaultLabel?: string;
  placeholder?: string;
  /** 给自动化测试 / 无障碍用的名字。 */
  ariaLabel?: string;
}

const LIST_MAX_HEIGHT = 300;

export function ModelPicker({ value, onChange, options, loading = false, disabled = false, defaultLabel = "默认", placeholder, ariaLabel = "模型" }: Props) {
  const [open, setOpen] = useState(false);
  // 打开时先显示全部；开始打字后按输入的字过滤
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [rect, setRect] = useState<{ left: number; width: number; top: number; bottom: number; up: boolean } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => (query ? options.filter((option) => modelMatches(option, query)) : options), [options, query]);
  // 第 0 项永远是「默认」，后面是模型
  const rows = useMemo(() => [{ id: "", label: `（${defaultLabel}）` }, ...filtered], [filtered, defaultLabel]);
  const known = !value || options.some((option) => option.id === value);

  function openList(fromTyping: boolean) {
    if (disabled) return;
    setOpen(true);
    if (!fromTyping) {
      setQuery(null);
      const index = options.findIndex((option) => option.id === value);
      setActive(index >= 0 ? index + 1 : 0);
    }
  }

  function choose(id: string) {
    onChange(id);
    setOpen(false);
    setQuery(null);
  }

  // 下拉用固定定位画在最上层，不会被弹窗的滚动区域裁掉；下面放不下就往上展开
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const box = inputRef.current?.getBoundingClientRect();
      if (!box) return;
      const below = window.innerHeight - box.bottom;
      setRect({ left: box.left, width: box.width, top: box.top, bottom: box.bottom, up: below < Math.min(LIST_MAX_HEIGHT, 160) && box.top > below });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  // 点到别处就收起
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (wrapRef.current?.contains(target) || listRef.current?.contains(target)) return;
      setOpen(false);
      setQuery(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  return (
    <div className="model-picker" ref={wrapRef}>
      <input
        ref={inputRef}
        className="field model-picker-input"
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        placeholder={loading ? "正在加载模型…" : placeholder ?? `留空用${defaultLabel}；输入可搜索`}
        onFocus={() => openList(false)}
        onClick={() => !open && openList(false)}
        onChange={(event) => {
          onChange(event.target.value);
          setQuery(event.target.value.trim() || null);
          setActive(event.target.value.trim() ? 1 : 0);
          openList(true);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            if (!open) openList(false);
            else setActive((index) => Math.min(rows.length - 1, index + 1));
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setActive((index) => Math.max(0, index - 1));
          } else if (event.key === "Enter" && open) {
            // 按回车选中高亮的那一项；没有匹配项时保留手动输入的内容
            event.preventDefault();
            const row = rows[active];
            if (row && (active > 0 || !query)) choose(row.id);
            else setOpen(false);
          } else if (event.key === "Escape" && open) {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
            setQuery(null);
          } else if (event.key === "Tab") {
            setOpen(false);
            setQuery(null);
          }
        }}
      />
      {value && !disabled && (
        <button className="model-picker-clear" type="button" title={`清空，用${defaultLabel}`} aria-label={`清空，用${defaultLabel}`} onClick={() => choose("")}>
          <X size={14} aria-hidden="true" />
        </button>
      )}
      <button
        className="model-picker-toggle"
        type="button"
        tabIndex={-1}
        disabled={disabled}
        aria-label="展开模型列表"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (open) {
            setOpen(false);
            setQuery(null);
          } else {
            inputRef.current?.focus();
            openList(false);
          }
        }}
      >
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      {!open && !known && options.length > 0 && !loading && <div className="model-picker-note">列表里没有这个模型，会按你输入的原样使用</div>}
      {open &&
        rect &&
        createPortal(
          <div
            ref={listRef}
            className="model-picker-list"
            role="listbox"
            style={{
              left: rect.left,
              width: rect.width,
              maxHeight: LIST_MAX_HEIGHT,
              ...(rect.up ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
            }}
          >
            {rows.map((row, index) => (
              <button
                key={row.id || "__default"}
                type="button"
                role="option"
                aria-selected={row.id === value}
                data-index={index}
                className={`model-picker-item ${index === active ? "active" : ""} ${row.id === value ? "selected" : ""} ${index === 0 ? "is-default" : ""}`}
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setActive(index)}
                onClick={() => choose(row.id)}
              >
                {row.label}
              </button>
            ))}
            {loading && <div className="model-picker-empty">正在加载模型…</div>}
            {!loading && query && filtered.length === 0 && <div className="model-picker-empty">没有匹配「{query}」的模型；直接用你输入的也可以</div>}
            {!loading && !query && options.length === 0 && <div className="model-picker-empty">这个 Agent 没给出模型列表，可以直接输入模型 ID</div>}
          </div>,
          document.body
        )}
    </div>
  );
}
