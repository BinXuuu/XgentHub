import type { AgentAdapter } from "./types.ts";
import { dashboardQuotaVisible } from "../services/agentDashboardService.ts";
import { autoPickPreference } from "../services/quotaPriorityService.ts";
import { MockAdapter } from "./mock.ts";
import { OpenClawAdapter } from "./openclaw.ts";
import { CodexAdapter } from "./codex.ts";
import { ClaudeCodeAdapter } from "./claudeCode.ts";
import { CodeBuddyAdapter } from "./codeBuddy.ts";
import { DeepSeekHarnessAdapter } from "./deepseekHarness.ts";
import { AntigravityAdapter } from "./antigravity.ts";
import { ArkCliAdapter } from "./arkCli.ts";
import { HermesAdapter } from "./hermes.ts";
import { OllamaAdapter } from "./ollama.ts";
import { StrataAdapter } from "./strata.ts";
import { TokenEzgoAdapter } from "./tokenezgo.ts";
import { DoubaoCliAdapter } from "./doubaoCli.ts";
import { DoubaoAdapter } from "./doubao.ts";
import { GrokBuildAdapter } from "./grokBuild.ts";
import { GrokBotAdapter } from "./grokBot.ts";
import { createCustomAdapter } from "./custom.ts";
import { getRuntimeProfile } from "./runtimeMetadata.ts";
import type { AgentAccountInfo, AgentDescriptor } from "../types.ts";
import { listCustomAgents } from "../services/customAgentService.ts";
import { loginSourceFor } from "../services/loginSource.ts";
import { getCodexAccount, listCodexAccounts } from "../services/codexAccountService.ts";
import { getClaudeAccount, listClaudeAccounts } from "../services/claudeAccountService.ts";
import { getCliAccount, listCliAccounts, type CliAccountRecord } from "../services/cliAccountService.ts";
import { getRole, listRoles, roleIdFromAgentId } from "../services/roleService.ts";
import { RoleAdapter } from "./role.ts";
import { getAccountNote } from "../services/accountNoteService.ts";
import { isServiceOffline } from "../services/localServiceStatus.ts";
import { isDisconnected } from "../services/agentConnectionService.ts";

const AGENT_META: Record<string, Partial<AgentDescriptor>> = {
  tokenezgo: {
    official: true,
    locked: true,
    billingUrl: "https://tokenezgo.com",
    billingLabel: "充值 / 获取 API Key",
  },
};

// agentId === adapter kind（单实例）。以后要支持“同一 runtime 多个已配置 agent”
// （例如两个不同 workspace 绑定的 OpenClaw agent id），可以在这里按需要生成多个
// descriptor + 一个 Map<agentId, AgentAdapter> 而不改变上层接口。
// Mock Agent 只给开发和自动化测试用，正式使用时不出现在列表里。
// 设 AGENTHUB_ENABLE_MOCK=1 打开；node --test 跑测试时（会带 NODE_TEST_CONTEXT）自动打开。
const mockEnabled = process.env.AGENTHUB_ENABLE_MOCK === "1" || Boolean(process.env.NODE_TEST_CONTEXT);

const adapters: AgentAdapter[] = [
  new TokenEzgoAdapter(),
  new CodexAdapter(),
  new ClaudeCodeAdapter(),
  new CodeBuddyAdapter(),
  new DeepSeekHarnessAdapter(),
  new AntigravityAdapter(),
  new GrokBuildAdapter(),
  new GrokBotAdapter(),
  new ArkCliAdapter(),
  new OpenClawAdapter(),
  new DoubaoCliAdapter(),
  new DoubaoAdapter(),
  new HermesAdapter(),
  new OllamaAdapter(),
  new StrataAdapter(),
  ...(mockEnabled ? [new MockAdapter()] : []),
];

const byId = new Map<string, AgentAdapter>(adapters.map((a) => [a.id ?? a.kind, a]));

// 另外添加的 Codex / Claude Code 账号：每个账号一个 adapter，按账号目录区分。实例按 id 缓存，改名后重建。
interface AccountRecord {
  id: string;
  name: string;
  home: string;
}
const accountAdapters = new Map<string, { key: string; adapter: AgentAdapter }>();

function accountAdapter(account: AccountRecord, create: (account: AccountRecord) => AgentAdapter): AgentAdapter {
  const key = `${account.name}|${account.home}`;
  const cached = accountAdapters.get(account.id);
  if (cached?.key === key) return cached.adapter;
  const adapter = create(account);
  accountAdapters.set(account.id, { key, adapter });
  return adapter;
}

const newCodexAccount = (account: AccountRecord) => new CodexAdapter(account);
const newClaudeAccount = (account: AccountRecord) => new ClaudeCodeAdapter(account);
// WorkBuddy / DeepSeek Harness / Ark CLI 的账号：每个账号一个独立目录（见 cliAccountService）。
const newCliAccount = (account: AccountRecord) => {
  const kind = (account as CliAccountRecord).kind;
  if (kind === "codebuddy") return new CodeBuddyAdapter(account);
  if (kind === "deepseek-harness") return new DeepSeekHarnessAdapter(account);
  return new ArkCliAdapter(account);
};

