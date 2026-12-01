import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { AgentDescriptor, ModelPrice, UsageBucket, UsageStats } from "../api/types";
import { errorDialog } from "../utils/dialog";

// 「用量」页：最近 7 / 30 / 90 天各 Agent、各模型、各任务用了多少 token；
// 花费只按你在下面给模型填的单价算（元 / 百万 token）。

const SPANS = [7, 30, 90] as const;

export function formatTokens(n: number): string {
  if (n >= 1e8) return `${(n / 1e8).toFixed(n >= 1e9 ? 1 : 2)} 亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(n >= 1e6 ? 0 : 1)} 万`;
  return String(n);
}

export function formatCost(cost: number | null): string {
  if (cost == null) return "—";
  if (cost === 0) return "¥0";
  return `¥${cost < 1 ? cost.toFixed(3) : cost.toFixed(2)}`;
}

function cacheRate(bucket: UsageBucket): string {
  const fed = bucket.inputTokens + bucket.cachedTokens;
  return fed ? `${Math.round((bucket.cachedTokens / fed) * 100)}%` : "—";
}

function DayChart({ days }: { days: UsageStats["byDay"] }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...days.map((day) => day.totalTokens));
  const active = hover == null ? null : days[hover];
  const labelEvery = days.length > 30 ? 14 : days.length > 7 ? 5 : 1;
  return (
    <div className="usage-chart">
      <div className="usage-chart-tooltip" aria-live="polite">
        {active ? (
          <>
            <strong>{active.date}</strong>
            <span>合计 {formatTokens(active.totalTokens)}</span>
            <span>输入 {formatTokens(active.inputTokens)}</span>
            <span>缓存命中 {formatTokens(active.cachedTokens)}</span>
            <span>输出 {formatTokens(active.outputTokens)}</span>
            <span>{active.runs} 次运行</span>
            {active.cost != null && <span>{formatCost(active.cost)}</span>}
          </>
        ) : (
          <span className="usage-muted">把鼠标移到柱子上（手机上点一下）看当天明细</span>
        )}
      </div>
      <div className="usage-bars" role="img" aria-label={`每天用量柱状图，最高一天 ${formatTokens(max)}`} onMouseLeave={() => setHover(null)}>
        {days.map((day, index) => (
          <button
            key={day.date}
            type="button"
            className={`usage-bar-slot ${hover === index ? "active" : ""}`}
            title={`${day.date}：${formatTokens(day.totalTokens)}`}
            onMouseEnter={() => setHover(index)}
            onFocus={() => setHover(index)}
            onClick={() => setHover(index)}
          >
            <span className="usage-bar" style={{ height: day.totalTokens ? `${Math.max(2, (day.totalTokens / max) * 100)}%` : 0 }} />
          </button>
        ))}
      </div>
      <div className="usage-axis">
        {days.map((day, index) => (
          <span key={day.date}>{index % labelEvery === 0 || index === days.length - 1 ? day.date.slice(5) : ""}</span>
        ))}
      </div>
    </div>
  );
}

