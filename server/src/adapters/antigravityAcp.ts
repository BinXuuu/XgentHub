import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "../config.ts";
import { tailAgyLogFile } from "./agyRunLog.ts";
import { spawnOnHiddenDesktop } from "./hiddenDesktop.ts";
import { StdioRpc, stderrTail } from "./jsonRpcStdio.ts";
import { scanRisk, shouldGate } from "./riskPolicy.ts";
import { killProcessTree, npmShimTarget, resolveCliBinary, spawnCli } from "./winSpawn.ts";
import { workspaceRelative } from "./workspacePath.ts";
import { verificationFailure } from "./verificationFailure.ts";
import type { AskOptions, McpServerSpec, TaskRuntimeContext, TurnInput } from "./types.ts";
import type { ApprovalDecision, RiskLevel } from "../types.ts";

// Antigravity 的 ACP 模式（Agent Client Protocol，`agy acp`）：一行一条 JSON-RPC。2026-11-28 对着 agy 1.5.14 实测：
// - 跑命令、调 MCP 工具之前，agy 发 session/request_permission 停下来等答复，可以接进 Xgent 的审批队列；
//   以前的无界面模式（agy -p）没法问，要权限的操作直接被拒绝，只能让用户改成「完全访问」。
// - MCP 在 session/new 里按对话传（stdio 类型），不用 `agy mcp add` 写进全局配置。
// - 用老办法（-p）建的对话可以用 session/load 接着聊（会先把历史重播一遍，那部分不转发）。
// - 模型用 session/set_model 设，填错的模型 agy 会直接报 Unknown model ID。
// - 结束时 session/prompt 的返回里带用量（inputTokens 不含缓存命中，cachedReadTokens 单独给）。
// 每一轮起一个进程、这一轮结束就关掉，和以前一样不常驻。
// 豆包 CLI、Grok Build、用户自己加的通用 ACP Agent（customAcp.ts）也走这里。

const INIT_TIMEOUT_MS = 60_000;

/**
 * 握手（initialize）的参数：不替 Agent 读写文件、不开终端（它自己在本机做）。
 * clientInfo 规范里是可选的，但豆包 CLI 2.40 起不带就拒绝握手（报 Product name is required，2026-12-21 实测），名字和调 Codex 时一致。
 */
export const ACP_INITIALIZE_PARAMS = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "xgent_hub", title: "Xgent Hub", version: "1" },
} as const;
/** 通用 ACP Agent 新建 / 接续会话时可能要先连好它自己的 MCP，多等一会。 */
const GENERIC_SESSION_TIMEOUT_MS = 120_000;
const CANCEL_GRACE_MS = 4_000;
const EXIT_GRACE_MS = 8_000;

export interface AcpRun {
  child: ChildProcess;
  stop(reason: string): void;
}

/**
 * 通用 ACP Agent（用户自己填启动命令的）才有。内置的几个是对着各自的 CLI 实测过的，照老样子；
 * 通用的事先不知道对方会什么，按它握手（initialize）时报的能力来：能不能接着上次的会话、收不收图片、
 * 能不能挂 HTTP MCP、用哪种方式选模型。另外「完全访问」下它来要权限时直接允许（没有统一的跳过权限参数）。
 */
export interface GenericAcpOptions {
  /** 额外的环境变量，叠加在 Xgent 自己的环境变量上。 */
  env?: Record<string, string>;
  /** 握手最多等多久：用 npx 的第一次要先下载，比内置 Agent 慢得多。 */
  initTimeoutMs?: number;
  /** 接不上之前的会话时，放在这一轮提示词前面的之前对话（没有就返回空串）。 */
  history?: () => string;
  /** 工作区之外还允许它访问的目录（它声明支持 additionalDirectories 才传）。 */
  additionalDirectories?: string[];
  /** 同一个 Agent 的标识（命令 + 参数）：记住它上次报的模型 / 模式选项，接续会话时它不再报也能用。 */
  key?: string;
  /** 握手后先按这种方式登录（authenticate）；不填就不主动登录，靠它自己已经登好的。 */
  authMethod?: string;
}

export interface AcpDispatchOptions {
  ctx: TaskRuntimeContext;
  /** Other ACP runtimes reuse the protocol without Antigravity-specific arguments. */
  runtime?: { label: string; bin: string; args: string[]; timeoutSec: number; loginCommand: string; httpMcp?: boolean; generic?: GenericAcpOptions };
  prompt: string;
  images: string[];
  resumeSessionId: string | null;
  model: string | null;
  effort: string | null;
  extraDirs: string[];
  /** 这一轮要带的 MCP（只用 stdio 的：agy 的 ACP 不支持 HTTP 类型，那些仍按老办法全局注册）。 */
  mcpServers: McpServerSpec[];
  register(run: AcpRun): void;
  unregister(): void;
}

export type AcpOutcome = { kind: "done" } | { kind: "unavailable"; reason: string };

/** ACP 的 MCP 描述：env 是 [{name, value}] 数组。 */
export function toAcpMcpServers(servers: McpServerSpec[], http = false) {
  return servers
    .filter((server) => server.transport === "http" ? http && server.url : server.command)
    .map((server) => server.transport === "http" ? {
      type: "http" as const, name: server.name, url: server.url!,
      headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })),
    } : ({
      name: server.name,
      command: server.command!,
      args: server.args ?? [],
      env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
    }));
}

