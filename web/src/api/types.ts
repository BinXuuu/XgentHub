export type AgentKind =
  | "mock"
  | "openclaw"
  | "codex"
  | "claude-code"
  | "codebuddy"
  | "deepseek-harness"
  | "antigravity"
  | "grok-build"
  | "grok-bot"
  | "ark-cli"
  | "hermes"
  | "ollama"
  | "strata"
  | "tokenezgo"
  | "doubao-cli"
  | "doubao"
  | "custom-api"
  | "custom-cli"
  | "custom-acp";

export type TaskStatus = "running" | "needs_approval" | "review" | "done" | "failed" | "stopped";
export type CoreStatus = "queued" | "waiting" | "cancelled" | "timed_out" | TaskStatus;

export type MessageRole = "user" | "agent" | "system";

export type EventType =
  | "log"
  | "status"
  | "terminal"
  | "file"
  | "diff"
  | "message"
  | "approval_requested"
  | "approval_resolved"
  | "queue_updated";

export type DomainEventName =
  | "task.created"
  | "task.status.changed"
  | "task.message.created"
  | "task.log.created"
  | "task.terminal.chunk"
  | "task.file.changed"
  | "task.diff.created"
  | "approval.requested"
  | "approval.resolved"
  | "queue.updated"
  | "run.started"
  | "run.status.changed"
  | "run.finished"
  | "run.stopped"
  | "run.timed_out"
  | "agent.handoff.dispatched"
  | "task.workspace.changed"
  | "subtask.ready"
  | "subtask.dispatched"
  | "recovery.action.created"
  | "review.decision.created"
  | "subtask.plan.created";

export type RiskLevel = "low" | "medium" | "high";
export type ApprovalStatus = "pending" | "approved" | "denied" | "always_allowed";
export type ApprovalDecision = "approve_once" | "approve_always" | "deny";
export type NotificationLevel = "info" | "success" | "warn" | "danger";
export type MemoryKind = "task_summary";
export type RecoveryActionKind = "retry" | "human_handoff";
export type RecoveryActionStatus = "open" | "dispatched" | "resolved";
export type TaskReviewDecisionKind = "approved" | "changes_requested";
export type ButlerSignal =
  | "coding"
  | "workspace_write"
  | "command_execution"
  | "image_input"
  | "local_model"
  | "chat"
  | "research"
  | "demo";

export type RuntimeKind = "cli" | "api" | "local" | "mock" | "custom" | "unknown";
export type ArtifactKind = "file" | "diff" | "log" | "report" | "image" | "other";
export type RuntimeExecutionKind = "external-cli" | "http-api" | "local-service" | "mock";
export type ToolBoundary = "os-sandbox" | "preflight-gated" | "chat-only" | "simulated" | "user-defined";

export interface AgentRuntimeProfile {
  kind: RuntimeKind;
  executionKind: RuntimeExecutionKind;
  toolBoundary: ToolBoundary;
  canReadWorkspace: boolean;
  canWriteWorkspace: boolean;
  canExecuteCommands: boolean;
  supportsImages: boolean;
  supportsStreaming: boolean;
  supportsStop: boolean;
  supportsResume: boolean;
  defaultPermissionMode: PermissionMode;
  notes: string[];
}

/** 在 Xgent 外面聊过的一个 Claude Code / Codex 对话（新建任务时可以接着做）。 */
export interface PastConversation {
  id: string;
  title: string;
  updatedAt: string;
  /** 从哪个客户端开的：桌面版 / 终端 / VS Code / 其他 */
  from: string;
  folder: string;
}

export interface AgentDescriptor {
  id: string;
  kind: AgentKind;
  name: string;
  description: string;
  configured: boolean;
  /** 靠本地服务干活的底座（Hermes、Ollama、Strata）：问过了，服务没开。 */
  offline?: boolean;
  /** 在设置页里点了「断开连接」（用它当底座的 Agent 也算）。 */
  disconnected?: boolean;
  configHint?: string;
  custom?: boolean;
  official?: boolean;
  locked?: boolean;
  billingUrl?: string;
  billingLabel?: string;
  supportsModelSelection: boolean;
  supportsUsage: boolean;
  showQuotaOnDashboard?: boolean;
  /** 参加新建任务里的「自动挑选」（默认参加）。角色没有这一项。 */
  autoPick?: boolean;
  /** 自己填的订阅到期日 YYYY-MM-DD：7 天内到期的，自动挑选时最先用。 */
  subscriptionExpiresOn?: string | null;
  supportsSubAgentSelection: boolean;
  supportsMcp: boolean;
  supportsAsk: boolean;
  /** 能接着自己在 Xgent 外面聊过的对话（新建任务时可选）。 */
  resumesConversations?: boolean;
  defaultModel: string | null;
  enforcesPlanMode: boolean;
  role: {
    roleId: string;
    icon: string;
    baseAgentId: string;
    baseAgentName: string;
    model: string | null;
    knowledgeGroupIds: string[];
    mcpServerIds: string[];
    toolIds: string[];
    skillIds: string[];
  } | null;
  runtime: AgentRuntimeProfile;
  /** 这个 Agent 登录的账号（Codex、Claude Code、Antigravity）。 */
  account: AgentAccountInfo | null;
}

