import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { AgentDescriptor } from "../api/types";
import { agentDisplayName } from "../utils/agentAccount";
import { isQuotaAccountEligible } from "../utils/quotaAccounts";
import { orderAgents } from "../utils/agentOrder";
import { useAgentOrder } from "../hooks/useAgentOrder";
import { parseQuotaBalance } from "../utils/quotaBalance";
import { takeTurns } from "../utils/takeTurns";

// 工作台上「账号额度」这一行：每个能查用量的 Agent 账号一张卡片，每项额度画一个圆环，显示还剩多少。
// 数据就是左边栏「剩余用量」那段文字（服务端拼好的「xxx：剩余 N%，… 重置」），这里只解析出百分比来画。

interface Gauge {
  label: string;
  remaining: number;
  reset: string | null;
}

interface Parsed {
  gauges: Gauge[];
  balance: string | null;
  notes: string[];
}

const CACHE_MS = 2 * 60 * 1000;
const cache = new Map<string, { text: string | null; at: number; authenticated?: boolean | null }>();

/** 打开页面时 Agent 列表会先后到两次（第二次才有核对过的登录），还没问完的账号不再问一遍 */
const asking = new Map<string, ReturnType<typeof api.getAgentUsage>>();
/** 同时最多查两个：浏览器对一个网站只开 6 条连接，查用量有的要好几秒，全部一起发会把连接占满，点开任务也得等它们 */
const inTurn = takeTurns(2);
function askUsage(id: string, force: boolean) {
  const key = `${id}:${force}`;
  const answer = asking.get(key) ?? inTurn(() => api.getAgentUsage(id, force)).finally(() => asking.delete(key));
  asking.set(key, answer);
  return answer;
}

export function parseUsageGauges(text: string | null): Parsed {
  const gauges: Gauge[] = [];
  let balance: string | null = null;
  const notes: string[] = [];
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(快照时间|额度状态|额度说明|账号|关联入口)：|：待更新/.test(line)) notes.push(line);
    // 「5 小时额度：剩余 55%，2026/11/4 15:36 重置」「Gemini 模型：本周额度剩余 99%，… 重置」
    const m = line.match(/^(.+?)：(.*?)剩余\s*(\d+(?:\.\d+)?)%(?:，(.+?)\s*重置)?/);
    if (m) {
      const label = `${m[1]!.replace(/模型$/, "").replace(/额度/g, "")} ${m[2]!.replace(/额度/g, "")}`.replace(/\s+/g, " ").trim();
      // 圆环下面地方小：去掉时区和年份，「2026/11/4 21:38」「11月4日 21:38」都写成「11/4 21:38」。
      const reset = m[4]?.replace(/（[^）]*）/g, "").replace(/^\d{4}\//, "").replace(/(\d+)月(\d+)日/, "$1/$2").trim() || null;
      gauges.push({ label, remaining: Math.max(0, Math.min(100, Number(m[3]))), reset });
      continue;
    }
    const money = line.match(/^(?:余额|点数余额|剩余点数)：(.+)$/);
    if (money) balance = money[1]!.trim();
  }
  return { gauges, balance, notes };
}

function Ring({ gauge }: { gauge: Gauge }) {
  const radius = 26;
  const circumference = 2 * Math.PI * radius;
  // 先画成空环，下一帧再设成目标值，让 CSS 过渡把圆环「转」到剩余的位置。
  const [shown, setShown] = useState(0);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setShown(gauge.remaining));
    return () => cancelAnimationFrame(frame);
  }, [gauge.remaining]);
  const level = gauge.remaining >= 50 ? "ok" : gauge.remaining >= 20 ? "warn" : "low";
  return (
    <div className={`quota-ring ${level}`} title={gauge.reset ? `${gauge.label}：剩余 ${gauge.remaining}%，${gauge.reset} 重置` : `${gauge.label}：剩余 ${gauge.remaining}%`}>
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <circle className="quota-ring-track" cx="32" cy="32" r={radius} />
        <circle
          className="quota-ring-value"
          cx="32"
          cy="32"
          r={radius}
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - shown / 100)}
        />
      </svg>
      <strong>{Math.round(gauge.remaining)}%</strong>
      <span>{gauge.label}</span>
      {gauge.reset && <small>{gauge.reset} 重置</small>}
    </div>
  );
}

function BalanceRings({ balance }: { balance: string }) {
  const values = parseQuotaBalance(balance);
  if (!values.length) return <div className="quota-balance"><span>余额</span><strong>{balance}</strong></div>;
  return <div className="quota-rings">
    {values.map((item, index) => <div
      key={`${item.label}-${index}`}
      className={`quota-ring quota-money-ring${item.unlimited ? " unlimited" : ""}`}
      title={`余额：${item.original}`}
      role="img"
      aria-label={item.unlimited ? "无限额度" : `剩余 ${item.value} ${item.label}`}
    >
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <circle className="quota-ring-track" cx="32" cy="32" r="26" />
        {item.positive && <circle className="quota-money-outline" cx="32" cy="32" r="26" />}
      </svg>
      <strong style={!item.unlimited && item.value.length > 6 ? { fontSize: 10 } : undefined}>{item.value}</strong>
      <span>{item.label}</span>
    </div>)}
  </div>;
}

