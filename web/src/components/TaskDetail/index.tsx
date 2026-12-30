import { CircleCheck, PanelLeftOpen, RotateCcw, UserRound, X } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { CoordinatorAgentPanel, CoordinatorModelPanel, coordinatorSummary, Dropdown, TaskPoolChips } from "../AgentPool";
import { isConnected } from "../../utils/agentAccount";
import { DEFAULT_FAILOVER_POLICY } from "../FailoverPolicyEditor";
import type {
  AgentDescriptor,
  Approval,
  FileChange,
  MemoryEntry,
  ModelOption,
  PreviewLink,
  QueuedMessage,
  Task,
  TaskEvent,
  TaskFailoverPolicy,
  TaskFlowSnapshot,
  TaskMessage,
  TaskRecoveryAction,
  TaskResourcesView,
  TaskReviewDecision,
  Workspace,
} from "../../api/types";
import { api, ApiError } from "../../api/client";
import { useSSE } from "../../hooks/useSSE";
import { applyReplyDraft, type ReplyDraft } from "../../utils/replyDraft";
import { agentNameOf, type AgentNames } from "../../utils/agentLabels";
import { StatusBadge } from "../StatusBadge";
import { ChatTab } from "./ChatTab";
import { EventsTab } from "./EventsTab";
import { TerminalTab } from "./TerminalTab";
import { FilesTab, type FilesView } from "./FilesTab";
import { DiffTab } from "./DiffTab";
import { ApprovalCard, ApprovalsTab } from "./ApprovalsTab";
import { UsageTab } from "./UsageTab";
import { MemoryTab } from "./MemoryTab";
import { RecoveryTab } from "./RecoveryTab";
import { ReviewTab } from "./ReviewTab";
import { ResourcesTab } from "./ResourcesTab";
import { alertDialog, confirmDialog, errorDialog } from "../../utils/dialog";
import { FilePreview } from "../FilePreview";
import { useImageBackdrop } from "../../hooks/useImageBackdrop";
import { useImageLinks } from "../../hooks/useImageLinks";
import { appendToDraft } from "../../utils/composerDraft";
import { collectImages, formatImagePicks, groupImagesByRequest, isImagePath, togglePick } from "../../utils/imageWall";

// 流程图（@xyflow/react，约 150KB）只有点开「流程」标签才下载，不拖慢首屏。
const FlowTab = lazy(() => import("./FlowTab").then((module) => ({ default: module.FlowTab })));

type TabKey = "chat" | "mcp" | "tools" | "skills" | "knowledge" | "flow" | "review" | "recovery" | "memory" | "events" | "terminal" | "files" | "diff" | "approvals" | "usage";
type TaskActionKey = "approve" | "changes" | "human";
type LiveRefreshScope = "light" | "deep";

interface Props {
  taskId: string;
  agents: AgentDescriptor[];
  agentNames: AgentNames;
  workspaces: Workspace[];
  onBack: () => void;
  onTaskChanged: () => void;
  onDeleted: () => void;
  onOpenWorkspace: (workspaceId: string) => void;
  /** 任务列表收起来时给，点它展开。 */
  onShowList?: () => void;
}

/** 图片地址还没取到时用 */
const NO_LINKS: ReadonlyMap<string, PreviewLink> = new Map();

