import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { AgentDescriptor } from "../api/types";

// 账号页「自动挑选」：这个账号参不参加新建任务里的自动挑选，以及订阅什么时候到期（官方查不到，只能自己填）。
export function AgentAutoPickSettings({ agent, onAgentsChanged }: { agent: AgentDescriptor; onAgentsChanged: () => unknown }) {
  const [autoPick, setAutoPick] = useState(agent.autoPick !== false);
  const [expiresOn, setExpiresOn] = useState(agent.subscriptionExpiresOn ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setAutoPick(agent.autoPick !== false); }, [agent.autoPick]);
  useEffect(() => { setExpiresOn(agent.subscriptionExpiresOn ?? ""); }, [agent.subscriptionExpiresOn]);

  async function save(patch: { autoPick?: boolean; expiresOn?: string | null }) {
    setSaving(true);
    setError(null);
    try {
      const saved = await api.setAgentAutoPick(agent.id, patch);
      setAutoPick(saved.autoPick);
      setExpiresOn(saved.subscriptionExpiresOn ?? "");
      await onAgentsChanged();
    } catch (reason) {
      setError((reason as Error).message);
      setExpiresOn(agent.subscriptionExpiresOn ?? "");
    } finally { setSaving(false); }
  }

  return <section className="config-section">
    <div className="config-section-head">
      <div>
        <h3>参加自动挑选</h3>
        <p>新建任务选「自动挑选」时，会在参加的账号里先用快作废的额度：快到期的订阅最先，其次是每周额度最早重置的；剩不到 10% 的放最后，按余额扣钱的（中转站、API Key）排在订阅账号后面。</p>
        <p className="meta">{saving ? "保存中…" : autoPick ? "参加" : "不参加，自动挑选不会选这个账号"}</p>
      </div>
      <label className="settings-switch">
        <input type="checkbox" role="switch" aria-label="参加自动挑选" checked={autoPick} disabled={saving} onChange={event => void save({ autoPick: event.target.checked })} />
        <i aria-hidden="true" />
      </label>
    </div>
    <div className="auto-pick-expiry">
      <label htmlFor={`auto-pick-expiry-${agent.id}`}>订阅到期日</label>
      <input
        id={`auto-pick-expiry-${agent.id}`}
        className="field"
        type="date"
        value={expiresOn}
        disabled={saving}
        onChange={event => {
          setExpiresOn(event.target.value);
          // 日期选择器选完就是完整日期；手动敲到一半时是空串，等敲完再存。
          if (event.target.value) void save({ expiresOn: event.target.value });
        }}
      />
      {expiresOn && <button className="btn btn-ghost btn-sm" type="button" disabled={saving} onClick={() => void save({ expiresOn: null })}>清除</button>}
    </div>
    <p className="config-field-help">不打算续费时填上。官方接口查不到订阅什么时候到期，只能自己填；到期前 7 天内，自动挑选会最先用这个账号。</p>
    {error && <div role="alert" className="error">保存失败：{error}</div>}
  </section>;
}
