// 一个任务只有一份「能用的 Agent / 模型」名单（failoverPolicy.targets）：
// 拆分任务时它就是能分给的 Agent，失败时也只在它里面换人。新建任务和任务头上的下拉都改的是这一份。
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api/client";
import type { AgentDescriptor, ModelOption, TaskFailoverPolicy, TaskFailoverTarget } from "../api/types";

/** 每个 Agent 选了哪些模型；空数组 = 用这个 Agent 的默认模型。 */
export interface AgentPool {
  agentIds: string[];
  models: Record<string, string[]>;
}

export const EMPTY_POOL: AgentPool = { agentIds: [], models: {} };

export function poolFromTargets(targets: TaskFailoverTarget[]): AgentPool {
  const agentIds: string[] = [];
  const models: Record<string, string[]> = {};
  for (const target of targets) {
    if (!agentIds.includes(target.agentId)) agentIds.push(target.agentId);
    if (target.model) models[target.agentId] = [...(models[target.agentId] ?? []), target.model];
  }
  return { agentIds, models };
}

export function targetsFromPool(pool: AgentPool): TaskFailoverTarget[] {
  return pool.agentIds.flatMap((agentId): TaskFailoverTarget[] => {
    const chosen = pool.models[agentId] ?? [];
    return chosen.length ? chosen.map((model) => ({ agentId, model })) : [{ agentId, model: null }];
  });
}

export function agentLabel(agent: AgentDescriptor): string {
  return `${agent.role?.icon ? `${agent.role.icon} ` : ""}${agent.name}${agent.disconnected ? "（已断开）" : ""}`;
}

// ---- 下拉外壳：点按钮在下面展开，点外面或按 Esc 收起，不弹新窗口 ----

export function Dropdown({
  label,
  title,
  className = "",
  align = "left",
  children,
  onOpenChange,
  disabled = false,
  open: controlledOpen,
}: {
  label: ReactNode;
  title?: string;
  className?: string;
  align?: "left" | "right";
  children: ReactNode | ((close: () => void) => ReactNode);
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  /** 传了就由外面控制开关（比如保存成功后外面把它关掉） */
  open?: boolean;
}) {
  const [innerOpen, setInnerOpen] = useState(false);
  const open = controlledOpen ?? innerOpen;
  const rootRef = useRef<HTMLSpanElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState(0);
  // 展开后量一下：超出弹窗或窗口右边就往左挪，左边也不超出（手机上一样）
  useLayoutEffect(() => {
    if (!open) {
      setShift(0);
      return;
    }
    const panel = panelRef.current;
    if (!panel) return;
    const box = (panel.closest(".modal-card") ?? document.documentElement).getBoundingClientRect();
    const rect = panel.getBoundingClientRect();
    let next = 0;
    if (rect.right > box.right - 8) next = box.right - 8 - rect.right;
    if (rect.left + next < box.left + 8) next = box.left + 8 - rect.left;
    setShift(Math.round(next));
  }, [open]);
  const setOpenState = (next: boolean) => {
    setInnerOpen(next);
    onOpenChange?.(next);
  };
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpenState(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenState(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const close = () => setOpenState(false);
  return (
    <span className={`meta-dropdown ${open ? "open" : ""}`} ref={rootRef}>
      <button
        type="button"
        className={`meta-dropdown-trigger ${className}`}
        aria-haspopup="true"
        aria-expanded={open}
        title={title}
        disabled={disabled}
        onClick={() => setOpenState(!open)}
      >
        {label}
        <span className="meta-dropdown-caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div ref={panelRef} className={`meta-dropdown-panel align-${align}`} style={shift ? { transform: `translateX(${shift}px)` } : undefined}>
          {typeof children === "function" ? children(close) : children}
        </div>
      )}
    </span>
  );
}

// ---- 某个 Agent 的模型列表（多选）----

const modelCache = new Map<string, ModelOption[]>();

function useAgentModels(agent: AgentDescriptor | undefined, active: boolean) {
  const [options, setOptions] = useState<ModelOption[]>(() => (agent ? modelCache.get(agent.id) ?? [] : []));
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!active || !agent?.supportsModelSelection) return;
    const cached = modelCache.get(agent.id);
    if (cached) {
      setOptions(cached);
      return;
    }
    let alive = true;
    setLoading(true);
    setFailed(false);
    api
      .listModels(agent.id)
      .then((list) => {
        modelCache.set(agent.id, list);
        if (alive) setOptions(list);
      })
      .catch(() => alive && setFailed(true))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [agent?.id, agent?.supportsModelSelection, active]);
  return { options, loading, failed };
}

