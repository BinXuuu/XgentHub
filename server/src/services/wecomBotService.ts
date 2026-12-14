import os from "node:os";
import path from "node:path";
import { config } from "../config.ts";
import { readJsonFile, writeJsonAtomic } from "./jsonStore.ts";
import { notificationCategory, type NotificationCategory } from "./notificationPreferences.ts";
import type { NotificationItem } from "../types.ts";

// 通知发到手机：转发到企业微信群机器人。
// 用户在企业微信里建个群、加一个「群机器人」，把它的 Webhook 地址填到设置里，
// 任务完成 / 出错 / 等你批准时，这里就往群里发一条文字消息，手机上的企业微信会响。
// 机器人地址等于一把钥匙（拿到就能往群里发消息），所以只存在服务端，返回给网页时只露最后 4 位。

export interface WecomBotSettings {
  enabled: boolean;
  /** 机器人的 key（Webhook 地址里 key= 后面那段）。 */
  key: string;
  /** 哪几类发到群里；和「哪些事要通知」分开设，手机上一般不想收「其它进度」。 */
  categories: Record<NotificationCategory, boolean>;
}

export interface WecomBotStatus {
  enabled: boolean;
  /** 已经填了机器人地址 */
  configured: boolean;
  /** key 的最后 4 位，让用户认得出是哪个机器人 */
  keyTail: string;
  categories: Record<NotificationCategory, boolean>;
  lastSentAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

export const DEFAULT_WECOM_CATEGORIES: Record<NotificationCategory, boolean> = { attention: true, done: true, failed: true, progress: false };

/** 企业微信限制一个机器人每分钟最多 20 条，留点余量。 */
export const WECOM_RATE_LIMIT = 18;
const RATE_WINDOW_MS = 60_000;
const SEND_TIMEOUT_MS = 10_000;
/** 文字消息最长 2048 字节，正文截短一点。 */
const DETAIL_MAX_CHARS = 400;

const FILE_NAME = "wecom-bot.json";
const file = () => path.join(config.dataDir, FILE_NAME);

/** 机器人接口的地址；只有测试时用环境变量换成本机假服务。 */
function apiBase(): string {
  return (process.env.WECOM_BOT_API_BASE || "https://qyapi.weixin.qq.com").replace(/\/+$/, "");
}

function loadSettings(): WecomBotSettings {
  const saved = readJsonFile<Partial<WecomBotSettings>>(file(), {}, (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value));
  const categories = { ...DEFAULT_WECOM_CATEGORIES };
  for (const key of Object.keys(categories) as NotificationCategory[]) {
    const value = saved.categories?.[key];
    if (typeof value === "boolean") categories[key] = value;
  }
  const key = typeof saved.key === "string" ? saved.key : "";
  return { enabled: Boolean(saved.enabled) && Boolean(key), key, categories };
}

let lastSentAt: string | null = null;
let lastError: string | null = null;
let lastErrorAt: string | null = null;
let sentTimes: number[] = [];
let skippedForRate = 0;

export function getWecomBotStatus(): WecomBotStatus {
  const settings = loadSettings();
  return {
    enabled: settings.enabled,
    configured: Boolean(settings.key),
    keyTail: settings.key.slice(-4),
    categories: settings.categories,
    lastSentAt,
    lastError,
    lastErrorAt,
  };
}

/**
 * 从用户粘贴的内容里取出 key：可以是整条 Webhook 地址，也可以只是 key 本身。
 * 不是企业微信机器人的地址就不收，免得把通知发到别的网站去。
 */
export function parseWecomKey(input: string): string {
  const text = input.trim();
  if (!text) throw new Error("请粘贴企业微信群机器人的 Webhook 地址");
  let key = text;
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new Error("地址格式不对，请从企业微信里重新复制机器人的 Webhook 地址");
    }
    if (url.hostname !== "qyapi.weixin.qq.com" || url.pathname !== "/cgi-bin/webhook/send") {
      throw new Error("这不是企业微信群机器人的地址。地址应该以 https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key= 开头");
    }
    key = url.searchParams.get("key") ?? "";
  }
  if (!/^[A-Za-z0-9-]{8,80}$/.test(key)) throw new Error("没找到机器人的 key，请从企业微信里重新复制完整的 Webhook 地址");
  return key;
}

export function updateWecomBotSettings(patch: Record<string, unknown>): WecomBotStatus {
  const next = loadSettings();
  if (typeof patch.webhook === "string") {
    const key = parseWecomKey(patch.webhook);
    // 换了机器人：上一个机器人的发送记录不算数了
    if (key !== next.key) resetWecomStateForTest();
    next.key = key;
  }
  if (patch.clear === true) {
    next.key = "";
    resetWecomStateForTest();
  }
  if (patch.categories && typeof patch.categories === "object") {
    for (const key of Object.keys(next.categories) as NotificationCategory[]) {
      const value = (patch.categories as Record<string, unknown>)[key];
      if (typeof value === "boolean") next.categories[key] = value;
    }
  }
  if (typeof patch.enabled === "boolean") next.enabled = patch.enabled;
  // 新填地址时顺手打开；地址清掉了就一定是关的
  else if (typeof patch.webhook === "string") next.enabled = true;
  if (!next.key) next.enabled = false;
  writeJsonAtomic(file(), next);
  return getWecomBotStatus();
}