export function TaskDetail({ taskId, agents, agentNames, workspaces, onBack, onTaskChanged, onDeleted, onOpenWorkspace, onShowList }: Props) {
  const [task, setTask] = useState<Task | null>(null);
  const [messages, setMessages] = useState<TaskMessage[]>([]);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [drafts, setDrafts] = useState<ReplyDraft[]>([]);
  const [terminalText, setTerminalText] = useState("");
  // 对话页运行中显示「正在做什么」用（只要终端输出）
  const terminalEvents = useMemo(() => events.filter((event) => event.type === "terminal"), [events]);
  const [files, setFiles] = useState<FileChange[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  const [flow, setFlow] = useState<TaskFlowSnapshot | null>(null);
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [recoveryActions, setRecoveryActions] = useState<TaskRecoveryAction[]>([]);
  const [reviewDecisions, setReviewDecisions] = useState<TaskReviewDecision[]>([]);
  const [resources, setResources] = useState<TaskResourcesView | null>(null);
  const [resourcesError, setResourcesError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabKey>("chat");
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const openPreview = useCallback((path: string) => setPreviewPath(path), []);
  useEffect(() => setPreviewPath(null), [taskId]);
  const changedFiles = useMemo(() => Array.from(new Set(files.filter((file) => file.action !== "deleted").map((file) => file.path))), [files]);
  // 图片墙和看大图共用：有哪些图、地址、选了哪几张。放在这里，切标签、看大图时选中的不会丢。
  const images = useMemo(() => collectImages(files), [files]);
  const imageGroups = useMemo(() => groupImagesByRequest(images, messages), [images, messages]);
  const wall = useImageLinks(taskId, task?.workspaceId, images, tab === "files" || Boolean(previewPath && isImagePath(previewPath)));
  const wallPaths = useMemo(() => imageGroups.flatMap((group) => group.images.map((image) => image.path)).filter((path) => wall.links?.has(path)), [imageGroups, wall.links]);
  const [filesView, setFilesView] = useState<FilesView>("images");
  const [backdrop, setBackdrop] = useImageBackdrop();
  const [picks, setPicks] = useState<string[]>([]);
  // 选好之后文件又没了的不算
  const picked = useMemo(() => picks.filter((path) => wall.links?.has(path)), [picks, wall.links]);
  const togglePicked = useCallback((path: string) => setPicks((current) => togglePick(current, path)), []);
  const bringIntoComposer = useCallback((paths: string[]) => {
    // 图还在换工作区之前的文件夹里时写完整路径，不然 Agent 在现在的工作区里找不到
    appendToDraft(taskId, formatImagePicks(paths.map((path) => wall.links?.get(path)?.fullPath ?? path)));
    setPicks([]);
    setPreviewPath(null);
    setTab("chat");
  }, [taskId, wall.links]);
  const [stopping, setStopping] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [handoffing, setHandoffing] = useState(false);
  const [showAgentHandoff, setShowAgentHandoff] = useState(false);
  const [agentHandoffAgentId, setAgentHandoffAgentId] = useState("");
  const [agentHandoffSubtaskId, setAgentHandoffSubtaskId] = useState("");
  const [agentHandoffPrompt, setAgentHandoffPrompt] = useState("");
  // 切换 Agent 时的模型：跟着目标 Agent 走，默认选它自己的默认模型（角色就是角色设的模型），也可以手动改。
  const [agentHandoffModel, setAgentHandoffModel] = useState("");
  const [agentHandoffModelOptions, setAgentHandoffModelOptions] = useState<ModelOption[]>([]);
  const [loadingHandoffModels, setLoadingHandoffModels] = useState(false);
  const [dispatchingAgentHandoff, setDispatchingAgentHandoff] = useState(false);
  const [showSubtaskDispatch, setShowSubtaskDispatch] = useState(false);
  const [subtaskDispatchAgentId, setSubtaskDispatchAgentId] = useState("");
  const [subtaskDispatchPrompt, setSubtaskDispatchPrompt] = useState("");
  const [dispatchingSubtask, setDispatchingSubtask] = useState(false);
  const [approvingReview, setApprovingReview] = useState(false);
  const [requestingChanges, setRequestingChanges] = useState(false);
  const [showWorkspaceSwitch, setShowWorkspaceSwitch] = useState(false);
  const [targetWorkspaceId, setTargetWorkspaceId] = useState("");
  const [changingWorkspace, setChangingWorkspace] = useState(false);
  const [activeTaskAction, setActiveTaskAction] = useState<TaskActionKey | null>(null);
  const [taskActionNote, setTaskActionNote] = useState("");
  const [togglingAutoAdvance, setTogglingAutoAdvance] = useState(false);
  const [showModelSwitch, setShowModelSwitch] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [renamingTitle, setRenamingTitle] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const skipTitleBlurSaveRef = useRef(false);
  const renamingTitleRef = useRef(false);
  const liveRefreshTimerRef = useRef<number | null>(null);
  const pendingRefreshScopeRef = useRef<LiveRefreshScope>("light");
  const [loadError, setLoadError] = useState<string | null>(null);

  const refreshFlow = useCallback(() => {
    return api.getTaskFlow(taskId).then(setFlow).catch(console.error);
  }, [taskId]);

  const refreshTask = useCallback(() => {
    return api
      .getTask(taskId)
      .then((updated) => {
        setTask(updated);
        onTaskChanged();
      })
      .catch(console.error);
  }, [taskId, onTaskChanged]);

  const refreshMemories = useCallback(() => {
    return api.listMemory({ taskId }).then(setMemories).catch(console.error);
  }, [taskId]);

  const refreshRecoveryActions = useCallback(() => {
    return api.listRecoveryActions(taskId).then(setRecoveryActions).catch(console.error);
  }, [taskId]);

  const refreshReviewDecisions = useCallback(() => {
    return api.listReviewDecisions(taskId).then(setReviewDecisions).catch(console.error);
  }, [taskId]);

  const refreshLiveStateNow = useCallback((scope: LiveRefreshScope = "light") => {
    void refreshTask();
    void api.listQueue(taskId).then(setQueue).catch(console.error);
    if (scope === "deep" || tab === "flow") void refreshFlow();
    if (scope === "deep" || tab === "memory") void refreshMemories();
    if (scope === "deep" || tab === "recovery") void refreshRecoveryActions();
    if (scope === "deep" || tab === "review" || tab === "flow") void refreshReviewDecisions();
  }, [taskId, tab, refreshTask, refreshFlow, refreshMemories, refreshRecoveryActions, refreshReviewDecisions]);

  const refreshLiveState = useCallback((scope: LiveRefreshScope = "light") => {
    // 防抖合并时以"深度"为准：状态变化（深度）后紧跟一条消息（轻量），不能把深度刷新吞掉。
    if (scope === "deep") pendingRefreshScopeRef.current = "deep";
    if (liveRefreshTimerRef.current !== null) window.clearTimeout(liveRefreshTimerRef.current);
    liveRefreshTimerRef.current = window.setTimeout(() => {
      const merged = pendingRefreshScopeRef.current;
      liveRefreshTimerRef.current = null;
      pendingRefreshScopeRef.current = "light";
      refreshLiveStateNow(merged);
    }, 450);
  }, [refreshLiveStateNow]);

  // 把这个任务的全部数据从服务端重新拉一遍：打开任务时用，实时推送断线重连后也用（断线期间的事件不会补发）。
  const loadAll = useCallback(
    async (isCancelled: () => boolean = () => false) => {
      setLoadError(null);
      try {
      const [t, msgs] = await Promise.all([api.getTask(taskId), api.listMessages(taskId)]);
      if (isCancelled()) return;
      setTask(t);
      setMessages(msgs);
      const results = await Promise.allSettled([
        api.listEvents(taskId),
        api.getFiles(taskId),
        api.listApprovals(taskId),
        api.listQueue(taskId),
        api.getTaskFlow(taskId),
        api.listMemory({ taskId }),
        api.listRecoveryActions(taskId),
        api.listReviewDecisions(taskId),
      ]);
      if (isCancelled()) return;
      const [evts, fls, apprs, q, flowSnapshot, memoryEntries, recoveryEntries, reviewEntries] = results;
      if (evts.status === "fulfilled") {
        setEvents(evts.value);
        setTerminalText(evts.value.filter((e) => e.type === "terminal").map((e) => e.payload?.chunk ?? "").join(""));
      }
      if (fls.status === "fulfilled") setFiles(fls.value);
      if (apprs.status === "fulfilled") setApprovals(apprs.value);
      if (q.status === "fulfilled") setQueue(q.value);
      if (flowSnapshot.status === "fulfilled") setFlow(flowSnapshot.value);
      if (memoryEntries.status === "fulfilled") setMemories(memoryEntries.value);
      if (recoveryEntries.status === "fulfilled") setRecoveryActions(recoveryEntries.value);
      if (reviewEntries.status === "fulfilled") setReviewDecisions(reviewEntries.value);
      const labels = ["事件", "文件", "审批", "队列", "流程", "记忆", "恢复", "验收"];
      const failed = results.flatMap((result, index) => result.status === "rejected" ? [labels[index]] : []);
      if (failed.length) setLoadError(`${failed.join("、")}加载失败，其他内容仍可使用。`);
      } catch (err) {
        if (!isCancelled()) setLoadError(err instanceof Error ? err.message : "任务加载失败，请重试");
      }
    },
    [taskId]
  );

  useEffect(() => {
    let cancelled = false;
    setTab("chat");
    setTerminalText("");
    setFlow(null);
    setMemories([]);
    setRecoveryActions([]);
    setReviewDecisions([]);
    setEditingTitle(false);
    setTitleDraft("");
    setTitleError(null);
    void loadAll(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [taskId, loadAll]);

  useEffect(() => {
    return () => {
      if (liveRefreshTimerRef.current !== null) window.clearTimeout(liveRefreshTimerRef.current);
    };
  }, []);

  useSSE<TaskEvent>(`/api/tasks/${taskId}/stream`, "task_event", (event) => {
    // 正在写的回复：只用来显示，不算任务事件
    if ((event.type as string) === "reply_draft") {
      setDrafts((prev) => applyReplyDraft(prev, event.payload));
      return;
    }
    switch (event.type) {
      case "message":
        setMessages((prev) => [
          ...prev,
          {
            id: event.payload.id ?? event.id,
            taskId,
            role: event.payload.role,
            content: event.payload.content,
            images: event.payload.images ?? [],
            createdAt: event.createdAt,
            questions: event.payload.questions ?? null,
          },
        ]);
        refreshLiveState("light");
        break;
      case "terminal":
        setTerminalText((prev) => prev + (event.payload?.chunk ?? ""));
        setEvents((prev) => [...prev, event]);
        break;
      case "status":
        setTask((prev) => (prev ? { ...prev, status: event.payload.status, notStarted: false } : prev));
        refreshLiveState("deep");
        break;
      case "file":
        setFiles((prev) => [
          ...prev,
          { id: event.id, taskId, path: event.payload.path, action: event.payload.action, diff: event.payload.diff, createdAt: event.createdAt },
        ]);
        setEvents((prev) => [...prev, event]);
        void refreshFlow();
        void refreshReviewDecisions();
        break;
      case "approval_requested":
        // 不再跳到审批页：页面上方会弹出待批准卡片，在对话里就能直接批。
        setApprovals((prev) => [event.payload as Approval, ...prev]);
        setEvents((prev) => [...prev, event]);
        void refreshFlow();
        break;
      case "approval_resolved":
        setApprovals((prev) => prev.map((a) => (a.id === event.payload.id ? (event.payload as Approval) : a)));
        setEvents((prev) => [...prev, event]);
        void refreshFlow();
        void refreshReviewDecisions();
        break;
      case "queue_updated":
        setQueue(event.payload as QueuedMessage[]);
        void refreshFlow();
        break;
      default:
        setEvents((prev) => [...prev, event]);
        void refreshFlow();
        void refreshRecoveryActions();
        void refreshReviewDecisions();
    }
  }, () => {
    void loadAll();
    // 断线期间服务可能重启过，图片地址全都失效了
    wall.retry();
  });

  // 实际生效的资源 = 工作区配置 ∪ 角色自带：任务换了工作区/Agent、或工作区配置改了（workspaces 会刷新）都要重拉。
  const resourceWorkspace = workspaces.find((w) => w.id === task?.workspaceId);
  const resourceKey = [
    task?.workspaceId,
    task?.agentId,
    resourceWorkspace?.knowledgeGroupIds.join(","),
    resourceWorkspace?.mcpServerIds.join(","),
    resourceWorkspace?.toolIds.join(","),
    resourceWorkspace?.skillIds.join(","),
  ].join("|");
  useEffect(() => {
    if (!task) return;
    let cancelled = false;
    setResourcesError(null);
    api
      .getTaskResources(taskId)
      .then((view) => {
        if (!cancelled) setResources(view);
      })
      .catch((err) => {
        if (!cancelled) setResourcesError((err as Error).message);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId, resourceKey, Boolean(task)]);

  if (!task) {
    return (
      <div className="detail-pane">
        <div className="no-task" role="status">
          {loadError ?? "加载中..."}
          {loadError && <button className="btn" onClick={() => void loadAll()}>重新加载</button>}
        </div>
      </div>
    );
  }

  // 最早的那条先批：Claude Code 会按顺序等每一条的答复。
  const pendingApprovalList = approvals.filter((a) => a.status === "pending").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const pendingApprovals = pendingApprovalList.length;
  const isBusy = task.status === "running" || task.status === "needs_approval";
  const canRetry = task.status === "failed" || (task.status === "stopped" && !task.notStarted) || task.status === "review";
  const canHandoff = !isBusy && !task.notStarted;
  const canReview = task.status === "review";
  const autoRetry = task.status === "failed" ? task.autoRetry : null;
  const failureReason = task.status === "failed" ? flow?.runs.findLast((run) => run.status === "failed")?.error : null;
  const supportsUsageTab = task.agentId === "tokenezgo" || task.agentKind === "tokenezgo";
  const workspace = workspaces.find((w) => w.id === task.workspaceId) ?? null;
  const workspaceCandidates = workspaces.filter((w) => w.allowedAgentKinds.length === 0 || w.allowedAgentKinds.includes(task.agentKind));
  const hasWorkspaceBoundHistory =
    messages.length > 0 ||
    files.length > 0 ||
    approvals.length > 0 ||
    recoveryActions.length > 0 ||
    reviewDecisions.length > 0 ||
    Boolean(flow && (flow.runs.length > 0 || flow.artifacts.length > 0));
  const allowedAgents = agents.filter((agent) => {
    const allowed = !workspace || workspace.allowedAgentKinds.length === 0 || workspace.allowedAgentKinds.includes(agent.kind);
    return agent.configured && allowed;
  });
  const handoffCandidates = allowedAgents.filter((agent) => !agent.disconnected);
  // 失败自动换的名单：断开的只有已经勾着的才列（标「已断开」），好取消掉
  const listedTargets = new Set([...(task.failoverPolicy?.targets ?? []), ...(task.failoverPolicy?.coordinatorTargets ?? [])].map((target) => target.agentId));
  const failoverAgents = allowedAgents.filter((agent) => !agent.disconnected || listedTargets.has(agent.id));
  // 手动换只列现在连得上的
  const manualTargets = handoffCandidates.filter((agent) => isConnected(agent, agents));
  const canAgentHandoff = !isBusy && manualTargets.length > 0;
  // AI 拆分的任务：主 Agent 叫「管家」，多出「子 Agent」「子模型」；手动转交出来的那一步不算拆分
  const isSplitTask = Boolean(task.splitAgentPool) || (flow?.subtasks ?? []).some((subtask) => subtask.parentSubtaskId && !subtask.title.startsWith("转交："));
  const handoffSubtasks = flow?.subtasks ?? [];
  const successfulSubtaskStatuses = new Set(["done", "review"]);
  const subtaskById = new Map(handoffSubtasks.map((subtask) => [subtask.id, subtask]));
  const runnableSubtasks = handoffSubtasks.filter((subtask) => {
    if (!subtask.parentSubtaskId) return false;
    if (subtask.status !== "queued" && subtask.status !== "waiting") return false;
    return subtask.dependencyIds.every((id) => successfulSubtaskStatuses.has(subtaskById.get(id)?.status ?? ""));
  });
  const nextRunnableSubtask = runnableSubtasks[0] ?? null;
  const canDispatchNextSubtask = !isBusy && Boolean(nextRunnableSubtask) && handoffCandidates.length > 0;
  const plannedSubtasks = handoffSubtasks.filter((subtask) => subtask.parentSubtaskId);
  const pendingPlanStatuses = new Set(["queued", "waiting", "running", "needs_approval"]);
  const hasPendingPlannedSubtasks = plannedSubtasks.some((subtask) => pendingPlanStatuses.has(subtask.status));
  const agentDescriptor = agents.find((agent) => agent.id === task.agentId) ?? null;
  const failoverPolicy = task.failoverPolicy ?? DEFAULT_FAILOVER_POLICY;
  const coordinator = coordinatorSummary(task.failoverPolicy);
  const canPickCurrentModel = Boolean(agentDescriptor && agentDescriptor.kind !== "mock");
  async function saveFailoverPolicy(policy: TaskFailoverPolicy) {
    const updated = await api.setTaskFailoverPolicy(taskId, policy);
    setTask(updated);
    onTaskChanged();
  }
  const agentName = agentNameOf(agentNames, task);
  const agentChipName = agentDescriptor?.role
    ? `${agentDescriptor.role.icon ? `${agentDescriptor.role.icon} ` : ""}${agentDescriptor.name}（${agentDescriptor.role.baseAgentName}）`
    : agentName;
  const disconnectedNote = agentDescriptor?.disconnected ? "（已断开）" : "";
  const supportsMcp = Boolean(agentDescriptor?.supportsMcp);
  const handoffTarget = agents.find((agent) => agent.id === agentHandoffAgentId) ?? null;

  async function stop() {
    setStopping(true);
    try {
      await api.stopTask(taskId);
      refreshLiveState();
    } catch (err) {
      void errorDialog(err);
    } finally {
      setStopping(false);
    }
  }

  async function toggleAutoAdvance() {
    if (!task) return;
    setTogglingAutoAdvance(true);
    try {
      const updated = await api.setAutoAdvancePlan(taskId, !task.autoAdvancePlan);
      setTask(updated);
      onTaskChanged();
    } catch (err) {
      void errorDialog(err);
    } finally {
      setTogglingAutoAdvance(false);
    }
  }

  function openTitleEditor() {
    if (!task) return;
    setTitleDraft(task.title);
    setTitleError(null);
    setEditingTitle(true);
    window.setTimeout(() => {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }, 0);
  }

  function cancelTitleEditor() {
    skipTitleBlurSaveRef.current = true;
    setEditingTitle(false);
    setTitleDraft(task?.title ?? "");
    setTitleError(null);
  }

  async function saveTitle() {
    if (!task || renamingTitleRef.current) return;
    const nextTitle = titleDraft.trim();
    if (!nextTitle) {
      setTitleError("任务名称不能为空");
      window.setTimeout(() => titleInputRef.current?.focus(), 0);
      return;
    }
    if (nextTitle === task.title) {
      setEditingTitle(false);
      setTitleError(null);
      return;
    }
    renamingTitleRef.current = true;
    setRenamingTitle(true);
    setTitleError(null);
    try {
      const updated = await api.renameTask(task.id, nextTitle);
      setTask(updated);
      onTaskChanged();
      setEditingTitle(false);
    } catch (err) {
      setTitleError(err instanceof ApiError ? err.message : "改名失败");
      window.setTimeout(() => titleInputRef.current?.focus(), 0);
    } finally {
      renamingTitleRef.current = false;
      setRenamingTitle(false);
    }
  }

  function openTaskAction(action: TaskActionKey) {
    setActiveTaskAction(action);
    setTaskActionNote("");
  }

  function closeTaskAction() {
    setActiveTaskAction(null);
    setTaskActionNote("");
  }

  /** 点一下就重试，不弹说明框：服务端会让 Agent 按之前的对话接着做；想补充要求直接在下面输入框发消息。 */
  async function retry() {
    closeTaskAction();
    setRetrying(true);
    try {
      const action = await api.retryTask(taskId);
      setRecoveryActions((prev) => [...prev, action]);
      const updated = await api.getTask(taskId);
      setTask(updated);
      onTaskChanged();
      void refreshFlow();
      void refreshRecoveryActions();
      // 重试后 Agent 马上接着跑：回到对话页看它做什么（重试记录在「更多视图 → 恢复」里）
      setTab("chat");
    } catch (err) {
      void errorDialog(err);
    } finally {
      setRetrying(false);
    }
  }

  async function handoff(note: string) {
    setHandoffing(true);
    try {
      const action = await api.handoffTask(taskId, note);
      setRecoveryActions((prev) => [...prev, action]);
      const updated = await api.getTask(taskId);
      setTask(updated);
      onTaskChanged();
      void refreshFlow();
      void refreshRecoveryActions();
      setTab("recovery");
    } catch (err) {
      void errorDialog(err);
    } finally {
      setHandoffing(false);
    }
  }

  /** 换目标 Agent：模型立刻换成那个 Agent 的默认模型，再去拉它的模型列表。 */
  function selectHandoffAgent(agentId: string) {
    setAgentHandoffAgentId(agentId);
    const target = agents.find((agent) => agent.id === agentId) ?? null;
    setAgentHandoffModel(target?.defaultModel ?? "");
    setAgentHandoffModelOptions([]);
    if (!target?.supportsModelSelection) return;
    setLoadingHandoffModels(true);
    api
      .listModels(target.id)
      .then((options) => {
        setAgentHandoffModelOptions((current) => (agentId === target.id ? options : current));
      })
      .catch(() => setAgentHandoffModelOptions([]))
      .finally(() => setLoadingHandoffModels(false));
  }

  function openAgentHandoff() {
    const preferred = manualTargets.find((agent) => agent.id !== task?.agentId)?.id ?? manualTargets[0]?.id ?? "";
    selectHandoffAgent(preferred);
    setAgentHandoffSubtaskId("");
    setAgentHandoffPrompt("");
    setShowSubtaskDispatch(false);
    setShowAgentHandoff(true);
  }

  async function dispatchAgentHandoff(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const prompt = agentHandoffPrompt.trim();
    if (!agentHandoffAgentId) return; // 说明可以不写，服务端会带上之前的对话并补一句默认的话
    setDispatchingAgentHandoff(true);
    try {
      await api.dispatchAgentHandoff(taskId, {
        agentId: agentHandoffAgentId,
        prompt,
        subtaskId: agentHandoffSubtaskId || null,
        model: agentHandoffModel.trim() || null,
      });
      const updated = await api.getTask(taskId);
      setTask(updated);
      onTaskChanged();
      void refreshFlow();
      setShowAgentHandoff(false);
      setTab("flow");
    } catch (err) {
      void errorDialog(err);
    } finally {
      setDispatchingAgentHandoff(false);
    }
  }

  function openSubtaskDispatch() {
    if (!nextRunnableSubtask) return;
    const assignedAgent = nextRunnableSubtask.assignedAgentId;
    const preferred =
      (assignedAgent && handoffCandidates.some((agent) => agent.id === assignedAgent) ? assignedAgent : null) ??
      handoffCandidates.find((agent) => agent.id === task?.agentId)?.id ??
      handoffCandidates[0]?.id ??
      "";
    setSubtaskDispatchAgentId(preferred);
    setSubtaskDispatchPrompt("");
    setShowAgentHandoff(false);
    setShowSubtaskDispatch(true);
  }

  async function dispatchNextSubtask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!subtaskDispatchAgentId || !nextRunnableSubtask) return;
    setDispatchingSubtask(true);
    try {
      await api.dispatchNextSubtask(taskId, {
        agentId: subtaskDispatchAgentId,
        prompt: subtaskDispatchPrompt.trim() || null,
      });
      const updated = await api.getTask(taskId);
      setTask(updated);
      onTaskChanged();
      void refreshFlow();
      setShowSubtaskDispatch(false);
      setTab("flow");
    } catch (err) {
      void errorDialog(err);
    } finally {
      setDispatchingSubtask(false);
    }
  }

  async function approveReview(note: string) {
    setApprovingReview(true);
    try {
      const decision = await api.approveTaskReview(taskId, note);
      setReviewDecisions((prev) => [...prev, decision]);
      const updated = await api.getTask(taskId);
      setTask(updated);
      onTaskChanged();
      void refreshFlow();
      void refreshMemories();
      void refreshReviewDecisions();
      // 在对话页点的就留在对话页，上面的状态会变成「已完成」
      if (tab !== "chat") setTab("review");
    } catch (err) {
      void errorDialog(err);
    } finally {
      setApprovingReview(false);
    }
  }

  async function requestChanges(note: string) {
    if (!note) {
      void alertDialog("写清楚哪里需要修改，Agent 会按这条意见继续改。", { title: "还没填修改说明" });
      return;
    }
    setRequestingChanges(true);
    try {
      const decision = await api.requestTaskChanges(taskId, note);
      setReviewDecisions((prev) => [...prev, decision]);
      const updated = await api.getTask(taskId);
      setTask(updated);
      onTaskChanged();
      void refreshFlow();
      void refreshRecoveryActions();
      void refreshReviewDecisions();
      setTab("review");
    } catch (err) {
      void errorDialog(err);
    } finally {
      setRequestingChanges(false);
    }
  }

  /** 改动页的逐行意见：待复核时按「要求修改」发（进验收记录），运行中排队，其它时候直接发消息。发完回到对话看 Agent 改。 */
  async function sendDiffComments(message: string) {
    const current = task!;
    if (current.status === "review") {
      const decision = await api.requestTaskChanges(taskId, message);
      setReviewDecisions((prev) => [...prev, decision]);
      setTask(await api.getTask(taskId));
      void refreshFlow();
      void refreshRecoveryActions();
    } else if (current.status === "running" || current.status === "needs_approval") {
      await api.enqueueMessage(taskId, message);
    } else {
      await api.sendMessage(taskId, message);
    }
    onTaskChanged();
    refreshLiveState();
    setTab("chat");
  }

  async function submitTaskAction(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeTaskAction) return;
    const note = taskActionNote.trim();
    try {
      if (activeTaskAction === "approve") await approveReview(note);
      if (activeTaskAction === "changes") await requestChanges(note);
      if (activeTaskAction === "human") await handoff(note);
      closeTaskAction();
    } catch {
      // Individual handlers surface their own errors.
    }
  }

  function openWorkspaceSwitch() {
    setTargetWorkspaceId(task?.workspaceId ?? "");
    setShowWorkspaceSwitch(true);
  }

  const activeActionMeta =
    activeTaskAction === "approve"
      ? { title: "验收通过", hint: "可以补充验收说明，也可以直接确认通过。", placeholder: "例如：结果符合要求，可以收尾。", required: false }
      : activeTaskAction === "changes"
        ? { title: "要求修改", hint: "写清楚哪里不满意，Agent 会按这条意见继续修改。", placeholder: "例如：只修 UI 对齐，不要改后端逻辑。", required: true }
        : activeTaskAction === "human"
          ? { title: "转人工", hint: "任务会暂停给人处理，不会交给其他 Agent。说明可留空。", placeholder: "例如：需要我手动检查登录状态后再继续。", required: false }
          : null;
  const actionSubmitting = approvingReview || requestingChanges || retrying || handoffing;

  async function changeWorkspace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!task || !targetWorkspaceId || targetWorkspaceId === task.workspaceId) {
      setShowWorkspaceSwitch(false);
      return;
    }
    const nextWorkspace = workspaces.find((w) => w.id === targetWorkspaceId);
    const confirmed =
      hasWorkspaceBoundHistory &&
      (await confirmDialog("这个任务已有运行记录或对话。切换工作区只影响后续消息，不会迁移历史产物、文件记录和 Diff。", {
        title: `切换到「${nextWorkspace?.name ?? "新工作区"}」？`,
        confirmText: "切换",
      }));
    if (hasWorkspaceBoundHistory && !confirmed) return;
    setChangingWorkspace(true);
    try {
      const updated = await api.changeTaskWorkspace(task.id, { workspaceId: targetWorkspaceId, confirmed });
      setTask(updated);
      setMessages(await api.listMessages(task.id));
      void refreshFlow();
      onTaskChanged();
      setShowWorkspaceSwitch(false);
      setTab("chat");
    } catch (err) {
      void errorDialog(err);
    } finally {
      setChangingWorkspace(false);
    }
  }

  const taskActionPanel = activeActionMeta && (
        <form className="task-action-panel" onSubmit={submitTaskAction}>
          <div className="task-action-copy">
            <strong>{activeActionMeta.title}</strong>
            <span>{activeActionMeta.hint}</span>
          </div>
          <textarea
            className="field"
            rows={1}
            value={taskActionNote}
            onChange={(event) => setTaskActionNote(event.target.value)}
            placeholder={activeActionMeta.placeholder}
            autoFocus
          />
          <div className="task-action-buttons">
            <button className="btn btn-primary btn-sm" type="submit" disabled={actionSubmitting || (activeActionMeta.required && !taskActionNote.trim())}>
              {actionSubmitting ? "提交中..." : "确认"}
            </button>
            <button className="btn btn-ghost btn-sm" type="button" onClick={closeTaskAction} disabled={actionSubmitting}>
              取消
            </button>
          </div>
        </form>
  );

  return (
    <div className="detail-pane">
      {loadError && <div className="page-load-warning" role="status"><span>{loadError}</span><button className="btn btn-sm" onClick={() => void loadAll()}>重试</button></div>}
      <div className="detail-header">
        <div className="title-row">
          <button className="btn btn-ghost btn-sm back-btn" onClick={onBack}>
            ← 返回
          </button>
          {onShowList && (
            <button className="list-expand-btn" type="button" aria-label="展开任务列表" title="展开任务列表" onClick={onShowList}>
              <PanelLeftOpen size={16} />
            </button>
          )}
          {editingTitle ? (
            <div className="task-title-editor">
              <input
                ref={titleInputRef}
                className="field"
                value={titleDraft}
                disabled={renamingTitle}
                onChange={(event) => setTitleDraft(event.target.value)}
                onBlur={() => {
                  if (skipTitleBlurSaveRef.current) {
                    skipTitleBlurSaveRef.current = false;
                    return;
                  }
                  void saveTitle();
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void saveTitle();
                  }
                  if (event.key === "Escape") {
                    cancelTitleEditor();
                  }
                }}
                aria-label="任务名称"
              />
              {renamingTitle && <span className="task-title-save-state">保存中...</span>}
              {titleError && <span className="task-title-error">{titleError}</span>}
            </div>
          ) : (
            <div className="task-title-display">
              <h2 onDoubleClick={openTitleEditor} title="双击重命名">
                {task.title}
              </h2>
            </div>
          )}
        </div>
        <div className="meta-row">
          <StatusBadge status={task.status} notStarted={task.notStarted} autoRetry={task.autoRetry} />
          {/* 点一下在下面展开下拉，不弹新窗口 */}
          {handoffCandidates.length > 0 ? (
            <Dropdown
              className="agent-meta-chip"
              open={showAgentHandoff}
              onOpenChange={(open) => (open ? (canAgentHandoff ? openAgentHandoff() : setShowAgentHandoff(true)) : setShowAgentHandoff(false))}
              label={<>{isSplitTask ? "管家" : "Agent"}：{agentChipName}{disconnectedNote}{coordinator.agents > 0 ? " · 失败自动换" : ""}</>}
              title="总管家失败时能换的 Agent；也可以现在手动换一个"
            >
              {/* 手动换放上面，直接能用；失败自动换平时收起来 */}
              {canAgentHandoff ? (
                <form className="agent-handoff-panel" onSubmit={dispatchAgentHandoff}>
                  <div className="agent-handoff-head">
                    <strong>切换 Agent</strong>
                    <button className="btn btn-ghost btn-sm" type="button" onClick={() => setShowAgentHandoff(false)}>
                      关闭
                    </button>
                  </div>
                  <div className="agent-handoff-grid">
                    <label>
                      <span>目标 Agent</span>
                      <select className="field" value={agentHandoffAgentId} onChange={(event) => selectHandoffAgent(event.target.value)}>
                        {manualTargets.map((agent) => (
                          <option key={agent.id} value={agent.id}>
                            {agent.name} ({agent.kind})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>模型</span>
                      {handoffTarget?.supportsModelSelection ? (
                        <select className="field" value={agentHandoffModel} onChange={(event) => setAgentHandoffModel(event.target.value)} disabled={loadingHandoffModels}>
                          <option value="">{loadingHandoffModels ? "加载中…" : `默认（${handoffTarget.name} 自己决定）`}</option>
                          {agentHandoffModel && !agentHandoffModelOptions.some((option) => option.id === agentHandoffModel) && (
                            <option value={agentHandoffModel}>{agentHandoffModel}</option>
                          )}
                          {agentHandoffModelOptions.map((option) => (
                            <option key={option.id} value={option.id}>
                              {option.label}
                              {option.id === handoffTarget.defaultModel ? "（默认）" : ""}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          className="field"
                          value={agentHandoffModel}
                          onChange={(event) => setAgentHandoffModel(event.target.value)}
                          placeholder={handoffTarget ? `留空用 ${handoffTarget.name} 的默认模型` : "留空用默认模型"}
                        />
                      )}
                    </label>
                    <label>
                      <span>子任务</span>
                      <select className="field" value={agentHandoffSubtaskId} onChange={(event) => setAgentHandoffSubtaskId(event.target.value)}>
                        <option value="">自动创建</option>
                        {handoffSubtasks.map((subtask) => (
                          <option key={subtask.id} value={subtask.id}>
                            {subtask.title}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <label className="agent-handoff-prompt">
                    <span>说明</span>
                    <textarea
                      className="field"
                      rows={3}
                      value={agentHandoffPrompt}
                      onChange={(event) => setAgentHandoffPrompt(event.target.value)}
                      placeholder="可以不写：会带上之前的对话，接手的 Agent 接着做"
                    />
                  </label>
                  <div className="agent-handoff-actions">
                    <button className="btn btn-primary btn-sm" type="submit" disabled={!agentHandoffAgentId || dispatchingAgentHandoff}>
                      {dispatchingAgentHandoff ? "切换中..." : "切换并接着做"}
                    </button>
                  </div>
                </form>
              ) : (
                <p className="manual-switch-note">{isBusy ? "任务还在运行，暂停或跑完后才能手动换。" : "没有连上的底座，暂时换不了。"}</p>
              )}
              <details className="failover-fold">
                <summary>失败自动换{coordinator.agents > 0 ? `（已勾 ${coordinator.agents} 个）` : "（没开）"}</summary>
                <CoordinatorAgentPanel policy={failoverPolicy} agents={failoverAgents} currentAgentId={task.agentId} onSave={saveFailoverPolicy} />
              </details>
            </Dropdown>
          ) : (
            <span className="agent-meta-chip">{isSplitTask ? "管家" : "Agent"}：{agentChipName}{disconnectedNote}</span>
          )}
          {task.subAgentId && <span>子 Agent：{task.subAgentId}</span>}
          {(canPickCurrentModel || handoffCandidates.length > 0) && (
            <Dropdown
              className="agent-meta-chip"
              open={showModelSwitch}
              onOpenChange={setShowModelSwitch}
              label={
                <>
                  {isSplitTask ? "管家模型" : "模型"}：{canPickCurrentModel ? task.model || (agentDescriptor?.defaultModel ? `默认（${agentDescriptor.defaultModel}）` : "默认") : "默认"}
                  {coordinator.models > 0 ? ` · 候补 ${coordinator.models} 个` : ""}
                </>
              }
              title="这一轮用的模型；失败时能换的模型（可多选）"
            >
              <CoordinatorModelPanel
                policy={failoverPolicy}
                agents={failoverAgents}
                currentAgent={agentDescriptor}
                currentModel={task.model ?? null}
                onUseNow={async (model) => {
                  const updated = await api.setTaskModel(task.id, model);
                  setTask(updated);
                  onTaskChanged();
                }}
                onSave={saveFailoverPolicy}
              />
            </Dropdown>
          )}
          {isSplitTask && failoverAgents.length > 0 && <TaskPoolChips policy={failoverPolicy} agents={failoverAgents} onSave={saveFailoverPolicy} />}
          {task.budgetLimitCny && <span>预算：¥{task.budgetLimitCny}</span>}
          {workspaceCandidates.length > 1 && !isBusy ? (
            <Dropdown
              className="workspace-meta-chip"
              open={showWorkspaceSwitch}
              onOpenChange={(open) => (open ? openWorkspaceSwitch() : setShowWorkspaceSwitch(false))}
              label={<>工作区：{workspace?.name ?? "未知工作区"}</>}
              title="换工作区（只影响之后的执行）"
            >
                <form className="workspace-switch-panel" onSubmit={changeWorkspace}>
                  <div className="workspace-switch-copy">
                    <strong>切换工作区</strong>
                    <span>只影响后续 Agent 执行位置，历史记录不会迁移。</span>
                  </div>
                  <select className="field" value={targetWorkspaceId} onChange={(event) => setTargetWorkspaceId(event.target.value)}>
                    {workspaceCandidates.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name} - {w.path}
                      </option>
                    ))}
                  </select>
                  <button className="btn btn-primary btn-sm" type="submit" disabled={changingWorkspace || !targetWorkspaceId || targetWorkspaceId === task.workspaceId}>
                    {changingWorkspace ? "切换中..." : "确认切换"}
                  </button>
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => setShowWorkspaceSwitch(false)}>
                    取消
                  </button>
                </form>
            </Dropdown>
          ) : (
            <span className="workspace-meta-chip">工作区：{workspace?.name ?? "未知工作区"}</span>
          )}
          {task.permissionMode !== "supervised" && (
            <span style={{ color: task.permissionMode === "full" ? "var(--danger)" : "var(--warning)" }}>
              {task.permissionMode === "full" ? "完全访问权限" : "帮我批准"}
            </span>
          )}
          {task.planMode && <span className="plan-mode-chip">计划模式</span>}
          {hasPendingPlannedSubtasks && (
            <span className={`auto-advance-chip ${task.autoAdvancePlan ? "running" : "paused"}`}>
              {task.autoAdvancePlan
                ? `自动执行中${nextRunnableSubtask ? ` · 下一步「${nextRunnableSubtask.title}」` : ""}`
                : "自动执行已暂停"}
              <button className="meta-inline-button" type="button" onClick={toggleAutoAdvance} disabled={togglingAutoAdvance}>
                {task.autoAdvancePlan ? "暂停" : "恢复"}
              </button>
            </span>
          )}
        </div>
      </div>




      {showSubtaskDispatch && nextRunnableSubtask && (
        <form className="agent-handoff-panel subtask-dispatch-panel" onSubmit={dispatchNextSubtask}>
          <div className="agent-handoff-head">
            <strong>执行下个子任务</strong>
            <button className="btn btn-ghost btn-sm" type="button" onClick={() => setShowSubtaskDispatch(false)}>
              关闭
            </button>
          </div>
          <div className="subtask-dispatch-target">
            <span>子任务</span>
            <strong title={nextRunnableSubtask.title}>{nextRunnableSubtask.title}</strong>
          </div>
          <div className="agent-handoff-grid">
            <label>
              <span>目标 Agent</span>
              <select className="field" value={subtaskDispatchAgentId} onChange={(event) => setSubtaskDispatchAgentId(event.target.value)}>
                {handoffCandidates.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name} ({agent.kind})
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>依赖</span>
              <input className="field" value={nextRunnableSubtask.dependencyIds.length ? `${nextRunnableSubtask.dependencyIds.length} 已满足` : "无依赖"} readOnly />
            </label>
          </div>
          <label className="agent-handoff-prompt">
            <span>说明</span>
            <textarea
              className="field"
              rows={3}
              value={subtaskDispatchPrompt}
              onChange={(event) => setSubtaskDispatchPrompt(event.target.value)}
              placeholder="补充执行约束（可留空）"
            />
          </label>
          <div className="agent-handoff-actions">
            <button className="btn btn-primary btn-sm" type="submit" disabled={!subtaskDispatchAgentId || dispatchingSubtask}>
              {dispatchingSubtask ? "派发中..." : "派发子任务"}
            </button>
          </div>
        </form>
      )}


      <div className="tabs">
        <div className="tab-strip">
          <TabButton active={tab === "chat"} onClick={() => setTab("chat")} label="对话" />
          <TabButton active={tab === "flow"} onClick={() => setTab("flow")} label="流程" />
          <TabButton active={tab === "files"} onClick={() => setTab("files")} label="文件" />
          {/* 资源直接放在文件后面，数字是这个任务能用的个数 */}
          <TabButton active={tab === "mcp"} onClick={() => setTab("mcp")} label="MCP" count={resources?.mcpServers.length} quiet />
          <TabButton active={tab === "tools"} onClick={() => setTab("tools")} label="工具" count={resources?.tools.length} quiet />
          <TabButton active={tab === "skills"} onClick={() => setTab("skills")} label="Skill" count={resources?.skills.length} quiet />
          <TabButton active={tab === "knowledge"} onClick={() => setTab("knowledge")} label="知识库" count={resources?.knowledgeGroups.length} quiet />
          {/* 验收、Diff、审批收进「更多视图」；有待审批时下拉框本身就写出来，不会被藏住 */}
          <select
            className={`field tab-group-select${MORE_TABS.includes(tab) ? " active" : ""}${pendingApprovals ? " attention" : ""}`}
            aria-label="更多任务视图"
            value={MORE_TABS.includes(tab) ? tab : ""}
            onChange={(event) => setTab(event.target.value as typeof tab)}
          >
            <option value="" disabled>{pendingApprovals ? `更多视图 · ${pendingApprovals} 待审批` : "更多视图"}</option>
            <option value="review">验收</option>
            <option value="diff">Diff</option>
            <option value="approvals">{pendingApprovals ? `审批 · ${pendingApprovals} 待处理` : "审批"}</option>
            <option value="recovery">恢复</option>
            <option value="memory">记忆</option>
            <option value="events">事件</option>
            <option value="terminal">终端</option>
            {supportsUsageTab && <option value="usage">用量</option>}
          </select>
        </div>

      </div>

      {activeTaskAction === "changes" && taskActionPanel}

      {tab !== "approvals" && pendingApprovalList.length > 0 && (
        <section className="approval-popup" role="alert">
          <div className="approval-popup-head">
            <strong>
              {agentName} {pendingApprovalList[0].questions?.length ? "在问你问题" : "在等你批准"}
              {pendingApprovalList.length > 1 ? `（还有 ${pendingApprovalList.length - 1} 条排队）` : ""}
            </strong>
            <button className="btn btn-ghost btn-sm" type="button" onClick={() => setTab("approvals")}>
              查看全部审批
            </button>
          </div>
          <ApprovalCard key={pendingApprovalList[0].id} approval={pendingApprovalList[0]} />
        </section>
      )}

      <div className={`tab-content ${tab === "chat" ? "chat-tab-content" : tab === "flow" ? "flow-tab-content" : ""}`}>
        {tab === "chat" && (
          <ChatTab
            taskId={taskId}
            agent={{ name: agentName, kind: agentDescriptor?.kind ?? task.agentKind }}
            messages={messages}
            queue={queue}
            status={task.status}
            onMessageSent={refreshLiveState}
            onPause={stop}
            pausing={stopping}
            responseActions={(canRetry || canHandoff) ? <>
              {autoRetry
                ? <p className="chat-failure-note" role="status">
                    没做完：{autoRetry.reason}。{new Date(autoRetry.at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 左右自动重试（第 {autoRetry.attempt}/{autoRetry.max} 次）
                  </p>
                : failureReason && <p className="chat-failure-note failed" role="status">没做完：{failureReason}</p>}
              <div className="chat-response-actions" role="group" aria-label="任务回复操作">
                {canReview && <button className="chat-response-action approve" type="button" onClick={() => openTaskAction("approve")} disabled={actionSubmitting} title="结果没问题，把任务标成已完成">
                  <CircleCheck size={15} aria-hidden="true" />{approvingReview ? "提交中…" : "验收通过"}
                </button>}
                {canRetry && <button className="chat-response-action" type="button" onClick={() => void retry()} disabled={actionSubmitting} title="马上按上面的对话重试，不用填说明">
                  <RotateCcw size={15} aria-hidden="true" />{retrying ? "重试中…" : autoRetry ? "马上重试" : "重试"}
                </button>}
                {autoRetry && <button className="chat-response-action" type="button" onClick={() => void stop()} disabled={stopping || actionSubmitting} title="不再自动重试，这个任务算失败">
                  <X size={15} aria-hidden="true" />{stopping ? "取消中…" : "取消自动重试"}
                </button>}
                {task.status === "failed" && <button className="chat-response-action" type="button" onClick={() => setTab("flow")}>
                  <RotateCcw size={15} aria-hidden="true" />改用其他 Agent / 模型
                </button>}
                {canHandoff && <button className="chat-response-action" type="button" onClick={() => openTaskAction("human")} disabled={actionSubmitting} title="暂停任务并交给人工处理">
                  <UserRound size={15} aria-hidden="true" />{handoffing ? "处理中…" : "转人工"}
                </button>}
              </div>
              {(activeTaskAction === "human" || (activeTaskAction === "approve" && canReview)) && taskActionPanel}
            </> : null}
            planMode={task.planMode}
            planModeSince={task.planModeSince}
            role={agentDescriptor?.role ? { roleId: agentDescriptor.role.roleId, name: agentDescriptor.name } : null}
            liveEvents={terminalEvents}
            drafts={drafts}
            changedFiles={changedFiles}
            onPreviewFile={openPreview}
            planEnforced={Boolean(agentDescriptor?.enforcesPlanMode)}
            onSetPlanMode={async (enabled) => {
              setTask(await api.setTaskPlanMode(taskId, enabled));
              onTaskChanged();
            }}
            onApprovePlan={async () => {
              setTask(await api.approveTaskPlan(taskId));
              onTaskChanged();
              refreshLiveState();
            }}
          />
        )}
        {(tab === "mcp" || tab === "tools" || tab === "skills" || tab === "knowledge") && (
          <ResourcesTab
            kind={tab}
            resources={resources}
            error={resourcesError}
            supportsMcp={supportsMcp}
            agentName={agentName}
            onOpenWorkspace={onOpenWorkspace}
          />
        )}
        {tab === "flow" && (
          <Suspense fallback={<div className="workspace-loading">正在加载流程图…</div>}>
            <FlowTab snapshot={flow} agents={agents} agentNames={agentNames} actions={(canReview || canDispatchNextSubtask) ? <>
              {canReview && <button className="btn btn-primary btn-sm" onClick={() => openTaskAction("approve")} disabled={approvingReview}>
                验收通过
              </button>}
              {canDispatchNextSubtask && <button className="btn btn-primary btn-sm" onClick={openSubtaskDispatch} disabled={dispatchingSubtask}>
                执行下个子任务
              </button>}
              {activeTaskAction === "approve" && taskActionPanel}
            </> : null} />
          </Suspense>
        )}
        {tab === "review" && <ReviewTab decisions={reviewDecisions} runs={flow?.runs ?? []} />}
        {tab === "recovery" && <RecoveryTab actions={recoveryActions} runs={flow?.runs ?? []} />}
        {tab === "memory" && <MemoryTab memories={memories} />}
        {tab === "events" && <EventsTab events={events} />}
        {tab === "terminal" && <TerminalTab text={terminalText} />}
        {tab === "files" && (
          <FilesTab
            view={filesView}
            onView={setFilesView}
            files={files}
            groups={imageGroups}
            wall={wall}
            picked={picked}
            backdrop={backdrop}
            onBackdrop={setBackdrop}
            onTogglePick={togglePicked}
            onClearPicks={() => setPicks([])}
            onUsePicks={() => bringIntoComposer(picked)}
            onOpenDiff={() => setTab("diff")}
            onPreview={openPreview}
          />
        )}
        {tab === "diff" && <DiffTab taskId={taskId} files={files} status={task.status} onSend={sendDiffComments} />}
        {tab === "approvals" && <ApprovalsTab approvals={approvals} agentNames={agentNames} workspaces={workspaces} />}
        {tab === "usage" && <UsageTab taskId={taskId} />}
      </div>
      {previewPath && (
        <FilePreview
          taskId={taskId}
          path={previewPath}
          onClose={() => setPreviewPath(null)}
          gallery={
            isImagePath(previewPath)
              ? {
                  paths: wallPaths,
                  links: wall.links ?? NO_LINKS,
                  brokenUrls: wall.brokenUrls,
                  picked,
                  backdrop,
                  onBackdrop: setBackdrop,
                  onNavigate: setPreviewPath,
                  onTogglePick: togglePicked,
                  onUse: bringIntoComposer,
                  onBroken: wall.reportBroken,
                }
              : undefined
          }
        />
      )}
    </div>
  );
}

/** 收进「更多视图」下拉框的页面 */
const MORE_TABS: string[] = ["review", "diff", "approvals", "recovery", "memory", "events", "terminal", "usage"];

/** quiet：数字只是个数（资源），用淡色，不像待办那样醒目 */
function TabButton({ active, onClick, label, count, quiet }: { active: boolean; onClick: () => void; label: string; count?: number; quiet?: boolean }) {
  return (
    <button className={`tab-btn ${active ? "active" : ""}`} type="button" onClick={onClick}>
      {label}
      {!!count && <span className={`badge${quiet ? " badge-quiet" : ""}`}>{count}</span>}
    </button>
  );
}