// 启动 MCP 一般要继承的基本环境变量（不含任何密钥）。
const BASE_ENV_KEYS = process.platform === "win32"
  ? ["APPDATA", "COMSPEC", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "PATH", "PATHEXT", "PROCESSOR_ARCHITECTURE", "PROGRAMFILES", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "USERNAME", "USERPROFILE", "WINDIR"]
  : ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"];

/**
 * 豆包 CLI 起 MCP 进程时只带我们传给它的环境变量，命令还必须是完整路径（2026-12-27 实测 2.40.2）：
 * Windows 上缺 SystemRoot，node 一启动就退出，整轮报「MCP server startup failed」。
 * 所以补上基本的那几个变量（自己配的优先），npx 这类命令换成完整路径。
 */
export function doubaoMcpServers(servers: McpServerSpec[]): McpServerSpec[] {
  return servers.map((server) => {
    if (server.transport === "http" || !server.command) return server;
    const given = new Set(Object.keys(server.env ?? {}).map((key) => key.toUpperCase()));
    const base = Object.fromEntries(BASE_ENV_KEYS.flatMap((key) => (!given.has(key) && process.env[key] ? [[key, process.env[key]!]] : [])));
    return { ...server, command: resolveCliBinary(server.command, { preferCmdShim: true }) ?? server.command, env: { ...base, ...server.env } };
  });
}

/**
 * 这次要权限是不是在调这一轮挂上的某个 MCP，是就返回它的名字。只认把服务名写全的几种写法，执行命令、改文件永远不算：
 * 豆包 CLI「服务名 / 工具名」、Grok「服务名__工具名」（2026-12-27 实测），Claude 系的 ACP 是「mcp__服务名__工具名」。
 */
export function attachedMcpCall(toolCall: AcpToolCall, servers: McpServerSpec[]): string | null {
  if (["execute", "edit", "delete", "move"].includes(toolCall.kind ?? "")) return null;
  const input = toolCall.rawInput ?? toolCall.args ?? {};
  const names = [toolCall.name, input.tool_name, toolCall.title].filter((value): value is string => typeof value === "string");
  const match = servers.find((server) =>
    names.some((name) => [`${server.name}__`, `mcp__${server.name}__`, `${server.name} / `].some((prefix) => name.startsWith(prefix)))
  );
  return match?.name ?? null;
}

/**
 * 豆包 CLI、Grok、通用 ACP Agent 的纯聊天：借任务那一套跑一轮。勾上的 MCP（含角色自带的、Skill 只读工具）照样挂上，
 * 它们要权限时放行；执行命令、改文件等别的请求一律拒绝。
 */
export async function askOverAcp(
  dispatch: (ctx: TaskRuntimeContext, input: TurnInput) => Promise<unknown>,
  stop: (ctx: TaskRuntimeContext) => unknown,
  prompt: string,
  options: AskOptions | undefined,
  overrides: { planMode?: boolean; workspacePrompt?: string } = {}
): Promise<string | null> {
  const messages: string[] = [];
  let status = "running";
  const ctx = {
    taskId: randomUUID(), runtimeKey: randomUUID(), workspacePath: os.tmpdir(), workspaceAccessPaths: [],
    permissionMode: "supervised", planMode: false, model: options?.model ?? null, sessionKey: null,
    workspacePrompt: "", workspaceKnowledge: [], mcpServers: options?.mcpServers ?? [],
    agentMessage: (text: string) => messages.push(text), log: () => {}, terminal: () => {}, fileChange: () => {},
    setSessionKey: () => {}, setStatus: (value: string) => { status = value; },
    requestApproval: async (request: { mcpServer?: string }) =>
      request.mcpServer ? { decision: "approve_once", note: null } : { decision: "deny", note: "一次性问答不允许执行工具操作" },
    ...overrides,
  } as unknown as TaskRuntimeContext;
  const signal = options?.signal;
  // 点停止时它可能还在核对登录、没真正启动，停不到；隔一会儿再停一次，直到结束
  let again: ReturnType<typeof setInterval> | undefined;
  const onStop = () => {
    stop(ctx);
    again = setInterval(() => stop(ctx), 500);
  };
  signal?.throwIfAborted();
  signal?.addEventListener("abort", onStop, { once: true });
  try {
    await dispatch(ctx, { text: prompt, images: [] });
  } finally {
    signal?.removeEventListener("abort", onStop);
    clearInterval(again);
  }
  if (status === "failed") throw new Error(messages.join("\n"));
  return messages.join("\n") || null;
}

// ---- 握手时 Agent 报的能力（通用 ACP Agent 按这个来） ----

export interface AcpAgentCaps {
  protocolVersion: number | null;
  agentName: string | null;
  agentVersion: string | null;
  /** 能用 session/load 接着之前的会话（会先把历史重播一遍）。 */
  loadSession: boolean;
  /** 能用 session/resume 接着之前的会话（不重播）。 */
  resume: boolean;
  image: boolean;
  httpMcp: boolean;
  additionalDirectories: boolean;
  authMethods: { id: string; name: string; description?: string }[];
}