export interface AgentAccountInfo {
  id: string;
  name: string;
  home: string;
  isDefault: boolean;
  /** 能不能再添加别的账号（Antigravity 不能）。 */
  supportsMultiple: boolean;
  loggedIn: boolean;
  /** 登录要联网核对的（豆包 CLI、Grok）：服务刚启动、还没核对完，loggedIn 先不算数。 */
  checking?: boolean;
  statusMessage?: string | null;
  accessIssue?: { code: string; message: string; verificationUrl: string | null; observedAt: string } | null;
  authMode: "chatgpt" | "claudeai" | "google" | "apikey" | "workbuddy" | "deepseek" | "volcengine" | "doubao" | "grok" | null;
  email: string | null;
  plan: string | null;
  apiKeyHint: string | null;
  /** 走中转站时的地址。 */
  baseUrl: string | null;
  /** 自己写的备注，左边栏括号里优先显示它；空着就显示邮箱 / 账号名。 */
  note?: string | null;
  /** 登录来自哪里：和这台电脑上别的软件共用，还是 Xgent 自己的；以及读的是哪个文件。 */
  loginSource?: { shared: boolean; sharedWith: string | null; location: string } | null;
}

export type McpTransport = "stdio" | "http";

export interface McpServerUsageRef {
  id: string;
  title: string;
}

export interface McpServerUsage {
  workspaces: McpServerUsageRef[];
  chats: McpServerUsageRef[];
  roles: McpServerUsageRef[];
}

// ---- 定时任务（照 Codex 自动化）----
/** cron：每次到点新建一个任务；heartbeat：到点往一个已有任务里发消息，让它接着做。 */
export type AutomationKind = "cron" | "heartbeat";
export type AutomationStatus = "ACTIVE" | "PAUSED";
export type AutomationRunStatus = "started" | "queued" | "skipped" | "failed";

export interface AutomationRun {
  id: string;
  automationId: string;
  taskId: string | null;
  trigger: "schedule" | "manual" | "webhook";
  status: AutomationRunStatus;
  message: string;
  readAt: string | null;
  createdAt: string;
  taskStatus: TaskStatus | null;
  taskTitle: string | null;
  unread: boolean;
}

export interface Automation {
  id: string;
  name: string;
  prompt: string;
  kind: AutomationKind;
  status: AutomationStatus;
  rrule: string;
  scheduleText: string;
  agentId: string | null;
  workspaceId: string | null;
  model: string | null;
  permissionMode: PermissionMode;
  targetTaskId: string | null;
  /** Webhook 地址里的密钥；null 表示没开 Webhook。 */
  webhookToken: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  unreadCount: number;
  lastRun: AutomationRun | null;
}

export interface AutomationInput {
  name: string;
  prompt: string;
  kind: AutomationKind;
  rrule: string;
  agentId?: string | null;
  workspaceId?: string | null;
  model?: string | null;
  permissionMode?: PermissionMode;
  targetTaskId?: string | null;
  /** 打开 / 关闭 Webhook；不传保持原样。 */
  webhookEnabled?: boolean;
}

/** 「测试连接」的结果：真实 MCP 握手，成功时带上服务名、协议版本和发现的工具。 */
export interface McpServerTestResult {
  ok: boolean;
  message: string;
  serverName?: string;
  protocolVersion?: string;
  tools?: string[];
}

export interface McpServerDefinition {
  id: string;
  name: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  env: Record<string, string>;
  url: string | null;
  headers: Record<string, string>;
  enabled: boolean;
  groupId?: string | null;
  createdAt: string;
  updatedAt: string;
  /** 只有 GET /api/mcp-servers 列表接口会带这个；其它创建/更新接口的返回值里没有。 */
  usage?: McpServerUsage;
}

export interface CreateCustomAgentInput {
  template: "api" | "cli" | "codex-cli" | "openclaw-cli" | "claude-code-cli" | "antigravity-cli" | "acp";
  name?: string;
  /** ACP：启动参数。 */
  args?: string;
  /** ACP：环境变量，一行一个「名字=值」。 */
  env?: string;
  /** ACP：登录方式的 ID（可选）。 */
  authMethod?: string;
  baseUrl?: string;
  apiKey?: string;
  defaultModel?: string;
  command?: string;
  argsTemplate?: string;
  stdinTemplate?: string;
  modelArgTemplate?: string;
}

/** 试一下 ACP Agent 的握手：启动它、握手、开个空对话看看，不发提示词。 */
export interface AcpProbeResult {
  ok: boolean;
  stage: "start" | "initialize" | "session" | "done";
  error: string | null;
  authRequired: boolean;
  agentName: string | null;
  agentVersion: string | null;
  protocolVersion: number | null;
  capabilities: { loadSession: boolean; resume: boolean; image: boolean; httpMcp: boolean; additionalDirectories: boolean } | null;
  authMethods: { id: string; name: string; description?: string }[];
  models: ModelOption[];
  currentModel: string | null;
  modelControl: "config" | "legacy" | null;
  modes: { id: string; name: string }[];
  hasPlanMode: boolean;
  /** 它的计划只能在它自己的界面里批准（豆包 CLI）：Xgent 不用它的计划模式，只靠提示词。 */
  planApprovalOwnUiOnly?: boolean;
  stderr: string;
  elapsedMs: number;
}

