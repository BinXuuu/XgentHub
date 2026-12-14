import http from "node:http";
import os from "node:os";
import path from "node:path";
import { config } from "../config.ts";
import { db } from "../db/index.ts";
import { readJsonFile, writeJsonAtomic } from "./jsonStore.ts";
import { notificationCategory, type NotificationCategory } from "./notificationPreferences.ts";
import { wecomDecrypt, wecomSignature, xmlField } from "./wecomCrypto.ts";
import type { NotificationItem } from "../types.ts";

// 企业微信「自建应用」：和 Xgent 双向对话。
// - 发：任务完成 / 出错 / 等你批准时，应用直接私聊发给你（走企业微信的发消息接口，出口 IP 要在「企业可信IP」里）
// - 收：你在企业微信里给应用发消息，企业微信推到「接收消息」里填的网址。
//   Xgent 为此单独开一个端口，只认 /wecom/callback 这一个路径，家里的反向代理只转发这个端口就行，
//   Xgent 的其它页面不会因此暴露到外网。
// 收到的消息先核对签名、解密、核对是不是设置里允许的成员，再交给 wecomCommands 处理。

export interface WecomAppSettings {
  enabled: boolean;
  corpId: string;
  agentId: string;
  secret: string;
  token: string;
  encodingAesKey: string;
  /** 允许和 Xgent 对话、接收通知的成员账号（企业微信后台「成员详情」里的「账号」），多个用 | 隔开 */
  userIds: string;
  /** 收消息用的端口（反向代理转发到这台电脑的这个端口） */
  callbackPort: number;
  /** 发「新任务 …」时交给哪个 Agent、在哪个工作区 */
  defaultAgentId: string;
  defaultWorkspaceId: string;
  /** 高风险命令也能在企业微信里批准（默认不行，要回电脑上批） */
  allowHighRisk: boolean;
  categories: Record<NotificationCategory, boolean>;
}