/** 内置 + 账号 + 自定义 Agent，不含角色——角色的底座只能是它们，角色不能套角色。 */
function getBaseAdapter(agentId: string): AgentAdapter | undefined {
  const builtin = byId.get(agentId);
  if (builtin) return builtin;
  const codexAccount = getCodexAccount(agentId);
  if (codexAccount) return accountAdapter(codexAccount, newCodexAccount);
  const claudeAccount = getClaudeAccount(agentId);
  if (claudeAccount) return accountAdapter(claudeAccount, newClaudeAccount);
  const cliAccount = getCliAccount(agentId);
  if (cliAccount) return accountAdapter(cliAccount, newCliAccount);
  const custom = listCustomAgents().find((agent) => agent.id === agentId);
  return custom ? createCustomAdapter(custom) : undefined;
}

export function getAdapter(agentId: string): AgentAdapter | undefined {
  const roleId = roleIdFromAgentId(agentId);
  if (roleId) {
    const role = getRole(roleId);
    return role ? new RoleAdapter(role, getBaseAdapter) : undefined;
  }
  return getBaseAdapter(agentId);
}

export function listBaseAdapters(): AgentAdapter[] {
  // 账号紧跟在同类的内置 Agent 后面。
  const extra: Partial<Record<string, AgentAdapter[]>> = {
    codex: listCodexAccounts().map((account) => accountAdapter(account, newCodexAccount)),
    "claude-code": listClaudeAccounts().map((account) => accountAdapter(account, newClaudeAccount)),
    codebuddy: listCliAccounts("codebuddy").map((account) => accountAdapter(account, newCliAccount)),
    "deepseek-harness": listCliAccounts("deepseek-harness").map((account) => accountAdapter(account, newCliAccount)),
    "ark-cli": listCliAccounts("ark-cli").map((account) => accountAdapter(account, newCliAccount)),
  };
  return [...adapters.flatMap((a) => [a, ...(a.id ? [] : extra[a.kind] ?? [])]), ...listCustomAgents().map(createCustomAdapter)];
}

/** 停用的角色不出现在可选列表里，但 getAdapter 仍能解析，已有任务照常继续。 */
export function listAdapters(): AgentAdapter[] {
  const roles = listRoles()
    .filter((role) => role.enabled)
    .map((role) => new RoleAdapter(role, getBaseAdapter));
  return [...listBaseAdapters(), ...roles];
}

export function isProtectedAgent(agentId: string): boolean {
  return Boolean(AGENT_META[agentId]?.locked);
}

/**
 * 默认账号和这台电脑上的 Codex 桌面版、VS Code 插件等共用一个登录目录（~/.codex、~/.claude…）。
 * 没装这个 Agent 的 CLI 时，目录里的登录是别的软件留下的，不是在 Xgent 里登录的，Xgent 也用不上：
 * 这时不把登录、邮箱、套餐交给页面，也不拿它去查用量。装好 CLI 后照常显示。
 * 在 Xgent 里另外添加的账号（各自独立目录）不受影响。
 */
function describeAccount(a: AgentAdapter, id: string, configured: boolean): AgentAccountInfo {
  const raw = a.account!();
  const account = { ...raw, note: getAccountNote(id), loginSource: loginSourceFor(a.kind, raw) };
  if (configured || !account.isDefault) return account;
  return { ...account, loggedIn: false, authMode: null, email: null, plan: null, apiKeyHint: null, baseUrl: null };
}

export function toDescriptor(a: AgentAdapter): AgentDescriptor {
  const id = a.id ?? a.kind;
  const meta = AGENT_META[id] ?? {};
  const configured = a.isConfigured();
  // 角色跟着底座账号走，没有自己的自动挑选设置。
  const autoPickPref = a.roleInfo ? null : autoPickPreference(id);
  return {
    id,
    kind: a.kind,
    name: a.name,
    description: a.description,
    configured,
    offline: isServiceOffline(id),
    disconnected: isDisconnected(a),
    configHint: a.configHint(),
    custom: Boolean(a.id),
    official: Boolean(meta.official),
    locked: Boolean(meta.locked),
    billingUrl: meta.billingUrl,
    billingLabel: meta.billingLabel,
    supportsModelSelection: Boolean(a.listModels),
    // 没装 CLI 时不查用量：查用量要用登录目录里的凭据，那可能是别的软件留下的。
    supportsUsage: Boolean(a.getUsageSummary) && configured,
    showQuotaOnDashboard: dashboardQuotaVisible(id),
    ...(autoPickPref && { autoPick: autoPickPref.autoPick, subscriptionExpiresOn: autoPickPref.expiresOn }),
    supportsSubAgentSelection: Boolean(a.listSubAgents),
    supportsMcp: Boolean(a.supportsMcp),
    supportsAsk: Boolean(a.ask),
    resumesConversations: Boolean(a.conversations),
    defaultModel: a.defaultModel?.() || null,
    enforcesPlanMode: Boolean(a.enforcesPlanMode),
    role: a.roleInfo ?? null,
    // 能不能停按 Agent 实际有没有实现 stop() 算，不靠手写的静态表（以前 Codex / Claude Code 明明能停，表里却写着不能）。
    runtime: { ...getRuntimeProfile(a.kind), supportsStop: Boolean(a.stop) },
    account: a.account ? describeAccount(a, id, configured) : null,
  };
}
