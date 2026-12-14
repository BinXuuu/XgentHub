import { useEffect, useState } from "react";
import { Bell, ChevronRight, QrCode, X } from "lucide-react";
import { api } from "../api/client";
import type { NotificationChannelKind as Kind, NotificationChannelStatus, NotificationChannelLogin, NotificationPreferences } from "../api/types";
import { WecomBotSection } from "./WecomBotSection";
import { WecomAppSection } from "./WecomAppSection";

const definitions: { kind: Kind | "wecom" | "wecom-app"; title: string; hint: string; help?: string; fields?: { key: string; label: string; placeholder?: string; optional?: boolean; secret?: boolean }[] }[] = [
  { kind: "wechat", title: "微信扫码", hint: "通过 OpenClaw 连接微信", help: "使用本机 OpenClaw 的 openclaw-weixin 插件扫码。连接后填写通知接收人 ID；接收和回复由 OpenClaw 的访问策略管理。", fields: [{ key: "target", label: "通知接收人 ID" }, { key: "account", label: "OpenClaw 账号 ID", optional: true }] },
  { kind: "wecom", title: "企业微信机器人", hint: "任务通知发送到企业微信群" },
  { kind: "wecom-app", title: "企业微信自建应用", hint: "通知与双向任务指令" },
  { kind: "feishu", title: "飞书机器人", hint: "Webhook 地址与可选加签", fields: [{ key: "webhook", label: "Webhook 地址", secret: true, placeholder: "https://open.feishu.cn/open-apis/bot/v2/hook/…" }, { key: "secret", label: "签名密钥", optional: true, secret: true }] },
  { kind: "dingtalk", title: "钉钉机器人", hint: "Webhook 地址与可选加签", fields: [{ key: "webhook", label: "Webhook 地址", secret: true, placeholder: "https://oapi.dingtalk.com/robot/send?access_token=…" }, { key: "secret", label: "加签密钥", optional: true, secret: true }] },
  { kind: "telegram", title: "Telegram", hint: "Bot Token 与 Chat ID", help: "先在 BotFather 创建机器人，并在 Telegram 中向机器人发送 /start 或将它加入目标群。", fields: [{ key: "token", label: "Bot Token", secret: true }, { key: "chatId", label: "Chat ID" }] },
  { kind: "whatsapp", title: "WhatsApp", hint: "OpenClaw 扫码连接", help: "在 WhatsApp「已关联的设备」中扫码。需要本机 OpenClaw 支持 WhatsApp，并保持 Gateway 运行。通知接收人使用带国家码的号码或群组 ID。", fields: [{ key: "target", label: "通知接收人", placeholder: "+8613800000000" }, { key: "account", label: "OpenClaw 账号 ID", optional: true }] },
  { kind: "instagram", title: "Instagram", hint: "专业账号 · 官方消息 API", help: "使用 Instagram Login 的专业账号消息接口，需 instagram_business_manage_messages 权限和接收人的 Instagram-scoped ID。仅能按 Meta 的会话窗口与消息权限发送，普通个人账号不能扫码直接接入。", fields: [{ key: "token", label: "访问令牌", secret: true }, { key: "accountId", label: "Instagram 专业账号 ID" }, { key: "recipientId", label: "接收人 ID（IGSID）" }, { key: "version", label: "API 版本", placeholder: "v25.0", optional: true }] },
  { kind: "discord", title: "Discord", hint: "频道 Webhook", fields: [{ key: "webhook", label: "Webhook 地址", secret: true, placeholder: "https://discord.com/api/webhooks/…" }] },
  { kind: "slack", title: "Slack", hint: "Incoming Webhook", fields: [{ key: "webhook", label: "Webhook 地址", secret: true, placeholder: "https://hooks.slack.com/services/…" }] },
  { kind: "webhook", title: "通用 Webhook", hint: "连接自建服务或其他通知平台", help: "发送 JSON：{ source, text, createdAt }。可选填写 Bearer Token。", fields: [{ key: "webhook", label: "HTTPS 接收地址", secret: true }, { key: "token", label: "Bearer Token", secret: true, optional: true }] },
];
const categoryLabels: Record<keyof NotificationPreferences, string> = { attention: "需要处理", done: "任务完成", failed: "任务失败", progress: "其他进度" };

