import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config.ts";
import { parseEnvLines, type CustomAcpSpec, type CustomAgentDefinition } from "../services/customAgentService.ts";
import type { ModelOption } from "../types.ts";
import {
  ACP_INITIALIZE_PARAMS,
  acpAuthHint,
  acpModelChoices,
  acpModes,
  acpPlanApprovalOnlyInOwnUi,
  acpPlanMode,
  dispatchViaAcp,
  isAcpAuthError,
  readAcpCapabilities,
  spawnAcpProcess,
  type AcpRun,
} from "./antigravityAcp.ts";
import { additionalWorkspaceDirs, splitTemplateArgs } from "./custom.ts";
import { StdioRpc, stderrTail } from "./jsonRpcStdio.ts";
import { runtimeKeyOf, type AgentAdapter, type TaskRuntimeContext, type TurnInput } from "./types.ts";
import { cliAvailable, killProcessTree } from "./winSpawn.ts";
import { buildWorkspacePrompt } from "./workspacePrompt.ts";

// 通用 ACP Agent：任何支持 Agent Client Protocol（agentclientprotocol.com）的命令行 Agent，
// 填上启动命令（比如 npx -y @google/gemini-cli --acp）就能当任务的执行者：
// 审批走 Xgent 的审批队列，MCP 按对话传进去，能接着上次的会话就接着，不能就把之前的对话带在提示词前面。
// 协议部分和 Antigravity / 豆包 / Grok 共用 antigravityAcp.ts 里的 dispatchViaAcp。

/** 第一次用 npx 启动要先下载，握手要多等。 */
const RUN_INIT_TIMEOUT_MS = 180_000;
const PROBE_INIT_TIMEOUT_MS = 120_000;
const PROBE_SESSION_TIMEOUT_MS = 60_000;
const PROBE_TTL_MS = 10 * 60_000;
/** 失败的探测结果只记一小会：用户去登录 / 装好之后很快就能重新探到。 */
const PROBE_FAILURE_TTL_MS = 30_000;

const running = new Map<string, AcpRun>();

export type AcpAgentSpec = Pick<CustomAcpSpec, "command" | "args"> & { env: string; authMethod?: string; defaultModel?: string };

export interface AcpProbeResult {
  /** 握手成功、也能新建对话。 */
  ok: boolean;
  /** 走到了哪一步：start 启动不了，initialize 握手失败，session 握手成功但新建对话失败，done 全部成功。 */
  stage: "start" | "initialize" | "session" | "done";
  error: string | null;
  /** 新建对话时它说要先登录。 */
  authRequired: boolean;
  agentName: string | null;
  agentVersion: string | null;
  protocolVersion: number | null;
  capabilities: { loadSession: boolean; resume: boolean; image: boolean; httpMcp: boolean; additionalDirectories: boolean } | null;
  authMethods: { id: string; name: string; description?: string }[];
  models: ModelOption[];
  currentModel: string | null;
  /** config：用会话配置项选模型；legacy：老的 session/set_model；null：不能选。 */
  modelControl: "config" | "legacy" | null;
  modes: { id: string; name: string }[];
  hasPlanMode: boolean;
  /** 它的计划只能在它自己的界面里批准（豆包 CLI）：Xgent 不用它的计划模式，只靠提示词。 */
  planApprovalOwnUiOnly: boolean;
  /** 它的错误输出最后几行（排查用）。 */
  stderr: string;
  elapsedMs: number;
}

/** 同一个 Agent（命令、参数、环境变量、登录方式都一样）的标识。 */
export function acpAgentKey(spec: AcpAgentSpec): string {
  return createHash("sha1")
    .update(JSON.stringify([spec.command.trim(), spec.args.trim(), spec.env.trim(), spec.authMethod?.trim() ?? ""]))
    .digest("hex")
    .slice(0, 16);
}

function templateValues(workspace: string, extraDirs: string[], model: string): Record<string, string | string[]> {
  return {
    workspace,
    addDirArgs: extraDirs.flatMap((dir) => ["--add-dir", dir]),
    accessPaths: [workspace, ...extraDirs].join(";"),
    model,
    prompt: "",
    rawPrompt: "",
    session: "",
    mcpConfig: "",
  };
}

