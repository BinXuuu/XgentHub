import { AgentPoolGrid, EMPTY_POOL, FailoverModeFields, MaxSwitchesField, OrderByQuotaField, targetsFromPool, type AgentPool } from "./AgentPool";
import { useEffect, useState } from "react";
import { ModelPicker } from "./ModelPicker";
import { defaultModelLabel, useDefaultModel } from "../hooks/useDefaultModel";
import type {
  TaskFailoverPolicy,
  AgentDescriptor,
  GatewayOverview,
  KnowledgeGroup,
  McpServerDefinition,
  ModelOption,
  PermissionMode,
  ResourceLibraryItem,
  AutoPickResult,
  Workspace,
} from "../api/types";
import { api } from "../api/client";
import PastConversationPicker from "./PastConversationPicker";
import { confirmDialog } from "../utils/dialog";
import { useModalKeyboard } from "../hooks/useModalKeyboard";
import { useAgentOrder } from "../hooks/useAgentOrder";
import { orderAgents } from "../utils/agentOrder";
import { agentDisplayName, isConnected, loginIssue } from "../utils/agentAccount";

interface Props {
  agents: AgentDescriptor[];
  workspaces: Workspace[];
  onClose: () => void;
  onCreated: (taskId: string) => void;
  onOpenWorkspace: (workspaceId: string) => void;
  /** 从任务列表某个工作区组的「+」打开时默认选它；不传就用上次用的。 */
  initialWorkspaceId?: string;
}

const PERMISSION_OPTIONS: { key: PermissionMode; icon: string; title: string; desc: string }[] = [
  { key: "supervised", icon: "🖐", title: "请求批准", desc: "有风险的操作（装依赖、跑命令、git push 等）都会先进审批队列询问你" },
  { key: "auto", icon: "🤝", title: "帮我批准", desc: "只对检测到的高风险操作（比如 git push、rm -rf）询问，其余自动放行" },
  { key: "full", icon: "⚠️", title: "完全访问权限", desc: "不设限，Agent 可以不经确认执行任何命令 / 改任何文件，风险自负" },
];

interface OptionCacheEntry {
  value: ModelOption[];
  expiresAt: number;
}

const OPTION_CACHE_TTL_MS = 5 * 60 * 1000;
const EMPTY_OPTION_CACHE_TTL_MS = 15 * 1000;
const modelOptionsCache = new Map<string, OptionCacheEntry>();
const subAgentOptionsCache = new Map<string, OptionCacheEntry>();

function readCachedOptions(cache: Map<string, OptionCacheEntry>, key: string): ModelOption[] | null {
  const cached = cache.get(key);
  if (!cached || cached.expiresAt <= Date.now()) return null;
  return cached.value;
}

function writeCachedOptions(cache: Map<string, OptionCacheEntry>, key: string, value: ModelOption[]) {
  cache.set(key, { value, expiresAt: Date.now() + (value.length > 0 ? OPTION_CACHE_TTL_MS : EMPTY_OPTION_CACHE_TTL_MS) });
}

/** 上次选的是不是「自动挑选」：选过就一直默认它，直到手动点了某个 Agent。 */
const AUTO_PICK_KEY = "xgent.newTask.autoPick";
function readAutoPickChoice(): boolean {
  try { return window.localStorage.getItem(AUTO_PICK_KEY) === "1"; } catch { return false; }
}
function saveAutoPickChoice(on: boolean) {
  try { window.localStorage.setItem(AUTO_PICK_KEY, on ? "1" : "0"); } catch { /* 存不了就只管这一次 */ }
}

/** 上次建任务用的 Agent、工作区和权限，下次打开直接选好；只记在这台设备的浏览器里。 */
const LAST_CHOICE_KEY = "xgent.newTask.lastChoice";
interface LastChoice { agentId?: string; workspaceId?: string; permissionMode?: PermissionMode }
function readLastChoice(): LastChoice {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(LAST_CHOICE_KEY) ?? "{}");
    return value && typeof value === "object" ? value as LastChoice : {};
  } catch { return {}; }
}
function saveLastChoice(choice: LastChoice) {
  try { window.localStorage.setItem(LAST_CHOICE_KEY, JSON.stringify(choice)); } catch { /* 存不了就只管这一次 */ }
}

