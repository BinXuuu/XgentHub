import { cloneElement, isValidElement, useEffect, useState } from "react";
import { MessagesSquare, Save, Send } from "lucide-react";
import { api } from "../api/client";
import type { AgentDescriptor, NotificationPreferences, WecomAppPatch, WecomAppStatus, Workspace } from "../api/types";

// 设置页「企业微信自建应用」：在企业微信里和 Xgent 双向对话。
// 通知私聊发给你；你回的话（新任务、接着做、批准、回答问题）由 Xgent 收到后执行。

type Section = React.ComponentType<{ icon: typeof Send; title: string; desc: string; children: React.ReactNode }>;

const CATEGORY_OPTIONS: { key: keyof NotificationPreferences; label: string }[] = [
  { key: "attention", label: "需要你处理" },
  { key: "done", label: "任务完成" },
  { key: "failed", label: "任务失败" },
  { key: "progress", label: "其它进度" },
];

interface Draft {
  corpId: string;
  agentId: string;
  secret: string;
  token: string;
  encodingAesKey: string;
  userIds: string;
  callbackPort: string;
  defaultAgentId: string;
  defaultWorkspaceId: string;
}

function draftFrom(status: WecomAppStatus): Draft {
  return {
    corpId: status.corpId,
    agentId: status.agentId,
    secret: "",
    token: status.token,
    encodingAesKey: "",
    userIds: status.userIds,
    callbackPort: String(status.callbackPort),
    defaultAgentId: status.defaultAgentId,
    defaultWorkspaceId: status.defaultWorkspaceId,
  };
}