export function NotificationChannels() {
  const [selected, setSelected] = useState<(typeof definitions)[number]["kind"] | null>(null);
  const [channels, setChannels] = useState<NotificationChannelStatus[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [login, setLogin] = useState<NotificationChannelLogin | null>(null);
  const [connection, setConnection] = useState<string | null>(null);
  const [legacy, setLegacy] = useState<Record<string, { enabled: boolean; configured: boolean }>>({});
  const current = channels.find(c => c.kind === selected);
  const definition = definitions.find(d => d.kind === selected);
  function update(c: NotificationChannelStatus) { setChannels(all => all.map(item => item.kind === c.kind ? c : item)); }
  useEffect(() => {
    api.getNotificationChannels().then(setChannels).catch(e => setError(e.message));
    api.getWecomBot().then(value => setLegacy(old => ({ ...old, wecom: value }))).catch(() => {});
    api.getWecomApp().then(value => setLegacy(old => ({ ...old, "wecom-app": { enabled: value.enabled, configured: Boolean(value.corpId && value.agentId && value.secretSet && value.encodingAesKeySet && value.token) } }))).catch(() => {});
  }, []);
  useEffect(() => {
    setValues(current?.values ?? {}); setError(null); setNotice(null); setLogin(null); setConnection(null);
    let active = true;
    if (selected === "wechat" || selected === "whatsapp") api.notificationChannelLogin(selected, "status").then(value => { if (active) setLogin(value); }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [selected]);
  useEffect(() => {
    if (!login || login.state !== "waiting" || (selected !== "wechat" && selected !== "whatsapp")) return;
    let active = true; let pending = false;
    const timer = window.setInterval(() => {
      if (pending) return; pending = true;
      api.notificationChannelLogin(selected, "status").then(value => { if (active) setLogin(value); }).catch(e => { if (active) setError(e.message); }).finally(() => { pending = false; });
    }, 1800);
    return () => { active = false; window.clearInterval(timer); };
  }, [selected, login?.state]);
  async function act(work: () => Promise<void>) { setBusy(true); setError(null); setNotice(null); try { await work(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } }
  const Section = ({ title, desc, children }: { title: string; desc: string; children: React.ReactNode; icon: unknown }) => <section className="channel-legacy"><h3>{title}</h3><p className="settings-muted">{desc}</p>{children}</section>;
  return <section className="resource-panel channel-center">
    <header className="channel-center-head"><Bell size={20} /><div><h3>渠道设置</h3><p>选择接收渠道，分别配置连接和通知类型。凭据保存在本机服务端。</p></div></header>
    {error && !selected && <div className="settings-error" role="alert">{error}<button className="btn btn-sm" onClick={() => void act(async () => setChannels(await api.getNotificationChannels()))}>重新读取</button></div>}
    <div className="notification-channel-grid">{definitions.map(d => {
      const state = channels.find(c => c.kind === d.kind) ?? legacy[d.kind];
      return <button type="button" className={`notification-channel-card${selected === d.kind ? " selected" : ""}`} key={d.kind} disabled={busy || (!channels.length && d.kind !== "wecom" && d.kind !== "wecom-app")} onClick={() => setSelected(d.kind)} aria-expanded={selected === d.kind}>
        {d.kind === "wechat" || d.kind === "whatsapp" ? <QrCode size={19} /> : <Bell size={19} />}<span><strong>{d.title}</strong><small>{d.hint}</small></span><span className="channel-card-status">{state ? state.enabled ? "已启用" : state.configured ? "已配置" : "未配置" : "读取中"}<ChevronRight size={14} /></span>
      </button>;
    })}</div>
    {definition && <div className="notification-channel-editor" key={selected}>
      <header><h3>{definition.title}</h3><button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelected(null)} aria-label="收起渠道设置"><X size={16} />收起</button></header>
      {definition.help && <p className="settings-muted">{definition.help}</p>}
      {selected === "wecom" ? <WecomBotSection Section={Section} /> : selected === "wecom-app" ? <WecomAppSection Section={Section} /> : current && <>
        {(selected === "wechat" || selected === "whatsapp") && <div className="channel-qr-area">
          <div className="settings-actions"><button className="btn" disabled={busy || login?.state === "waiting"} onClick={() => void act(async () => setLogin(await api.notificationChannelLogin(selected, "start", values.account?.trim() || undefined)))}><QrCode size={15} />扫码连接</button>
            <button className="btn" disabled={busy} onClick={() => void act(async () => {
              const status = (await api.getOpenclawChannelStatus()).find(c => c.kind === selected);
              setConnection(!status?.accounts.length ? "未发现该渠道账号，请先在 OpenClaw 安装或启用渠道插件。" : status.accounts.map(a => `${a.account}：${a.connected === true ? "已连接" : a.connected === false ? "当前未连接" : a.linked === true ? "已关联" : a.running ? "渠道运行中（插件未提供连接状态）" : a.configured ? "已配置（连接状态未知）" : "尚未配置"}`).join("；"));
            })}>刷新连接状态</button>
            {login?.state === "waiting" && <button className="btn" onClick={() => void act(async () => setLogin(await api.notificationChannelLogin(selected, "cancel")))}>取消等待</button>}
          </div>
          {login && <div role="status" className={login.state === "failed" ? "settings-error" : "settings-muted"}>{login.message}</div>}
          {login?.qrText && <div className="channel-qr-scroll"><pre className="channel-qr" aria-label="OpenClaw 登录二维码">{login.qrText}</pre></div>}
          {connection && <p role="status">{connection}</p>}
        </div>}
        <form onSubmit={event => { event.preventDefault(); void act(async () => { update(await api.updateNotificationChannel(current.kind, { values })); setValues(Object.fromEntries(Object.entries(values).filter(([key]) => !definition.fields?.find(f => f.key === key)?.secret))); setNotice("渠道配置已保存。可发送测试通知，确认后再开启通知。"); }); }}>
          <div className="channel-fields">{definition.fields?.map(field => <label key={field.key}><span>{field.label}{field.optional ? "（选填）" : " *"}</span><input className="field" type={field.secret ? "password" : "text"} autoComplete="off" value={values[field.key] ?? ""} placeholder={current.secrets.includes(field.key) ? "已保存，留空保留原值" : field.placeholder} onChange={event => setValues(v => ({ ...v, [field.key]: event.target.value }))} /></label>)}</div>
          <div className="settings-actions"><button className="btn btn-primary" type="submit" disabled={busy}>保存配置</button><button type="button" className="btn" disabled={busy || !current.configured} onClick={() => void act(async () => { update(await api.testNotificationChannel(current.kind)); setNotice("测试通知已发送，请到目标渠道查看。"); })}>发送测试通知</button><button type="button" className="btn btn-ghost" disabled={busy || !current.configured} onClick={() => void act(async () => { update(await api.updateNotificationChannel(current.kind, { clear: true })); setValues({}); setNotice("已清除 Xgent 的通知配置，OpenClaw 登录保持不变。"); })}>清除配置</button></div>
        </form>
        <div className="settings-row"><div><strong>开启此渠道通知</strong><span>只向上面指定的接收人或群发送所选事件。</span></div><label className="settings-switch"><input type="checkbox" aria-label="开启此渠道通知" checked={current.enabled} disabled={busy || !current.configured} onChange={e => void act(async () => update(await api.updateNotificationChannel(current.kind, { enabled: e.target.checked })))} /><i /></label></div>
        <div className="settings-checks">{(Object.keys(categoryLabels) as (keyof NotificationPreferences)[]).map(key => <label className="settings-check" key={key}><input type="checkbox" disabled={busy} checked={current.categories[key]} onChange={e => void act(async () => update(await api.updateNotificationChannel(current.kind, { categories: { [key]: e.target.checked } })))} /><span>{categoryLabels[key]}</span></label>)}</div>
        {current.lastSentAt && <small className="settings-muted">上次发送：{new Date(current.lastSentAt).toLocaleString()}</small>}
        {current.lastError && <p className="settings-error">{current.lastError}</p>}
      </>}
      {error && <div role="alert" className="settings-error">{error}</div>}{notice && <div role="status" className="settings-ok">{notice}</div>}
    </div>}
  </section>;
}