export interface WecomAppStatus extends Omit<WecomAppSettings, "secret" | "encodingAesKey"> {
  secretSet: boolean;
  encodingAesKeySet: boolean;
  /** 收消息的端口有没有在监听 */
  listening: boolean;
  listenError: string | null;
  lastReceivedAt: string | null;
  lastSentAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

export const DEFAULT_CALLBACK_PORT = 4185;
export const CALLBACK_PATH = "/wecom/callback";

const DEFAULTS: WecomAppSettings = {
  enabled: false,
  corpId: "",
  agentId: "",
  secret: "",
  token: "",
  encodingAesKey: "",
  userIds: "",
  callbackPort: DEFAULT_CALLBACK_PORT,
  defaultAgentId: "",
  defaultWorkspaceId: "",
  allowHighRisk: false,
  categories: { attention: true, done: true, failed: true, progress: false },
};

const settingsFile = () => path.join(config.dataDir, "wecom-app.json");
const stateFile = () => path.join(config.dataDir, "wecom-app-state.json");

function apiBase(): string {
  return (process.env.WECOM_BOT_API_BASE || "https://qyapi.weixin.qq.com").replace(/\/+$/, "");
}

export function loadWecomAppSettings(): WecomAppSettings {
  const saved = readJsonFile<Partial<WecomAppSettings>>(settingsFile(), {}, (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value));
  const result: WecomAppSettings = { ...DEFAULTS, categories: { ...DEFAULTS.categories } };
  for (const key of ["corpId", "agentId", "secret", "token", "encodingAesKey", "userIds", "defaultAgentId", "defaultWorkspaceId"] as const) {
    if (typeof saved[key] === "string") result[key] = saved[key] as string;
  }
  if (typeof saved.enabled === "boolean") result.enabled = saved.enabled;
  if (typeof saved.allowHighRisk === "boolean") result.allowHighRisk = saved.allowHighRisk;
  if (Number.isInteger(saved.callbackPort) && saved.callbackPort! > 0 && saved.callbackPort! < 65536) result.callbackPort = saved.callbackPort!;
  for (const key of Object.keys(result.categories) as NotificationCategory[]) {
    if (typeof saved.categories?.[key] === "boolean") result.categories[key] = saved.categories[key];
  }
  return result;
}

/** 收发消息需要的几项都填了 */
export function wecomAppReady(settings = loadWecomAppSettings()): boolean {
  return Boolean(settings.corpId && settings.agentId && settings.secret && settings.token && settings.encodingAesKey && allowedUsers(settings).length);
}

export function allowedUsers(settings: WecomAppSettings): string[] {
  return settings.userIds
    .split(/[|,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

let server: http.Server | null = null;
let listeningPort: number | null = null;
let listenError: string | null = null;
let lastReceivedAt: string | null = null;
let lastSentAt: string | null = null;
let lastError: string | null = null;
let lastErrorAt: string | null = null;

export function getWecomAppStatus(): WecomAppStatus {
  const { secret, encodingAesKey, ...rest } = loadWecomAppSettings();
  return {
    ...rest,
    secretSet: Boolean(secret),
    encodingAesKeySet: Boolean(encodingAesKey),
    listening: Boolean(server && listeningPort),
    listenError,
    lastReceivedAt,
    lastSentAt,
    lastError,
    lastErrorAt,
  };
}

/** 保存设置；会等收消息的端口开好 / 关好再返回，网页上看到的状态才是准的。 */
export async function updateWecomAppSettings(patch: Record<string, unknown>): Promise<WecomAppStatus> {
  const next = loadWecomAppSettings();
  for (const key of ["corpId", "agentId", "token", "userIds", "defaultAgentId", "defaultWorkspaceId"] as const) {
    if (typeof patch[key] === "string") next[key] = (patch[key] as string).trim();
  }
  // 密钥两项：留空表示不改（网页上看不到原值）
  for (const key of ["secret", "encodingAesKey"] as const) {
    if (typeof patch[key] === "string" && (patch[key] as string).trim()) next[key] = (patch[key] as string).trim();
  }
  if (next.encodingAesKey && !/^[A-Za-z0-9]{43}$/.test(next.encodingAesKey)) throw new Error("EncodingAESKey 应该是 43 位字母和数字，请从企业微信后台重新复制");
  if (next.agentId && !/^\d+$/.test(next.agentId)) throw new Error("AgentId 是一串数字，在应用详情页能看到");
  if (patch.callbackPort !== undefined) {
    const port = Number(patch.callbackPort);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("端口要在 1024 到 65535 之间");
    next.callbackPort = port;
  }
  if (typeof patch.allowHighRisk === "boolean") next.allowHighRisk = patch.allowHighRisk;
  if (patch.categories && typeof patch.categories === "object") {
    for (const key of Object.keys(next.categories) as NotificationCategory[]) {
      const value = (patch.categories as Record<string, unknown>)[key];
      if (typeof value === "boolean") next.categories[key] = value;
    }
  }
  if (typeof patch.enabled === "boolean") next.enabled = patch.enabled;
  if (next.enabled && !wecomAppReady(next)) throw new Error("CorpID、AgentId、Secret、Token、EncodingAESKey 和成员账号都填好才能打开");
  writeJsonAtomic(settingsFile(), next);
  await applyCallbackServer();
  return getWecomAppStatus();
}

// ---------------- 发消息 ----------------

let cachedToken: { value: string; expiresAt: number; secret: string } | null = null;

async function accessToken(settings: WecomAppSettings, fetchImpl: typeof fetch, force = false): Promise<string> {
  if (!force && cachedToken && cachedToken.secret === settings.secret && cachedToken.expiresAt > Date.now()) return cachedToken.value;
  const url = `${apiBase()}/cgi-bin/gettoken?corpid=${encodeURIComponent(settings.corpId)}&corpsecret=${encodeURIComponent(settings.secret)}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
  const body = (await res.json().catch(() => ({}))) as { errcode?: number; errmsg?: string; access_token?: string; expires_in?: number };
  if (!body.access_token) throw new Error(explainWecomError(body.errcode, body.errmsg, "取 access_token 失败"));
  cachedToken = { value: body.access_token, expiresAt: Date.now() + Math.max(60, (body.expires_in ?? 7200) - 300) * 1000, secret: settings.secret };
  return body.access_token;
}

export function explainWecomError(code: number | undefined, message: string | undefined, prefix: string): string {
  if (code === 40001 || code === 40013 || code === 40091) return `${prefix}：CorpID 或 Secret 不对`;
  if (code === 60020) return `${prefix}：这台电脑的外网 IP 不在应用的「企业可信IP」里（企业微信报 60020）。到应用详情页最下面把当前外网 IP 加进去`;
  if (code === 81013 || code === 60111) return `${prefix}：成员账号不对，或者这个人不在应用的可见范围里`;
  if (code === 301002 || code === 40056) return `${prefix}：AgentId 不对`;
  return `${prefix}：企业微信报错 ${code ?? "?"} ${message ?? ""}`.trim();
}

/** 按字节截短（企业微信文字消息最长 2048 字节）。 */
export function clipBytes(text: string, max = 2000): string {
  if (Buffer.byteLength(text, "utf8") <= max) return text;
  let result = "";
  for (const char of text) {
    if (Buffer.byteLength(`${result}${char}…`, "utf8") > max) break;
    result += char;
  }
  return `${result}…`;
}

/** 给成员发一条文字消息（toUser 不填就发给设置里的所有成员）。 */
export async function sendWecomAppText(content: string, toUser?: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const settings = loadWecomAppSettings();
  if (!wecomAppReady(settings)) throw new Error("企业微信自建应用还没设置好");
  const touser = toUser ?? allowedUsers(settings).join("|");
  const payload = JSON.stringify({ touser, msgtype: "text", agentid: Number(settings.agentId), text: { content: clipBytes(content) } });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await accessToken(settings, fetchImpl, attempt > 0);
    const res = await fetchImpl(`${apiBase()}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => ({}))) as { errcode?: number; errmsg?: string };
    // access_token 过期了：换一个再发一次
    if ((body.errcode === 40014 || body.errcode === 42001) && attempt === 0) continue;
    if (body.errcode) {
      const error = new Error(explainWecomError(body.errcode, body.errmsg, "发消息失败"));
      lastError = error.message;
      lastErrorAt = new Date().toISOString();
      throw error;
    }
    lastSentAt = new Date().toISOString();
    lastError = null;
    lastErrorAt = null;
    return;
  }
}

// ---------------- 任务编号和「当前任务」 ----------------
// 任务 id 很长，在手机上打不出来：发到企业微信的任务都给一个短编号（#1、#2…），回复「#3 …」就是对 3 号任务说。
// 不写编号时，消息发给「当前任务」：最近一次通知或最近一次操作的那个任务。

interface WecomState {
  nextNo: number;
  numbers: Record<string, string>;
  current: string | null;
}

function loadState(): WecomState {
  const saved = readJsonFile<Partial<WecomState>>(stateFile(), {}, (value) => Boolean(value) && typeof value === "object");
  return {
    nextNo: Number.isInteger(saved.nextNo) && saved.nextNo! > 0 ? saved.nextNo! : 1,
    numbers: saved.numbers && typeof saved.numbers === "object" ? saved.numbers : {},
    current: typeof saved.current === "string" ? saved.current : null,
  };
}

/** 任务的短编号（没有就新给一个）；顺手设成当前任务。 */
export function taskNumber(taskId: string, makeCurrent = true): number {
  const state = loadState();
  let no = Number(Object.keys(state.numbers).find((key) => state.numbers[key] === taskId));
  if (!no) {
    no = state.nextNo;
    state.nextNo += 1;
    state.numbers[String(no)] = taskId;
    // 只记最近 300 个
    const keys = Object.keys(state.numbers).map(Number).sort((a, b) => a - b);
    for (const old of keys.slice(0, Math.max(0, keys.length - 300))) delete state.numbers[String(old)];
  }
  if (makeCurrent) state.current = taskId;
  writeJsonAtomic(stateFile(), state);
  return no;
}

export function taskIdByNumber(no: number): string | null {
  return loadState().numbers[String(no)] ?? null;
}

export function currentTaskId(): string | null {
  return loadState().current;
}

export function setCurrentTask(taskId: string): void {
  const state = loadState();
  state.current = taskId;
  writeJsonAtomic(stateFile(), state);
}

// ---------------- 通知私聊 ----------------

const CATEGORY_MARK: Record<NotificationCategory, string> = { attention: "🔔", done: "✅", failed: "❌", progress: "ℹ️" };

function lastAgentReply(taskId: string): string {
  const row = db.prepare("SELECT content FROM task_messages WHERE task_id = ? AND role = 'agent' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(taskId) as
    | { content: string }
    | undefined;
  return row?.content?.trim() ?? "";
}

export function formatAppNotification(
  item: Pick<NotificationItem, "title" | "detail" | "source" | "level" | "taskId">,
  no: number | null,
  reply = "",
  allowHighRisk = false,
): string {
  const category = notificationCategory(item);
  const lines = [`${CATEGORY_MARK[category]} ${item.title}${no ? ` #${no}` : ""}`];
  if (item.detail.trim()) lines.push(item.detail.trim().slice(0, 300));
  if (reply && (category === "done" || category === "failed")) lines.push("", reply.length > 700 ? `${reply.slice(0, 700)}…` : reply);
  lines.push("");
  if (item.source === "approval" && /待审批/.test(item.title)) {
    lines.push(item.level === "danger" && !allowHighRisk ? "高风险命令，请到电脑上批准；回复「拒绝」可以直接拒绝" : "回复「批准」或「拒绝」");
  }
  else if (item.source === "approval") lines.push("直接回复答案");
  else if (no) lines.push("直接回复就是接着跟这个任务说");
  lines.push(`—— Xgent · ${os.hostname()}`);
  return lines.join("\n");
}

/** 有新通知时调用：开了、类别勾了才发。不抛错。 */
export function forwardNotificationToWecomApp(item: NotificationItem, fetchImpl: typeof fetch = fetch): Promise<void> {
  const settings = loadWecomAppSettings();
  if (!settings.enabled || !wecomAppReady(settings) || !settings.categories[notificationCategory(item)]) return Promise.resolve();
  const no = item.taskId ? taskNumber(item.taskId) : null;
  const reply = item.taskId ? lastAgentReply(item.taskId) : "";
  return sendWecomAppText(formatAppNotification(item, no, reply, settings.allowHighRisk), undefined, fetchImpl).catch(() => {});
}

// ---------------- 收消息 ----------------

const seenMessages = new Map<string, number>();

/** 企业微信 5 秒内没收到回应会重发同一条，按 MsgId 去重。 */
function firstTimeSeen(key: string): boolean {
  const now = Date.now();
  for (const [id, at] of seenMessages) if (now - at > 10 * 60_000) seenMessages.delete(id);
  if (seenMessages.has(key)) return false;
  seenMessages.set(key, now);
  return true;
}

export type IncomingHandler = (input: { from: string; text: string }) => Promise<string | null>;

async function defaultHandler(input: { from: string; text: string }): Promise<string | null> {
  const { handleWecomCommand } = await import("./wecomCommands.ts");
  return handleWecomCommand(input);
}

/**
 * 处理一次回调请求，返回要回给企业微信的状态码和内容。
 * GET 是企业微信校验网址（解密 echostr 原样返回）；POST 是收到的消息。
 */
export async function handleCallback(
  method: string,
  url: URL,
  body: string,
  handler: IncomingHandler = defaultHandler,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; body: string }> {
  const settings = loadWecomAppSettings();
  if (!settings.token || !settings.encodingAesKey || !settings.corpId) return { status: 503, body: "not configured" };
  const signature = url.searchParams.get("msg_signature") ?? "";
  const timestamp = url.searchParams.get("timestamp") ?? "";
  const nonce = url.searchParams.get("nonce") ?? "";

  if (method === "GET") {
    const echostr = url.searchParams.get("echostr") ?? "";
    if (wecomSignature(settings.token, timestamp, nonce, echostr) !== signature) return { status: 401, body: "bad signature" };
    try {
      return { status: 200, body: wecomDecrypt(settings.encodingAesKey, settings.corpId, echostr) };
    } catch (err) {
      lastError = (err as Error).message;
      lastErrorAt = new Date().toISOString();
      return { status: 400, body: "decrypt failed" };
    }
  }

  if (method !== "POST") return { status: 405, body: "" };
  const encrypted = xmlField(body, "Encrypt");
  if (!encrypted || wecomSignature(settings.token, timestamp, nonce, encrypted) !== signature) return { status: 401, body: "bad signature" };
  let xml: string;
  try {
    xml = wecomDecrypt(settings.encodingAesKey, settings.corpId, encrypted);
  } catch (err) {
    lastError = (err as Error).message;
    lastErrorAt = new Date().toISOString();
    return { status: 400, body: "decrypt failed" };
  }
  lastReceivedAt = new Date().toISOString();
  const from = xmlField(xml, "FromUserName");
  const msgType = xmlField(xml, "MsgType");
  const key = xmlField(xml, "MsgId") || `${from}:${xmlField(xml, "CreateTime")}:${xmlField(xml, "Event")}`;
  // 先回企业微信「收到了」，真正的处理和回复在后面异步做（Agent 干活可能要很久，超过 5 秒企业微信会重发）
  if (!settings.enabled || !firstTimeSeen(key)) return { status: 200, body: "" };
  if (!allowedUsers(settings).includes(from)) {
    void sendWecomAppText("你没有权限操作这台电脑上的 Xgent。", from, fetchImpl).catch(() => {});
    return { status: 200, body: "" };
  }
  if (msgType !== "text") {
    if (msgType !== "event") void sendWecomAppText("目前只认文字消息。发「帮助」看能做什么。", from, fetchImpl).catch(() => {});
    return { status: 200, body: "" };
  }
  const text = xmlField(xml, "Content");
  void handler({ from, text })
    .then((reply) => (reply ? sendWecomAppText(reply, from, fetchImpl) : undefined))
    .catch((err: Error) => sendWecomAppText(`出错了：${err.message}`, from, fetchImpl).catch(() => {}));
  return { status: 200, body: "" };
}

/** 按设置开 / 关 / 换收消息的端口。 */
export async function applyCallbackServer(): Promise<void> {
  const settings = loadWecomAppSettings();
  const want = settings.enabled && wecomAppReady(settings) ? settings.callbackPort : null;
  if (want === listeningPort && (server || want === null)) return;
  if (server) {
    const old = server;
    server = null;
    listeningPort = null;
    await new Promise<void>((resolve) => old.close(() => resolve()));
  }
  listenError = null;
  if (want === null) return;
  const next = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== CALLBACK_PATH) {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) req.destroy();
    });
    req.on("end", () => {
      handleCallback(req.method ?? "GET", url, body)
        .then((result) => res.writeHead(result.status, { "Content-Type": "text/plain; charset=utf-8" }).end(result.body))
        .catch(() => res.writeHead(500).end());
    });
  });
  await new Promise<void>((resolve) => {
    next.once("error", (err: NodeJS.ErrnoException) => {
      listenError = err.code === "EADDRINUSE" ? `端口 ${want} 被别的程序占用了，换一个端口` : err.message;
      resolve();
    });
    next.listen(want, "0.0.0.0", () => {
      server = next;
      listeningPort = want;
      resolve();
    });
  });
}

export function resetWecomAppStateForTest(): void {
  cachedToken = null;
  seenMessages.clear();
  lastReceivedAt = null;
  lastSentAt = null;
  lastError = null;
  lastErrorAt = null;
}