function shortTime(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="wecom-app-field">
      <strong>{label}</strong>
      {isValidElement<{ "aria-label"?: string }>(children) ? cloneElement(children, { "aria-label": label }) : children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function WecomAppSection({ Section }: { Section: Section }) {
  const [status, setStatus] = useState<WecomAppStatus | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [agents, setAgents] = useState<AgentDescriptor[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [lanIp, setLanIp] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    api
      .getWecomApp()
      .then((value) => {
        setStatus(value);
        setDraft(draftFrom(value));
      })
      .catch((err) => setError((err as Error).message));
    api.listAgents({ quick: true }).then(setAgents).catch(() => {});
    api.listWorkspaces().then(setWorkspaces).catch(() => {});
    api
      .getPhoneAccess()
      .then((value) => setLanIp(value.addresses[0]?.address ?? ""))
      .catch(() => {});
  }, []);

  async function run(action: () => Promise<WecomAppStatus>, success?: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await action();
      setStatus(next);
      if (success) setNotice(success);
      return next;
    } catch (err) {
      setError((err as Error).message);
      api.getWecomApp().then(setStatus).catch(() => {});
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!draft) return;
    const patch: WecomAppPatch = {
      corpId: draft.corpId,
      agentId: draft.agentId,
      token: draft.token,
      userIds: draft.userIds,
      callbackPort: Number(draft.callbackPort),
      defaultAgentId: draft.defaultAgentId,
      defaultWorkspaceId: draft.defaultWorkspaceId,
    };
    if (draft.secret.trim()) patch.secret = draft.secret;
    if (draft.encodingAesKey.trim()) patch.encodingAesKey = draft.encodingAesKey;
    const next = await run(() => api.updateWecomApp(patch), "已保存。");
    if (next) setDraft(draftFrom(next));
  }

  const set = (key: keyof Draft) => (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setDraft((value) => (value ? { ...value, [key]: event.target.value } : value));
  const ready = Boolean(status && status.corpId && status.agentId && status.secretSet && status.token && status.encodingAesKeySet && status.userIds.trim());

  return (
    <Section
      icon={MessagesSquare}
      title="企业微信自建应用"
      desc="在企业微信里直接和 Xgent 对话：任务的通知私聊发给你，你回复就能新建任务、接着做、批准命令、回答 Agent 的问题。需要你家里已经有能从外网访问的域名（反向代理），以及应用的「企业可信IP」里有你家的外网 IP。"
    >
      {error && <div className="settings-error">{error}</div>}
      {notice && <div className="settings-inline-status">{notice}</div>}
      {!status || !draft ? (
        !error && <div className="settings-inline-status">正在读取…</div>
      ) : (
        <>
          <div className="settings-row">
            <div>
              <strong>打开</strong>
              <span>
                {status.enabled
                  ? status.listening
                    ? `收消息的端口 ${status.callbackPort} 已打开。`
                    : `收消息的端口没打开${status.listenError ? `：${status.listenError}` : ""}`
                  : ready
                    ? "都填好了，打开就开始收发。"
                    : "先把下面几项填好并保存。"}
                {status.lastReceivedAt && <em className="settings-inline-status">上次收到消息：{shortTime(status.lastReceivedAt)}</em>}
                {status.lastError ? (
                  <em className="settings-inline-status" style={{ color: "var(--danger)" }}>
                    {shortTime(status.lastErrorAt)} 出错：{status.lastError}
                  </em>
                ) : status.lastSentAt ? (
                  <em className="settings-inline-status">上次发送：{shortTime(status.lastSentAt)}</em>
                ) : null}
              </span>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                aria-label="打开企业微信自建应用"
                checked={status.enabled}
                disabled={busy || (!ready && !status.enabled)}
                onChange={(event) => void run(() => api.updateWecomApp({ enabled: event.target.checked }), event.target.checked ? "已打开。可以在企业微信里给应用发「帮助」试试。" : "已关闭。")}
              />
              <i />
            </label>
          </div>

          <div className="settings-subtitle">应用信息（企业微信管理后台 → 应用管理 → 你的自建应用）</div>
          <div className="wecom-app-grid">
            <Field label="企业 ID（CorpID）" hint="「我的企业」页面最下面">
              <input className="field" value={draft.corpId} onChange={set("corpId")} autoComplete="off" />
            </Field>
            <Field label="AgentId" hint="应用详情页">
              <input className="field" value={draft.agentId} onChange={set("agentId")} inputMode="numeric" autoComplete="off" />
            </Field>
            <Field label="Secret" hint={status.secretSet ? "已填。留空不改" : "应用详情页点「查看」，发到企业微信里看"}>
              <input className="field" type="password" value={draft.secret} onChange={set("secret")} placeholder={status.secretSet ? "••••••（已填）" : ""} autoComplete="off" />
            </Field>
            <Field label="成员账号" hint="能和 Xgent 对话、收通知的人，成员详情里的「账号」，多个用 | 隔开">
              <input className="field" value={draft.userIds} onChange={set("userIds")} autoComplete="off" />
            </Field>
          </div>

          <div className="settings-subtitle">接收消息（应用详情页 → 接收消息 → 设置 API 接收）</div>
          <div className="wecom-app-grid">
            <Field label="Token" hint="点「随机获取」后复制过来">
              <input className="field" value={draft.token} onChange={set("token")} autoComplete="off" />
            </Field>
            <Field label="EncodingAESKey" hint={status.encodingAesKeySet ? "已填。留空不改" : "点「随机获取」后复制过来，43 位"}>
              <input className="field" type="password" value={draft.encodingAesKey} onChange={set("encodingAesKey")} placeholder={status.encodingAesKeySet ? "••••••（已填）" : ""} autoComplete="off" />
            </Field>
            <Field label="收消息的端口" hint="Xgent 单独开的端口，只收企业微信的消息">
              <input className="field" value={draft.callbackPort} onChange={set("callbackPort")} inputMode="numeric" />
            </Field>
          </div>
          <div className="wecom-app-help">
            企业微信里「URL」填：<code>https://你的域名/wecom/callback</code>
            <br />
            家里的反向代理把它转发到：<code>http://{lanIp || "这台电脑的局域网 IP"}:{draft.callbackPort || "4185"}/wecom/callback</code>
            <br />
            先在这里保存并打开，再去企业微信点「保存」，企业微信会马上来校验一次。只转发这一个端口就行，Xgent 的其它页面不会因此暴露到外网。
          </div>

          <div className="settings-subtitle">新任务交给谁（在企业微信里发「新任务 …」时）</div>
          <div className="wecom-app-grid">
            <Field label="Agent / 底座">
              <select className="field" value={draft.defaultAgentId} onChange={set("defaultAgentId")}>
                <option value="">Codex（默认）</option>
                {agents.filter((agent) => !agent.disconnected || agent.id === draft.defaultAgentId).map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}{agent.disconnected ? "（已断开）" : ""}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="工作区">
              <select className="field" value={draft.defaultWorkspaceId} onChange={set("defaultWorkspaceId")}>
                <option value="">第一个工作区</option>
                {workspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {workspace.name}
                  </option>
                ))}
              </select>
            </Field>
          </div>

          <div className="settings-actions" style={{ justifyContent: "flex-start" }}>
            <button className="btn btn-sm btn-primary" type="button" disabled={busy} onClick={() => void save()}>
              <Save size={13} />
              保存
            </button>
            <button className="btn btn-sm" type="button" disabled={busy || !ready} onClick={() => void run(() => api.testWecomApp(), "已发一条测试消息，看看企业微信收到没有。")}>
              <Send size={13} />
              给我发一条试试
            </button>
          </div>

          <div className="settings-row">
            <div>
              <strong>高风险命令也能在企业微信里批准</strong>
              <span>默认不行：删文件、改系统设置这类命令，企业微信里只提醒，要回电脑上批。</span>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                aria-label="高风险命令也能在企业微信里批准"
                checked={status.allowHighRisk}
                disabled={busy}
                onChange={(event) => void run(() => api.updateWecomApp({ allowHighRisk: event.target.checked }))}
              />
              <i />
            </label>
          </div>
          <div className="settings-subtitle">哪些事私聊发给你</div>
          <div className="settings-checks">
            {CATEGORY_OPTIONS.map((option) => (
              <label key={option.key} className="settings-check">
                <input type="checkbox" checked={status.categories[option.key]} disabled={busy} onChange={(event) => void run(() => api.updateWecomApp({ categories: { [option.key]: event.target.checked } }))} />
                <span>
                  <strong>{option.label}</strong>
                </span>
              </label>
            ))}
          </div>
        </>
      )}
    </Section>
  );
}
