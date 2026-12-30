import { useCallback, useEffect, useMemo, useState } from "react";
import { api, UNAUTHORIZED_EVENT } from "./api/client";
import { Login } from "./pages/Login";
import { NavRail, BottomNav, isResourceView, type NavView } from "./components/NavRail";
import { ResourceTabs } from "./components/ResourceTabs";
import { CatalogPanel } from "./components/CatalogPanel";
import { SettingsPanel } from "./components/SettingsPanel";
import { NOTIFICATIONS_CHANGED_EVENT } from "./components/NotificationCenter";
import { ApprovalAlerts } from "./components/ApprovalAlerts";
import { Dashboard } from "./components/Dashboard";
import { Sidebar } from "./components/Sidebar";
import { ChatList } from "./components/ChatList";
import { ChatDetail } from "./components/ChatDetail";
import { NewChatModal } from "./components/NewChatModal";
import { TaskList } from "./components/TaskList";
import type { Filter } from "./components/TaskList";
import { readListCollapsed, saveListCollapsed } from "./utils/taskListPrefs";
import { TaskDetail } from "./components/TaskDetail";
import { NewTaskModal } from "./components/NewTaskModal";
import { AgentConfigPanel } from "./components/AgentConfigPanel";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { AgentCreatePanel } from "./components/AgentCreatePanel";
import { OnboardingPanel } from "./components/OnboardingPanel";
import { WorkspaceDetailPanel } from "./components/WorkspaceDetailPanel";
import { ResourceCenter } from "./components/ResourceCenter";
import { useSSE } from "./hooks/useSSE";
import { useThemePreference } from "./hooks/useTheme";
import { agentNameMap } from "./utils/agentLabels";
import { leavePage } from "./utils/unsavedChanges";
import { RolePanel } from "./components/RolePanel";
import { AutomationsView } from "./components/AutomationsView";
import { UsageView } from "./components/UsageView";
import { CommandPalette } from "./components/CommandPalette";
import type {
  AgentDescriptor,
  AgentRole,
  ChatConversation,
  Host,
  Task,
  TaskStatus,
  Workspace,
} from "./api/types";

type OnboardingStepId = "doctor" | "migration" | "machine" | "agents" | "startup" | "test" | "finish";
const ONBOARDING_SEEN_KEY = "xgent-hub:onboarding-seen:v1";
// 角色编辑器借用 selectedAgentId 打开（"role-editor:<id>" 或 "role-editor:new"），这样所有"关掉详情"的地方都不用再多管一个状态。
const ROLE_EDITOR_PREFIX = "role-editor:";
const ONBOARDING_STEPS = new Set<OnboardingStepId>(["doctor", "migration", "machine", "agents", "startup", "test", "finish"]);

function hasSeenOnboarding(): boolean {
  try {
    return window.localStorage.getItem(ONBOARDING_SEEN_KEY) === "true";
  } catch {
    return true;
  }
}

function markOnboardingSeen(): void {
  try {
    window.localStorage.setItem(ONBOARDING_SEEN_KEY, "true");
  } catch {
    // localStorage 不可用时静默失败
  }
}

function readOnboardingDeepLink(): OnboardingStepId | null {
  try {
    const params = new URLSearchParams(window.location.search);
    const view = params.get("view");
    const step = params.get("step");
    if (view !== "onboarding") return null;
    if (step && ONBOARDING_STEPS.has(step as OnboardingStepId)) return step as OnboardingStepId;
    return "doctor";
  } catch {
    return null;
  }
}

function clearOnboardingDeepLink(): void {
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete("view");
    url.searchParams.delete("step");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // URL rewriting is best-effort.
  }
}