export type AgentConfigFieldType = "text" | "password" | "number" | "select";

export interface AgentConfigField {
  key: string;
  label: string;
  type: AgentConfigFieldType;
  value: string;
  hasValue?: boolean;
  placeholder?: string;
  help?: string;
  options?: { value: string; label: string }[];
}

export interface AgentConfigResponse {
  agent: AgentDescriptor;
  editable: boolean;
  fields: AgentConfigField[];
  envPath: string;
  note?: string;
}

export type AgentDiagnosticStatus = "ok" | "warn" | "error";

export interface AgentDiagnosticCheck {
  label: string;
  status: AgentDiagnosticStatus;
  detail: string;
}

export interface AgentDiagnosticSummary {
  count: number;
  sample: string[];
}

export type AgentSetupActionKind = "copy_command" | "copy_value" | "config_field" | "open_url" | "install_cli";

export interface BrowserLoginSession {
  qrImage?: string | null;
  id: string;
  agentId: string;
  label: string;
  status: "starting" | "waiting" | "needs_code" | "verifying" | "succeeded" | "failed" | "cancelled";
  url: string | null;
  openedBrowser: boolean;
  acceptsCode: boolean;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface CliInstallJob {
  id: string;
  target: string;
  label: string;
  command: string;
  status: "running" | "succeeded" | "failed";
  log: string;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface AgentSetupAction {
  kind: AgentSetupActionKind;
  label: string;
  value?: string;
  fieldKey?: string;
  url?: string;
  installTarget?: string;
  description?: string;
}

export interface AgentSetupStep {
  title: string;
  status: AgentDiagnosticStatus;
  description: string;
  actions: AgentSetupAction[];
}

export interface AgentDiagnostics {
  agentId: string;
  status: AgentDiagnosticStatus;
  summary: string;
  updatedAt: string;
  checks: AgentDiagnosticCheck[];
  nextSteps: string[];
  setupSteps: AgentSetupStep[];
  models?: AgentDiagnosticSummary;
  subAgents?: AgentDiagnosticSummary;
  usage?: string | null;
}

export interface OnboardingChecklistStep {
  id: string;
  title: string;
  status: AgentDiagnosticStatus;
  description: string;
  agentIds: string[];
}

export interface OnboardingAgentReadiness {
  agent: AgentDescriptor;
  diagnostics: AgentDiagnostics;
}

export interface OnboardingOverview {
  updatedAt: string;
  counts: {
    total: number;
    ok: number;
    warn: number;
    error: number;
  };
  checklist: OnboardingChecklistStep[];
  agents: OnboardingAgentReadiness[];
}

export interface ButlerAgentScore {
  agentId: string;
  agentKind: AgentKind;
  name: string;
  configured: boolean;
  score: number;
  reasons: string[];
  blockedReasons: string[];
}

export interface ButlerIntentPlan {
  id: string;
  prompt: string;
  workspaceId: string | null;
  recommendedAgentId: string | null;
  recommendedPermissionMode: PermissionMode;
  confidence: number;
  signals: ButlerSignal[];
  reasons: string[];
  warnings: string[];
  agentScores: ButlerAgentScore[];
  createdAt: string;
}

/** 哪些事弹系统通知（服务端统一存，网页、应用版、手机都按这份）。 */
/** 企业微信自建应用（双向对话）的设置和状态；Secret、EncodingAESKey 只告诉填没填。 */
export interface WecomAppStatus {
  enabled: boolean;
  corpId: string;
  agentId: string;
  token: string;
  userIds: string;
  callbackPort: number;
  defaultAgentId: string;
  defaultWorkspaceId: string;
  allowHighRisk: boolean;
  categories: NotificationPreferences;
  secretSet: boolean;
  encodingAesKeySet: boolean;
  listening: boolean;
  listenError: string | null;
  lastReceivedAt: string | null;
  lastSentAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

export type WecomAppPatch = Partial<Pick<WecomAppStatus, "enabled" | "corpId" | "agentId" | "token" | "userIds" | "callbackPort" | "defaultAgentId" | "defaultWorkspaceId" | "allowHighRisk">> & {
  secret?: string;
  encodingAesKey?: string;
  categories?: Partial<NotificationPreferences>;
};

/** 通知发到手机：企业微信群机器人的状态（机器人地址只露最后 4 位）。 */
export interface WecomBotStatus {
  enabled: boolean;
  configured: boolean;
  keyTail: string;
  categories: NotificationPreferences;
  lastSentAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

export interface NotificationPreferences {
  /** 需要你处理：等你批准命令、任务转人工复核。 */
  attention: boolean;
  done: boolean;
  failed: boolean;
  /** 其它进度：停止、子任务派发、转交、自动重试。 */
  progress: boolean;
}

export interface DataBackup {
  name: string;
  path: string;
  createdAt: string;
  sizeBytes: number;
}

export interface DataRestoreResult {
  restored: DataBackup;
  safety: DataBackup;
  tables: number;
  files: string[];
}

export interface DataBackupList {
  dir: string;
  keep: number;
  backups: DataBackup[];
}

export interface SystemCommandResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  startedAt: string;
  finishedAt: string;
}

export interface StartupTaskStatus {
  taskName: string;
  installed: boolean;
  detail: string;
}

export interface ConfigExportResult extends SystemCommandResult {
  bundlePath: string | null;
  zipPath: string | null;
}

export interface ShortcutStatus {
  desktopShortcut: string;
  desktopInstalled: boolean;
  startMenuDir: string;
  startMenuInstalled: boolean;
  installed: boolean;
}

export interface ConfigImportInput {
  bundlePath: string;
  restoreSecrets?: boolean;
  restoreDatabase?: boolean;
}

export type SystemPathKind = "root" | "logs" | "backups";

export interface SystemPathInput {
  kind: SystemPathKind;
}

export interface PostInstallCheck {
  id: string;
  title: string;
  status: AgentDiagnosticStatus;
  description: string;
}

export interface PostInstallStatus {
  updatedAt: string;
  root: string;
  logsDir: string;
  backupsDir: string;
  webUrl: string;
  checks: PostInstallCheck[];
}

export interface RemoteAccessUrl {
  name: string;
  address: string;
  url: string;
}

export interface RemoteAccessStatus {
  updatedAt: string;
  host: string;
  port: number;
  localUrl: string;
  boundForLan: boolean;
  allowLanBind: boolean;
  adminTokenConfigured: boolean;
  lanUrls: RemoteAccessUrl[];
  warnings: string[];
  notes: string[];
}

export type MachineConfigDiscoveryStatus = "configured" | "recommended" | "different" | "not_found" | "manual";

export interface MachineConfigDiscoveryItem {
  id: string;
  agentId?: string;
  label: string;
  envKey: string;
  currentValue: string;
  discoveredValue: string;
  source: string;
  status: MachineConfigDiscoveryStatus;
  note: string;
}

export interface MachineConfigDiscovery {
  updatedAt: string;
  envPath: string;
  items: MachineConfigDiscoveryItem[];
  summary: {
    configured: number;
    recommended: number;
    different: number;
    notFound: number;
    manual: number;
    applicable: number;
  };
}

export interface MachineConfigApplyInput {
  keys?: string[];
  overwrite?: boolean;
}

export interface MachineConfigApplyResult extends SystemCommandResult {
  applied: { envKey: string; value: string; previousValue: string }[];
  skipped: { envKey: string; reason: string }[];
  discovery: MachineConfigDiscovery;
}

export interface ModelOption {
  id: string;
  label: string;
}

export interface GatewayBillingSettings {
  defaultTaskBudgetCny: number;
  monthlyBudgetCny: number;
  inputPriceCnyPer1K: number;
  outputPriceCnyPer1K: number;
  modelPriceRules: GatewayModelPriceRule[];
}

export interface GatewayModelPriceRule {
  id: string;
  label: string;
  pattern: string;
  inputPriceCnyPer1K: number;
  outputPriceCnyPer1K: number;
  enabled: boolean;
}

export interface GatewayUsageSummary {
  monthKey: string;
  recordCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostCny: number;
}

export interface GatewayUsageRecord {
  id: string;
  provider: "tokenezgo";
  taskId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostCny: number;
  budgetLimitCny: number | null;
  priceConfigured: boolean;
  budgetExceeded: boolean;
  priceRuleLabel: string;
  createdAt: string;
  note: string;
}

export interface GatewayPriceRow {
  id: string;
  label: string;
  pattern: string;
  inputPriceCnyPer1K: number;
  outputPriceCnyPer1K: number;
  configured: boolean;
  enabled: boolean;
  note: string;
}

export interface GatewayTaskUsage {
  taskId: string;
  summary: GatewayUsageSummary;
  records: GatewayUsageRecord[];
}

export interface GatewayKeyCall {
  id: string;
  createdAt: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  useTimeSec: number;
  stream: boolean;
}

export interface GatewayKeyMonth {
  monthKey: string;
  count: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
}

export interface GatewayLiveBalance {
  ok: boolean;
  unlimited: boolean;
  totalUsd: number | null;
  usedUsd: number | null;
  remainUsd: number | null;
  cnyPerUsd: number | null;
  keyName: string | null;
  expiresAt: string | null;
  modelLimits: string[];
  month: GatewayKeyMonth | null;
  recentCalls: GatewayKeyCall[];
  error: string | null;
  fetchedAt: string;
}

export interface GatewayOverview {
  provider: "tokenezgo";
  name: string;
  baseUrl: string;
  billingUrl: string;
  apiKeyConfigured: boolean;
  balanceMode: "live" | "external";
  balanceLabel: string;
  balanceDetail: string | null;
  balanceUrl: string;
  liveBalance: GatewayLiveBalance | null;
  settings: GatewayBillingSettings;
  month: GatewayUsageSummary;
  recentRecords: GatewayUsageRecord[];
  priceTable: GatewayPriceRow[];
  notices: string[];
  updatedAt: string;
}

export type PermissionMode = "supervised" | "auto" | "full";

export interface Workspace {
  id: string;
  hostId: string;
  name: string;
  path: string;
  /** 本机工作区的目录还在不在；挪了位置会是 false。 */
  pathExists?: boolean;
  accessPaths: string[];
  allowedAgentKinds: AgentKind[];
  knowledgeGroupIds: string[];
  mcpServerIds: string[];
  toolIds: string[];
  skillIds: string[];
  createdAt: string;
}

export interface WorkspaceResourcesInput {
  knowledgeGroupIds?: string[];
  mcpServerIds?: string[];
  toolIds?: string[];
  skillIds?: string[];
}

export interface WorkspacePrompt {
  workspaceId: string;
  content: string;
  updatedAt: string;
}

export interface KnowledgeGroup {
  id: string;
  name: string;
  description: string;
  entryCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ResourceItemView {
  id: string;
  name: string;
  sources: ("workspace" | "role")[];
}

export interface TaskResourcesView {
  workspace: { id: string; name: string } | null;
  role: { id: string; name: string } | null;
  knowledgeGroups: (ResourceItemView & { entryCount: number })[];
  mcpServers: ResourceItemView[];
  tools: ResourceItemView[];
  skills: ResourceItemView[];
}

export interface KnowledgeEntry {
  id: string;
  groupId: string;
  title: string;
  content: string;
  tags: string[];
  source: string;
  createdAt: string;
  updatedAt: string;
}

export type ResourceLibraryKind = "skill" | "tool" | "mcp";

// 界面上叫「Agent」（2026-12-29 前叫「角色」）；代码里的 agent 多指界面上的「底座」（Codex、Claude Code 这些）。
export interface AgentRole {
  id: string;
  name: string;
  icon: string;
  description: string;
  baseAgentId: string;
  baseAgentKind: AgentKind;
  model: string | null;
  prompt: string;
  knowledgeGroupIds: string[];
  mcpServerIds: string[];
  toolIds: string[];
  skillIds: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RoleMemory {
  id: string;
  roleId: string;
  content: string;
  status: "active" | "pending";
  source: "manual" | "agent" | "message";
  taskId: string | null;
  createdAt: string;
}

export interface AgentRoleInput {
  name: string;
  icon: string;
  description: string;
  baseAgentId: string;
  model: string | null;
  prompt: string;
  knowledgeGroupIds: string[];
  mcpServerIds: string[];
  toolIds: string[];
  skillIds: string[];
}

export interface WorkspaceSnapshot {
  id: string;
  workspaceId: string;
  taskId: string;
  runId: string | null;
  messageId: string | null;
  kind: "before_run" | "before_restore";
  commitId: string;
  createdAt: string;
}

export interface RestorePreview {
  restore: string[];
  remove: string[];
  recreate: string[];
}

export interface ResourceLibraryItem {
  id: string;
  kind: ResourceLibraryKind;
  title: string;
  content: string;
  tags: string[];
  command: string | null;
  groupId?: string | null;
  sourcePath?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ResourceGroupKind = "skill" | "tool" | "mcp";

/** Skill、工具、MCP 的分组。count 是组里的条目数。 */
export interface ResourceGroup {
  id: string;
  name: string;
  description: string;
  source: string | null;
  count: number;
  createdAt: string;
  updatedAt: string;
}

export interface SkillGroup {
  id: string;
  name: string;
  description: string;
  source: string | null;
  skillCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface SkillImportResult {
  imported: number;
  skipped: number;
  groups: number;
  warnings: string[];
}

export interface GithubSkillCandidate {
  path: string;
  name: string;
  description: string;
  files: number;
  bytes: number;
  license: string;
  openLicense: boolean | null;
  installed: boolean;
}

export interface GithubSkillPreview {
  repo: string;
  ref: string;
  commit: string;
  url: string;
  skills: GithubSkillCandidate[];
  warnings: string[];
}

export interface GithubSkillInstallResult {
  installed: number;
  updated: number;
  groupId: string | null;
  warnings: string[];
}

export interface Host {
  id: string;
  name: string;
  kind: string;
  created_at: string;
}

/** 消息正文搜索的一条结果：哪个任务 / 聊天命中了，命中几条，最近那条的一小段原文。 */
export interface MessageSearchHit {
  id: string;
  hits: number;
  messageId: string;
  role: string;
  createdAt: string;
  snippet: string;
}

export interface TaskFailoverTarget { agentId: string; model: string | null }
export interface TaskFailoverPolicy {
  mode: "manual" | "auto";
  /** 这个任务能用的 Agent / 模型名单（拆分任务时也就是能分给的 Agent）；按顺序尝试，model 为 null 表示该 Agent 的默认模型。 */
  targets: TaskFailoverTarget[];
  maxSwitches: number;
  /** 总管家（任务主 Agent）自己的名单：这一轮因额度、限流、登录等失败时按顺序换人接着做；空的就不自动换。和上面子 Agent 的名单互不影响。 */
  coordinatorTargets?: TaskFailoverTarget[];
  /** 换人时先按额度排：快到期、快重置的账号先用，快用完的放最后（用最近一次读到的额度）。不开就严格按名单顺序。 */
  orderByQuota?: boolean;
}

export interface Task {
  id: string;
  agentId: string;
  agentKind: AgentKind;
  workspaceId: string;
  title: string;
  prompt: string;
  status: TaskStatus;
  /** 建好还没说过话：status 是 stopped，但不算停止或失败 */
  notStarted?: boolean;
  /** 因为对方忙、断网失败了，等着自动重试；status 是 failed，但还不算失败 */
  autoRetry?: { at: string; attempt: number; max: number; reason: string } | null;
  sessionKey: string | null;
  model: string | null;
  permissionMode: PermissionMode;
  subAgentId: string | null;
  budgetLimitCny: number | null;
  autoAdvancePlan: boolean;
  failoverPolicy?: TaskFailoverPolicy;
  splitAgentPool: string[] | null;
  planMode: boolean;
  planModeSince: string | null;
  /** 单独分支目录（git worktree）：Agent 在这个文件夹里干活；null 表示就在工作区里。 */
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  /** 置顶 / 归档的时间，没有是 null */
  pinnedAt?: string | null;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Agent 回复末尾附带的问题：标题 + 可选答案。 */
export interface MessageQuestion {
  title: string;
  options: string[] | null;
}

export interface TaskMessage {
  id: string;
  taskId: string;
  role: MessageRole;
  content: string;
  images: string[];
  createdAt: string;
  questions?: MessageQuestion[] | null;
}

export interface ChatConversation {
  id: string;
  agentId: string;
  agentKind: AgentKind;
  title: string;
  model: string | null;
  status: ChatStatus;
  mcpServerIds: string[];
  toolIds: string[];
  skillIds: string[];
  knowledgeIds: string[];
  createdAt: string;
  updatedAt: string;
}

export type ChatStatus = "idle" | "running" | "failed";

export interface ChatMessage {
  id: string;
  chatId: string;
  role: MessageRole;
  content: string;
  images: string[];
  createdAt: string;
}

export interface TaskEvent {
  id: string;
  taskId: string;
  type: EventType;
  payload: any;
  createdAt: string;
}

export interface DomainEvent {
  id: string;
  name: DomainEventName;
  version: number;
  taskId: string | null;
  runId: string | null;
  legacyType: EventType | null;
  payload: any;
  createdAt: string;
}

export type AgentRequestSource = "create_task" | "user_message" | "queue" | "retry" | "agent_handoff" | "subtask_dispatch";

export interface Subtask {
  id: string;
  taskId: string;
  parentSubtaskId: string | null;
  title: string;
  status: CoreStatus;
  assignedAgentId: string | null;
  /** null/omitted inherits the existing policy; empty string uses the Agent default. */
  model?: string | null;
  dependencyIds: string[];
  plannedPrompt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PlannedSubtask {
  index: number;
  title: string;
  description: string;
  dependsOn: number[];
  /** 智能多 Agent 规划时才有值：这条子任务指派给哪个 Agent。本地启发式拆分时为 null。 */
  targetAgentId: string | null;
  /** 注入这条子任务 prompt 的资源库 skill 条目 id 列表。 */
  skillIds: string[];
  /** 发给目标 Agent 的最终 prompt；本地启发式拆分时为空字符串。 */
  prompt: string;
}

export interface SubtaskPlan {
  prompt: string;
  shouldCreate: boolean;
  confidence: number;
  reasons: string[];
  subtasks: PlannedSubtask[];
}

export type MultiAgentPlanSource = "llm" | "heuristic";

export interface MultiAgentPlan {
  prompt: string;
  source: MultiAgentPlanSource;
  plannerAgentId: string;
  subtasks: PlannedSubtask[];
  reasoning: string;
  warnings: string[];
}

export interface TaskRun {
  id: string;
  taskId: string;
  subtaskId: string | null;
  agentId: string;
  agentKind: AgentKind;
  runtimeKind: RuntimeKind;
  model: string | null;
  status: CoreStatus;
  attempt: number;
  sessionKey: string | null;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /** 这次运行用掉的 token；Agent 没报用量时是 null。 */
  usage?: TokenUsage | null;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

export interface Artifact {
  id: string;
  taskId: string;
  runId: string | null;
  kind: ArtifactKind;
  name: string;
  path: string | null;
  metadata: any;
  createdAt: string;
}

export interface AgentRequest {
  id: string;
  taskId: string;
  sourceRunId: string | null;
  targetRunId: string | null;
  requestedAgentId: string;
  requestedAgentKind: AgentKind;
  prompt: string;
  images: string[];
  source: AgentRequestSource;
  status: CoreStatus;
  error: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface SubtaskDispatchResult {
  subtask: Subtask;
  run: TaskRun;
  request: AgentRequest;
}

export interface RunCheckpoint {
  id: string;
  runId: string;
  taskId: string;
  sequence: number;
  label: string;
  status: CoreStatus | null;
  state: any;
  createdAt: string;
}

export interface TaskFlowSnapshot {
  task: Task;
  subtasks: Subtask[];
  runs: TaskRun[];
  artifacts: Artifact[];
  agentRequests: AgentRequest[];
  recoveryActions: TaskRecoveryAction[];
  reviewDecisions: TaskReviewDecision[];
  runCheckpoints: Record<string, RunCheckpoint[]>;
  domainEvents: DomainEvent[];
}

/** 设置页「手机访问」 */
export interface PhoneAccessStatus {
  lanEnabled: boolean;
  tokenReady: boolean;
  host: string;
  port: number;
  addresses: { name: string; address: string }[];
}

export type PreviewKind = "image" | "html" | "pdf" | "markdown" | "text" | "video" | "audio" | "binary";

/** 产出文件预览的临时地址（只能读这个任务工作区里的文件，2 小时后失效）。 */
/** 「用量」页。花费按你填的单价算（元 / 百万 token）。 */
export interface ModelPrice {
  input: number;
  cached: number;
  output: number;
}

export interface UsageBucket {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  runs: number;
  cost: number | null;
}

export interface UsageStats {
  days: number;
  since: string;
  totals: UsageBucket & { runsWithoutUsage: number; unpricedTokens: number };
  byDay: (UsageBucket & { date: string })[];
  byAgent: (UsageBucket & { agentId: string; runsWithoutUsage: number })[];
  byModel: (UsageBucket & { model: string; priced: boolean })[];
  topTasks: (UsageBucket & { taskId: string; title: string; deleted: boolean })[];
  prices: Record<string, ModelPrice>;
}

/** 删任务时留下来的单独分支目录（里面有没提交的改动）。 */
export interface StorageReport {
  dataDir: string;
  items: { key: "database" | "snapshots" | "attachments" | "backups" | "worktrees"; bytes: number; files: number; partial: boolean }[];
  totalBytes: number;
  unusedAttachments: { files: number; bytes: number };
  snapshotKeepDays: number;
}

export interface MaintenanceSettings {
  keepAwake: boolean;
  resumeAfterRestart: boolean;
  keepAwakeStatus: { active: boolean; since: string | null; error: string | null; busyTasks: number };
}

export interface LeftoverWorktree {
  name: string;
  path: string;
  branch: string | null;
  changedFiles: number | null;
  modifiedAt: string;
}

/** 任务文件夹的 Git 状态（任务页「改动」上方的 Git 栏）。 */
export interface GitFileStatus {
  path: string;
  code: string;
}

export interface TaskGitStatus {
  isRepo: boolean;
  reason?: string;
  root?: string;
  branch?: string | null;
  upstream?: string | null;
  ahead?: number;
  behind?: number;
  files?: GitFileStatus[];
  remoteUrl?: string | null;
  pullRequestUrl?: string | null;
  lastCommit?: { hash: string; subject: string } | null;
  draftMessage?: string;
  /** 单独分支目录的任务：原来的分支、还有几个提交没合并回去（读不出来时 ahead 为 null）。 */
  merge?: { base: string; ahead: number | null } | null;
}

export interface PreviewLink {
  url: string;
  baseUrl: string;
  name: string;
  path: string;
  kind: PreviewKind;
  size: number;
  modifiedAt: string;
  /** 文件不在任务现在的文件夹里时（换过工作区）才有：完整路径 */
  fullPath?: string;
}

/** 图片墙一次要一批地址：requested 是请求里的写法；missing 是看不了的（被删、改名、挪走……） */
export interface PreviewLinkBatch {
  links: (PreviewLink & { requested: string })[];
  missing: { path: string; reason: string }[];
}

/** Diff 页「没提交的 / 跟主分支比」：直接从 Git 读的改动 */
export interface TaskGitDiff {
  mode: "uncommitted" | "base";
  against: string;
  files: { path: string; action: "created" | "modified" | "deleted"; diff: string }[];
  truncated: boolean;
}

export interface FileChange {
  id: string;
  taskId: string;
  path: string;
  action: "created" | "modified" | "deleted";
  diff: string | null;
  createdAt: string;
}

export interface QueuedMessage {
  id: string;
  taskId: string;
  content: string;
  images: string[];
  position: number;
  createdAt: string;
}

/** Agent 中途问你的一个问题。 */
export interface UserQuestion {
  id: string;
  header: string;
  question: string;
  options: { label: string; description: string }[];
  allowOther: boolean;
  secret: boolean;
  multiple?: boolean;
  numeric?: boolean;
  required?: boolean;
}

export interface Approval {
  id: string;
  taskId: string;
  command: string;
  cwd: string;
  riskLevel: RiskLevel;
  reason: string;
  status: ApprovalStatus;
  note: string | null;
  createdAt: string;
  resolvedAt: string | null;
  /** 有值说明是 Agent 在问你问题，不是命令审批。 */
  questions?: UserQuestion[] | null;
  answers?: Record<string, string[]> | null;
  /** Agent 没说具体要执行什么命令 / 改哪个文件：只能一次一批，没有「总是允许」。 */
  onceOnly?: boolean;
}

export interface AlwaysAllowRule {
  id: string;
  workspaceId: string;
  agentId: string;
  pattern: string;
  createdAt: string;
}

export interface NotificationItem {
  id: string;
  level: NotificationLevel;
  title: string;
  detail: string;
  taskId: string | null;
  source: string;
  sourceKey: string;
  readAt: string | null;
  createdAt: string;
  /** 只在实时推送里有：按通知设置要不要弹系统通知。 */
  popup?: boolean;
}

export interface MemoryEntry {
  id: string;
  workspaceId: string;
  taskId: string | null;
  agentId: string | null;
  kind: MemoryKind;
  title: string;
  content: string;
  metadata: any;
  createdAt: string;
}

export interface TaskRecoveryAction {
  id: string;
  taskId: string;
  runId: string | null;
  kind: RecoveryActionKind;
  status: RecoveryActionStatus;
  note: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface TaskReviewDecision {
  id: string;
  taskId: string;
  runId: string | null;
  decision: TaskReviewDecisionKind;
  note: string | null;
  createdAt: string;
}

export interface UpdateInfo {
  repo: string;
  currentVersion: string;
  latestVersion: string | null;
  latestTag: string | null;
  available: boolean;
  notes: string;
  mode: "archive" | "git" | "installer" | "dev";
  modeReason: string | null;
  /** 安装包版：新安装包的下载页（没配置时为 null）。 */
  downloadUrl?: string | null;
  checkedAt: string;
  error: string | null;
}

export interface UpdateStatus {
  state: "idle" | "running" | "done" | "failed";
  step?: string;
  fromVersion?: string;
  toVersion?: string;
  error?: string;
  updatedAt?: string;
  log?: string;
}

export type CatalogKind = "skill" | "mcp" | "tool";

export interface CatalogInput {
  key: string;
  label: string;
  help?: string;
  placeholder?: string;
  secret?: boolean;
  required?: boolean;
  default?: string;
}

export interface CatalogItemView {
  id: string;
  sourceId: string;
  kind: CatalogKind;
  group?: string;
  version: string;
  name: string;
  summary: string;
  tags?: string[];
  license?: string;
  homepage?: string;
  source?: { type: "github"; repo: string; ref?: string; path: string };
  mcp?: { transport: "stdio" | "http"; command?: string; args?: string[]; url?: string };
  inputs?: CatalogInput[];
  /** 以下只有商店源有。 */
  priceCents?: number;
  currency?: string;
  owned?: boolean;
  detailUrl?: string;
  installable?: boolean;
  status: "not_installed" | "installed" | "update";
  installedVersion: string | null;
  savedInputs: Record<string, string>;
}

export interface CatalogSourceView {
  id: string;
  type: "catalog" | "store";
  name: string;
  url: string;
  hasKey: boolean;
  builtin: boolean;
  enabled: boolean;
  catalogName: string | null;
  description: string | null;
  updatedAt: string | null;
  bundled: boolean;
  error: string | null;
  account: { email: string; displayName: string } | null;
  /** 目录的网页（商店官网），「去官网看更多」用。 */
  homeUrl: string | null;
}

export interface StoreLoginView {
  state: "pending" | "connected" | "expired" | "denied" | "error";
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: string;
  message: string | null;
}

export interface StoreWatchView {
  active: boolean;
  /** 去官网挑选：等官网「我的库」里新加入的任何 Skill。 */
  browse: boolean;
  itemIds: string[];
  installed: Array<{ id: string; name: string }>;
  errors: string[];
  until: string;
}

export interface StoreStatus {
  login: StoreLoginView | null;
  watch: StoreWatchView | null;
}

export interface CatalogView {
  sources: CatalogSourceView[];
  groups: Array<{ sourceId: string; id: string; name: string; description: string; url: string | null }>;
  items: CatalogItemView[];
  warnings: string[];
  /** 真实总数：商店条目太多，页面只拿到每组前几个。 */
  totals: {
    kinds: Record<CatalogKind, number>;
    /** 键是「订阅源 id::分组 id」。 */
    groups: Record<string, number>;
    /** 搜索时商店里一共搜到多少条；没搜索时为 null。 */
    storeMatched: number | null;
  };
}

export interface CatalogInstallResult {
  kind: CatalogKind;
  targetId: string;
  action: "installed" | "updated";
  warnings: string[];
}
export type NotificationChannelKind = "feishu" | "dingtalk" | "telegram" | "discord" | "slack" | "webhook" | "instagram" | "wechat" | "whatsapp";
export interface NotificationChannelStatus {
  kind: NotificationChannelKind; enabled: boolean; configured: boolean;
  values: Record<string, string>; secrets: string[];
  categories: NotificationPreferences; lastSentAt: string | null; lastError: string | null;
}
export interface NotificationChannelLogin {
  kind: "wechat" | "whatsapp"; state: "waiting" | "finished" | "failed" | "cancelled"; qrText: string | null; message: string;
}

/** 新建任务「自动挑选」的排队结果。 */
export interface AutoPickEntry {
  agentId: string;
  name: string;
  tier: "expiring" | "quota" | "balance" | "low";
  usable: boolean;
  reason: string;
}

export interface AutoPickResult {
  ranking: AutoPickEntry[];
  pick: AutoPickEntry | null;
}
