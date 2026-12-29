import { useEffect, useRef, useState } from "react";
import { BellRing, X } from "lucide-react";
import type { Approval, NotificationItem, Task } from "../api/types";
import { useSSE } from "../hooks/useSSE";
import { notificationsSupported, pageInForeground, showSystemNotification, useNotificationSetting } from "../utils/systemNotifications";
import { notificationPreferences, refreshNotificationPreferences } from "../utils/notificationPreferences";
import { agentNameOf, type AgentNames } from "../utils/agentLabels";
import { NOTIFICATIONS_CHANGED_EVENT } from "./NotificationCenter";

interface Props {
  tasks: Task[];
  agentNames: AgentNames;
  /** 当前正打开的任务：它的审批已经在任务页顶部弹出来了，这里就不再重复提醒。 */
  selectedTaskId: string | null;
  onOpenTask: (taskId: string) => void;
}

interface DashboardEvent {
  kind: string;
  taskId?: string;
  approval?: Approval;
  notification?: NotificationItem;
}

const BASE_TITLE = "Xgent Hub";

/** 两声短"叮"：不用音频文件，Web Audio 现场合成。浏览器要求页面先被点过一次，没点过就静默失败。 */
function playChime() {
  try {
    const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    [0, 0.18].forEach((offset, index) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = index === 0 ? 880 : 1175;
      gain.gain.setValueAtTime(0.0001, ctx.currentTime + offset);
      gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + offset + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + offset);
      osc.stop(ctx.currentTime + offset + 0.18);
    });
    window.setTimeout(() => void ctx.close(), 600);
  } catch {
    // 没声音不影响别的提醒
  }
}

/**
 * Agent 停下来等审批时的全局提醒：不管你在哪个页面——右下角卡片 + 提示音、标签页标题带"(N) 待审批"，
 * 能用桌面通知时再弹一条系统通知（标签页在后台时也看得到）。批完/取消后自动消失。
 */
export function ApprovalAlerts({ tasks, agentNames, selectedTaskId, onOpenTask }: Props) {
  const [alerts, setAlerts] = useState<Approval[]>([]);
  const { enabled: notifyEnabled, permission, setEnabled: setNotifyEnabled } = useNotificationSetting();
  const selectedRef = useRef(selectedTaskId);
  selectedRef.current = selectedTaskId;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const agentNamesRef = useRef(agentNames);
  agentNamesRef.current = agentNames;

  // 「设置 → 消息通知」里选了哪些事要弹：打开时读一次，切回页面时再读（别的设备改了也能跟上）。
  useEffect(() => {
    void refreshNotificationPreferences();
    const onFocus = () => void refreshNotificationPreferences();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const waitingCount = tasks.filter((task) => task.status === "needs_approval").length;

  // 标签页标题：切到别的标签页也能一眼看到有事等你。
  useEffect(() => {
    document.title = waitingCount > 0 ? `(${waitingCount}) 待审批 · ${BASE_TITLE}` : BASE_TITLE;
  }, [waitingCount]);

  // 打开了那个任务，它的审批就在任务页顶部了，右下角的就收起来。
  useEffect(() => {
    if (selectedTaskId) setAlerts((prev) => prev.filter((item) => item.taskId !== selectedTaskId));
  }, [selectedTaskId]);

  function describe(approval: Approval) {
    const task = tasksRef.current.find((item) => item.id === approval.taskId);
    return { taskTitle: task?.title ?? "任务", agentName: task ? agentNameOf(agentNamesRef.current, task) : "Agent" };
  }

  useSSE<DashboardEvent>("/api/dashboard/stream", "dashboard_event", (event) => {
    // 消息记录（左下角铃铛）跟着刷新：新通知、审批处理完（对应的通知会标成已读）。
    if (event.kind === "notification" || event.kind === "approval") window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED_EVENT));
    // 任务完成、出错这类后台通知：页面不在前台时弹系统通知（审批走下面那段，这里跳过免得弹两次）
    if (event.kind === "notification" && event.notification) {
      const notification = event.notification;
      if (notification.source === "approval" || notification.popup === false || pageInForeground()) return;
      showSystemNotification(notification.title, {
        body: notification.detail || undefined,
        tag: notification.sourceKey,
        onClick: notification.taskId ? () => onOpenTask(notification.taskId!) : undefined,
      });
      return;
    }
    if (event.kind !== "approval" || !event.approval) return;
    const approval = event.approval;
    if (approval.status !== "pending") {
      setAlerts((prev) => prev.filter((item) => item.id !== approval.id));
      return;
    }
    const viewingThisTask = selectedRef.current === approval.taskId;
    const pageVisible = document.visibilityState === "visible";
    // 正看着这个任务、页面也在前台：任务页自己的弹出卡片就够了。
    if (viewingThisTask && pageVisible) return;

    playChime();
    if (!viewingThisTask) setAlerts((prev) => (prev.some((item) => item.id === approval.id) ? prev : [...prev, approval]));
    if ((!pageVisible || !viewingThisTask) && notificationPreferences().attention) {
      const { taskTitle, agentName } = describe(approval);
      showSystemNotification(`${agentName} ${approval.questions?.length ? "在问你问题" : "在等你批准"}`, { body: `「${taskTitle}」：${approval.command}`, tag: approval.id, onClick: () => onOpenTask(approval.taskId) });
    }
  });

  if (alerts.length === 0) return null;
  return (
    <div className="approval-alerts" role="status" aria-live="polite">
      {alerts.slice(-3).map((approval) => {
        const { taskTitle, agentName } = describe(approval);
        return (
          <div className="approval-alert" key={approval.id}>
            <BellRing size={18} className="approval-alert-icon" aria-hidden="true" />
            <div className="approval-alert-body">
              <strong>{agentName} {approval.questions?.length ? "在问你问题" : "在等你批准"}</strong>
              <span className="approval-alert-task">「{taskTitle}」</span>
              {approval.questions?.length ? <span className="approval-alert-question">{approval.command}</span> : <code>{approval.command}</code>}
              <div className="approval-alert-actions">
                <button
                  className="btn btn-primary btn-sm"
                  type="button"
                  onClick={() => {
                    onOpenTask(approval.taskId);
                    setAlerts((prev) => prev.filter((item) => item.id !== approval.id));
                  }}
                >
                  {approval.questions?.length ? "去回答" : "去批准"}
                </button>
                {notificationsSupported() && notifyEnabled && permission === "default" && (
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => void setNotifyEnabled(true)}>
                    开启桌面通知
                  </button>
                )}
              </div>
            </div>
            <button
              className="approval-alert-close"
              type="button"
              aria-label="先不管"
              onClick={() => setAlerts((prev) => prev.filter((item) => item.id !== approval.id))}
            >
              <X size={14} />
            </button>
          </div>
        );
      })}
      {alerts.length > 3 && <div className="approval-alert-more">还有 {alerts.length - 3} 条审批在等</div>}
    </div>
  );
}
