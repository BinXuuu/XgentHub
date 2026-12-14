import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { AgentDescriptor } from "../api/types";

export function AgentQuotaVisibility({ agent, onAgentsChanged }: { agent: AgentDescriptor; onAgentsChanged: () => unknown }) {
  const [visible, setVisible] = useState(agent.showQuotaOnDashboard !== false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setVisible(agent.showQuotaOnDashboard !== false); }, [agent.showQuotaOnDashboard]);

  async function change(value: boolean) {
    setSaving(true);
    setError(null);
    try {
      const saved = await api.setAgentDashboardQuota(agent.id, value);
      setVisible(saved.showQuotaOnDashboard);
      await onAgentsChanged();
    } catch (reason) { setError((reason as Error).message); }
    finally { setSaving(false); }
  }

  return <section className="config-section">
    <div className="config-section-head">
      <div>
        <h3>在工作台显示额度</h3>
        <p>{agent.supportsUsage ? "开启后，已登录或已配置 API Key 的此账号会参与工作台额度汇总。" : "此 Agent 暂不支持额度读取；支持后将按这个开关显示。"}</p>
        <p className="meta">{saving ? "保存中…" : visible ? "已开启" : "已关闭，工作台不再查询此账号的额度"}</p>
      </div>
      <label className="settings-switch">
        <input type="checkbox" role="switch" aria-label="在工作台显示额度" checked={visible} disabled={saving} onChange={event => void change(event.target.checked)} />
        <i aria-hidden="true" />
      </label>
    </div>
    {error && <div role="alert" className="error">保存失败：{error}</div>}
  </section>;
}
