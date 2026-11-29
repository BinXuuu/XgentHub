import path from "node:path";
import { config } from "../config.ts";
import { readJsonFile, writeJsonAtomic } from "./jsonStore.ts";
import type { NotificationItem } from "../types.ts";

// 「哪些事弹通知」：存在服务端（不是某个浏览器里），网页、应用版、手机打开的都按同一份来。
// 只管弹不弹系统通知；通知记录、页面里的提示、待审批的红点照常有。

export interface NotificationPreferences {
  /** 需要你处理：Agent 等你批准命令、任务转人工复核。 */
  attention: boolean;
  /** 任务完成或进入复核。 */
  done: boolean;
  /** 任务失败。 */
  failed: boolean;
  /** 其它进度：任务停止、子任务派发、转交、自动重试。 */
  progress: boolean;
}

export type NotificationCategory = keyof NotificationPreferences;

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = { attention: true, done: true, failed: true, progress: true };

const FILE_NAME = "notification-preferences.json";
const file = () => path.join(config.dataDir, FILE_NAME);

export function getNotificationPreferences(): NotificationPreferences {
  const saved = readJsonFile<Partial<NotificationPreferences>>(file(), {}, (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value));
  const result = { ...DEFAULT_NOTIFICATION_PREFERENCES };
  for (const key of Object.keys(result) as NotificationCategory[]) {
    if (typeof saved[key] === "boolean") result[key] = saved[key];
  }
  return result;
}

export function updateNotificationPreferences(patch: Partial<Record<string, unknown>>): NotificationPreferences {
  const next = getNotificationPreferences();
  for (const key of Object.keys(next) as NotificationCategory[]) {
    if (typeof patch[key] === "boolean") next[key] = patch[key];
  }
  writeJsonAtomic(file(), next);
  return next;
}

/** 一条通知属于哪一类（按来源和级别分，和通知设置里的几个开关一一对应）。 */
export function notificationCategory(item: Pick<NotificationItem, "source" | "level">): NotificationCategory {
  if (item.source === "approval") return "attention";
  if (item.source === "recovery" && item.level === "warn") return "attention";
  if (item.source === "task_status" && item.level === "success") return "done";
  if (item.level === "danger") return "failed";
  return "progress";
}

/** 这条通知要不要弹系统通知。 */
export function shouldPopup(item: Pick<NotificationItem, "source" | "level">, prefs = getNotificationPreferences()): boolean {
  return prefs[notificationCategory(item)];
}