export default function App() {
  // 开着哪一页都跟着系统换亮暗，不用先进设置页
  useThemePreference();
  const [sessionChecked, setSessionChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [requiresToken, setRequiresToken] = useState(true);

  useEffect(() => {
    api
      .getSession()
      .then((s) => {
        setAuthenticated(s.authenticated);
        setRequiresToken(s.requiresToken);
      })
      .finally(() => setSessionChecked(true));
  }, []);

  useEffect(() => {
    const onUnauthorized = () => setAuthenticated(false);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  if (!sessionChecked) return null;
  if (requiresToken && !authenticated) {
    return <Login onLoggedIn={() => setAuthenticated(true)} />;
  }
  return <DashboardShell />;
}

function DashboardShell() {
  const [agents, setAgents] = useState<AgentDescriptor[]>([]);
  const [roles, setRoles] = useState<AgentRole[]>([]);
  const agentNames = useMemo(() => agentNameMap(agents, roles), [agents, roles]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [hosts, setHosts] = useState<Host[]>([]);
  const [chats, setChats] = useState<ChatConversation[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [filter, setFilter] = useState<Filter>("all");
  const [listCollapsed, setListCollapsed] = useState(() => readListCollapsed("tasks"));
  const [chatListCollapsed, setChatListCollapsed] = useState(() => readListCollapsed("chats"));
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);
  const [showAgentCreator, setShowAgentCreator] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [onboardingInitialStep, setOnboardingInitialStep] = useState<OnboardingStepId>("doctor");
  const [showSetupPrompt, setShowSetupPrompt] = useState(false);
  const [initialDataReady, setInitialDataReady] = useState(false);
  const [showNewChat, setShowNewChat] = useState(false);
  // 新建任务弹窗：null 是没打开；从任务列表某个工作区组的「+」打开时带着那个工作区
  const [newTask, setNewTask] = useState<{ workspaceId?: string } | null>(null);
  const openNewTask = (workspaceId?: string) => setNewTask({ workspaceId });
  const [navView, setNavView] = useState<NavView>("dashboard");
  // 定时任务：跑完还没看的次数（左侧「定时」角标），以及服务端推送变化时让定时任务页重新拉数据。
  const [automationUnread, setAutomationUnread] = useState(0);
  const [automationVersion, setAutomationVersion] = useState(0);

  const refreshAgents = useCallback(() => {
    return Promise.all([api.listAgents().then(setAgents), api.listRoles().then(setRoles)]).catch(console.error);
  }, []);

  const refreshTasks = useCallback(() => {
    return api.listTasks().then(setTasks).catch(console.error);
  }, []);

  const refreshAutomationUnread = useCallback(() => {
    return api
      .automationUnreadCount()
      .then((result) => setAutomationUnread(result.count))
      .catch(() => {});
  }, []);

  const refreshChats = useCallback(() => {
    return api.listChats().then(setChats).catch(console.error);
  }, []);

  const refreshWorkspaces = useCallback(() => {
    return api.listWorkspaces().then(setWorkspaces).catch(console.error);
  }, []);

  useEffect(() => {
    // 登录要联网核对几秒：先用上次的结果把页面画出来，核对完的到了再换上
    api.listAgents({ quick: true }).then((list) => setAgents((current) => (current.length ? current : list))).catch(() => {});
    Promise.all([
      refreshAgents(),
      api.listHosts().then(setHosts).catch(console.error),
      refreshWorkspaces(),
      refreshChats(),
      refreshTasks(),
      refreshAutomationUnread(),
    ]).finally(() => setInitialDataReady(true));
  }, [refreshAgents, refreshChats, refreshTasks, refreshWorkspaces, refreshAutomationUnread]);

  useEffect(() => {
    if (!initialDataReady || hasSeenOnboarding()) return;
    if (tasks.length === 0) {
      markOnboardingSeen();
      setSelectedAgentId(null);
      setSelectedWorkspaceId(null);
      setSelectedChatId(null);
      setSelectedTaskId(null);
      setShowAgentCreator(false);
      setShowOnboarding(true);
      setNavView("agents");
      return;
    }
    setShowSetupPrompt(true);
  }, [initialDataReady, tasks.length]);

  useEffect(() => {
    if (!initialDataReady) return;
    const step = readOnboardingDeepLink();
    if (!step) return;
    markOnboardingSeen();
    setOnboardingInitialStep(step);
    setSelectedAgentId(null);
    setSelectedWorkspaceId(null);
    setSelectedChatId(null);
    setSelectedTaskId(null);
    setShowAgentCreator(false);
    setShowOnboarding(true);
    setShowSetupPrompt(false);
    setNavView("agents");
    clearOnboardingDeepLink();
  }, [initialDataReady]);

  // 断线重连后整体刷新一次：断线期间的任务状态变化不会补发。
  useSSE(
    `/api/dashboard/stream`,
    "dashboard_event",
    (event: { kind?: string }) => {
      if (event?.kind === "chat_changed") {
        refreshChats();
        return;
      }
      if (event?.kind === "automation_changed") {
        refreshAutomationUnread();
        setAutomationVersion((value) => value + 1);
        return;
      }
      refreshTasks();
    },
    () => {
      refreshTasks();
      refreshAutomationUnread();
      setAutomationVersion((value) => value + 1);
      refreshChats();
      refreshAgents();
    }
  );

  useEffect(() => {
    if (!chats.some((chat) => chat.status === "running")) return;
    const timer = window.setInterval(() => {
      refreshChats();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [chats, refreshChats]);

  // 打开了某个任务：它的通知都算看过了（左下角铃铛的未读数跟着变）。
  useEffect(() => {
    if (!selectedTaskId) return;
    api
      .markTaskNotificationsRead(selectedTaskId)
      .then((result) => {
        if (result.count > 0) window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED_EVENT));
      })
      .catch(() => undefined);
  }, [selectedTaskId]);

  // 切走之前都经过 leavePage：角色、工作区改了没保存时先问一句。点的就是正开着的那一项则不用问。
  function selectTask(id: string) {
    leavePage(() => showTask(id));
  }

  function showTask(id: string) {
    setSelectedTaskId(id);
    setSelectedChatId(null);
    setSelectedAgentId(null);
    setSelectedWorkspaceId(null);
    setShowAgentCreator(false);
    setShowOnboarding(false);
    setShowSetupPrompt(false);
    setNavView("tasks");
  }

  function selectChat(id: string) {
    leavePage(() => showChat(id));
  }

  function showChat(id: string) {
    setSelectedChatId(id);
    setSelectedTaskId(null);
    setSelectedAgentId(null);
    setSelectedWorkspaceId(null);
    setShowAgentCreator(false);
    setShowOnboarding(false);
    setShowSetupPrompt(false);
    setNavView("chats");
  }

  function openTasks(filterValue?: Filter) {
    setFilter(filterValue ?? "all");
    setNavView("tasks");
  }

  function changeNavView(view: NavView) {
    if (view === navView) return showNavView(view);
    leavePage(() => showNavView(view));
  }

  function showNavView(view: NavView) {
    setNavView(view);
    // 从侧边栏点「任务」看全部（工作台带进来的「只看某一种」不留着）
    if (view === "tasks") setFilter("all");
    if (view !== "chats") setSelectedChatId(null);
    if (view !== "tasks") setSelectedTaskId(null);
    if (view !== "agents") {
      setSelectedAgentId(null);
      setSelectedWorkspaceId(null);
      setShowAgentCreator(false);
      setShowOnboarding(false);
    }
    if (view !== "agents") setShowSetupPrompt(false);
  }

  function selectAgent(agentId: string) {
    // 自己建的 Agent（列表里的编号是 "role:<id>"）打开它的编辑页，不是底座的配置页
    const id = agentId.startsWith("role:") ? `${ROLE_EDITOR_PREFIX}${agentId.slice("role:".length)}` : agentId;
    if (id === selectedAgentId) return showAgent(id);
    leavePage(() => showAgent(id));
  }

  function showAgent(id: string) {
    setSelectedAgentId(id);
    setSelectedWorkspaceId(null);
    setSelectedChatId(null);
    setSelectedTaskId(null);
    setShowAgentCreator(false);
    setShowOnboarding(false);
    setShowSetupPrompt(false);
    setNavView("agents");
  }

  function createAgent() {
    leavePage(showAgentCreate);
  }

  function showAgentCreate() {
    setSelectedAgentId(null);
    setSelectedWorkspaceId(null);
    setSelectedChatId(null);
    setSelectedTaskId(null);
    setShowAgentCreator(true);
    setShowOnboarding(false);
    setShowSetupPrompt(false);
    setNavView("agents");
  }

  function openOnboarding(step: OnboardingStepId = "doctor") {
    leavePage(() => showOnboardingPage(step));
  }

  function showOnboardingPage(step: OnboardingStepId) {
    markOnboardingSeen();
    setOnboardingInitialStep(step);
    setShowSetupPrompt(false);
    setSelectedAgentId(null);
    setSelectedWorkspaceId(null);
    setSelectedChatId(null);
    setSelectedTaskId(null);
    setShowAgentCreator(false);
    setShowOnboarding(true);
    setNavView("agents");
  }

  function handleTaskDeleted(deletedTaskId?: string) {
    if (!deletedTaskId || selectedTaskId === deletedTaskId) setSelectedTaskId(null);
    setNavView("tasks");
    refreshTasks();
  }

  function handleChatDeleted(deletedChatId?: string) {
    if (!deletedChatId || selectedChatId === deletedChatId) setSelectedChatId(null);
    setNavView("chats");
    refreshChats();
  }

  function handleAgentDeleted() {
    setSelectedAgentId(null);
    setSelectedWorkspaceId(null);
    setShowAgentCreator(false);
    setShowOnboarding(false);
    setShowSetupPrompt(false);
    setNavView("dashboard");
    refreshAgents();
  }

  function dismissSetupPrompt() {
    markOnboardingSeen();
    setShowSetupPrompt(false);
  }

  function selectWorkspace(id: string) {
    if (id === selectedWorkspaceId) return openWorkspaceFromResource(id);
    leavePage(() => openWorkspaceFromResource(id));
  }

  function openWorkspaceFromResource(id: string) {
    setSelectedWorkspaceId(id);
    setSelectedAgentId(null);
    setSelectedChatId(null);
    setSelectedTaskId(null);
    setShowAgentCreator(false);
    setShowOnboarding(false);
    setShowSetupPrompt(false);
    setNavView("agents");
  }

  // 任务/新建任务里点"去工作区修改"：打开工作区详情并滚到"可用资源"那一节。
  function openWorkspaceResources(id: string) {
    leavePage(() => {
      openWorkspaceFromResource(id);
      window.setTimeout(() => document.getElementById("workspace-resources")?.scrollIntoView({ block: "start" }), 120);
    });
  }

  const selectedAgent = agents.find((a) => a.id === selectedAgentId) ?? null;
  const roleEditorId = selectedAgentId?.startsWith(ROLE_EDITOR_PREFIX) ? selectedAgentId.slice(ROLE_EDITOR_PREFIX.length) : null;
  const editingRole = roleEditorId && roleEditorId !== "new" ? roles.find((role) => role.id === roleEditorId) ?? null : null;
  const selectedWorkspace = workspaces.find((w) => w.id === selectedWorkspaceId) ?? null;
  const agentDetailOpen = navView === "agents" && (Boolean(selectedAgentId) || Boolean(selectedWorkspaceId) || showAgentCreator || showOnboarding);
  const mobileDetailOpen = Boolean(selectedTaskId) || Boolean(selectedChatId) || agentDetailOpen;

  useEffect(() => {
    if (selectedWorkspaceId && !workspaces.some((workspace) => workspace.id === selectedWorkspaceId)) {
      setSelectedWorkspaceId(null);
    }
  }, [selectedWorkspaceId, workspaces]);

  useEffect(() => {
    if (selectedChatId && !chats.some((chat) => chat.id === selectedChatId)) {
      setSelectedChatId(null);
    }
  }, [selectedChatId, chats]);

  // 任务状态计数
  const taskCounts = tasks.reduce(
    (acc, t) => {
      acc[t.status] = (acc[t.status] ?? 0) + 1;
      return acc;
    },
    {} as Record<TaskStatus, number>
  );

  // 主内容区：agents 视图
  function renderAgentsView() {
    return (
      <>
        <div className="secondary-sidebar">
          <Sidebar
            hosts={hosts}
            workspaces={workspaces}
            agents={agents}
            selectedAgentId={selectedAgentId}
            selectedWorkspaceId={selectedWorkspaceId}
            onAgentSelected={selectAgent}
            onWorkspaceSelected={selectWorkspace}
            onCreateAgentRequested={createAgent}
            onWorkspacesChanged={refreshWorkspaces}
            roles={roles}
            selectedRoleId={roleEditorId}
            onRoleSelected={(roleId) => selectAgent(`${ROLE_EDITOR_PREFIX}${roleId}`)}
            onCreateRoleRequested={() => selectAgent(`${ROLE_EDITOR_PREFIX}new`)}
          />
        </div>
        <div className="main-area">
          {showOnboarding ? (
            <OnboardingPanel
              onBack={() => {
                setShowOnboarding(false);
                setNavView("dashboard");
              }}
              onSelectAgent={selectAgent}
              onCreateAgent={createAgent}
              onCreateTask={() => openNewTask()}
              initialStep={onboardingInitialStep}
            />
          ) : showAgentCreator ? (
            <AgentCreatePanel
              onBack={() => {
                setShowAgentCreator(false);
              }}
              onCreated={(agent) => {
                setShowAgentCreator(false);
                refreshAgents();
                selectAgent(agent.id);
              }}
            />
          ) : roleEditorId && (roleEditorId === "new" || editingRole) ? (
            <RolePanel
              key={roleEditorId}
              role={editingRole}
              agents={agents}
              onBack={() => leavePage(() => setSelectedAgentId(null))}
              onSaved={(role) => {
                void refreshAgents().then(() => setSelectedAgentId(`${ROLE_EDITOR_PREFIX}${role.id}`));
              }}
              onDeleted={handleAgentDeleted}
            />
          ) : selectedAgent ? (
            <AgentConfigPanel
              key={selectedAgent.id}
              agent={selectedAgent}
              onBack={() => setSelectedAgentId(null)}
              onAgentsChanged={refreshAgents}
              onAgentCreated={(agent) => {
                void refreshAgents().then(() => selectAgent(agent.id));
              }}
              onDeleted={handleAgentDeleted}
            />
          ) : selectedWorkspace ? (
            <WorkspaceDetailPanel
              key={selectedWorkspace.id}
              workspace={selectedWorkspace}
              onBack={() => leavePage(() => setSelectedWorkspaceId(null))}
              onWorkspacesChanged={refreshWorkspaces}
              onOpenResources={() => leavePage(() => setNavView("knowledge"))}
            />
          ) : (
            <div className="main-area-empty">
              <div className="main-area-empty-icon">◈</div>
              <strong>选择左侧底座、Agent 或工作区查看详情</strong>
              {showSetupPrompt && (
                <div className="setup-nudge" style={{ marginTop: 12 }}>
                  <strong>第一次使用 Xgent Hub？</strong>
                  <span>可以先检查底座配置，安装开机启动，再创建测试任务。</span>
                  <div>
                    <button className="btn btn-primary" onClick={() => openOnboarding()}>
                      打开配置向导
                    </button>
                    <button className="btn btn-ghost" onClick={dismissSetupPrompt}>
                      不再提醒
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </>
    );
  }

  // 主内容区：tasks 视图
  function renderChatsView() {
    // 没选聊天时列表照常显示，不然右边是空的
    const listHidden = chatListCollapsed && Boolean(selectedChatId);
    return (
      <>
        <div className={`secondary-sidebar ${listHidden ? "collapsed" : ""}`}>
          <ChatList
            onCollapse={selectedChatId ? () => toggleChatList(true) : undefined}
            chats={chats}
            agentNames={agentNames}
            selectedChatId={selectedChatId}
            onSelect={selectChat}
            onNewChat={() => setShowNewChat(true)}
            onChanged={refreshChats}
            onDeleted={handleChatDeleted}
          />
        </div>
        <div className="main-area">
          {selectedChatId ? (
            <ChatDetail
              key={selectedChatId}
              chatId={selectedChatId}
              agents={agents}
              agentNames={agentNames}
              onBack={() => {
                setSelectedChatId(null);
              }}
              onChanged={refreshChats}
              onShowList={listHidden ? () => toggleChatList(false) : undefined}
            />
          ) : (
            <div className="main-area-empty">
              <div className="main-area-empty-icon">聊</div>
              <strong>选择左侧聊天查看详情</strong>
              <span>聊天不绑定工作区，也不会进入任务流程</span>
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                <button className="btn btn-primary" onClick={() => setShowNewChat(true)}>
                  + 新建聊天
                </button>
              </div>
            </div>
          )}
        </div>
      </>
    );
  }

  function toggleTaskList(collapsed: boolean) {
    setListCollapsed(collapsed);
    saveListCollapsed("tasks", collapsed);
  }

  function toggleChatList(collapsed: boolean) {
    setChatListCollapsed(collapsed);
    saveListCollapsed("chats", collapsed);
  }

  // 主内容区：tasks 视图
  function renderTasksView() {
    // 没选任务时列表照常显示，不然右边是空的
    const listHidden = listCollapsed && Boolean(selectedTaskId);
    return (
      <>
        <div className={`secondary-sidebar ${listHidden ? "collapsed" : ""}`}>
          <TaskList
            onCollapse={selectedTaskId ? () => toggleTaskList(true) : undefined}
            tasks={tasks}
            workspaces={workspaces}
            filter={filter}
            onFilterChange={setFilter}
            selectedTaskId={selectedTaskId}
            onSelect={selectTask}
            onNewTask={openNewTask}
            onTaskChanged={refreshTasks}
            onDeleted={handleTaskDeleted}
          />
        </div>
        <div className="main-area">
          {selectedTaskId ? (
            <TaskDetail
              key={selectedTaskId}
              taskId={selectedTaskId}
              agents={agents}
              agentNames={agentNames}
              workspaces={workspaces}
              onBack={() => {
                setSelectedTaskId(null);
              }}
              onTaskChanged={refreshTasks}
              onDeleted={handleTaskDeleted}
              onOpenWorkspace={openWorkspaceResources}
              onShowList={listHidden ? () => toggleTaskList(false) : undefined}
            />
          ) : (
            <div className="main-area-empty">
              <div className="main-area-empty-icon">✓</div>
              <strong>选择左侧任务查看详情</strong>
              <span>或在任务列表顶部新建任务</span>
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                <button className="btn btn-primary" onClick={() => openNewTask()}>
                  + 新建任务
                </button>
              </div>
            </div>
          )}
        </div>
      </>
    );
  }

  return (
    <div
      className={`app-shell nav-${navView} ${selectedTaskId ? "task-open" : ""} ${selectedChatId ? "chat-open" : ""} ${
        mobileDetailOpen ? "mobile-detail-open" : ""
      }`}
    >
      {/* ===== 主体 ===== */}
      <div className="app-body">
        {/* 左侧导航轨道（桌面） */}
        <NavRail
          activeView={navView}
          onViewChange={changeNavView}
          taskCounts={taskCounts}
          automationUnread={automationUnread}
          onOpenTask={selectTask}
        />

        {/* 主内容容器 */}
        <div
          className={`view-container view-${navView} ${selectedTaskId ? "has-selected-task" : ""} ${
            selectedChatId ? "has-selected-chat" : ""
          } ${agentDetailOpen ? "has-agent-detail" : ""}`}
        >
          <ErrorBoundary resetKey={[navView, selectedTaskId, selectedChatId, selectedAgentId, selectedWorkspaceId].join("|")}>
          {navView === "dashboard" && (
            <Dashboard
              tasks={tasks}
              workspaces={workspaces}
              agents={agents}
              onSelectTask={selectTask}
              onOpenTasks={openTasks}
              onNewTask={() => openNewTask()}
              onOpenSettings={() => openOnboarding()}
            />
          )}
          {navView === "chats" && renderChatsView()}
          {navView === "tasks" && renderTasksView()}
          {navView === "automations" && (
            <AutomationsView agents={agents} workspaces={workspaces} tasks={tasks} version={automationVersion} onOpenTask={selectTask} />
          )}
          {navView === "usage" && <UsageView agents={agents} onOpenTask={selectTask} />}
          {navView === "agents" && renderAgentsView()}
          {isResourceView(navView) && (
            <div className="resource-shell">
              <ResourceTabs active={navView} onChange={changeNavView} />
              {navView === "knowledge" && <ResourceCenter mode="knowledge" workspaces={workspaces} onOpenWorkspace={openWorkspaceFromResource} />}
              {navView === "skills" && <ResourceCenter mode="skills" workspaces={workspaces} onOpenWorkspace={openWorkspaceFromResource} onOpenStore={() => changeNavView("catalog")} />}
              {navView === "tools" && <ResourceCenter mode="tools" workspaces={workspaces} onOpenWorkspace={openWorkspaceFromResource} />}
              {navView === "mcp" && <ResourceCenter mode="mcp" workspaces={workspaces} onOpenWorkspace={openWorkspaceFromResource} />}
              {navView === "catalog" && <CatalogPanel />}
            </div>
          )}
          {navView === "settings" && <SettingsPanel onOpenSetup={() => openOnboarding()} onOpenTask={selectTask} onNavigate={changeNavView} />}
          </ErrorBoundary>
        </div>
      </div>

      {/* 底部导航（移动端） */}
      <BottomNav
        activeView={navView}
        onViewChange={changeNavView}
        taskCounts={taskCounts}
        automationUnread={automationUnread}
      />

      <ApprovalAlerts tasks={tasks} agentNames={agentNames} selectedTaskId={selectedTaskId} onOpenTask={selectTask} />
      <CommandPalette
        tasks={tasks}
        chats={chats}
        agents={agents}
        agentNames={agentNames}
        workspaces={workspaces}
        onNavigate={changeNavView}
        onOpenTask={selectTask}
        onOpenChat={selectChat}
        onOpenAgent={selectAgent}
        onOpenWorkspace={selectWorkspace}
        onNewTask={() => openNewTask()}
        onNewChat={() => setShowNewChat(true)}
      />

      {/* 新建任务弹窗 */}
      {showNewChat && (
        <NewChatModal
          agents={agents}
          onClose={() => setShowNewChat(false)}
          onCreated={(chat) => {
            setShowNewChat(false);
            // 先放进列表再打开：列表里没有的聊天会被当成「已删除」自动关掉
            setChats((current) => [chat, ...current.filter((item) => item.id !== chat.id)]);
            selectChat(chat.id);
          }}
        />
      )}

      {/* 新建任务弹窗 */}
      {newTask && (
        <NewTaskModal
          agents={agents}
          workspaces={workspaces}
          initialWorkspaceId={newTask.workspaceId}
          onClose={() => setNewTask(null)}
          onOpenWorkspace={openWorkspaceResources}
          onCreated={(taskId) => {
            setNewTask(null);
            refreshTasks();
            selectTask(taskId);
          }}
        />
      )}
    </div>
  );
}