/** 一个 Agent 的模型勾选列表：不勾 = 用默认模型；可以全选。 */
export function ModelChecklist({
  agent,
  value,
  onChange,
  disabled = false,
  defaultChecked,
  onDefaultChange,
  current,
  onUseNow,
}: {
  agent: AgentDescriptor;
  value: string[];
  onChange: (models: string[]) => void;
  disabled?: boolean;
  /** 不传就是「没勾任何模型 = 用默认模型」 */
  defaultChecked?: boolean;
  onDefaultChange?: (checked: boolean) => void;
  /** 总管家正在用的模型（null = 默认）；传了 onUseNow 每行就多一个「现在用」 */
  current?: string | null;
  onUseNow?: (model: string | null) => void;
}) {
  const { options, loading, failed } = useAgentModels(agent, true);
  const [custom, setCustom] = useState("");
  const extra = [...new Set([...value, ...(current ? [current] : [])])].filter((model) => !options.some((option) => option.id === model));
  const all = [...options.map((option) => option.id), ...extra];
  const toggle = (model: string, checked: boolean) => onChange(checked ? [...new Set([...value, model])] : value.filter((item) => item !== model));
  const addCustom = () => {
    const name = custom.trim();
    if (name) toggle(name, true);
    setCustom("");
  };
  const useNow = (model: string | null) => {
    if (!onUseNow) return null;
    if ((current ?? null) === model) return <span className="pool-model-current">正在用</span>;
    return (
      <button className="btn btn-ghost btn-sm pool-model-use" type="button" disabled={disabled} onClick={() => onUseNow(model)}>
        现在用
      </button>
    );
  };
  if (!agent.supportsModelSelection) return <p className="pool-models-note">{agent.name} 不能选模型，用它自己的默认设置。</p>;
  return (
    <div className="pool-models">
      <div className="pool-models-head">
        <span className="pool-model-row">
          <label className="pool-check">
            <input
              type="checkbox"
              checked={defaultChecked ?? value.length === 0}
              disabled={disabled}
              onChange={(event) => (onDefaultChange ? onDefaultChange(event.target.checked) : event.target.checked && onChange([]))}
            />
            <span>默认模型{agent.defaultModel ? `（${agent.defaultModel}）` : ""}</span>
          </label>
          {useNow(null)}
        </span>
        {all.length > 1 && (
          <button className="btn btn-ghost btn-sm" type="button" disabled={disabled} onClick={() => onChange(value.length === all.length ? [] : all)}>
            {value.length === all.length ? "全不选" : "全选"}
          </button>
        )}
      </div>
      {loading && <p className="pool-models-note">正在读取模型列表…</p>}
      {failed && <p className="pool-models-note">模型列表暂时读不到，可以在下面手动填模型名。</p>}
      {all.map((model) => (
        <span key={model} className="pool-model-row">
          <label className="pool-check">
            <input type="checkbox" checked={value.includes(model)} disabled={disabled} onChange={(event) => toggle(model, event.target.checked)} />
            <span>{options.find((option) => option.id === model)?.label ?? model}</span>
          </label>
          {useNow(model)}
        </span>
      ))}
      <div className="pool-models-custom">
        <input
          className="field"
          value={custom}
          disabled={disabled}
          placeholder="手动加一个模型名"
          onChange={(event) => setCustom(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            addCustom();
          }}
        />
        <button className="btn btn-sm" type="button" disabled={disabled || !custom.trim()} onClick={addCustom}>
          加
        </button>
      </div>
    </div>
  );
}

function modelSummary(models: string[]): string {
  if (models.length === 0) return "默认";
  if (models.length === 1) return models[0]!;
  return `${models.length} 个模型`;
}

// ---- 新建任务里的 Agent 勾选格子：每个勾上的 Agent 旁边可以多选模型 ----

