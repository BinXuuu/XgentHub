import { nanoid } from "nanoid";
import { db } from "../db/index.ts";
import { bus } from "../eventBus.ts";
import type { NotificationItem, NotificationLevel } from "../types.ts";
import { shouldPopup } from "./notificationPreferences.ts";
import { forwardNotificationToWecom } from "./wecomBotService.ts";
import { forwardNotificationToWecomApp } from "./wecomAppService.ts";
import { forwardNotificationToChannels } from "./notificationChannelService.ts";

function now(): string {
  return new Date().toISOString();
}

function rowToNotification(row: any): NotificationItem {
  return {
    id: row.id,
    level: row.level,
    title: row.title,
    detail: row.detail,
    taskId: row.task_id,
    source: row.source,
    sourceKey: row.source_key,
    readAt: row.read_at,
    createdAt: row.created_at,
  };
}

export function listNotifications(input: { unreadOnly?: boolean; limit?: number } = {}): NotificationItem[] {
  const limit = Math.max(1, Math.min(input.limit ?? 80, 200));
  const rows = input.unreadOnly
    ? (db.prepare("SELECT * FROM notifications WHERE read_at IS NULL ORDER BY created_at DESC LIMIT ?").all(limit) as any[])
    : (db.prepare("SELECT * FROM notifications ORDER BY created_at DESC LIMIT ?").all(limit) as any[]);
  return rows.map(rowToNotification);
}

export function createNotification(input: {
  level: NotificationLevel;
  title: string;
  detail?: string;
  taskId?: string | null;
  source: string;
  sourceKey: string;
}): NotificationItem {
  const existing = db.prepare("SELECT * FROM notifications WHERE source_key = ?").get(input.sourceKey) as any;
  if (existing) return rowToNotification(existing);

  const id = nanoid();
  const createdAt = now();
  db.prepare(
    "INSERT INTO notifications (id, level, title, detail, task_id, source, source_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(id, input.level, input.title, input.detail ?? "", input.taskId ?? null, input.source, input.sourceKey, createdAt);
  const notification = rowToNotification(db.prepare("SELECT * FROM notifications WHERE id = ?").get(id));
  // popup：按「设置 → 消息通知」里选的类别决定弹不弹系统通知（网页和应用版都看这个）。
  bus.publishNotification({ ...notification, popup: shouldPopup(notification) });
  // 设置里填了企业微信群机器人的话，按选的类别转发到群里（手机上能收到）。不等它发完。
  void forwardNotificationToWecom(notification);
  // 企业微信自建应用：私聊发给设置里的成员，回复就能接着指挥这个任务。
  void forwardNotificationToWecomApp(notification);
  void forwardNotificationToChannels(notification).catch(() => undefined);
  return notification;
}

export function markNotificationRead(id: string): NotificationItem | undefined {
  const row = db.prepare("SELECT * FROM notifications WHERE id = ?").get(id) as any;
  if (!row) return undefined;
  const readAt = row.read_at ?? now();
  db.prepare("UPDATE notifications SET read_at = ? WHERE id = ?").run(readAt, id);
  return rowToNotification({ ...row, read_at: readAt });
}

export function markNotificationReadBySourceKey(sourceKey: string): NotificationItem | undefined {
  const row = db.prepare("SELECT * FROM notifications WHERE source_key = ?").get(sourceKey) as any;
  if (!row) return undefined;
  return markNotificationRead(row.id);
}

/** 打开了某个任务：它的通知都算看过了。 */
export function markTaskNotificationsRead(taskId: string): number {
  const result = db.prepare("UPDATE notifications SET read_at = ? WHERE task_id = ? AND read_at IS NULL").run(now(), taskId);
  return Number(result.changes ?? 0);
}

export function markAllNotificationsRead(): number {
  const readAt = now();
  const result = db.prepare("UPDATE notifications SET read_at = ? WHERE read_at IS NULL").run(readAt);
  return Number(result.changes ?? 0);
}
