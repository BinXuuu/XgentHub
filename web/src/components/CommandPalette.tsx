import { useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import type { AgentDescriptor, ChatConversation, Task, Workspace } from "../api/types";
import type { NavView } from "./NavRail";
import { agentNameOf, type AgentNames } from "../utils/agentLabels";

// 命令面板（Ctrl+K / ⌘K）：打几个字就能跳到任意页面、任务、聊天、Agent、工作区，或者新建任务 / 聊天。
// ↑↓ 选、回车打开、Esc 关闭。

export interface PaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  run: () => void;
}

const PAGES: { view: NavView; label: string; keywords?: string }[] = [
  { view: "dashboard", label: "工作台", keywords: "首页 dashboard" },
  { view: "chats", label: "聊天", keywords: "chat" },
  { view: "tasks", label: "任务", keywords: "task" },
  { view: "automations", label: "定时任务", keywords: "自动 schedule automation" },
  { view: "usage", label: "用量", keywords: "token 花费 统计 usage" },
  { view: "agents", label: "Agent", keywords: "智能体 底座" },
  { view: "knowledge", label: "知识库", keywords: "knowledge" },
  { view: "skills", label: "Skill", keywords: "技能" },
  { view: "tools", label: "工具", keywords: "tool" },
  { view: "mcp", label: "MCP" },
  { view: "catalog", label: "推荐", keywords: "商店 store catalog" },
  { view: "settings", label: "设置", keywords: "settings 主题 备份 通知" },
];

/** 不分大小写的包含匹配；多个词（空格隔开）都要包含。 */
export function matches(text: string, query: string): boolean {
  const haystack = text.toLocaleLowerCase();
  return query
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}

interface Props {
  tasks: Task[];
  chats: ChatConversation[];
  agents: AgentDescriptor[];
  agentNames: AgentNames;
  workspaces: Workspace[];
  onNavigate: (view: NavView) => void;
  onOpenTask: (id: string) => void;
  onOpenChat: (id: string) => void;
  onOpenAgent: (id: string) => void;
  onOpenWorkspace: (id: string) => void;
  onNewTask: () => void;
  onNewChat: () => void;
}

export function CommandPalette(props: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((value) => !value);
        setQuery("");
        setActive(0);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const items = useMemo<PaletteItem[]>(() => {
    if (!open) return [];
    const close = (fn: () => void) => () => {
      setOpen(false);
      fn();
    };
    const all: (PaletteItem & { keywords?: string })[] = [
      { id: "new-task", group: "操作", label: "新建任务", keywords: "new task 创建", run: close(props.onNewTask) },
      { id: "new-chat", group: "操作", label: "新建聊天", keywords: "new chat 创建", run: close(props.onNewChat) },
      ...PAGES.map((page) => ({ id: `page:${page.view}`, group: "页面", label: page.label, keywords: page.keywords, run: close(() => props.onNavigate(page.view)) })),
      ...[...props.tasks]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((task) => ({ id: `task:${task.id}`, group: "任务", label: task.title, hint: agentNameOf(props.agentNames, task), run: close(() => props.onOpenTask(task.id)) })),
      ...[...props.chats]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((chat) => ({ id: `chat:${chat.id}`, group: "聊天", label: chat.title, hint: agentNameOf(props.agentNames, chat), run: close(() => props.onOpenChat(chat.id)) })),
      ...props.agents.map((agent) => ({ id: `agent:${agent.id}`, group: agent.role ? "Agent" : "底座", label: agent.name, run: close(() => props.onOpenAgent(agent.id)) })),
      ...props.workspaces.map((workspace) => ({ id: `ws:${workspace.id}`, group: "工作区", label: workspace.name, hint: workspace.path, run: close(() => props.onOpenWorkspace(workspace.id)) })),
    ];
    const text = query.trim();
    if (!text) {
      // 没输入：操作、页面，加最近的 5 个任务
      const recentTasks = all.filter((item) => item.group === "任务").slice(0, 5);
      return [...all.filter((item) => item.group === "操作" || item.group === "页面"), ...recentTasks];
    }
    return all.filter((item) => matches(`${item.label} ${item.keywords ?? ""} ${item.hint ?? ""}`, text)).slice(0, 40);
  }, [open, query, props]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!open) return null;
  let lastGroup = "";
  return (
    <div className="palette-backdrop" onMouseDown={() => setOpen(false)}>
      <div className="palette" role="dialog" aria-label="命令面板" onMouseDown={(event) => event.stopPropagation()}>
        <div className="palette-input">
          <Search size={16} aria-hidden="true" />
          <input
            autoFocus
            value={query}
            placeholder="跳到页面、任务、聊天、底座、Agent、工作区…"
            aria-label="搜索"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActive((index) => Math.min(items.length - 1, index + 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActive((index) => Math.max(0, index - 1));
              } else if (event.key === "Enter") {
                event.preventDefault();
                items[active]?.run();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setOpen(false);
              }
            }}
          />
          <kbd>Esc</kbd>
        </div>
        <div className="palette-list" ref={listRef} role="listbox">
          {items.length === 0 && <div className="palette-empty">没找到「{query.trim()}」</div>}
          {items.map((item, index) => {
            const heading = item.group !== lastGroup ? item.group : null;
            lastGroup = item.group;
            return (
              <div key={item.id}>
                {heading && <div className="palette-group">{heading}</div>}
                <button
                  type="button"
                  role="option"
                  aria-selected={index === active}
                  data-index={index}
                  className={`palette-item ${index === active ? "active" : ""}`}
                  onMouseMove={() => setActive(index)}
                  onClick={() => item.run()}
                >
                  <span className="palette-label">{item.label}</span>
                  {item.hint && <span className="palette-hint">{item.hint}</span>}
                </button>
              </div>
            );
          })}
        </div>
        <div className="palette-foot">↑↓ 选择 · 回车打开 · Ctrl+K 打开 / 关闭 · 在任务和聊天里 Ctrl+F 查找</div>
      </div>
    </div>
  );
}