export function QuotaOverview({ agents, colors }: { agents: AgentDescriptor[]; colors: Record<string, string> }) {
  const [agentOrder] = useAgentOrder();
  const targets = orderAgents(agents, agentOrder).filter(isQuotaAccountEligible);
  // Reordering cards must not start another round of quota queries.
  const ids = targets.map((agent) => agent.id).sort().join(",");
  const [texts, setTexts] = useState<Record<string, string | null | undefined>>({});
  const [loading, setLoading] = useState(false);
  const [authStates, setAuthStates] = useState<Record<string, boolean | null | undefined>>({});
  const pending = useRef(new Map<string, Promise<void>>());
  const lastLiveCheck = useRef(0);
  const codexIds = targets.filter((agent) => agent.kind === "codex").map((agent) => agent.id).sort().join(",");

  async function load(force = false, onlyCodex = false) {
    const selected = onlyCodex ? codexIds : ids;
    if (!selected) return;
    const key = `${selected}:${force}`;
    const existing = pending.current.get(key);
    if (existing) return existing;
    if (force && onlyCodex) lastLiveCheck.current = Date.now();
    setLoading(true);
    const work = Promise.all(selected.split(",").map(async (id) => {
      const hit = cache.get(id);
      if (!force && hit && hit.authenticated !== false && Date.now() - hit.at < CACHE_MS) {
        setTexts((current) => ({ ...current, [id]: hit.text }));
        setAuthStates((current) => ({ ...current, [id]: hit.authenticated }));
        return;
      }
      try {
        const { text, authenticated } = await askUsage(id, force);
        cache.set(id, { text, at: Date.now(), authenticated });
        setAuthStates((current) => ({ ...current, [id]: authenticated }));
        setTexts((current) => ({ ...current, [id]: text }));
      } catch {
        setTexts((current) => ({ ...current, [id]: current[id] ?? null }));
      }
    })).then(() => {}).finally(() => {
      pending.current.delete(key);
      setLoading(pending.current.size > 0);
    });
    pending.current.set(key, work);
    return work;
  }
  useEffect(() => {
    let active = true;
    void load().then(() => { if (active && !document.hidden) void load(true, true); });
    const check = () => {
      if (!document.hidden && Date.now() - lastLiveCheck.current >= CACHE_MS) {
        lastLiveCheck.current = Date.now();
        void load(true);
      }
    };
    const timer = window.setInterval(check, CACHE_MS);
    document.addEventListener("visibilitychange", check);
    return () => { active = false; clearInterval(timer); document.removeEventListener("visibilitychange", check); };
  }, [ids, codexIds]);

  const cards = targets
    .map((agent) => ({ agent, text: texts[agent.id], parsed: parseUsageGauges(texts[agent.id] ?? null) }))
    .filter(({ agent, text }) => authStates[agent.id] !== false && (!text || !/未登录|尚未登录|登录已失效|login_required|authentication required/i.test(text)));
  if (!targets.length || !cards.length) return null;

  return (
    <section>
      <div className="section-title">
        账号额度
        <button className="btn btn-ghost btn-sm quota-refresh" type="button" disabled={loading} onClick={() => void load(true)}>
          {loading ? "读取中..." : "刷新"}
        </button>
      </div>
      <div className="quota-grid">
        {cards.map(({ agent, text, parsed }) => (
          <div className="quota-card" key={agent.id}>
            <div className="quota-card-head">
              <span className="task-agent-dot" style={{ background: colors[agent.kind] ?? "#6b7280" }} />
              <strong title={agentDisplayName(agent)}>{agentDisplayName(agent)}</strong>
            </div>
            {text === undefined ? (
              <div className="quota-card-empty">读取中...</div>
            ) : parsed.gauges.length ? (
              <div className="quota-rings">
                {parsed.gauges.map((gauge) => <Ring key={gauge.label} gauge={gauge} />)}
              </div>
            ) : parsed.balance ? (
              <BalanceRings balance={parsed.balance} />
            ) : !parsed.notes.length ? (
              text ? <details className="quota-usage-details">
                <summary>查看用量详情</summary>
                <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 180, overflowY: "auto", fontSize: 12 }}>{text}</pre>
              </details> : <div className="quota-card-empty">暂时无法读取额度，请稍后刷新</div>
            ) : null}
            {parsed.notes.length > 0 && <div className="muted" style={{ fontSize: 11, marginTop: 8 }}>
              {parsed.notes.map((note) => <div key={note}>{note}</div>)}
            </div>}
          </div>
        ))}
      </div>
    </section>
  );
}