const trimmed = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export function readAcpCapabilities(init: any): AcpAgentCaps {
  const caps = init?.agentCapabilities ?? {};
  const info = init?.agentInfo ?? {};
  const methods: any[] = Array.isArray(init?.authMethods) ? init.authMethods : [];
  return {
    protocolVersion: typeof init?.protocolVersion === "number" ? init.protocolVersion : null,
    agentName: trimmed(info.title) || trimmed(info.name) || null,
    agentVersion: trimmed(info.version) || null,
    loadSession: caps.loadSession === true,
    resume: Boolean(caps.sessionCapabilities?.resume),
    image: caps.promptCapabilities?.image === true,
    httpMcp: caps.mcpCapabilities?.http === true,
    additionalDirectories: Boolean(caps.sessionCapabilities?.additionalDirectories),
    authMethods: methods
      .filter((method) => method && typeof method.id === "string")
      .map((method) => ({ id: method.id, name: trimmed(method.name) || method.id, ...(trimmed(method.description) ? { description: trimmed(method.description) } : {}) })),
  };
}

/** 新的「会话配置项」（configOptions）里某一类的那一项，比如 category = model / mode。 */
function configOptionOf(session: any, category: string): any | null {
  const options: any[] = Array.isArray(session?.configOptions) ? session.configOptions : [];
  return options.find((option) => option?.category === category && option.type !== "boolean" && typeof option.id === "string") ?? null;
}

/** 选项可能分组（[{group, name, options: [...]}]），摊平成 {value, name}。 */
function flattenChoices(options: unknown): { value: string; name: string }[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((option: any) =>
    Array.isArray(option?.options) ? flattenChoices(option.options) : typeof option?.value === "string" ? [{ value: option.value, name: trimmed(option.name) || option.value }] : []
  );
}

export interface AcpModelChoices {
  models: { id: string; label: string }[];
  current: string | null;
  /** config：用 session/set_config_option 选；legacy：老的 session/set_model；null：这个 Agent 不让选。 */
  control: "config" | "legacy" | null;
  configId: string | null;
}

/** 从 session/new（或 load / resume）的返回里读出可选模型。 */
export function acpModelChoices(session: any): AcpModelChoices {
  const option = configOptionOf(session, "model");
  if (option) {
    return {
      models: flattenChoices(option.options).map((choice) => ({ id: choice.value, label: choice.name })),
      current: trimmed(option.currentValue) || null,
      control: "config",
      configId: option.id,
    };
  }
  const legacy = session?.models;
  if (legacy && typeof legacy === "object") {
    const available: any[] = Array.isArray(legacy.availableModels) ? legacy.availableModels : [];
    return {
      models: available.filter((model) => typeof model?.modelId === "string").map((model) => ({ id: model.modelId, label: trimmed(model.name) || model.modelId })),
      current: trimmed(legacy.currentModelId) || null,
      control: "legacy",
      configId: null,
    };
  }
  return { models: [], current: null, control: null, configId: null };
}

/** 可选的工作模式（「计划」「默认」……）：老的 modes 和新的 category = mode 配置项都认。 */
export function acpModes(session: any): { ids: { id: string; name: string }[]; current: string | null; configId: string | null } {
  const option = configOptionOf(session, "mode");
  if (option) return { ids: flattenChoices(option.options).map((choice) => ({ id: choice.value, name: choice.name })), current: trimmed(option.currentValue) || null, configId: option.id };
  const modes = session?.modes;
  const available: any[] = Array.isArray(modes?.availableModes) ? modes.availableModes : [];
  return {
    ids: available.filter((mode) => typeof mode?.id === "string").map((mode) => ({ id: mode.id, name: trimmed(mode.name) || mode.id })),
    current: trimmed(modes?.currentModeId) || null,
    configId: null,
  };
}

/** 要求先登录：规范里是 -32000 "Authentication required"。 */
export function isAcpAuthError(err: unknown): boolean {
  const e = err as { code?: number; message?: string } | null;
  return e?.code === -32000 || /authentication required|auth_required/i.test(String(e?.message ?? ""));
}

/** 通用 Agent 要求登录时给用户的说明：列出它报的登录方式。 */
export function acpAuthHint(label: string, caps: Pick<AcpAgentCaps, "authMethods">, detail = ""): string {
  const methods = caps.authMethods.map((method) => `「${method.name}」（ID：${method.id}${method.description ? `，${method.description}` : ""}）`);
  return [
    `${label} 需要先登录${detail && !/^authentication required\.?$/i.test(detail.trim()) ? `（${detail.trim()}）` : ""}。`,
    "可以先在终端里直接运行它（不带 ACP 参数），按它的提示登录好再重试。",
    methods.length
      ? `它支持的登录方式：${methods.join("；")}。用 API Key 的，在这个 Agent 的设置里把 Key 填进「环境变量」，「登录方式」填对应的 ID。`
      : "",
  ].join("");
}

/** 每个通用 Agent 上次新建会话时报的模型 / 模式选项（按 GenericAcpOptions.key 记）。 */
const sessionOptionsMemo = new Map<string, { configOptions?: unknown; models?: unknown; modes?: unknown }>();

function rememberSessionOptions(key: string, session: any): void {
  sessionOptionsMemo.delete(key);
  sessionOptionsMemo.set(key, { configOptions: session?.configOptions, models: session?.models, modes: session?.modes });
  while (sessionOptionsMemo.size > 50) {
    const oldest = sessionOptionsMemo.keys().next().value;
    if (oldest === undefined) break;
    sessionOptionsMemo.delete(oldest);
  }
}

const PLAN_MODE = /\bplan|计划/i;

/** 它报的模式里像「计划模式」的那个（只看不改）。 */
export function acpPlanMode(modes: { id: string; name: string }[]): { id: string; name: string } | undefined {
  return modes.find((mode) => PLAN_MODE.test(mode.id) || PLAN_MODE.test(mode.name));
}