function PriceEditor({ model, price, onSaved }: { model: string; price?: ModelPrice; onSaved: (prices: Record<string, ModelPrice>) => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState({ input: "", cached: "", output: "" });
  const [saving, setSaving] = useState(false);

  function open() {
    setValue({ input: String(price?.input ?? ""), cached: String(price?.cached ?? ""), output: String(price?.output ?? "") });
    setEditing(true);
  }

  async function save(remove = false) {
    setSaving(true);
    try {
      const next = remove
        ? null
        : { input: Number(value.input || 0), cached: Number(value.cached || 0), output: Number(value.output || 0) };
      onSaved(await api.setModelPrice(model, next));
      setEditing(false);
    } catch (err) {
      void errorDialog(err, "单价没保存");
    } finally {
      setSaving(false);
    }
  }

  if (!editing) {
    return (
      <button className="btn btn-ghost btn-sm usage-price-btn" type="button" onClick={open}>
        {price ? `${price.input} / ${price.cached} / ${price.output}` : "填单价"}
      </button>
    );
  }
  const field = (key: keyof typeof value, label: string) => (
    <label>
      <span>{label}</span>
      <input className="field" inputMode="decimal" value={value[key]} onChange={(event) => setValue({ ...value, [key]: event.target.value })} />
    </label>
  );
  return (
    <div className="usage-price-editor">
      {field("input", "输入")}
      {field("cached", "缓存命中")}
      {field("output", "输出")}
      <span className="usage-muted">元 / 百万 token</span>
      <div className="usage-price-actions">
        {price && (
          <button className="btn btn-ghost btn-sm" type="button" disabled={saving} onClick={() => void save(true)}>
            删除单价
          </button>
        )}
        <button className="btn btn-ghost btn-sm" type="button" disabled={saving} onClick={() => setEditing(false)}>
          取消
        </button>
        <button className="btn btn-primary btn-sm" type="button" disabled={saving} onClick={() => void save()}>
          保存
        </button>
      </div>
    </div>
  );
}

export function UsageView({ agents, onOpenTask }: { agents: AgentDescriptor[]; onOpenTask: (taskId: string) => void }) {
  const [days, setDays] = useState<(typeof SPANS)[number]>(30);
  const [stats, setStats] = useState<UsageStats | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setStats(await api.getUsageStats(days));
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [days]);

  useEffect(() => {
    void load();
  }, [load]);

  const agentName = useMemo(() => {
    const names = new Map(agents.map((agent) => [agent.id, agent.name]));
    return (id: string) => names.get(id) ?? id;
  }, [agents]);

  const totals = stats?.totals;
  return (
    <div className="resource-center usage-page">
      <header className="resource-hero">
        <div>
          <div className="dashboard-kicker">用量</div>
          <h1>Token 用量</h1>
          <p>任务（包括子任务、定时任务建的任务）每一轮用了多少 token。聊天不记用量，不在这里。</p>
        </div>
        <div className="usage-spans" role="tablist" aria-label="时间范围">
          {SPANS.map((span) => (
            <button key={span} type="button" role="tab" aria-selected={days === span} className={`btn btn-sm ${days === span ? "btn-primary" : "btn-ghost"}`} onClick={() => setDays(span)}>
              最近 {span} 天
            </button>
          ))}
        </div>
      </header>

      {error && <div className="usage-error">用量读不出来：{error}</div>}
      {!stats && !error && <div className="usage-muted">正在统计…</div>}

      {stats && totals && (
        <>
          <div className="usage-tiles">
            <div className="usage-tile">
              <span>合计</span>
              <strong>{formatTokens(totals.totalTokens)}</strong>
              <em>{totals.runs} 次运行</em>
            </div>
            <div className="usage-tile">
              <span>输入</span>
              <strong>{formatTokens(totals.inputTokens)}</strong>
            </div>
            <div className="usage-tile">
              <span>缓存命中</span>
              <strong>{formatTokens(totals.cachedTokens)}</strong>
              <em>命中率 {cacheRate(totals)}</em>
            </div>
            <div className="usage-tile">
              <span>输出</span>
              <strong>{formatTokens(totals.outputTokens)}</strong>
            </div>
            <div className="usage-tile">
              <span>按单价估算</span>
              <strong>{formatCost(totals.cost)}</strong>
              <em>{totals.unpricedTokens > 0 ? `${formatTokens(totals.unpricedTokens)} 没填单价，没算进去` : "全部模型都填了单价"}</em>
            </div>
          </div>
          {totals.runsWithoutUsage > 0 && (
            <p className="usage-muted">另有 {totals.runsWithoutUsage} 次运行没报用量（有的 Agent 不告诉 Xgent 用了多少 token）。</p>
          )}

          <section className="usage-section">
            <h3>每天</h3>
            <DayChart days={stats.byDay} />
          </section>

          <section className="usage-section">
            <h3>按 Agent</h3>
            <div className="usage-table-wrap">
              <table className="usage-table">
                <thead>
                  <tr>
                    <th>Agent</th>
                    <th>合计</th>
                    <th>输入</th>
                    <th>缓存命中</th>
                    <th>输出</th>
                    <th>运行</th>
                    <th>估算</th>
                  </tr>
                </thead>
                <tbody>
                  {stats.byAgent.map((row) => (
                    <tr key={row.agentId}>
                      <td>{agentName(row.agentId)}</td>
                      <td>{formatTokens(row.totalTokens)}</td>
                      <td>{formatTokens(row.inputTokens)}</td>
                      <td>{formatTokens(row.cachedTokens)}</td>
                      <td>{formatTokens(row.outputTokens)}</td>
                      <td>
                        {row.runs}
                        {row.runsWithoutUsage > 0 && <span className="usage-muted">（另 {row.runsWithoutUsage} 次没报）</span>}
                      </td>
                      <td>{formatCost(row.cost)}</td>
                    </tr>
                  ))}
                  {stats.byAgent.length === 0 && (
                    <tr>
                      <td colSpan={7} className="usage-muted">这段时间还没有运行记录</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>

          <section className="usage-section">
            <h3>按模型</h3>
            <p className="usage-muted">单价按「输入 / 缓存命中 / 输出」填，单位元 / 百万 token，按你实际付的价格填（官方价、中转站价都行）；只用套餐不按量付费的可以不填。</p>
            <div className="usage-table-wrap">
              <table className="usage-table">
                <thead>
                  <tr>
                    <th>模型</th>
                    <th>合计</th>
                    <th>输入</th>
                    <th>缓存命中</th>
                    <th>输出</th>
                    <th>估算</th>
                    <th>单价</th>
                  </tr>
                </thead>
                <tbody>
                  {stats.byModel.map((row) => (
                    <tr key={row.model}>
                      <td>{row.model}</td>
                      <td>{formatTokens(row.totalTokens)}</td>
                      <td>{formatTokens(row.inputTokens)}</td>
                      <td>{formatTokens(row.cachedTokens)}</td>
                      <td>{formatTokens(row.outputTokens)}</td>
                      <td>{formatCost(row.cost)}</td>
                      <td>
                        {row.model.startsWith("（") ? (
                          <span className="usage-muted">—</span>
                        ) : (
                          <PriceEditor model={row.model} price={stats.prices[row.model]} onSaved={() => void load()} />
                        )}
                      </td>
                    </tr>
                  ))}
                  {stats.byModel.length === 0 && (
                    <tr>
                      <td colSpan={7} className="usage-muted">这段时间还没有用量</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>

          <section className="usage-section">
            <h3>用得最多的任务</h3>
            <div className="usage-table-wrap">
              <table className="usage-table">
                <thead>
                  <tr>
                    <th>任务</th>
                    <th>合计</th>
                    <th>运行</th>
                    <th>估算</th>
                  </tr>
                </thead>
                <tbody>
                  {stats.topTasks.map((row) => (
                    <tr key={row.taskId}>
                      <td>
                        {row.deleted ? (
                          <span>
                            {row.title} <span className="usage-muted">（已删除）</span>
                          </span>
                        ) : (
                          <button className="usage-link" type="button" onClick={() => onOpenTask(row.taskId)}>
                            {row.title}
                          </button>
                        )}
                      </td>
                      <td>{formatTokens(row.totalTokens)}</td>
                      <td>{row.runs}</td>
                      <td>{formatCost(row.cost)}</td>
                    </tr>
                  ))}
                  {stats.topTasks.length === 0 && (
                    <tr>
                      <td colSpan={4} className="usage-muted">这段时间还没有用量</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