const HISTORY_MAX_MESSAGES = 20;
const HISTORY_MAX_CHARS = 8000;
const HISTORY_ITEM_CHARS = 1500;

/** 接不上之前的会话时带在这一轮前面的之前对话：从最新往前取，最多 20 条、约 8000 字，单条过长截断。 */
export function formatAcpHistory(messages: Array<{ role: "user" | "assistant"; content: string }>): string {
  const picked: string[] = [];
  let used = 0;
  let omitted = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    let text = messages[i]!.content.trim();
    if (!text) continue;
    if (text.length > HISTORY_ITEM_CHARS) text = `${text.slice(0, HISTORY_ITEM_CHARS - 1)}…`;
    const line = `${messages[i]!.role === "user" ? "用户" : "你（Agent）"}：${text}`;
    if (picked.length >= HISTORY_MAX_MESSAGES || (picked.length > 0 && used + line.length > HISTORY_MAX_CHARS)) {
      omitted = true;
      break;
    }
    picked.push(line);
    used += line.length;
  }
  if (!picked.length) return "";
  return [
    `（这一轮没能接着之前的会话，下面是这个任务之前的对话，按时间顺序${omitted ? "，更早的已省略" : ""}，用来理解上下文）`,
    ...picked.reverse(),
    "（以上是之前的对话，下面是这一轮的要求）",
  ].join("\n\n");
}

// ---- 探测：启动它、握手、新建一个对话看看有哪些模型，然后关掉。不发提示词，不花额度。 ----

const probeCache = new Map<string, { at: number; result: AcpProbeResult }>();
const probesInFlight = new Map<string, Promise<AcpProbeResult>>();

export function probeAcpAgent(spec: AcpAgentSpec, opts: { refresh?: boolean } = {}): Promise<AcpProbeResult> {
  const key = acpAgentKey(spec);
  const inFlight = probesInFlight.get(key);
  if (inFlight) return inFlight;
  const cached = probeCache.get(key);
  if (!opts.refresh && cached && Date.now() - cached.at < (cached.result.ok ? PROBE_TTL_MS : PROBE_FAILURE_TTL_MS)) return Promise.resolve(cached.result);
  const promise = runProbe(spec)
    .then((result) => {
      probeCache.set(key, { at: Date.now(), result });
      return result;
    })
    .finally(() => probesInFlight.delete(key));
  probesInFlight.set(key, promise);
  return promise;
}