/**
 * 计划模式：它有 plan 这样的模式就切过去（由它自己保证不改文件）；计划模式关掉时，确定它还停在 plan 模式才切回普通模式，
 * 不知道它现在在哪个模式（接着之前的会话、它又没报）就不动。
 */
async function switchPlanMode(
  rpc: StdioRpc,
  ctx: TaskRuntimeContext,
  tag: string,
  sessionId: string,
  modes: ReturnType<typeof acpModes>,
  reportedCurrent: string | null,
  observed: string | null,
  /** false：它的计划只能在它自己的界面里批准（见 acpPlanApprovalOnlyInOwnUi），不切进去，已经在里面的切出来。 */
  canEnter = true
): Promise<void> {
  const plan = acpPlanMode(modes.ids);
  if (!plan) {
    if (ctx.planMode) ctx.log(`[${tag}] 它没有计划模式，这一轮只靠提示词要求它先出计划、不改文件`);
    return;
  }
  if (ctx.planMode && !canEnter) ctx.log(`[${tag}] 它的计划只能在它自己的界面里批准，Xgent 批不了：不用它的计划模式，这一轮只靠提示词要求它先出计划、不改文件`);
  const current = reportedCurrent ?? observed;
  let target: { id: string; name: string } | undefined;
  if (ctx.planMode && canEnter) {
    if (current !== plan.id) target = plan;
  } else if (current === plan.id) {
    target = modes.ids.find((mode) => mode.id === "default") ?? modes.ids.find((mode) => mode.id !== plan.id);
  }
  if (!target) return;
  try {
    if (modes.configId) await rpc.request("session/set_config_option", { sessionId, configId: modes.configId, value: target.id }, INIT_TIMEOUT_MS);
    else await rpc.request("session/set_mode", { sessionId, modeId: target.id }, INIT_TIMEOUT_MS);
    ctx.log(target === plan ? `计划模式：已切到它自己的「${target.name}」模式` : ctx.planMode ? `它还在自己的计划模式里：切回「${target.name}」模式` : `计划模式已关：切回「${target.name}」模式`);
  } catch (err) {
    ctx.log(`[${tag}] 切不了「${target.name}」模式：${(err as Error).message}`);
  }
}

/**
 * 计划只能在它自己的界面里批准的 Agent（按握手时报的名字认）：不用它的计划模式，只靠 Xgent 的计划模式提示词，
 * 批准时照常发「计划已批准」就行（内置的豆包 CLI 一直是这样）。
 * 豆包 CLI 2.40（2026-12-21 实测）：计划交上去后要在它自己的界面上点批准；ACP 这边回「execute」或「计划已批准」，
 * 它都当成还在出计划、重新提交审核；客户端把它切出计划模式，它又记成「计划被拒绝并取消」，不肯照着做；
 * 而且每出一次计划都要为它自己的计划文件弹两次审批。
 */
export function acpPlanApprovalOnlyInOwnUi(caps: Pick<AcpAgentCaps, "agentName">): boolean {
  return isDoubaoAgent(caps);
}

/** 按握手时报的名字认豆包（内置的豆包 CLI 和「通用接入」里填的豆包都算）。 */
function isDoubaoAgent(caps: Pick<AcpAgentCaps, "agentName">): boolean {
  return /doubao|豆包/i.test(caps.agentName ?? "");
}

/** 这条命令在 Windows 上会不会经过 PowerShell 转一手：npm 生成的和 Node 自带的 .ps1 能直接跑它们背后的程序，别的 .ps1
 * 要经 PowerShell，来回不停的 stdin 会被它截住、改编码，改用同名的 .cmd。 */
export function acpPrefersCmdShim(bin: string): boolean {
  if (process.platform !== "win32") return false;
  const resolved = resolveCliBinary(bin);
  return Boolean(resolved && /\.ps1$/i.test(resolved) && !npmShimTarget(resolved));
}

/** 启动 ACP 进程：真正的 exe 放到看不见的桌面上跑（它再开的窗口不会闪出来），其余照常隐藏窗口启动。 */
export function spawnAcpProcess(bin: string, args: string[], opts: { cwd: string; env?: Record<string, string> }): ChildProcess {
  const env = opts.env && Object.keys(opts.env).length ? { ...process.env, ...opts.env } : undefined;
  const exe = resolveCliBinary(bin, { preferCmdShim: true });
  return (
    (exe && spawnOnHiddenDesktop(exe, args, { cwd: opts.cwd, forwardStdin: true, env })) ||
    spawnCli(bin, args, { cwd: opts.cwd, env, preferCmdShim: acpPrefersCmdShim(bin) })
  );
}

interface AcpToolCall {
  toolCallId?: string;
  name?: string;
  title?: string;
  kind?: string;
  rawInput?: Record<string, unknown>;
  args?: Record<string, unknown>;
  locations?: { path?: string }[];
}

/** 要执行的命令：各家写法不一样（CommandLine / command 字符串 / command 数组）。 */
function commandOf(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  if (typeof input.CommandLine === "string") return input.CommandLine;
  if (typeof input.command === "string") return input.command;
  if (Array.isArray(input.command) && input.command.every((part) => typeof part === "string")) return input.command.join(" ");
  if (typeof input.cmd === "string") return input.cmd;
  return "";
}