function resourceSummary(label: string, ids: string[], names: Map<string, string>): string {
  const known = ids.map((id) => names.get(id)).filter((name): name is string => Boolean(name));
  if (known.length === 0) return `${label} 无`;
  if (known.length > 3) return `${label} ${known.slice(0, 3).join("、")} 等 ${known.length} 个`;
  return `${label} ${known.join("、")}`;
}

export function NewTaskModal({ agents, workspaces, onClose, onCreated, onOpenWorkspace, initialWorkspaceId }: Props) {
  const [agentOrder] = useAgentOrder();
  const [lastChoice] = useState(readLastChoice);
  // 默认选上次用的 Agent；没有（或者删了、没连上）就选左边栏排在最前面、连得上的那个。
  const [agentId, setAgentId] = useState(() => {
    const ordered = orderAgents(agents, agentOrder);
    const usable = ordered.filter((agent) => isConnected(agent, agents));
    return (usable.find((agent) => agent.id === lastChoice.agentId) ?? usable[0] ?? ordered.find((agent) => !agent.disconnected))?.id ?? "";
  });
  const [autoPick, setAutoPick] = useState(readAutoPickChoice);
  const [autoPickResult, setAutoPickResult] = useState<AutoPickResult | null>(null);
  const [autoPickLoading, setAutoPickLoading] = useState(false);
  const [autoPickError, setAutoPickError] = useState<string | null>(null);
  const [workspaceId, setWorkspaceId] = useState(
    (workspaces.find((workspace) => workspace.id === initialWorkspaceId) ?? workspaces.find((workspace) => workspace.id === lastChoice.workspaceId) ?? workspaces[0])?.id ?? ""
  );
  const [title, setTitle] = useState("");
  const [model, setModel] = useState("");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(
    PERMISSION_OPTIONS.find((option) => option.key === lastChoice.permissionMode)?.key ?? "supervised"
  );
  const [planMode, setPlanMode] = useState(false);
  const [useWorktree, setUseWorktree] = useState(false);
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [subAgentId, setSubAgentId] = useState("");
  const [subAgentOptions, setSubAgentOptions] = useState<ModelOption[]>([]);
  const [loadingSubAgents, setLoadingSubAgents] = useState(false);
  const [gatewayOverview, setGatewayOverview] = useState<GatewayOverview | null>(null);
  const [loadingGateway, setLoadingGateway] = useState(false);
  const [budgetLimitCny, setBudgetLimitCny] = useState("");
  const [toolOptions, setToolOptions] = useState<ResourceLibraryItem[]>([]);
  const [skillOptions, setSkillOptions] = useState<ResourceLibraryItem[]>([]);
  const [loadingResources, setLoadingResources] = useState(true);
  const [knowledgeGroups, setKnowledgeGroups] = useState<KnowledgeGroup[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerDefinition[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [agentQuery, setAgentQuery] = useState("");
  const [showAllAgents, setShowAllAgents] = useState(false);
  // 平时只列连得上的（自己建的 Agent 排前面）；没连上的点开才看，搜索能搜到全部。
  const connectedAgents = [...agents.filter((agent) => agent.role), ...agents.filter((agent) => !agent.role)].filter((agent) => isConnected(agent, agents));
  const otherAgents = agents.filter((agent) => !agent.disconnected && !isConnected(agent, agents));
  const visibleAgents = agentQuery.trim()
    ? agents.filter((agent) => !agent.disconnected && `${agent.name} ${agent.description}`.toLocaleLowerCase().includes(agentQuery.trim().toLocaleLowerCase()))
    : [...connectedAgents, ...otherAgents.filter((agent) => showAllAgents || agent.id === agentId)];
  // AI 智能拆分：所选 Agent 当总管家。建任务时只勾这次能分给谁，需求在任务里发第一条消息时再拆，
  // 拆完依赖满足的子任务同时派发，最后交回总管家汇总；拆分结果在流程图里看、能改派和重做。
  const [smartSplit, setSmartSplit] = useState(false);
  // 子 Agent 名单：拆分时能分给的 Agent，也是子任务失败时能换的；每个 Agent 可以多选模型
  const [pool, setPool] = useState<AgentPool>(EMPTY_POOL);
  const splitPool = pool.agentIds;
  // 总管家自己的名单：总管家失败时换成谁（和子 Agent 名单分开，拆不拆分都能设）
  const [failoverOn, setFailoverOn] = useState(false);
  const [coordPool, setCoordPool] = useState<AgentPool>(EMPTY_POOL);
  const [failoverMode, setFailoverMode] = useState<TaskFailoverPolicy>({ mode: "auto", targets: [], maxSwitches: 2, coordinatorTargets: [], orderByQuota: true });
  const selectedAgent = agents.find((a) => a.id === agentId);
  const defaultModel = useDefaultModel(selectedAgent);
  // 接上已有对话（只有 Claude Code、Codex 底座的支持）。选中项跟着「Agent + 工作区」走，换了就作废。
  const [continueOld, setContinueOld] = useState(false);
  const [importChoice, setImportChoice] = useState({ key: "", id: "" });
  const importKey = `${agentId}|${workspaceId}`;
  const importing = continueOld && !smartSplit && Boolean(selectedAgent?.resumesConversations) && Boolean(workspaceId);
  const importConversationId = importing && importChoice.key === importKey ? importChoice.id : "";
  const agentName = (id: string, fallback: string) => {
    const agent = agents.find((a) => a.id === id);
    return agent ? agentDisplayName(agent) : fallback;
  };

  async function loadAutoPick(refresh = false) {
    setAutoPickLoading(true);
    setAutoPickError(null);
    try {
      const result = await api.getAutoPick(agentOrder, refresh);
      setAutoPickResult(result);
      if (result.pick) setAgentId(result.pick.agentId);
    } catch (err) {
      setAutoPickError((err as Error).message);
    } finally {
      setAutoPickLoading(false);
    }
  }
  useEffect(() => {
    if (autoPick) void loadAutoPick();
    // 只在打开「自动挑选」时读一次；要最新的点「重新读取」。
  }, [autoPick]);
  function chooseAutoPick(on: boolean) {
    setAutoPick(on);
    saveAutoPickChoice(on);
  }

  async function requestClose() {
    if (submitting) return;
    if (title.trim() && !(await confirmDialog("已填写的任务名称和设置不会保存。", { title: "放弃创建任务？", confirmText: "放弃创建" }))) return;
    onClose();
  }
  useModalKeyboard(() => void requestClose());
  const selectedWorkspace = workspaces.find((w) => w.id === workspaceId) ?? null;
  const planAgents = agents.filter(
    (agent) =>
      isConnected(agent, agents) &&
      (!selectedWorkspace || selectedWorkspace.allowedAgentKinds.length === 0 || selectedWorkspace.allowedAgentKinds.includes(agent.kind))
  );
  const planAgentIds = planAgents.map((agent) => agent.id).join("|");

  // 刚打开智能拆分时默认全选；换了工作区，去掉新工作区里用不了的。
  useEffect(() => {
    const usable = new Set(planAgentIds.split("|").filter(Boolean));
    if (smartSplit) setPool((prev) => ({ ...prev, agentIds: prev.agentIds.length ? prev.agentIds.filter((id) => usable.has(id)) : [...usable] }));
    setCoordPool((prev) => ({ ...prev, agentIds: prev.agentIds.filter((id) => usable.has(id)) }));
  }, [smartSplit, planAgentIds]);

  useEffect(() => {
    setModel(selectedAgent?.role?.model ?? "");
    setModelOptions([]);
    setLoadingModels(false);
    if (!selectedAgent || !selectedAgent.supportsModelSelection) return;
    const cached = readCachedOptions(modelOptionsCache, selectedAgent.id);
    if (cached) {
      setModelOptions(cached);
      return;
    }
    let cancelled = false;
    setLoadingModels(true);
    api
      .listModels(selectedAgent.id)
      .then((opts) => {
        if (!cancelled) {
          writeCachedOptions(modelOptionsCache, selectedAgent.id, opts);
          setModelOptions(opts);
        }
      })
      .catch((err) => { if (!cancelled) setError(`模型加载失败：${(err as Error).message}，可点击刷新重试。`); })
      .finally(() => {
        if (!cancelled) setLoadingModels(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);

  useEffect(() => {
    setGatewayOverview(null);
    setBudgetLimitCny("");
    setLoadingGateway(false);
    if (selectedAgent?.id !== "tokenezgo") return;
    let cancelled = false;
    setLoadingGateway(true);
    api
      .getOfficialGatewayOverview()
      .then((overview) => {
        if (cancelled) return;
        setGatewayOverview(overview);
        if (overview.settings.defaultTaskBudgetCny > 0) setBudgetLimitCny(String(overview.settings.defaultTaskBudgetCny));
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingGateway(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);

  useEffect(() => {
    setSubAgentId("");
    setSubAgentOptions([]);
    setLoadingSubAgents(false);
    if (!selectedAgent || !selectedAgent.supportsSubAgentSelection) return;
    const cached = readCachedOptions(subAgentOptionsCache, selectedAgent.id);
    if (cached) {
      setSubAgentOptions(cached);
      return;
    }
    let cancelled = false;
    setLoadingSubAgents(true);
    api
      .listSubAgents(selectedAgent.id)
      .then((opts) => {
        if (!cancelled) {
          writeCachedOptions(subAgentOptionsCache, selectedAgent.id, opts);
          setSubAgentOptions(opts);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingSubAgents(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);

  useEffect(() => {
    let cancelled = false;
    setLoadingResources(true);
    Promise.all([
      api.listMcpServers().catch(() => []),
      api.listResourceLibraryItems("tool").catch(() => []),
      api.listResourceLibraryItems("skill").catch(() => []),
      api.listKnowledgeGroups().catch(() => []),
    ])
      .then(([servers, tools, skills, groups]) => {
        if (cancelled) return;
        setMcpServers(servers.filter((item) => item.enabled));
        setToolOptions(tools);
        setSkillOptions(skills);
        setKnowledgeGroups(groups);
      })
      .finally(() => {
        if (!cancelled) setLoadingResources(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function refreshModels() {
    if (!selectedAgent?.supportsModelSelection) return;
    setLoadingModels(true);
    try {
      const opts = await api.listModels(selectedAgent.id, true);
      writeCachedOptions(modelOptionsCache, selectedAgent.id, opts);
      setModelOptions(opts);
      setError(null);
    } catch (err) {
      setError(`模型刷新失败：${(err as Error).message}`);
    } finally {
      setLoadingModels(false);
    }
  }

  async function refreshSubAgents() {
    if (!selectedAgent?.supportsSubAgentSelection) return;
    setLoadingSubAgents(true);
    try {
      const opts = await api.listSubAgents(selectedAgent.id, true);
      writeCachedOptions(subAgentOptionsCache, selectedAgent.id, opts);
      setSubAgentOptions(opts);
    } catch (err) {
      setError(`子 Agent 刷新失败：${(err as Error).message}`);
    } finally {
      setLoadingSubAgents(false);
    }
  }

  async function submit() {
    if (autoPick && (autoPickLoading || !autoPickResult?.pick)) {
      setError(autoPickLoading ? "还在读取各账号额度，请稍等" : "自动挑选没有找到能用的账号，请手动选一个");
      return;
    }
    if (!agentId || !workspaceId) {
      setError("请选择 Agent（或底座）和工作区");
      return;
    }
    if (failoverOn && coordPool.agentIds.length === 0) {
      setError("总管家失败时自动换人至少要勾一个能换的 Agent，或者关掉这一项");
      return;
    }
    if (smartSplit && splitPool.length === 0) {
      setError("AI 智能拆分至少要勾一个能分配的 Agent，或者关掉智能拆分");
      return;
    }
    if (importing && !importConversationId) {
      setError("请选一个要接上的对话，或者取消勾选「接上已有对话」");
      return;
    }
    const budgetValue = budgetLimitCny.trim() ? Number(budgetLimitCny) : null;
    if (selectedAgent?.id === "tokenezgo" && budgetValue !== null && (!Number.isFinite(budgetValue) || budgetValue <= 0)) {
      setError("单任务预算上限必须是正数，或者留空不限制");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const task = await api.createTask({
        agentId,
        workspaceId,
        title: title.trim(),
        model: model.trim() || undefined,
        permissionMode,
        subAgentId: subAgentId || undefined,
        budgetLimitCny: selectedAgent?.id === "tokenezgo" ? budgetValue : undefined,
        planMode: smartSplit ? false : planMode,
        splitAgentPool: smartSplit ? splitPool : undefined,
        failoverPolicy: smartSplit
          ? { ...failoverMode, targets: targetsFromPool(pool), coordinatorTargets: failoverOn ? targetsFromPool(coordPool) : [] }
          : failoverOn
            ? { mode: "manual", targets: [], maxSwitches: failoverMode.maxSwitches, coordinatorTargets: targetsFromPool(coordPool), orderByQuota: failoverMode.orderByQuota }
            : undefined,
        useWorktree: useWorktree || undefined,
        importConversationId: importConversationId || undefined,
      });
      // 自动挑选的账号是系统定的，不算「上次选的」
      saveLastChoice({ agentId: autoPick ? lastChoice.agentId : agentId, workspaceId, permissionMode });
      onCreated(task.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={() => void requestClose()}>
      <div className="modal-card" role="dialog" aria-modal="true" aria-label="新建任务" onClick={(e) => e.stopPropagation()}>
        <h2>新建任务</h2>

        <label className="field-label">任务名称</label>
        <input
          className="field"
          placeholder={importConversationId ? "可以不填：不填就用那个对话的标题" : "可以不填：不填就用工作区的名字（重名的自动加 1、2、3）"}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={160}
          autoFocus
        />

        <label className="field-label">选择 Agent 或底座</label>
        <input className="field agent-picker-search" aria-label="搜索 Agent 或底座" placeholder="搜索 Agent 或底座" value={agentQuery} onChange={(event) => setAgentQuery(event.target.value)} />
        <div className="agent-grid">
          {!agentQuery.trim() && (
            <button type="button" aria-pressed={autoPick} className={`agent-card auto-pick-card ${autoPick ? "selected" : ""}`} onClick={() => chooseAutoPick(true)}>
              <div className="agent-name"><span>⚡ 自动挑选</span></div>
              <div className="agent-desc">有好几个账号时，先用快到期、快重置的额度，快用完的放最后</div>
            </button>
          )}
          {visibleAgents.map((a) => (
            <button type="button" aria-pressed={!autoPick && agentId === a.id}
              key={a.id}
              className={`agent-card ${!autoPick && agentId === a.id ? "selected" : ""}`}
              onClick={() => { chooseAutoPick(false); setAgentId(a.id); }}
            >
              <div className="agent-name">
                <span>
                  {a.role?.icon ? `${a.role.icon} ` : ""}
                  {a.name}
                </span>
                {a.official && <span className="official-badge">推荐</span>}
                {a.role && <span className="agent-role-badge">Agent · {a.role.baseAgentName}</span>}
              </div>
              <div className="agent-desc">{a.description}</div>
              {!a.configured && <div className="not-configured">未配置 · {a.configHint}</div>}
              {loginIssue(a, agents) && <div className="not-configured">{loginIssue(a, agents)} · 先到 Agent 页看账号</div>}
              {a.configured && !loginIssue(a, agents) && !isConnected(a, agents) && <div className="not-configured">服务没开 · {a.configHint}</div>}
            </button>
          ))}
        </div>
        {!visibleAgents.length && <p className="agent-picker-note">{agentQuery.trim() ? "没有匹配的 Agent 或底座" : "还没有连上的底座，先到 Agent 页登录或配置一个"}</p>}
        {!agentQuery && otherAgents.length > 0 && <button className="btn btn-ghost btn-sm" type="button" aria-expanded={showAllAgents} onClick={() => setShowAllAgents((all) => !all)}>{showAllAgents ? "只看已连接的" : `还有 ${otherAgents.length} 个没连上，点开查看`}</button>}
        {autoPick && (
          <div className="auto-pick-panel" aria-live="polite">
            <div className="auto-pick-panel-head">
              <span>
                {autoPickLoading ? "正在读取各账号额度…" : autoPickResult?.pick
                  ? <>这次用 <strong>{agentName(autoPickResult.pick.agentId, autoPickResult.pick.name)}</strong></>
                  : autoPickResult ? "没有能自动挑选的账号" : ""}
              </span>
              <button className="btn btn-ghost btn-sm" type="button" disabled={autoPickLoading} onClick={() => void loadAutoPick(true)}>重新读取</button>
            </div>
            {autoPickError && <div className="error">读取失败：{autoPickError}</div>}
            {autoPickResult && autoPickResult.ranking.length > 0 && (
              <ol>
                {autoPickResult.ranking.map((entry) => (
                  <li key={entry.agentId} className={`${entry.agentId === autoPickResult.pick?.agentId ? "picked" : ""} ${entry.usable ? "" : "unusable"}`}>
                    <strong>{agentName(entry.agentId, entry.name)}</strong>
                    <small>{entry.reason}</small>
                  </li>
                ))}
              </ol>
            )}
            {autoPickResult && !autoPickResult.ranking.length && (
              <p className="config-field-help">参加自动挑选的是已登录、能查额度的账号。可以在 Agent 页的账号设置里打开「参加自动挑选」。</p>
            )}
          </div>
        )}

        <label className="field-label">选择工作区</label>
        <select className="field" value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
          {workspaces.length === 0 && <option value="">（暂无 workspace，请先在左侧栏创建）</option>}
          {workspaces.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name} — {w.path}
            </option>
          ))}
        </select>

        {selectedAgent?.resumesConversations && (
          <>
            <label className="plan-mode-check">
              <input type="checkbox" checked={continueOld && !smartSplit} disabled={smartSplit} onChange={(e) => setContinueOld(e.target.checked)} />
              <span>
                <strong>接上已有对话</strong>：接着以前在 {selectedAgent.role?.baseAgentName ?? selectedAgent.name} 里聊过的那个对话做，聊天记录会搬过来；用的是复制出来的一份，原对话不受影响
                {smartSplit && <em>（和 AI 智能拆分不能同时用）</em>}
              </span>
            </label>
            {importing && (
              <PastConversationPicker
                key={importKey}
                agentId={agentId}
                workspaceId={workspaceId}
                value={importConversationId}
                onChange={(id) => setImportChoice({ key: importKey, id })}
              />
            )}
          </>
        )}

        {selectedAgent && selectedAgent.supportsSubAgentSelection && (
          <>
            <div className="field-label-row">
              <label className="field-label">子 Agent（可选，留空走默认路由）</label>
              <button className="btn btn-ghost btn-sm" type="button" onClick={refreshSubAgents} disabled={loadingSubAgents}>
                刷新
              </button>
            </div>
            <select className="field" value={subAgentId} onChange={(e) => setSubAgentId(e.target.value)} disabled={loadingSubAgents}>
              <option value="">{loadingSubAgents ? "加载中…" : "（默认路由）"}</option>
              {subAgentOptions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
            {!loadingSubAgents && subAgentOptions.length === 0 && (
              <div className="not-configured">没探测到已配置的子 Agent，会走默认路由</div>
            )}
          </>
        )}

        {selectedAgent && selectedAgent.kind !== "mock" && (
          <>
            <div className="field-label-row">
              <label className="field-label">模型（可选，留空用默认）</label>
              {selectedAgent.supportsModelSelection && (
                <button className="btn btn-ghost btn-sm" type="button" onClick={refreshModels} disabled={loadingModels}>
                  刷新
                </button>
              )}
            </div>
            <ModelPicker
              value={model}
              onChange={setModel}
              options={selectedAgent.supportsModelSelection ? modelOptions : []}
              loading={selectedAgent.supportsModelSelection && loadingModels}
              defaultLabel={defaultModelLabel(defaultModel)}
              placeholder={selectedAgent.supportsModelSelection ? undefined : `比如 ${selectedAgent.kind === "codex" ? "gpt-5.1-codex" : "opus"}，留空用默认模型`}
            />
            {selectedAgent.supportsModelSelection && !loadingModels && modelOptions.length === 0 && (
              <div className="not-configured">
                {selectedAgent.kind === "antigravity"
                  ? "模型列表读取本地额度快照；点击左侧额度刷新后会在后台更新。留空会用默认设置。"
                  : "没探测到可用模型（服务没起来，或者还没装/配置模型），留空会用默认设置"}
              </div>
            )}
          </>
        )}

        {selectedWorkspace && (
          <div className="task-create-default-resources">
            {loadingResources ? (
              "正在读取工作区资源..."
            ) : (
              <>
                <div>
                  工作区「{selectedWorkspace.name}」可用：
                  {resourceSummary(
                    "知识组",
                    selectedWorkspace.knowledgeGroupIds,
                    new Map(knowledgeGroups.map((group) => [group.id, group.name]))
                  )}
                  ；{resourceSummary("MCP", selectedWorkspace.mcpServerIds, new Map(mcpServers.map((server) => [server.id, server.name])))}
                  ；{resourceSummary("工具", selectedWorkspace.toolIds, new Map(toolOptions.map((tool) => [tool.id, tool.title])))}
                  ；{resourceSummary("Skill", selectedWorkspace.skillIds, new Map(skillOptions.map((skill) => [skill.id, skill.title])))}
                </div>
                {selectedAgent?.role && (
                  <div>
                    再加上 Agent「{selectedAgent.name}」自带的：知识组 {selectedAgent.role.knowledgeGroupIds.length} 个、MCP {selectedAgent.role.mcpServerIds.length} 个、工具 {selectedAgent.role.toolIds.length} 个、Skill{" "}
                    {selectedAgent.role.skillIds.length} 个。
                  </div>
                )}
                {selectedAgent && !selectedAgent.supportsMcp && selectedWorkspace.mcpServerIds.length > 0 && (
                  <div>{selectedAgent.name} 不支持 MCP，MCP 对它不生效。</div>
                )}
                <button
                  className="link-button"
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenWorkspace(selectedWorkspace.id);
                  }}
                >
                  去工作区修改
                </button>
              </>
            )}
          </div>
        )}

        {selectedAgent?.id === "tokenezgo" && (
          <div className="official-task-budget">
            <div className="field-label-row">
              <label className="field-label">中转站额度与预算</label>
              <button className="btn btn-ghost btn-sm" type="button" onClick={() => window.open("https://tokenezgo.com", "_blank", "noopener,noreferrer")}>
                充值 / 获取 Key
              </button>
            </div>
            <div className="budget-summary-grid">
              <div>
                <span>余额</span>
                <strong>{loadingGateway ? "读取中..." : gatewayOverview?.balanceLabel ?? "到 TokenEZGO 查看"}</strong>
              </div>
              <div>
                <span>本月本地估算</span>
                <strong>¥{gatewayOverview?.month.estimatedCostCny ?? 0}</strong>
              </div>
              <div>
                <span>估算 token</span>
                <strong>{gatewayOverview?.month.totalTokens ?? 0}</strong>
              </div>
            </div>
            <label className="config-field">
              <span className="config-label-row">
                <span>单任务预算上限（元，可选）</span>
              </span>
              <input
                className="field"
                type="number"
                min="0"
                step="0.01"
                placeholder="留空不限制"
                value={budgetLimitCny}
                onChange={(e) => setBudgetLimitCny(e.target.value)}
              />
              <span className="config-field-help">
                本地预算只用于提醒和拦截明显超额的输入；真实扣费、余额和充值仍以 TokenEZGO 页面为准。
              </span>
            </label>
          </div>
        )}

        <label className="field-label">应如何批准 Agent 的操作？</label>
        <div className="permission-options">
          {PERMISSION_OPTIONS.map((opt) => (
            <div
              key={opt.key}
              className={`permission-option ${permissionMode === opt.key ? "selected" : ""} ${opt.key === "full" ? "danger" : ""}`}
              onClick={() => setPermissionMode(opt.key)}
            >
              <span className="permission-icon">{opt.icon}</span>
              <div>
                <div className="permission-title">{opt.title}</div>
                <div className="permission-desc">{opt.desc}</div>
              </div>
            </div>
          ))}
        </div>

        <label className="plan-mode-check">
          <input type="checkbox" checked={planMode && !smartSplit} disabled={smartSplit} onChange={(e) => setPlanMode(e.target.checked)} />
          <span>
            <strong>计划模式</strong>：Agent 先调研、出方案，不改文件；你批准后再动手
            {smartSplit && <em>（和 AI 智能拆分不能同时用：子任务要真正动手）</em>}
            {planMode && !smartSplit && selectedAgent && !selectedAgent.enforcesPlanMode && (
              <em>（{selectedAgent.name} 没有原生只读机制，只能靠指令约束，不能完全保证不改文件）</em>
            )}
          </span>
        </label>

        <label className="plan-mode-check">
          <input type="checkbox" checked={useWorktree} onChange={(e) => setUseWorktree(e.target.checked)} />
          <span>
            <strong>单独分支目录（Git）</strong>：从工作区仓库最新的提交拉一个新分支，Agent 在单独的文件夹里改，不碰你正在用的文件夹；改好了在「改动」页提交、推送、开 PR
            {useWorktree && <em>（工作区里还没提交的改动不会带过去；删任务时分支会保留）</em>}
          </span>
        </label>

        <label className="plan-mode-check">
          <input type="checkbox" checked={smartSplit} onChange={(e) => setSmartSplit(e.target.checked)} />
          <span>
            <strong>AI 智能拆分并分配 Agent</strong>：上面选的 Agent 当总管家。在任务里发第一条需求时，它把需求拆成几个子任务、从下面勾的 Agent 里分配；互不依赖的子任务同时跑，全部完成后交回总管家汇总
          </span>
        </label>

        {smartSplit && (
          <section className="subtask-plan multi-agent-plan">
            <label className="field-label">子 Agent：这次可以分给（子任务失败时也只在这些里面换）</label>
            <AgentPoolGrid agents={planAgents} value={pool} onChange={setPool} disabled={submitting} />
            <div className="config-field-help">
              勾上的 Agent 旁边可以多选模型，不选就用它的默认模型。之后在任务头的「子 Agent」「子模型」里随时改；流程图里每个子任务也能单独改派重做。
              {selectedAgent && !selectedAgent.supportsAsk && ` ${selectedAgent.name} 不支持一次性问答，会用本地规则拆分。`}
            </div>
            <FailoverModeFields policy={failoverMode} onChange={setFailoverMode} disabled={submitting} />
          </section>
        )}

        <label className="plan-mode-check">
          <input type="checkbox" checked={failoverOn} onChange={(e) => setFailoverOn(e.target.checked)} />
          <span>
            <strong>{smartSplit ? "总管家失败时自动换人" : "失败时自动换人"}</strong>：上面选的 Agent 额度用完、限流、要重新登录，或者对方忙、断网重试后还不行时，自动换成下面勾的 Agent / 模型接着做（会带上之前的对话）
            {smartSplit ? "；这份名单和上面子 Agent 的分开" : ""}
          </span>
        </label>

        {failoverOn && (
          <section className="subtask-plan multi-agent-plan">
            <label className="field-label">{smartSplit ? "总管家能换成（按顺序试）" : "能换成（按顺序试）"}</label>
            <AgentPoolGrid agents={planAgents} value={coordPool} onChange={setCoordPool} disabled={submitting} />
            <div className="config-field-help">之后在任务头的「{smartSplit ? "管家" : "Agent"} ▾」「{smartSplit ? "管家模型" : "模型"} ▾」里随时改。</div>
            {!smartSplit && (
              <div className="failover-mode-fields">
                <MaxSwitchesField policy={failoverMode} onChange={setFailoverMode} label="连续最多换" disabled={submitting} />
                <OrderByQuotaField policy={failoverMode} onChange={setFailoverMode} disabled={submitting} />
              </div>
            )}
          </section>
        )}

        {error && <div className="login-error">{error}</div>}

        <div className="modal-actions">
          <button className="btn" disabled={submitting} onClick={() => void requestClose()}>
            取消
          </button>
          <button className="btn btn-primary" onClick={submit} disabled={submitting}>
            {submitting ? "创建中..." : "创建任务"}
          </button>
        </div>
      </div>
    </div>
  );
}