async function runProbe(spec: AcpAgentSpec): Promise<AcpProbeResult> {
  const started = Date.now();
  const base: AcpProbeResult = {
    ok: false,
    stage: "start",
    error: null,
    authRequired: false,
    agentName: null,
    agentVersion: null,
    protocolVersion: null,
    capabilities: null,
    authMethods: [],
    models: [],
    currentModel: null,
    modelControl: null,
    modes: [],
    hasPlanMode: false,
    planApprovalOwnUiOnly: false,
    stderr: "",
    elapsedMs: 0,
  };
  const done = (patch: Partial<AcpProbeResult>): AcpProbeResult => ({ ...base, ...patch, elapsedMs: Date.now() - started });

  const command = spec.command.trim();
  if (!command) return done({ error: "还没填启动命令" });
  if (!cliAvailable(command)) return done({ error: `找不到命令 ${command}：先装好它，或者填程序的完整路径` });
  let env: Record<string, string>;
  try {
    env = parseEnvLines(spec.env);
  } catch (err) {
    return done({ error: (err as Error).message });
  }
  const dir = path.join(config.dataDir, "acp-probe");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // 建不了就用临时目录
  }
  const cwd = fs.existsSync(dir) ? dir : os.tmpdir();
  const args = splitTemplateArgs(spec.args, templateValues(cwd, [], spec.defaultModel ?? ""));

  let child: ChildProcess;
  try {
    child = spawnAcpProcess(command, args, { cwd, env });
  } catch (err) {
    return done({ error: `启动不了：${(err as Error).message}` });
  }
  const rpc = new StdioRpc(child, "ACP 探测");
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-8000);
  });
  child.on("error", (err) => rpc.fail(err.message));
  child.on("close", (code) => rpc.fail(`它退出了（exit ${code}）`));
  // 探测不发提示词，它不该来要权限；真来了就回不支持
  rpc.onRequest = async (method) => {
    throw Object.assign(new Error(`探测时不处理 ${method}`), { code: -32601 });
  };

  try {
    let init: unknown;
    try {
      init = await rpc.request("initialize", ACP_INITIALIZE_PARAMS, PROBE_INIT_TIMEOUT_MS);
    } catch (err) {
      return done({
        stage: "initialize",
        error: `握手失败：${(err as Error).message}。看看启动参数是不是让它进了 ACP 模式（比如 --acp 或 acp）`,
        stderr: stderrTail(stderr),
      });
    }
    const caps = readAcpCapabilities(init);
    const info: Partial<AcpProbeResult> = {
      agentName: caps.agentName,
      agentVersion: caps.agentVersion,
      protocolVersion: caps.protocolVersion,
      capabilities: {
        loadSession: caps.loadSession,
        resume: caps.resume,
        image: caps.image,
        httpMcp: caps.httpMcp,
        additionalDirectories: caps.additionalDirectories,
      },
      authMethods: caps.authMethods,
    };
    if (caps.protocolVersion !== null && caps.protocolVersion !== 1) {
      return done({ ...info, stage: "initialize", error: `它用的 ACP 协议版本是 ${caps.protocolVersion}，Xgent 目前只支持版本 1` });
    }
    try {
      if (spec.authMethod?.trim()) await rpc.request("authenticate", { methodId: spec.authMethod.trim() }, PROBE_SESSION_TIMEOUT_MS);
      const session = await rpc.request("session/new", { cwd, mcpServers: [] }, PROBE_SESSION_TIMEOUT_MS);
      const choices = acpModelChoices(session);
      const modes = acpModes(session).ids;
      return done({
        ...info,
        ok: true,
        stage: "done",
        models: choices.models,
        currentModel: choices.current,
        modelControl: choices.control,
        modes,
        hasPlanMode: Boolean(acpPlanMode(modes)),
        planApprovalOwnUiOnly: Boolean(acpPlanMode(modes)) && acpPlanApprovalOnlyInOwnUi(caps),
        stderr: stderrTail(stderr),
      });
    } catch (err) {
      const auth = isAcpAuthError(err);
      return done({
        ...info,
        stage: "session",
        authRequired: auth,
        error: auth ? acpAuthHint(caps.agentName || command, caps, (err as Error).message) : `握手成功，但新建对话失败：${(err as Error).message}`,
        stderr: stderrTail(stderr),
      });
    }
  } finally {
    killProcessTree(child);
  }
}

// ---- Agent ----

export class CustomAcpAdapter implements AgentAdapter {
  readonly id: string;
  readonly kind = "custom-acp" as const;
  readonly name: string;
  readonly description: string;
  readonly supportsMcp = true;
  private readonly agent: CustomAgentDefinition;

  constructor(agent: CustomAgentDefinition) {
    this.agent = agent;
    this.id = agent.id;
    this.name = agent.name;
    this.description = agent.description || "通过 ACP 协议接入的本机 Agent";
  }

  private get spec(): CustomAcpSpec | null {
    return this.agent.acp?.command ? this.agent.acp : null;
  }

  isConfigured() {
    const spec = this.spec;
    return Boolean(spec && cliAvailable(spec.command));
  }

  configHint() {
    const spec = this.spec;
    if (!spec) return "还没填启动命令";
    return cliAvailable(spec.command) ? `${spec.command} ${spec.args}`.trim() : `找不到命令 ${spec.command}：先装好它，或者填程序的完整路径`;
  }

  defaultModel(): string | null {
    return this.spec?.defaultModel || null;
  }

  async discoverWorkspaces() {
    return [];
  }

