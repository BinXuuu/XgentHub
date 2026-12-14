import path from "node:path";
import { createHmac } from "node:crypto";
import { config } from "../config.ts";
import { readJsonFile, writeJsonAtomic } from "./jsonStore.ts";
import { notificationCategory } from "./notificationPreferences.ts";
import { mcpHttpDispatcher } from "./mcpClient.ts";
import type { NotificationItem } from "../types.ts";

export const CHANNEL_KINDS = ["feishu", "dingtalk", "telegram", "discord", "slack", "webhook", "instagram", "wechat", "whatsapp"] as const;
export type ChannelKind = typeof CHANNEL_KINDS[number];
type Categories = Record<"attention" | "done" | "failed" | "progress", boolean>;
interface Channel { enabled: boolean; values: Record<string, string>; categories: Categories }
export interface ChannelStatus extends Omit<Channel, "values"> { kind: ChannelKind; configured: boolean; values: Record<string, string>; secrets: string[]; lastSentAt: string | null; lastError: string | null }
const defaults: Categories = { attention: true, done: true, failed: true, progress: false };
const fields: Record<ChannelKind, string[]> = {
  feishu: ["webhook", "secret"], dingtalk: ["webhook", "secret"], telegram: ["token", "chatId"],
  discord: ["webhook"], slack: ["webhook"], webhook: ["webhook", "token"],
  instagram: ["token", "accountId", "recipientId", "version"], wechat: ["target", "account"], whatsapp: ["target", "account"],
};
const secretFields = new Set(["webhook", "token", "secret"]);
const required: Record<ChannelKind, string[]> = { ...fields, feishu: ["webhook"], dingtalk: ["webhook"], webhook: ["webhook"], instagram: ["token", "accountId", "recipientId"], wechat: ["target"], whatsapp: ["target"] };
const file = () => path.join(config.dataDir, "notification-channels.json");
function load(): Partial<Record<ChannelKind, Channel>> { return readJsonFile(file(), {}, value => Boolean(value) && typeof value === "object" && !Array.isArray(value)); }
const states = new Map<ChannelKind, { lastSentAt: string | null; lastError: string | null }>();
const rates = new Map<ChannelKind, number[]>();
export function isChannelKind(value: string): value is ChannelKind { return (CHANNEL_KINDS as readonly string[]).includes(value); }
function configured(kind: ChannelKind, c: Channel): boolean { return required[kind].every(key => Boolean(c.values[key])); }
export function listNotificationChannels(): ChannelStatus[] {
  const saved = load();
  return CHANNEL_KINDS.map(kind => {
    const c = saved[kind] ?? { enabled: false, values: {}, categories: { ...defaults } };
    return { kind, enabled: c.enabled, configured: configured(kind, c), categories: c.categories,
      values: Object.fromEntries(Object.entries(c.values).filter(([key]) => !secretFields.has(key))),
      secrets: Object.keys(c.values).filter(key => secretFields.has(key) && c.values[key]),
      ...(states.get(kind) ?? { lastSentAt: null, lastError: null }) };
  });
}
function validate(kind: ChannelKind, values: Record<string, string>) {
  if (values.webhook) {
    let url: URL; try { url = new URL(values.webhook); } catch { throw new Error("Webhook 地址格式不正确"); }
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Webhook 必须使用 HTTPS，不能在地址中包含用户名或密码");
    const hosts: Partial<Record<ChannelKind, string[]>> = { feishu: ["open.feishu.cn", "open.larksuite.com"], dingtalk: ["oapi.dingtalk.com"], discord: ["discord.com", "discordapp.com"], slack: ["hooks.slack.com"] };
    if (hosts[kind] && !hosts[kind]!.includes(url.hostname)) throw new Error("请填写该平台官方机器人的 Webhook 地址");
    if (kind === "feishu" && !url.pathname.startsWith("/open-apis/bot/v2/hook/")) throw new Error("请填写飞书自定义机器人地址");
    if (kind === "dingtalk" && (url.pathname !== "/robot/send" || !url.searchParams.get("access_token"))) throw new Error("钉钉机器人地址缺少 access_token");
  }
  if (values.token && kind === "telegram" && !/^\d+:[A-Za-z0-9_-]+$/.test(values.token)) throw new Error("Telegram Bot Token 格式不正确");
  if (kind === "instagram") {
    for (const key of ["accountId", "recipientId"]) if (values[key] && !/^\d+$/.test(values[key])) throw new Error("Instagram 账号和接收人需要填写数字 ID");
    if (values.version && !/^v\d+\.\d+$/.test(values.version)) throw new Error("API 版本格式例如 v25.0");
  }
}
export function updateNotificationChannel(kind: ChannelKind, patch: Record<string, unknown>): ChannelStatus {
  const saved = load(); const previous = saved[kind];
  const c: Channel = { enabled: previous?.enabled ?? false, values: { ...previous?.values }, categories: { ...defaults, ...previous?.categories } };
  if (patch.clear === true) { c.values = {}; c.enabled = false; }
  if (patch.values && typeof patch.values === "object" && !Array.isArray(patch.values)) {
    for (const [key, value] of Object.entries(patch.values)) {
      if (!fields[kind].includes(key) || typeof value !== "string") throw new Error("渠道配置字段不正确");
      if (value.length > 4096) throw new Error("配置内容过长");
      // Empty secret means keep the existing value; clearing a channel is explicit.
      if (!secretFields.has(key) || value.trim()) c.values[key] = value.trim();
    }
  }
  validate(kind, c.values);
  if (patch.categories && typeof patch.categories === "object") for (const key of Object.keys(defaults) as (keyof Categories)[]) {
    const v = (patch.categories as Record<string, unknown>)[key]; if (typeof v === "boolean") c.categories[key] = v;
  }
  if (typeof patch.enabled === "boolean") c.enabled = patch.enabled;
  if (c.enabled && !configured(kind, c)) throw new Error("请先补齐该渠道的必填配置");
  saved[kind] = c; writeJsonAtomic(file(), saved); states.delete(kind);
  return listNotificationChannels().find(item => item.kind === kind)!;
}
export function channelRequest(kind: ChannelKind, values: Record<string, string>, text: string, now = Date.now()) {
  let url = values.webhook; const headers: Record<string, string> = { "Content-Type": "application/json" }; let body: unknown;
  switch (kind) {
    case "feishu": {
      const timestamp = String(Math.floor(now / 1000));
      body = { msg_type: "text", content: { text }, ...(values.secret ? { timestamp, sign: createHmac("sha256", `${timestamp}\n${values.secret}`).update("").digest("base64") } : {}) }; break;
    }
    case "dingtalk": {
      if (values.secret) { const u = new URL(url); u.searchParams.set("timestamp", String(now)); u.searchParams.set("sign", createHmac("sha256", values.secret).update(`${now}\n${values.secret}`).digest("base64")); url = u.toString(); }
      body = { msgtype: "text", text: { content: text } }; break;
    }
    case "telegram": url = `https://api.telegram.org/bot${values.token}/sendMessage`; body = { chat_id: values.chatId, text }; break;
    case "discord": body = { content: text.slice(0, 1900), allowed_mentions: { parse: [] } }; break;
    case "slack": body = { text }; break;
    case "instagram": url = `https://graph.instagram.com/${values.version || "v25.0"}/${values.accountId}/messages`; headers.Authorization = `Bearer ${values.token}`; body = { recipient: { id: values.recipientId }, message: { text: text.slice(0, 1000) } }; break;
    default: if (values.token) headers.Authorization = `Bearer ${values.token}`; body = { source: "xgent", text, createdAt: new Date(now).toISOString() };
  }
  return { url, headers, body };
}
async function deliver(kind: ChannelKind, c: Channel, text: string, fetchImpl: typeof fetch) {
  if (kind === "wechat" || kind === "whatsapp") {
    const { sendOpenclawChannelMessage } = await import("./openclawChannelService.ts");
    await sendOpenclawChannelMessage(kind, c.values, text); return;
  }
  const request = channelRequest(kind, c.values, text);
  const options = { method: "POST", headers: request.headers, body: JSON.stringify(request.body), signal: AbortSignal.timeout(10000), redirect: "error" as const, dispatcher: mcpHttpDispatcher(request.url) };
  const response = await fetchImpl(request.url, options as RequestInit).catch(() => { throw new Error("连接渠道失败或超时，请检查网络和代理"); });
  if (!response.ok) throw new Error(`渠道返回 HTTP ${response.status}，请检查凭据、接收人及平台消息权限`);
  const raw = await response.text().catch(() => { throw new Error("无法读取平台响应"); });
  let body: any; try { body = JSON.parse(raw); } catch { /* Slack returns plain 'ok'. */ }
  if (body && (body.ok === false || body.error || (typeof body.errcode === "number" && body.errcode !== 0) || (typeof body.code === "number" && body.code !== 0))) throw new Error(`平台拒绝发送（${body.error?.code ?? body.errcode ?? body.code ?? "API"}），请检查渠道配置及发送权限`);
  if ((kind === "feishu" || kind === "dingtalk" || kind === "telegram" || kind === "instagram") && !body) throw new Error("平台响应格式不正确，未确认发送成功");
}
export async function testNotificationChannel(kind: ChannelKind, fetchImpl: typeof fetch = fetch) {
  const c = load()[kind]; if (!c || !configured(kind, c)) throw new Error("请先保存完整渠道配置");
  try { await deliver(kind, c, "Xgent 测试通知：渠道连接成功。", fetchImpl); states.set(kind, { lastSentAt: new Date().toISOString(), lastError: null }); }
  catch (error) { states.set(kind, { lastSentAt: states.get(kind)?.lastSentAt ?? null, lastError: `发送失败：${(error as Error).message}` }); throw new Error(states.get(kind)!.lastError!); }
  return listNotificationChannels().find(item => item.kind === kind)!;
}
export async function forwardNotificationToChannels(item: NotificationItem, fetchImpl: typeof fetch = fetch) {
  const saved = load(); const category = notificationCategory(item);
  await Promise.all(CHANNEL_KINDS.map(async kind => {
    const c = saved[kind]; if (!c?.enabled || !c.categories[category] || !configured(kind, c)) return;
    const recent = (rates.get(kind) ?? []).filter(time => Date.now() - time < 60000); if (recent.length >= 15) return;
    recent.push(Date.now()); rates.set(kind, recent);
    try { await deliver(kind, c, `Xgent · ${item.title}\n${item.detail.slice(0, 1000)}`, fetchImpl); states.set(kind, { lastSentAt: new Date().toISOString(), lastError: null }); }
    catch (error) { states.set(kind, { lastSentAt: states.get(kind)?.lastSentAt ?? null, lastError: `发送失败：${(error as Error).message}` }); }
  }));
}