/** 把一次权限询问翻成审批页里能看懂的一条。 */
export function describeAcpPermission(
  toolCall: AcpToolCall,
  workspacePath: string,
  label = "Antigravity",
  /** 它正在做的那一步（最近一个还没做完的工具调用的标题）：要权限时没给具体命令 / 文件，就拿这个说明。 */
  step = ""
): { command: string; reason: string; riskLevel: RiskLevel; vague: boolean } {
  const input = toolCall.rawInput ?? toolCall.args ?? {};
  const str = (value: unknown) => (typeof value === "string" ? value : "");
  const kind = toolCall.kind ?? "other";
  let command: string;
  let what: string;
  // 有的 Agent 要权限时只给一个标题，不给具体命令 / 文件（豆包 CLI 只给「Bash」，2026-12-21 实测）
  let vague = false;
  if (kind === "execute") {
    const given = commandOf(input);
    vague = !given;
    command = given || toolCall.title || `（${label} 没给出命令）`;
    what = "执行命令";
  } else if (kind === "edit" || kind === "delete" || kind === "move") {
    const given = str(input.Path) || str(input.TargetFile) || str(input.path) || str(input.file_path) || str(input.filePath) || str(toolCall.locations?.[0]?.path);
    vague = !given;
    command = `修改文件 ${workspaceRelative(workspacePath, given || toolCall.title || "")}`.trim();
    what = "修改文件";
  } else {
    command = toolCall.title || toolCall.name || "（未知操作）";
    what = `使用 ${toolCall.name ?? "工具"}`;
  }
  const risk = scanRisk(command);
  const doing = step.trim() && step.trim() !== toolCall.title ? `，这一步在做：${step.trim()}` : "";
  const vagueNote = vague ? `（没给出具体${kind === "execute" ? "命令" : "文件"}${doing}）` : "";
  return {
    command,
    reason: [`${label} 请求${what}`, risk?.reason].filter(Boolean).join("：") + (str(input.toolSummary) ? `（${str(input.toolSummary)}）` : "") + vagueNote,
    riskLevel: risk?.riskLevel ?? (kind === "execute" || kind === "edit" || kind === "delete" ? "medium" : "low"),
    vague,
  };
}

/** 审批结果 → agy 给的选项（allow_once / allow_always / reject_once …）。 */
export function pickAcpOption(options: { optionId: string; kind?: string; name?: string }[], decision: ApprovalDecision): string | null {
  const byKind = (...kinds: string[]) => kinds.map((kind) => options.find((option) => option.kind === kind)).find(Boolean);
  const chosen =
    decision === "deny" ? byKind("reject_once", "reject_always") : decision === "approve_always" ? byKind("allow_always", "allow_once") : byKind("allow_once", "allow_always");
  return chosen?.optionId ?? null;
}

const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

function looksUnauthenticated(text: string): boolean {
  return /not logged in|authentication required|auth_required|unauthenticated|sign in|login/i.test(text);
}