const CATEGORY_MARK: Record<NotificationCategory, string> = {
  attention: "🔔",
  done: "✅",
  failed: "❌",
  progress: "ℹ️",
};

function clockTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** 拼一条发到群里的文字。 */
export function formatWecomText(item: Pick<NotificationItem, "title" | "detail" | "source" | "level" | "createdAt">, extra = ""): string {
  const mark = CATEGORY_MARK[notificationCategory(item)];
  const detail = item.detail.trim();
  const shortDetail = detail.length > DETAIL_MAX_CHARS ? `${detail.slice(0, DETAIL_MAX_CHARS)}…` : detail;
  const lines = [`${mark} ${item.title}`];
  if (shortDetail) lines.push(shortDetail);
  lines.push(`—— Xgent · ${os.hostname()} · ${clockTime(item.createdAt)}`);
  if (extra) lines.push(extra);
  return lines.join("\n");
}

async function postText(key: string, content: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const url = `${apiBase()}/cgi-bin/webhook/send?key=${encodeURIComponent(key)}`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msgtype: "text", text: { content } }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (err) {
    const message = (err as Error).name === "TimeoutError" ? "连接企业微信超时" : `连不上企业微信：${(err as Error).message}`;
    throw new Error(message);
  }
  if (!res.ok) throw new Error(`企业微信返回 HTTP ${res.status}`);
  const body = (await res.json().catch(() => ({}))) as { errcode?: number; errmsg?: string };
  if (body.errcode && body.errcode !== 0) {
    if (body.errcode === 93000) throw new Error("机器人地址失效了（可能机器人被移出群或删掉了），请重新复制地址");
    if (body.errcode === 45009) throw new Error("发得太频繁，企业微信暂时不收（每分钟最多 20 条）");
    throw new Error(`企业微信报错 ${body.errcode}：${body.errmsg ?? ""}`.trim());
  }
}

function recordResult(error: Error | null) {
  if (error) {
    lastError = error.message;
    lastErrorAt = new Date().toISOString();
  } else {
    lastSentAt = new Date().toISOString();
    lastError = null;
    lastErrorAt = null;
  }
}

/** 一分钟内发太多就先不发了，下一条里说一声少发了几条。 */
function takeRateSlot(now: number): boolean {
  sentTimes = sentTimes.filter((time) => now - time < RATE_WINDOW_MS);
  if (sentTimes.length >= WECOM_RATE_LIMIT) return false;
  sentTimes.push(now);
  return true;
}

/** 有新通知时调用：开了、类别勾了才发。不等结果、不抛错，发失败只记在状态里。 */
export function forwardNotificationToWecom(item: NotificationItem, fetchImpl: typeof fetch = fetch): Promise<void> {
  const settings = loadSettings();
  if (!settings.enabled || !settings.categories[notificationCategory(item)]) return Promise.resolve();
  if (!takeRateSlot(Date.now())) {
    skippedForRate += 1;
    return Promise.resolve();
  }
  const extra = skippedForRate ? `（前面还有 ${skippedForRate} 条通知没发：企业微信每分钟最多收 20 条）` : "";
  const skipped = skippedForRate;
  skippedForRate = 0;
  return postText(settings.key, formatWecomText(item, extra), fetchImpl).then(
    () => recordResult(null),
    (err: Error) => {
      skippedForRate += skipped;
      recordResult(err);
    }
  );
}

/** 设置页的「发一条试试」：失败直接把原因抛给网页。 */
export async function sendWecomTest(fetchImpl: typeof fetch = fetch): Promise<WecomBotStatus> {
  const settings = loadSettings();
  if (!settings.key) throw new Error("还没填机器人地址");
  const content = formatWecomText({
    title: "测试消息",
    detail: "能看到这条，说明 Xgent 的通知可以发到这个群了。",
    source: "task_status",
    level: "success",
    createdAt: new Date().toISOString(),
  });
  try {
    await postText(settings.key, content, fetchImpl);
    recordResult(null);
  } catch (err) {
    recordResult(err as Error);
    throw err;
  }
  return getWecomBotStatus();
}

/** 清掉发送记录（换机器人、删地址时用；测试里也用）。 */
export function resetWecomStateForTest(): void {
  lastSentAt = null;
  lastError = null;
  lastErrorAt = null;
  sentTimes = [];
  skippedForRate = 0;
}
