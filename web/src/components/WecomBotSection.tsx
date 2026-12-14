import { useEffect, useState } from "react";
import { MessageSquareShare, Send } from "lucide-react";
import { api } from "../api/client";
import type { NotificationPreferences, WecomBotStatus } from "../api/types";

// 设置页「发到企业微信群」：任务完成 / 出错 / 等你批准时，往企业微信群里发一条消息，手机上就能收到。

const CATEGORY_OPTIONS: { key: keyof NotificationPreferences; label: string; hint: string }[] = [
  { key: "attention", label: "需要你处理", hint: "等你批准命令、Agent 在问你问题" },
  { key: "done", label: "任务完成", hint: "任务做完或进入复核" },
  { key: "failed", label: "任务失败", hint: "任务出错停下" },
  { key: "progress", label: "其它进度", hint: "停止、子任务派发、转交、重试（消息会比较多）" },
];

function shortTime(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function WecomBotSection({ Section }: { Section: React.ComponentType<{ icon: typeof Send; title: string; desc: string; children: React.ReactNode }> }) {
  const [status, setStatus] = useState<WecomBotStatus | null>(null);
  const [editing, setEditing] = useState(false);
  const [webhook, setWebhook] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    api
      .getWecomBot()
      .then(setStatus)
      .catch((err) => setError((err as Error).message));
  }, []);

  async function run(action: () => Promise<WecomBotStatus>, success?: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setStatus(await action());
      if (success) setNotice(success);
      return true;
    } catch (err) {
      setError((err as Error).message);
      // 发失败时后台也记下了原因，重新读一次，下面的「上次发送」才是对的
      api.getWecomBot().then(setStatus).catch(() => {});
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function saveWebhook() {
    const ok = await run(() => api.updateWecomBot({ webhook }));
    if (!ok) return;
    setEditing(false);
    setWebhook("");
    // 存好就发一条试试，用户马上知道填对了没有
    await run(() => api.testWecomBot(), "已发一条测试消息到群里，看看手机上的企业微信收到没有。");
  }

  const configured = Boolean(status?.configured);
  const showInput = !configured || editing;

  return (
    <Section
      icon={MessageSquareShare}
      title="发到企业微信群"
      desc="离开电脑时也能知道任务做完了、Agent 在等你。在企业微信里建个群（只有你自己也行），群设置里「添加群机器人」，把机器人的 Webhook 地址复制到这里。"
    >
      {error && <div className="settings-error">{error}</div>}
      {notice && <div className="settings-inline-status">{notice}</div>}
      {!status ? (
        !error && <div className="settings-inline-status">正在读取…</div>
      ) : showInput ? (
        <div className="settings-row">
          <div style={{ flex: 1 }}>
            <strong>机器人地址</strong>
            <input
              className="field"
              type="password"
              autoComplete="off"
              aria-label="企业微信群机器人 Webhook 地址"
              placeholder="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…"
              value={webhook}
              onChange={(event) => setWebhook(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && webhook.trim() && !busy) void saveWebhook();
              }}
            />
            <span>地址相当于一把钥匙，拿到的人都能往这个群发消息，别发给别人。只存在这台电脑上。</span>
          </div>
          <div className="settings-actions">
            {editing && (
              <button className="btn btn-sm" type="button" disabled={busy} onClick={() => (setEditing(false), setWebhook(""), setError(null))}>
                取消
              </button>
            )}
            <button className="btn btn-sm btn-primary" type="button" disabled={busy || !webhook.trim()} onClick={() => void saveWebhook()}>
              保存并发一条试试
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="settings-row">
            <div>
              <strong>发到企业微信群</strong>
              <span>
                机器人地址已填（尾号 {status?.keyTail}）。
                {status?.lastError ? (
                  <em className="settings-inline-status" style={{ color: "var(--danger)" }}>
                    上次没发出去{status.lastErrorAt ? `（${shortTime(status.lastErrorAt)}）` : ""}：{status.lastError}
                  </em>
                ) : status?.lastSentAt ? (
                  <em className="settings-inline-status">上次发送：{shortTime(status.lastSentAt)}</em>
                ) : null}
              </span>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                aria-label="发到企业微信群"
                checked={status?.enabled ?? false}
                disabled={busy}
                onChange={(event) => void run(() => api.updateWecomBot({ enabled: event.target.checked }))}
              />
              <i />
            </label>
          </div>
          <div className="settings-actions" style={{ justifyContent: "flex-start" }}>
            <button className="btn btn-sm" type="button" disabled={busy} onClick={() => void run(() => api.testWecomBot(), "已发一条测试消息到群里。")}>
              <Send size={13} />
              发一条试试
            </button>
            <button className="btn btn-sm" type="button" disabled={busy} onClick={() => (setEditing(true), setNotice(null))}>
              换一个机器人
            </button>
            <button className="btn btn-sm" type="button" disabled={busy} onClick={() => void run(() => api.updateWecomBot({ clear: true }), "已删掉机器人地址，不会再往群里发了。")}>
              删掉地址
            </button>
          </div>
          <div className="settings-subtitle">哪些事发到群里（和上面弹通知的设置分开）</div>
          <div className="settings-checks">
            {CATEGORY_OPTIONS.map((option) => (
              <label key={option.key} className="settings-check">
                <input
                  type="checkbox"
                  checked={status?.categories[option.key] ?? false}
                  disabled={busy || !status?.enabled}
                  onChange={(event) => void run(() => api.updateWecomBot({ categories: { [option.key]: event.target.checked } }))}
                />
                <span>
                  <strong>{option.label}</strong>
                  <small>{option.hint}</small>
                </span>
              </label>
            ))}
          </div>
        </>
      )}
    </Section>
  );
}