  /** 它自己报的模型（探测一次记 10 分钟）。 */
  async listModels(): Promise<ModelOption[]> {
    const spec = this.spec;
    if (!spec || !cliAvailable(spec.command)) return [];
    return (await probeAcpAgent(spec)).models;
  }

  private async dispatch(ctx: TaskRuntimeContext, input: TurnInput): Promise<void> {
    const spec = this.spec;
    if (!spec) throw new Error(`${this.name} 还没填启动命令`);
    let env: Record<string, string>;
    try {
      env = parseEnvLines(spec.env);
    } catch (err) {
      throw new Error(`${this.name} 的环境变量格式不对：${(err as Error).message}`);
    }
    const extraDirs = additionalWorkspaceDirs(ctx);
    const model = ctx.model || spec.defaultModel || null;
    // 参数里自己写了 {model} 的，模型已经通过参数传了，不再用协议设
    const modelInArgs = spec.args.includes("{model}");
    const args = splitTemplateArgs(spec.args, templateValues(ctx.workspacePath, extraDirs, model ?? ""));
    if (modelInArgs && model) ctx.reportModel?.(model);
    const prompt = spec.workspacePrompt
      ? buildWorkspacePrompt(ctx.workspacePath, input.text, ctx.workspacePrompt, ctx.workspaceKnowledge, input.images, ctx.workspaceAccessPaths)
      : input.text;
    const result = await dispatchViaAcp({
      ctx,
      runtime: {
        label: this.name,
        bin: spec.command,
        args,
        timeoutSec: spec.timeoutSec || 3600,
        loginCommand: "",
        generic: {
          env,
          initTimeoutMs: RUN_INIT_TIMEOUT_MS,
          history: () => formatAcpHistory(ctx.previousMessages?.() ?? []),
          additionalDirectories: extraDirs,
          key: acpAgentKey(spec),
          authMethod: spec.authMethod?.trim() || undefined,
        },
      },
      prompt,
      images: input.images,
      resumeSessionId: ctx.sessionKey,
      model: modelInArgs ? null : model,
      effort: null,
      extraDirs: [],
      mcpServers: ctx.mcpServers,
      register: (run) => running.set(runtimeKeyOf(ctx), run),
      unregister: () => {
        running.delete(runtimeKeyOf(ctx));
      },
    });
    if (result.kind === "unavailable") throw new Error(`${this.name} 启动不了：${result.reason}`);
  }

  async run(ctx: TaskRuntimeContext, input: TurnInput) {
    await this.dispatch(ctx, input);
  }

  async continueTask(ctx: TaskRuntimeContext, input: TurnInput) {
    await this.dispatch(ctx, input);
  }

  async stop(ctx: TaskRuntimeContext) {
    running.get(runtimeKeyOf(ctx))?.stop("用户停止");
    ctx.setStatus("stopped");
  }

  /** 聊天用的一次性问答：在临时目录里开个新对话，不许它动文件、跑命令。 */
  async ask(prompt: string, options?: { model?: string | null }) {
    const messages: string[] = [];
    let status = "running";
    const ctx = {
      taskId: randomUUID(),
      runtimeKey: randomUUID(),
      workspacePath: os.tmpdir(),
      workspaceAccessPaths: [],
      permissionMode: "supervised",
      planMode: true,
      model: options?.model ?? null,
      sessionKey: null,
      workspacePrompt: "只回答问题，不修改文件或执行命令。",
      workspaceKnowledge: [],
      mcpServers: [],
      agentMessage: (text: string) => messages.push(text),
      log: () => {},
      terminal: () => {},
      fileChange: () => {},
      setSessionKey: () => {},
      setStatus: (value: string) => {
        status = value;
      },
      requestApproval: async () => ({ decision: "deny", note: "一次性问答不允许执行工具操作" }),
    } as unknown as TaskRuntimeContext;
    await this.dispatch(ctx, { text: prompt, images: [] });
    if (status === "failed") throw new Error(messages.join("\n"));
    return messages.join("\n") || null;
  }
}
