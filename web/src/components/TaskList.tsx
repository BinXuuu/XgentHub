import { useEffect, useMemo, useRef, useState } from "react";
import { PanelLeftClose, Pin } from "lucide-react";
import { api, ApiError } from "../api/client";
import { readPinnedWorkspaces, savePinnedWorkspaces } from "../utils/taskListPrefs";
import { copyText } from "../utils/clipboard";
import type { Task, Workspace } from "../api/types";
import { StatusBadge } from "./StatusBadge";
import { useRowMenu } from "./useRowMenu";
import { confirmDialog } from "../utils/dialog";
import { useMessageSearch } from "../hooks/useMessageSearch";
import { requestMessageFocus } from "../utils/messageFocus";
import { agentKindLabel } from "../utils/agentLabels";
import { SearchSnippet } from "./SearchSnippet";

type Filter = "all" | "running" | "needs_approval" | "review" | "done" | "failed";

/** 列表里不放筛选按钮；从工作台的数字点进来时只看那一种，上面给一条提示可以取消。 */
const FILTER_LABELS: Record<Exclude<Filter, "all">, string> = {
  running: "运行中",
  needs_approval: "待审批",
  review: "待复核",
  done: "已完成",
  failed: "失败",
};

function matchesFilter({ status, notStarted, autoRetry }: Task, filter: Filter): boolean {
  if (filter === "all") return true;
  // 等着自动重试的还没完，算在「运行中」
  if (autoRetry) return filter === "running";
  if (filter === "failed") return status === "failed" || (status === "stopped" && !notStarted);
  return status === filter;
}

type DateSection = "today" | "yesterday" | "earlier";

function isSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function formatClock(date: Date): string {
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${hour}:${minute}`;
}

function getDateSection(iso: string): DateSection {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);

  if (Number.isNaN(date.getTime())) return "earlier";
  if (isSameDay(date, today)) return "today";
  if (isSameDay(date, yesterday)) return "yesterday";
  return "earlier";
}

interface TaskGroup {
  key: string;
  label: string;
  /** 工作区组才有，组头的「置顶」「+」就用它；置顶、归档和工作区已经删掉的组没有。 */
  workspace?: Workspace;
  /** 这个工作区组置顶了。 */
  pinned?: boolean;
  /** 置顶、归档里混着不同工作区的任务，行里要写出工作区名。 */
  mixed: boolean;
  tasks: Task[];
}

/**
 * 置顶的任务在最上面，归档的在最下面（默认收起），其余按工作区分组：置顶的工作区排前面，
 * 剩下的按 tasks 的顺序（最近动过的在前），所以最近用过的工作区靠前。
 */
function groupTasks(tasks: Task[], workspaces: Workspace[], pinnedWorkspaces: string[]): TaskGroup[] {
  const pinned = tasks.filter((task) => !task.archivedAt && task.pinnedAt).sort((a, b) => (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? ""));
  const archived = tasks.filter((task) => task.archivedAt);
  const byWorkspace = new Map<string, Task[]>();
  for (const task of tasks) {
    if (task.archivedAt || task.pinnedAt) continue;
    const list = byWorkspace.get(task.workspaceId);
    if (list) list.push(task);
    else byWorkspace.set(task.workspaceId, [task]);
  }
  const rank = (id: string) => {
    const index = pinnedWorkspaces.indexOf(id);
    return index < 0 ? pinnedWorkspaces.length : index;
  };
  const workspaceGroups = [...byWorkspace]
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([id, list]) => {
      const workspace = workspaces.find((item) => item.id === id);
      return { key: `workspace:${id}`, label: workspace?.name ?? "未知工作区", workspace, pinned: pinnedWorkspaces.includes(id), mixed: false, tasks: list };
    });
  return [
    { key: "pinned", label: "置顶", mixed: true, tasks: pinned },
    ...workspaceGroups,
    { key: "archived", label: "已归档", mixed: true, tasks: archived },
  ].filter((group) => group.tasks.length > 0);
}

function formatTaskTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";

  const section = getDateSection(iso);
  if (section === "today") return formatClock(date);
  if (section === "yesterday") return `昨天 ${formatClock(date)}`;
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

interface Props {
  tasks: Task[];
  workspaces: Workspace[];
  filter: Filter;
  onFilterChange: (f: Filter) => void;
  selectedTaskId: string | null;
  onSelect: (id: string) => void;
  /** 带上 workspaceId：新建任务时默认选这个工作区。 */
  onNewTask: (workspaceId?: string) => void;
  onTaskChanged: () => void;
  onDeleted: (id: string) => void;
  /** 收起这一栏，只看右边的任务；没选任务时不给。 */
  onCollapse?: () => void;
}

export function TaskList({ tasks, workspaces, filter, onFilterChange, selectedTaskId, onSelect, onNewTask, onTaskChanged, onDeleted, onCollapse }: Props) {
  const [keyword, setKeyword] = useState("");
  const [pinnedWorkspaces, setPinnedWorkspaces] = useState(readPinnedWorkspaces);
  function toggleWorkspacePin(id: string) {
    const next = pinnedWorkspaces.includes(id) ? pinnedWorkspaces.filter((item) => item !== id) : [id, ...pinnedWorkspaces];
    setPinnedWorkspaces(next);
    savePinnedWorkspaces(next);
  }
  const [workspaceFilter, setWorkspaceFilter] = useState("all");
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const { openMenuId, menuStyle, toggleMenu, closeMenu } = useRowMenu();
  const [rowMessage, setRowMessage] = useState<{ id: string; text: string } | null>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const skipBlurSaveRef = useRef(false);
  const busyTaskRef = useRef<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  // 归档、取消置顶后底部弹 5 秒「撤销」
  const [undo, setUndo] = useState<{ taskId: string; text: string; revert: { pinned?: boolean; archived?: boolean } } | null>(null);
  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(null), 5000);
    return () => window.clearTimeout(timer);
  }, [undo]);
  const workspaceName = (id: string) => workspaces.find((w) => w.id === id)?.name ?? "未知工作区";
  const normalizedKeyword = keyword.trim().toLocaleLowerCase();
  const searchRevision = `${tasks.length}:${tasks[0]?.updatedAt ?? ""}`;
  const { hits: contentHits, searching } = useMessageSearch("tasks", keyword, searchRevision);
  const baseFiltered = useMemo(() => {
    return tasks.filter((task) => {
      const workspace = workspaceName(task.workspaceId);
      const matchesWorkspace = workspaceFilter === "all" || task.workspaceId === workspaceFilter;
      const searchText = [task.title, task.prompt, task.agentKind, task.agentId, workspace]
        .filter(Boolean)
        .join(" ")
        .toLocaleLowerCase();
      return matchesWorkspace && (!normalizedKeyword || searchText.includes(normalizedKeyword) || contentHits.has(task.id));
    });
  }, [contentHits, normalizedKeyword, tasks, workspaceFilter, workspaces]);
  const archivedCount = baseFiltered.filter((task) => task.archivedAt).length;
  // 归档的平时收着；在找东西时照样能搜出来（显示在「已归档」那一段）
  const filtered = baseFiltered.filter((t) => matchesFilter(t, filter) && (!t.archivedAt || showArchived || Boolean(normalizedKeyword)));
  const groups = groupTasks(filtered, workspaces, pinnedWorkspaces);

  async function setFlags(task: Task, flags: { pinned?: boolean; archived?: boolean }, undoText?: string) {
    closeMenu();
    setRowMessage(null);
    try {
      await api.setTaskFlags(task.id, flags);
      onTaskChanged();
      // 撤销：恢复成改之前的样子（归档会顺带取消置顶，撤销时置顶也要回来）
      if (undoText) setUndo({ taskId: task.id, text: undoText, revert: { archived: Boolean(task.archivedAt), pinned: Boolean(task.pinnedAt) } });
    } catch (err) {
      setRowMessage({ id: task.id, text: err instanceof ApiError ? err.message : "没有改成功" });
    }
  }

  async function undoLast() {
    if (!undo) return;
    const current = undo;
    setUndo(null);
    try {
      await api.setTaskFlags(current.taskId, current.revert);
      onTaskChanged();
    } catch (err) {
      setRowMessage({ id: current.taskId, text: err instanceof ApiError ? err.message : "撤销失败" });
    }
  }

  function beginRename(task: Task) {
    setEditingTaskId(task.id);
    setTitleDraft(task.title);
    closeMenu();
    setRowMessage(null);
    window.setTimeout(() => {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }, 0);
  }

  function cancelRename() {
    skipBlurSaveRef.current = true;
    setEditingTaskId(null);
    setTitleDraft("");
    setRowMessage(null);
  }

  async function saveRowTitle(task: Task) {
    if (busyTaskRef.current) return;
    const nextTitle = titleDraft.trim();
    if (!nextTitle) {
      setRowMessage({ id: task.id, text: "任务名称不能为空" });
      window.setTimeout(() => titleInputRef.current?.focus(), 0);
      return;
    }
    if (nextTitle === task.title) {
      setEditingTaskId(null);
      setRowMessage(null);
      return;
    }
    busyTaskRef.current = task.id;
    setBusyTaskId(task.id);
    setRowMessage(null);
    try {
      await api.renameTask(task.id, nextTitle);
      setEditingTaskId(null);
      setTitleDraft("");
      onTaskChanged();
    } catch (err) {
      setRowMessage({ id: task.id, text: err instanceof ApiError ? err.message : "改名失败" });
      window.setTimeout(() => titleInputRef.current?.focus(), 0);
    } finally {
      busyTaskRef.current = null;
      setBusyTaskId(null);
    }
  }

  async function copyTaskId(task: Task) {
    closeMenu();
    try {
      if (!(await copyText(task.id))) throw new Error("copy failed");
      setRowMessage({ id: task.id, text: "已复制 ID" });
      window.setTimeout(() => setRowMessage((current) => (current?.id === task.id ? null : current)), 1600);
    } catch {
      setRowMessage({ id: task.id, text: "复制失败" });
    }
  }

  async function removeTask(task: Task) {
    closeMenu();
    if (task.status === "running" || task.status === "needs_approval") {
      setRowMessage({ id: task.id, text: "运行中任务请先停止再删除" });
      return;
    }
    const worktreeNote = task.worktreeBranch ? `单独分支目录会删掉，分支 ${task.worktreeBranch} 保留；目录里还有没提交的改动时，目录也会留着。` : "";
    if (!(await confirmDialog(`只删除 Xgent 里的记录，不会撤销工作区文件改动。${worktreeNote}`, { title: `删除任务「${task.title}」？`, danger: true }))) return;
    busyTaskRef.current = task.id;
    setBusyTaskId(task.id);
    setRowMessage(null);
    try {
      await api.deleteTask(task.id);
      onDeleted(task.id);
    } catch (err) {
      setRowMessage({ id: task.id, text: err instanceof ApiError ? err.message : "删除失败" });
    } finally {
      busyTaskRef.current = null;
      setBusyTaskId(null);
    }
  }

  return (
    <div className="task-list-pane">
      <div className="task-list-head">
        <div>
          <strong>任务</strong>
          <span>{tasks.filter((task) => !task.archivedAt).length} 个</span>
        </div>
        <div className="task-list-head-actions">
          {onCollapse && (
            <button className="list-collapse-btn" type="button" aria-label="收起任务列表" title="收起任务列表，只看当前任务" onClick={onCollapse}>
              <PanelLeftClose size={16} />
            </button>
          )}
          <button className="btn btn-primary btn-sm" type="button" onClick={() => onNewTask()}>
            + 新建任务
          </button>
        </div>
      </div>
      <div className="list-tools">
        <label className="list-select-wrap">
          <span className="sr-only">按工作区筛选任务</span>
          <select className="list-select" value={workspaceFilter} onChange={(event) => setWorkspaceFilter(event.target.value)}>
            <option value="all">全部工作区</option>
            {workspaces.map((workspace) => (
              <option key={workspace.id} value={workspace.id}>
                {workspace.name}
              </option>
            ))}
          </select>
        </label>
        <label className="list-search">
          <span className="sr-only">查找任务</span>
          <input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="查找任务和对话内容"
          />
        </label>
      </div>
      {filter !== "all" && (
        <div className="task-filter-note">
          <span>只看：{FILTER_LABELS[filter]}</span>
          <button type="button" onClick={() => onFilterChange("all")}>
            看全部
          </button>
        </div>
      )}
      <div className="task-list">
        {filtered.length === 0 && (
          <div className="empty-state">
            {tasks.length === 0
              ? '这里还没有任务，点击上方"新建任务"开始'
              : searching
                ? "正在查找对话内容…"
                : tasks.every((task) => task.archivedAt)
                  ? "任务都归档了，点下面「已归档」查看"
                  : "没有匹配的任务"}
          </div>
        )}
        {groups.map((group) => (
          <div className="task-date-section" key={group.key}>
            <div className="task-date-label task-group-label">
              <span className="task-group-name" title={group.workspace?.path}>
                {group.label} ({group.tasks.length})
              </span>
              {group.workspace && (
                <span className="task-group-actions">
                  <button
                    className={`task-group-pin ${group.pinned ? "active" : ""}`}
                    type="button"
                    aria-pressed={group.pinned}
                    aria-label={`置顶「${group.label}」`}
                    title={group.pinned ? `取消置顶「${group.label}」` : `把「${group.label}」的任务置顶`}
                    onClick={() => toggleWorkspacePin(group.workspace!.id)}
                  >
                    <Pin size={14} fill={group.pinned ? "currentColor" : "none"} />
                  </button>
                  <button
                    className="task-group-add"
                    type="button"
                    aria-label={`在「${group.label}」里新建任务`}
                    title={`在「${group.label}」里新建任务`}
                    onClick={() => onNewTask(group.workspace?.id)}
                  >
                    +
                  </button>
                </span>
              )}
            </div>
            {group.tasks.map((t) => (
              <div
                key={t.id}
                className={`task-row ${t.id === selectedTaskId ? "selected" : ""}`}
                onClick={() => {
                  closeMenu();
                  const hit = normalizedKeyword ? contentHits.get(t.id) : undefined;
                  if (hit) requestMessageFocus(t.id, hit.messageId);
                  onSelect(t.id);
                }}
              >
                <div className="task-row-main">
                  {editingTaskId === t.id ? (
                    <input
                      ref={titleInputRef}
                      className="task-row-title-input"
                      value={titleDraft}
                      disabled={busyTaskId === t.id}
                      onClick={(event) => event.stopPropagation()}
                      onChange={(event) => setTitleDraft(event.target.value)}
                      onBlur={() => {
                        if (skipBlurSaveRef.current) {
                          skipBlurSaveRef.current = false;
                          return;
                        }
                        void saveRowTitle(t);
                      }}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void saveRowTitle(t);
                        }
                        if (event.key === "Escape") {
                          event.preventDefault();
                          cancelRename();
                        }
                      }}
                      aria-label="任务名称"
                    />
                  ) : (
                    <span
                      className="title"
                      title={`${t.title}（双击重命名）`}
                      onDoubleClick={(event) => {
                        event.stopPropagation();
                        beginRename(t);
                      }}
                    >
                      {t.title}
                    </span>
                  )}
                  {rowMessage?.id === t.id && <span className="task-row-inline-message">{rowMessage.text}</span>}
                  <span className="sub">
                    <span>{agentKindLabel(t.agentKind)}</span>
                    {group.mixed && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="workspace-tag" title={t.workspaceId}>
                          {workspaceName(t.workspaceId)}
                        </span>
                      </>
                    )}
                  </span>
                </div>
                <div className="task-row-aside">
                  <span className="task-row-time">{formatTaskTime(t.updatedAt)}</span>
                  <StatusBadge status={t.status} notStarted={t.notStarted} autoRetry={t.autoRetry} />
                </div>
                <div className="task-row-actions" onClick={(event) => event.stopPropagation()}>
                  <button
                    className="task-row-more-button"
                    type="button"
                    aria-label="任务操作"
                    onClick={(event) => toggleMenu(t.id, event)}
                  >
                    ...
                  </button>
                  {openMenuId === t.id && (
                    <div className="task-row-menu" style={menuStyle}>
                      <button type="button" onClick={() => beginRename(t)}>
                        重命名
                      </button>
                      {!t.archivedAt && (
                        <button type="button" onClick={() => void setFlags(t, { pinned: !t.pinnedAt }, t.pinnedAt ? `已取消置顶「${t.title}」` : undefined)}>
                          {t.pinnedAt ? "取消置顶" : "置顶"}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={!t.archivedAt && (t.status === "running" || t.status === "needs_approval")}
                        title={!t.archivedAt && (t.status === "running" || t.status === "needs_approval") ? "任务还在跑，先停下或等它做完再归档" : undefined}
                        onClick={() => void setFlags(t, { archived: !t.archivedAt }, t.archivedAt ? undefined : `已归档「${t.title}」`)}
                      >
                        {t.archivedAt ? "取消归档" : "归档"}
                      </button>
                      <button type="button" onClick={() => void copyTaskId(t)}>
                        复制 ID
                      </button>
                      <button
                        type="button"
                        className="danger"
                        disabled={t.status === "running" || t.status === "needs_approval" || busyTaskId === t.id}
                        onClick={() => void removeTask(t)}
                      >
                        删除
                      </button>
                    </div>
                  )}
                </div>
                {normalizedKeyword && contentHits.get(t.id) && <SearchSnippet hit={contentHits.get(t.id)!} keyword={keyword} />}
              </div>
            ))}
          </div>
        ))}
        {archivedCount > 0 && !normalizedKeyword && (
          <button className="task-archived-toggle" type="button" aria-expanded={showArchived} onClick={() => setShowArchived((value) => !value)}>
            {showArchived ? "收起已归档" : `已归档 (${archivedCount})`}
          </button>
        )}
      </div>
      {undo && (
        <div className="task-undo-toast" role="status">
          <span>{undo.text}</span>
          <button type="button" onClick={() => void undoLast()}>
            撤销
          </button>
        </div>
      )}
    </div>
  );
}

export type { Filter };
