import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, CheckCheck, X } from "lucide-react";
import { api } from "../api/client";
import type { NotificationItem } from "../api/types";

/** ApprovalAlerts 收到后台推送的通知 / 审批变化时发这个事件，这里跟着刷新（不再多开一条实时连接）。 */
export const NOTIFICATIONS_CHANGED_EVENT = "xgent:notifications-changed";

function relativeTime(value: string): string {
  const diff = Date.now() - new Date(value).getTime();
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(value).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** 未读条数：打开页面时读一次，有新通知、切回页面时再读。 */
export function useUnreadNotifications(): [number, () => void] {
  const [count, setCount] = useState(0);
  const refresh = useCallback(() => {
    api
      .listNotifications({ unreadOnly: true, limit: 200 })
      .then((items) => setCount(items.length))
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    refresh();
    window.addEventListener(NOTIFICATIONS_CHANGED_EVENT, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener(NOTIFICATIONS_CHANGED_EVENT, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);
  return [count, refresh];
}

/** 消息记录面板：最近的通知（任务完成、失败、等你处理……），点一条打开对应任务。 */
export function NotificationPanel({ onClose, onOpenTask }: { onClose: () => void; onOpenTask?: (taskId: string) => void }) {
  const [items, setItems] = useState<NotificationItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [onlyUnread, setOnlyUnread] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    api
      .listNotifications({ limit: 80 })
      .then((list) => {
        setItems(list);
        setError(null);
      })
      .catch((err) => setError((err as Error).message));
  }, []);

  useEffect(() => {
    load();
    window.addEventListener(NOTIFICATIONS_CHANGED_EVENT, load);
    return () => window.removeEventListener(NOTIFICATIONS_CHANGED_EVENT, load);
  }, [load]);

  // 点面板外面、按 Esc 关掉。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (panelRef.current && !panelRef.current.contains(target) && !target.closest("[data-notification-toggle]")) onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  const changed = () => window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED_EVENT));

  async function open(item: NotificationItem) {
    if (!item.readAt) {
      await api.markNotificationRead(item.id).catch(() => undefined);
      changed();
    }
    if (item.taskId && onOpenTask) {
      onOpenTask(item.taskId);
      onClose();
    }
  }

  async function readAll() {
    await api.markAllNotificationsRead().catch(() => undefined);
    changed();
  }

  const shown = (items ?? []).filter((item) => !onlyUnread || !item.readAt);
  const unread = (items ?? []).filter((item) => !item.readAt).length;

  return (
    <div className="notification-panel" ref={panelRef} role="dialog" aria-label="消息记录">
      <div className="notification-panel-head">
        <strong>消息记录</strong>
        <label className="notification-filter">
          <input type="checkbox" checked={onlyUnread} onChange={(event) => setOnlyUnread(event.target.checked)} />
          只看未读
        </label>
        <button className="btn btn-ghost btn-sm" type="button" disabled={unread === 0} onClick={() => void readAll()} title="全部标为已读">
          <CheckCheck size={14} />
          全部已读
        </button>
        <button className="btn btn-ghost btn-sm" type="button" onClick={onClose} aria-label="关闭">
          <X size={14} />
        </button>
      </div>
      <div className="notification-list">
        {error && <div className="notification-empty">读取失败：{error}</div>}
        {!error && items === null && <div className="notification-empty">读取中…</div>}
        {!error && items !== null && shown.length === 0 && <div className="notification-empty">{onlyUnread ? "没有未读消息" : "还没有消息"}</div>}
        {shown.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`notification-item level-${item.level} ${item.readAt ? "" : "unread"}`}
            onClick={() => void open(item)}
            title={item.taskId ? "打开这个任务" : undefined}
          >
            <span className="notification-dot" aria-hidden="true" />
            <span className="notification-body">
              <span className="notification-title">
                <strong>{item.title}</strong>
                <small>{relativeTime(item.createdAt)}</small>
              </span>
              {item.detail && <span className="notification-detail">{item.detail}</span>}
            </span>
          </button>
        ))}
      </div>
      <div className="notification-panel-foot">只保留在这台电脑上；哪些事弹系统通知在「设置 → 消息通知」里选。</div>
    </div>
  );
}

/** 导航栏上的铃铛：未读条数 + 点开消息记录。 */
export function NotificationBell({ onOpenTask, className = "", iconSize = 21 }: { onOpenTask?: (taskId: string) => void; className?: string; iconSize?: number }) {
  const [open, setOpen] = useState(false);
  const [unread] = useUnreadNotifications();
  return (
    <>
      <button
        type="button"
        className={className}
        data-notification-toggle
        onClick={() => setOpen((value) => !value)}
        title={unread ? `${unread} 条未读消息` : "消息记录"}
        aria-pressed={open}
      >
        <span className="nav-icon" aria-hidden="true">
          <Bell size={iconSize} strokeWidth={2.1} />
        </span>
        <span className="nav-label">消息</span>
        {unread > 0 && <span className="nav-badge nav-badge-approval">{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && <NotificationPanel onClose={() => setOpen(false)} onOpenTask={onOpenTask} />}
    </>
  );
}