export async function dispatchViaAcp(opts: AcpDispatchOptions): Promise<AcpOutcome> {
  const { ctx } = opts;
  const label = opts.runtime?.label ?? "Antigravity";
  const tag = opts.runtime?.label ?? "antigravity";
  const bin = opts.runtime?.bin ?? config.antigravity.bin;
  const timeoutSec = opts.runtime?.timeoutSec ?? config.antigravity.timeoutSec;
  const logDir = path.join(config.dataDir, "agy-logs");
  const logFile = path.join(logDir, `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.log`);
  try {
    fs.mkdirSync(logDir, { recursive: true });
  } catch {
    // 建不了就不看日志，照样跑
  }
  const args = opts.runtime?.args ?? [
    "acp",
    "--log-file",
    logFile,
    "--add-dir",
    ctx.workspacePath,
    ...opts.extraDirs.flatMap((dir) => ["--add-dir", dir]),
    ...(ctx.permissionMode === "full" ? ["--dangerously-skip-permissions"] : []),
  ];

  const generic = opts.runtime?.generic;
  let child: ChildProcess;
  try {
    child = spawnAcpProcess(bin, args, { cwd: ctx.workspacePath, env: generic?.env });
  } catch (err) {
    return { kind: "unavailable", reason: (err as Error).message };
  }
  const rpc = new StdioRpc(child, `${label} ACP`);
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString("utf8")).slice(-8000);
  });
  let exited = false;
  const exitedPromise = new Promise<void>((resolve) => {
    child.on("error", (err) => {
      exited = true;
      rpc.fail(err.message);
      resolve();
    });
    child.on("close", (code) => {
      exited = true;
      rpc.fail(`${label} ACP 已退出（exit ${code}）`);
      resolve();
    });
  });
  const removeLog = () => fs.rm(logFile, { force: true }, () => undefined);

  // 1. 握手：失败说明这个 agy 没有 ACP（版本太老），交给老办法。
  let caps: AcpAgentCaps;
  try {
    const init = await rpc.request("initialize", ACP_INITIALIZE_PARAMS, generic?.initTimeoutMs ?? INIT_TIMEOUT_MS);
    caps = readAcpCapabilities(init);
  } catch (err) {
    killProcessTree(child);
    removeLog();
    const tail = stderrTail(stderr);
    return { kind: "unavailable", reason: `${(err as Error).message}${tail ? `：${tail}` : ""}${generic ? "。看看启动参数是不是让它进了 ACP 模式（比如 --acp 或 acp）" : ""}` };
  }
  if (generic && caps.protocolVersion !== null && caps.protocolVersion !== 1) {
    killProcessTree(child);
    return { kind: "unavailable", reason: `它用的 ACP 协议版本是 ${caps.protocolVersion}，Xgent 目前只支持版本 1` };
  }

  let sessionId: string | null = null;
  let live = false; // session/load 会先重播历史，那些不转发
  let stoppedReason: string | null = null;
  let finished = false;
  let waitingApprovals = 0;
  let text = "";
  let repliedThisTurn = false;
  let replyText = "";
  const deniedCommands: string[] = [];
  const tools = new Map<string, AcpToolCall>();
  const printedTools = new Set<string>();
  let observedMode: string | null = null;
  /** 它正在做的那一步（最近一个还没做完的工具调用的标题）：要权限时没给具体命令，审批里拿这个说明。 */
  let currentStep = "";
  const flushText = () => {
    if (text.trim()) {
      replyText += text.trim() + "\n";
      ctx.agentMessage(text.trim());
      repliedThisTurn = true;
    }
    text = "";
  };
  const stopTail = opts.runtime ? () => {} : tailAgyLogFile(logFile, (notice) => ctx.terminal(`\n$ [${tag}:notice] ${notice}\n`));

  const stop = (reason: string) => {
    if (stoppedReason) return;
    stoppedReason = reason;
    if (sessionId) rpc.notify("session/cancel", { sessionId });
    setTimeout(() => {
      if (!exited) killProcessTree(child);
    }, CANCEL_GRACE_MS).unref();
  };
  opts.register({ child, stop });

  rpc.onRequest = async (method, params) => {
    if (method !== "session/request_permission") {
      ctx.log(`[${tag}] 收到 Xgent 还不支持的请求 ${method}，已回复不支持`);
      throw Object.assign(new Error(`Xgent 不支持 ${method}`), { code: -32601 });
    }
    const options = (params.options ?? []) as { optionId: string; kind?: string; name?: string }[];
    // 规范里这里的 toolCall 只是一次「更新」：前面 tool_call 报过的命令、文件这里可以不再带，合起来看
    const asked: AcpToolCall = params.toolCall ?? {};
    const toolCall = { ...((asked.toolCallId && tools.get(asked.toolCallId)) || {}), ...asked };
    const { command, reason, riskLevel, vague } = describeAcpPermission(toolCall, ctx.workspacePath, label, currentStep);
    let decision: ApprovalDecision;
    if (generic && ctx.permissionMode === "full" && !ctx.planMode) {
      // 完全访问：通用 Agent 没有统一的「跳过权限」参数，它来问就直接允许（计划模式下照样问人，和 Grok 一样）。
      ctx.log(`完全访问：自动允许 ${command}`);
      decision = "approve_once";
    } else if (ctx.permissionMode === "auto" && !vague && !shouldGate(riskLevel, "auto")) {
      // 帮我批准：只有高风险的才问人，其余自动放行（和别的 Agent 的「帮我批准」一致）。
      ctx.log(`帮我批准：自动允许 ${command}`);
      decision = "approve_once";
    } else {
      // 帮我批准也问：它没说具体要做什么，看不出风险高低
      if (ctx.permissionMode === "auto" && vague) ctx.log(`帮我批准：它没说具体要做什么，看不出风险，这次问你`);
      waitingApprovals += 1;
      try {
        ctx.log(`${reason}，等待审批：${command}`);
        ctx.setStatus("needs_approval");
        const mcpServer = attachedMcpCall(toolCall, opts.mcpServers) ?? undefined;
        const result = await ctx.requestApproval({ command, cwd: ctx.workspacePath, riskLevel, reason, onceOnly: vague, mcpServer });
        decision = result.decision;
        ctx.log(`审批结果：${decision === "deny" ? "拒绝" : "允许"} ${command}${result.note ? `（${result.note}）` : ""}`);
      } finally {
        waitingApprovals -= 1;
        if (waitingApprovals === 0 && !finished && !stoppedReason) ctx.setStatus("running");
      }
    }
    if (decision === "deny") deniedCommands.push(command);
    const optionId = pickAcpOption(options, decision);
    return optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
  };

  rpc.onNotification = (method, params) => {
    if (method !== "session/update") return;
    const update = params.update ?? {};
    // 接着之前的会话时重播的历史不转发，但它切到了哪个模式要记下（计划模式开关用）
    if (update.sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string") observedMode = update.currentModeId;
    if (!live) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content?.type === "text" && typeof update.content.text === "string") {
          ctx.replyDelta?.(update.content.text, { restart: !text });
          text += update.content.text;
        }
        break;
      case "tool_call":
      case "tool_call_update": {
        if (update.sessionUpdate === "tool_call") flushText();
        const known = { ...(tools.get(update.toolCallId) ?? {}), ...update };
        if (update.toolCallId) tools.set(update.toolCallId, known);
        const finished = update.status === "completed" || update.status === "failed";
        const title = typeof known.title === "string" ? known.title.trim() : "";
        if (!finished && title) currentStep = title;
        else if (finished && title === currentStep) currentStep = "";
        // 有的 Agent 发 tool_call 时就已经做完了（status: completed），不会再有 update
        if (!finished) break;
        if (update.toolCallId) {
          if (printedTools.has(update.toolCallId)) break;
          printedTools.add(update.toolCallId);
        }
        const output = Array.isArray(update.content)
          ? update.content
              .map((part: any) =>
                part?.type === "diff" && typeof part.path === "string" ? `（改动 ${part.path}）` : part?.content?.type === "text" ? part.content.text : ""
              )
              .filter(Boolean)
              .join("\n")
          : "";
        const head = known.kind === "execute" ? commandOf(known.rawInput) || String(known.title ?? "") : `[${tag}:${known.name ?? "tool"}] ${known.title ?? ""}`;
        ctx.terminal(`\n$ ${head}${update.status === "failed" ? "（失败 / 被拒绝）" : ""}\n${output ? `${output.slice(0, 4000)}\n` : ""}`);
        break;
      }
      default:
        break; // 思考过程、用量刷新、命令列表、标题……不展示
    }
  };

  const reportTimeout = () => {
    ctx.agentMessage(`${label} 运行超时（${timeoutSec}s），已终止。做到一半的改动可能已经写进工作区。`);
    ctx.setStatus("failed");
  };
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = !stoppedReason; // 用户刚点了停止的算停止
    stop("超时");
  }, timeoutSec * 1000);

  try {
    const specs = isDoubaoAgent(caps) ? doubaoMcpServers(opts.mcpServers) : opts.mcpServers;
    const mcpServers = toAcpMcpServers(specs, generic ? caps.httpMcp : opts.runtime?.httpMcp);
    if (generic && !caps.httpMcp) {
      const skipped = opts.mcpServers.filter((server) => server.transport === "http" && server.url).map((server) => server.name);
      if (skipped.length) ctx.log(`[${tag}] 它不支持 HTTP 类型的 MCP，这些这一轮没挂上：${skipped.join(", ")}`);
    }
    if (mcpServers.length) ctx.log(`已挂载 MCP（只在这个对话里生效）: ${mcpServers.map((s) => s.name).join(", ")}`);
    ctx.terminal(
      `$ ${bin} ${opts.runtime ? opts.runtime.args.join(" ") : "acp"}  (${opts.resumeSessionId ? `续接 ${opts.resumeSessionId}` : "新对话"}，${ctx.permissionMode === "full" ? "完全访问：不询问权限" : ctx.permissionMode === "auto" ? "帮我批准：高风险操作才问你" : "请求批准：要权限的操作都问你"})\n`
    );
    ctx.setStatus("running");
    let session: any;
    /** 通用 Agent 接不上之前的会话时，带在这一轮前面的之前对话。 */
    let history = "";
    if (generic) {
      if (generic.authMethod) {
        await rpc.request("authenticate", { methodId: generic.authMethod }, GENERIC_SESSION_TIMEOUT_MS);
        ctx.log(`[${tag}] 已按「${generic.authMethod}」登录`);
      }
      if (opts.resumeSessionId) {
        const how = caps.loadSession ? "session/load" : caps.resume ? "session/resume" : null;
        if (how) {
          try {
            session = (await rpc.request(how, { sessionId: opts.resumeSessionId, cwd: ctx.workspacePath, mcpServers }, GENERIC_SESSION_TIMEOUT_MS)) ?? {};
            sessionId = opts.resumeSessionId;
          } catch (err) {
            if (isAcpAuthError(err)) throw err;
            ctx.log(`[${tag}] 接不上之前的对话（${(err as Error).message}），开个新对话，把之前聊的内容带上`);
          }
        } else {
          ctx.log(`[${tag}] 它不支持接着之前的对话，开个新对话，把之前聊的内容带上`);
        }
        if (!sessionId) history = generic.history?.() ?? "";
      }
      if (!sessionId) {
        const dirs = generic.additionalDirectories ?? [];
        session = await rpc.request(
          "session/new",
          { cwd: ctx.workspacePath, mcpServers, ...(caps.additionalDirectories && dirs.length ? { additionalDirectories: dirs } : {}) },
          GENERIC_SESSION_TIMEOUT_MS
        );
        sessionId = String(session?.sessionId ?? "");
      }
    } else if (opts.resumeSessionId) {
      try {
        session = await rpc.request("session/load", { sessionId: opts.resumeSessionId, cwd: ctx.workspacePath, mcpServers }, INIT_TIMEOUT_MS);
      } catch (err) {
        throw new Error(`接不上之前的 ${label} 对话（${opts.resumeSessionId}）：${(err as Error).message}`);
      }
      sessionId = opts.resumeSessionId;
    } else {
      session = await rpc.request("session/new", { cwd: ctx.workspacePath, mcpServers }, INIT_TIMEOUT_MS);
      sessionId = String(session?.sessionId ?? "");
    }
    if (!sessionId) throw new Error(`${label} 没有返回对话 ID`);
    ctx.setSessionKey(sessionId);

    let reportedModel: string | null = opts.model || session?.models?.currentModelId || null;
    if (generic) {
      // 接着之前的会话时，有的 Agent 不再报模型 / 模式选项：用上次新建会话时记下的
      const fresh = Boolean(acpModelChoices(session).control || acpModes(session).ids.length);
      if (fresh && generic.key) rememberSessionOptions(generic.key, session);
      const source = fresh ? session : (generic.key && sessionOptionsMemo.get(generic.key)) || {};
      const choices = acpModelChoices(source);
      // 记下的选项里的「当前模型」是新建那个会话时的，接着的会话可能早换过了：不知道就当不知道，照样设一次
      const current = fresh ? choices.current : null;
      reportedModel = opts.model || current;
      if (opts.model && opts.model !== current) {
        if (!choices.control) {
          ctx.log(`[${tag}] 它没有提供选模型的办法，这一轮用它自己的默认模型（${opts.model} 没用上）`);
          reportedModel = null;
        } else {
          if (choices.models.length && !choices.models.some((model) => model.id === opts.model)) {
            throw new Error(`它没有模型 ${opts.model}，能用的有：${choices.models.map((model) => model.id).join("、")}`);
          }
          try {
            if (choices.control === "config") await rpc.request("session/set_config_option", { sessionId, configId: choices.configId, value: opts.model }, INIT_TIMEOUT_MS);
            else await rpc.request("session/set_model", { sessionId, modelId: opts.model }, INIT_TIMEOUT_MS);
          } catch (err) {
            throw new Error(`选不了模型 ${opts.model}：${(err as Error).message}`);
          }
        }
      }
      await switchPlanMode(rpc, ctx, tag, sessionId, acpModes(source), fresh ? acpModes(session).current : null, observedMode, !acpPlanApprovalOnlyInOwnUi(caps));
    } else if (opts.model) {
      try {
        await rpc.request("session/set_model", { sessionId, modelId: opts.model }, INIT_TIMEOUT_MS);
      } catch (err) {
        if (opts.runtime) throw err;
        ctx.log(`[${tag}] 选不了模型 ${opts.model}（${(err as Error).message}），这一轮用 ${label} 自己的默认模型`);
      }
    }
    if (opts.effort) {
      try {
        await rpc.request("session/set_config_option", { sessionId, configId: "thought_level", value: opts.effort }, INIT_TIMEOUT_MS);
      } catch (err) {
        ctx.log(`[${tag}] 设不了思考强度 ${opts.effort}：${(err as Error).message}`);
      }
    }
    if (reportedModel) ctx.reportModel?.(String(reportedModel));

    const prompt: unknown[] = [{ type: "text", text: history ? `${history}\n\n${opts.prompt}` : opts.prompt }];
    // 通用 Agent 握手时说了收图片才直接发（ACP 规定图片是可选能力）；不收的，提示词里本来就写了图片路径
    const sendImages = !generic || caps.image;
    if (!sendImages && opts.images.length) ctx.log(`[${tag}] 它不直接收图片，${opts.images.length} 张图片只在提示词里写了路径`);
    for (const image of sendImages ? opts.images : []) {
      const mimeType = IMAGE_MIME[path.extname(image).toLowerCase()];
      try {
        if (!mimeType) throw new Error("不支持的图片格式");
        prompt.push({ type: "image", mimeType, data: fs.readFileSync(image).toString("base64") });
      } catch (err) {
        ctx.log(`图片 ${image} 没能直接发给 ${label}（${(err as Error).message}），只在提示词里写了路径`);
      }
    }
    if (sendImages && opts.images.length) ctx.log(`附带 ${opts.images.length} 张图片`);

    live = true;
    if (stoppedReason) rpc.notify("session/cancel", { sessionId });
    const result = await Promise.race([
      rpc.request("session/prompt", { sessionId, prompt }),
      exitedPromise.then(() => {
        throw new Error(stoppedReason ? "stopped" : `${label} 中途退出了\n${stderrTail(stderr, 5)}`);
      }),
    ]);
    finished = true;
    flushText();
    const usage = result?.usage;
    if (usage) {
      ctx.reportUsage?.({
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cachedReadTokens,
        cacheWriteTokens: usage.cachedWriteTokens,
      });
    }
    const stopReason = String(result?.stopReason ?? "");
    if (timedOut) reportTimeout();
    else if (stoppedReason || stopReason === "cancelled") {
      ctx.log(`${label} 已停止：${stoppedReason ?? "已取消"}`);
    } else {
      if (stopReason && stopReason !== "end_turn") ctx.log(`[${tag}] 这一轮结束原因：${stopReason}`);
      // agy 被拒绝之后常常一句话不说就结束这一轮（实测），不说明的话对话里像什么都没发生。
      if (!repliedThisTurn) {
        ctx.agentMessage(
          deniedCommands.length
            ? `${label} 没有继续：你拒绝了「${deniedCommands.at(-1)}」，它就结束了这一轮，没有别的回复。需要的话换个说法再让它做。`
            : `（${label} 这一轮没有回复文字，可以在「终端」里看它做了什么。）`
        );
      }
      const verification = verificationFailure(replyText, label);
      if (verification) {
        ctx.agentMessage(verification);
        ctx.log(`[${tag}] verification_required`);
        ctx.setStatus("failed");
      } else ctx.setStatus("review");
    }
  } catch (err) {
    finished = true;
    flushText();
    if (timedOut) reportTimeout();
    else if (stoppedReason) {
      ctx.log(`${label} 已停止：${stoppedReason}`);
    } else {
      const message = (err as Error).message;
      ctx.agentMessage(
        generic
          ? isAcpAuthError(err)
            ? acpAuthHint(label, caps, message)
            : `调用 ${label} 失败：${message}`
          : looksUnauthenticated(`${message}\n${stderr}`)
          ? `${label} 需要先登录：请运行 ${opts.runtime?.loginCommand ?? "agy"}，完成登录后重试。`
          : `调用 ${label} 失败：${message}`
      );
      ctx.setStatus("failed");
    }
  } finally {
    clearTimeout(timeout);
    stopTail();
    opts.unregister();
    if (waitingApprovals > 0) ctx.cancelPendingApprovals?.(`${label} 已经结束，这条审批自动取消`);
    // 关掉输入，agy 自己退出；它留下的子进程（比如帮你开着的开发服务器）不动。等不到退出才强制结束。
    child.stdin?.end();
    const forced = setTimeout(() => {
      if (!exited) killProcessTree(child);
    }, EXIT_GRACE_MS);
    forced.unref();
    void exitedPromise.then(() => {
      clearTimeout(forced);
      removeLog();
    });
  }
  return { kind: "done" };
}