export function AgentPoolGrid({ agents, value, onChange, disabled = false }: { agents: AgentDescriptor[]; value: AgentPool; onChange: (pool: AgentPool) => void; disabled?: boolean }) {
  const toggleAgent = (id: string, checked: boolean) =>
    onChange({ ...value, agentIds: checked ? [...new Set([...value.agentIds, id])] : value.agentIds.filter((item) => item !== id) });
  return (
    <>
      <div className="field-label-row">
        <span className="pool-count">已勾 {value.agentIds.length}/{agents.length}</span>
        <button
          className="btn btn-ghost btn-sm"
          type="button"
          disabled={disabled}
          onClick={() => onChange({ ...value, agentIds: value.agentIds.length === agents.length ? [] : agents.map((agent) => agent.id) })}
        >
          {value.agentIds.length === agents.length ? "全不选" : "全选"}
        </button>
      </div>
      <div className="split-pool-grid">
        {agents.map((agent) => {
          const checked = value.agentIds.includes(agent.id);
          const models = value.models[agent.id] ?? [];
          return (
            <div key={agent.id} className={`split-pool-item ${checked ? "selected" : ""}`}>
              <label className="pool-check">
                <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => toggleAgent(agent.id, event.target.checked)} />
                <span>{agentLabel(agent)}</span>
              </label>
              {checked && agent.supportsModelSelection && (
                <Dropdown label={modelSummary(models)} className="pool-model-dropdown" title="这个 Agent 能用哪些模型（可多选）" disabled={disabled}>
                  <ModelChecklist agent={agent} value={models} disabled={disabled} onChange={(next) => onChange({ ...value, models: { ...value.models, [agent.id]: next } })} />
                </Dropdown>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

// ---- 失败时怎么办（子 Agent 名单用；新建任务和任务头共用）----

export function MaxSwitchesField({ policy, onChange, disabled = false, label = "每步最多换" }: { policy: TaskFailoverPolicy; onChange: (policy: TaskFailoverPolicy) => void; disabled?: boolean; label?: string }) {
  return (
    <label>
      <span>{label}</span>
      <select className="field" value={policy.maxSwitches} disabled={disabled} onChange={(event) => onChange({ ...policy, maxSwitches: Number(event.target.value) })}>
        {[1, 2, 3].map((count) => (
          <option key={count} value={count}>
            {count} 次
          </option>
        ))}
      </select>
    </label>
  );
}

/** 换人时按额度排：快到期、快重置的先换，快用完的放最后。 */
export function OrderByQuotaField({ policy, onChange, disabled = false }: { policy: TaskFailoverPolicy; onChange: (policy: TaskFailoverPolicy) => void; disabled?: boolean }) {
  return (
    <label className="order-by-quota-check">
      <input type="checkbox" checked={policy.orderByQuota === true} disabled={disabled} onChange={(event) => onChange({ ...policy, orderByQuota: event.target.checked || undefined })} />
      <span>按额度排序：快到期、快重置的账号先换，快用完的放最后</span>
    </label>
  );
}

export function FailoverModeFields({ policy, onChange, disabled = false }: { policy: TaskFailoverPolicy; onChange: (policy: TaskFailoverPolicy) => void; disabled?: boolean }) {
  return (
    <div className="failover-mode-fields">
      <label>
        <span>额度用完、限流、要登录，或重试后还不行时</span>
        <select className="field" value={policy.mode} disabled={disabled} onChange={(event) => onChange({ ...policy, mode: event.target.value as "manual" | "auto" })}>
          <option value="auto">自动换名单里的下一个</option>
          <option value="manual">先问我</option>
        </select>
      </label>
      {policy.mode === "auto" && <MaxSwitchesField policy={policy} onChange={onChange} disabled={disabled} />}
      <OrderByQuotaField policy={policy} onChange={onChange} disabled={disabled} />
      <p className="config-field-help">只在名单里换，不会用名单之外的 Agent，也不会提高命令权限。不勾「按额度排序」就严格按名单顺序。代码写错这类失败不会换人。</p>
    </div>
  );
}

// ---- 改了马上保存：任务头上几个下拉共用 ----

function usePolicyDraft(policy: TaskFailoverPolicy, onSave: (policy: TaskFailoverPolicy) => Promise<void>, check?: (policy: TaskFailoverPolicy) => string | null) {
  const [draft, setDraft] = useState(policy);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const saved = JSON.stringify(policy);
  useEffect(() => setDraft(JSON.parse(saved)), [saved]);
  async function apply(next: TaskFailoverPolicy) {
    setDraft(next);
    setMessage("");
    const problem = check?.(next);
    if (problem) {
      setMessage(problem);
      return;
    }
    setSaving(true);
    try {
      await onSave(next);
      setMessage("已保存，之后失败时按这个来");
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setSaving(false);
    }
  }
  const status = <p className="pool-save-state" role="status">{saving ? "保存中…" : message}</p>;
  return { draft, apply, saving, status };
}

function countLabel(agents: AgentDescriptor[]): string {
  if (agents.length === 0) return "未设";
  return agents.length <= 2 ? agents.map((agent) => agent.name).join("、") : `${agents[0]!.name} 等 ${agents.length} 个`;
}

function chosenAgents(pool: AgentPool, agents: AgentDescriptor[]): AgentDescriptor[] {
  const known = new Map(agents.map((agent) => [agent.id, agent]));
  return pool.agentIds.map((id) => known.get(id)).filter((agent): agent is AgentDescriptor => Boolean(agent));
}

/** 勾 Agent 的列表（带全选）；current 标出正在用的那个 */
function AgentChecklist({ agents, pool, onChange, disabled, title, current }: { agents: AgentDescriptor[]; pool: AgentPool; onChange: (pool: AgentPool) => void; disabled: boolean; title: string; current?: string }) {
  return (
    <>
      <div className="pool-panel-head">
        <strong>{title}</strong>
        <button
          className="btn btn-ghost btn-sm"
          type="button"
          disabled={disabled}
          onClick={() => onChange({ ...pool, agentIds: pool.agentIds.length === agents.length ? [] : agents.map((agent) => agent.id) })}
        >
          {pool.agentIds.length === agents.length ? "全不选" : "全选"}
        </button>
      </div>
      <div className="pool-panel-list">
        {agents.map((agent) => (
          <label key={agent.id} className="pool-check">
            <input
              type="checkbox"
              checked={pool.agentIds.includes(agent.id)}
              disabled={disabled}
              onChange={(event) => onChange({ ...pool, agentIds: event.target.checked ? [...pool.agentIds, agent.id] : pool.agentIds.filter((id) => id !== agent.id) })}
            />
            <span>
              {agentLabel(agent)}
              {agent.id === current ? "（正在用）" : ""}
            </span>
          </label>
        ))}
      </div>
    </>
  );
}

/** 每个勾上的 Agent 一组模型多选 */
function ModelGroups({ chosen, pool, onChange, disabled, empty }: { chosen: AgentDescriptor[]; pool: AgentPool; onChange: (pool: AgentPool) => void; disabled: boolean; empty: string }) {
  if (chosen.length === 0) return <p className="pool-models-note">{empty}</p>;
  return (
    <>
      {chosen.map((agent) => (
        <div key={agent.id} className="pool-panel-group">
          <strong>{agentLabel(agent)}</strong>
          <ModelChecklist agent={agent} value={pool.models[agent.id] ?? []} disabled={disabled} onChange={(models) => onChange({ ...pool, models: { ...pool.models, [agent.id]: models } })} />
        </div>
      ))}
    </>
  );
}

// ---- 任务头：拆分任务的「子 Agent ▾」「子模型 ▾」----

export function TaskPoolChips({ policy, agents, onSave }: { policy: TaskFailoverPolicy; agents: AgentDescriptor[]; onSave: (policy: TaskFailoverPolicy) => Promise<void> }) {
  const { draft, apply, saving, status } = usePolicyDraft(policy, onSave, (next) => (next.mode === "auto" && next.targets.length === 0 ? "自动换人至少要勾一个 Agent" : null));
  const pool = poolFromTargets(draft.targets);
  const chosen = chosenAgents(pool, agents);
  const setPool = (next: AgentPool) => void apply({ ...draft, targets: targetsFromPool(next) });
  const modelCount = draft.targets.filter((target) => target.model).length;
  return (
    <>
      <Dropdown className="agent-meta-chip" label={<>子 Agent：{countLabel(chosen)}{draft.mode === "auto" ? " · 失败自动换" : ""}</>} title="子 Agent 名单和失败时怎么办">
        <div className="pool-panel">
          <AgentChecklist agents={agents} pool={pool} onChange={setPool} disabled={saving} title="能分给、失败时能换的 Agent" />
          <FailoverModeFields policy={draft} disabled={saving} onChange={(next) => void apply(next)} />
          {status}
        </div>
      </Dropdown>
      {chosen.length > 0 && (
        <Dropdown className="agent-meta-chip" label={<>子模型：{modelCount === 0 ? "默认" : `${modelCount} 个`}</>} title="子 Agent 各自能用哪些模型">
          <div className="pool-panel">
            <ModelGroups chosen={chosen} pool={pool} onChange={setPool} disabled={saving} empty="" />
            {status}
          </div>
        </Dropdown>
      )}
    </>
  );
}

// ---- 任务头：总管家自己的名单（「管家 ▾」里勾 Agent，「模型 ▾」里多选模型）----

export function coordinatorSummary(policy: TaskFailoverPolicy | undefined): { agents: number; models: number } {
  const targets = policy?.coordinatorTargets ?? [];
  return { agents: new Set(targets.map((target) => target.agentId)).size, models: targets.length };
}

export function CoordinatorAgentPanel({ policy, agents, currentAgentId, onSave }: { policy: TaskFailoverPolicy; agents: AgentDescriptor[]; currentAgentId: string; onSave: (policy: TaskFailoverPolicy) => Promise<void> }) {
  const { draft, apply, saving, status } = usePolicyDraft(policy, onSave);
  const pool = poolFromTargets(draft.coordinatorTargets ?? []);
  return (
    <div className="pool-panel">
      <AgentChecklist
        agents={agents}
        pool={pool}
        current={currentAgentId}
        disabled={saving}
        title="总管家失败时能换的 Agent"
        onChange={(next) => void apply({ ...draft, coordinatorTargets: targetsFromPool(next) })}
      />
      <div className="failover-mode-fields">
        <MaxSwitchesField policy={draft} disabled={saving} label="连续最多换" onChange={(next) => void apply(next)} />
        <p className="config-field-help">额度用完、限流、要重新登录，或者对方忙、断网重试后还不行时，按顺序换成勾上的 Agent 接着做（会带上之前的对话）；不勾就不自动换。模型在旁边的模型下拉里选（可多选）。和子 Agent 的名单互不影响。</p>
      </div>
      {status}
    </div>
  );
}

export function CoordinatorModelPanel({
  policy,
  agents,
  currentAgent,
  currentModel,
  onUseNow,
  onSave,
}: {
  policy: TaskFailoverPolicy;
  agents: AgentDescriptor[];
  /** 总管家现在用的 Agent：它的模型总是列在最上面，和子模型一样可以多选 */
  currentAgent: AgentDescriptor | null;
  currentModel: string | null;
  onUseNow: (model: string | null) => Promise<void>;
  onSave: (policy: TaskFailoverPolicy) => Promise<void>;
}) {
  const { draft, apply, saving, status } = usePolicyDraft(policy, onSave);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState("");
  const pool = poolFromTargets(draft.coordinatorTargets ?? []);
  const setPool = (next: AgentPool) => void apply({ ...draft, coordinatorTargets: targetsFromPool(next) });
  const others = chosenAgents(pool, agents).filter((agent) => agent.id !== currentAgent?.id);
  const busy = saving || switching;
  async function useNow(model: string | null) {
    setSwitching(true);
    setSwitchError("");
    try {
      await onUseNow(model);
    } catch (error) {
      setSwitchError((error as Error).message);
    } finally {
      setSwitching(false);
    }
  }
  // 总管家自己：勾上的模型 = 失败时能换的；一个都不勾也不勾默认 = 它不在名单里
  const listed = currentAgent ? pool.agentIds.includes(currentAgent.id) : false;
  const setCurrent = (on: boolean, models: string[]) => {
    if (!currentAgent) return;
    const id = currentAgent.id;
    const agentIds = on ? (listed ? pool.agentIds : [...pool.agentIds, id]) : pool.agentIds.filter((item) => item !== id);
    setPool({ agentIds, models: { ...pool.models, [id]: on ? models : [] } });
  };
  return (
    <div className="pool-panel">
      <strong>管家模型（勾上的 = 失败时能换的，可多选）</strong>
      {currentAgent && (
        <div className="pool-panel-group">
          <strong>{agentLabel(currentAgent)}（正在用）</strong>
          <ModelChecklist
            agent={currentAgent}
            value={listed ? pool.models[currentAgent.id] ?? [] : []}
            defaultChecked={listed && (pool.models[currentAgent.id] ?? []).length === 0}
            onDefaultChange={(checked) => setCurrent(checked, [])}
            onChange={(models) => setCurrent(models.length > 0, models)}
            current={currentModel}
            onUseNow={(model) => void useNow(model)}
            disabled={busy}
          />
        </div>
      )}
      {others.map((agent) => (
        <div key={agent.id} className="pool-panel-group">
          <strong>{agentLabel(agent)}</strong>
          <ModelChecklist agent={agent} value={pool.models[agent.id] ?? []} disabled={busy} onChange={(models) => setPool({ ...pool, models: { ...pool.models, [agent.id]: models } })} />
        </div>
      ))}
      {others.length === 0 && <p className="pool-models-note">要换成别的 Agent：先在左边的 Agent 下拉里勾，它的模型就会列在这里。</p>}
      <p className="pool-models-note">「现在用」只换下一轮用的模型，不影响正在跑的这次。</p>
      {switchError ? <p className="pool-save-state" role="status">{switchError}</p> : status}
    </div>
  );
}
