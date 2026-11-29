import { api } from "../api/client";
import type { NotificationPreferences } from "../api/types";

/**
 * 「哪些事弹通知」存在服务端；网页这边留一份，弹审批通知前看一眼（其它通知服务端推送时已经带了 popup 标记）。
 * 打开页面、切回页面时重新读一次，别的设备改了这边也能跟上。
 */
let current: NotificationPreferences = { attention: true, done: true, failed: true, progress: true };
let loading: Promise<void> | null = null;

export function notificationPreferences(): NotificationPreferences {
  return current;
}

export function rememberNotificationPreferences(prefs: NotificationPreferences): void {
  current = prefs;
}

export function refreshNotificationPreferences(): Promise<void> {
  loading ??= api
    .getNotificationPreferences()
    .then((prefs) => {
      current = prefs;
    })
    .catch(() => undefined)
    .finally(() => {
      loading = null;
    });
  return loading;
}
