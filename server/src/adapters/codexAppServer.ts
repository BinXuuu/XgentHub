import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { config } from "../config.ts";
import { codexEnvForHome } from "../services/codexAccountService.ts";
import { probeHttpMcpServer } from "../services/mcpServerService.ts";
import { scanRisk } from "./riskPolicy.ts";
import { safeMcpName } from "./mcpNames.ts";
import { killProcessTree, spawnCli } from "./winSpawn.ts";
import { StdioRpc } from "./jsonRpcStdio.ts";
import { workspaceRelative } from "./workspacePath.ts";
import { fromCodexUserInput, fromMcpElicitation, toCodexUserInputResponse, type QuestionRequest } from "./userQuestions.ts";
import type { McpServerSpec, TaskRuntimeContext } from "./types.ts";
import type { ApprovalDecision, FileChange, RiskLevel } from "../types.ts";

// Codex 的「app-server」模式：起一个 `codex app-server` 进程，用 JSON-RPC（一行一条 JSON）和它对话。
// 跟 `codex exec --json` 比，它多了几样 exec 给不了的东西（2026-11-28 对着 codex-cli 0.162.1 实测）：
// - Codex 每次要跑命令、改文件、调 MCP 工具之前，会发一条请求停下来等答复，可以接进 Xgent 的审批队列；
//   exec 模式下 Codex 不会问任何人，Xgent 只能在派发前扫一遍用户的文字。
// - 改文件的事件里直接带 diff，不用再跑 git diff（不是 git 仓库也有）。
// - MCP 可以按这一个对话传进去（thread 的 config 覆盖），不用先 `codex mcp add` 写进全局 config.toml。
// - 续接对话时权限、沙箱照样按这一轮的设置走（exec resume 会退回 Codex 自己的默认配置）。
// - 停止时先发 turn/interrupt 让 Codex 自己收尾，再结束进程。
// 协议定义可以用 `codex app-server generate-ts --out <目录>` 导出来看。
// 每一轮起一个进程、这一轮结束就关掉，和 exec 一样不常驻：服务重启、电脑睡眠都不会留下半截的会话。

const INIT_TIMEOUT_MS = 60_000;
const INTERRUPT_GRACE_MS = 4_000;

type JsonValue = unknown;

/** 正在跑的 app-server：停止按钮调 stop()，插话调 steer()。 */
export interface CodexAppServerRun {
  child: ChildProcess;
  stop(reason: string): void;
  /** 往正在跑的这一轮里塞一条消息（turn/steer）；这一轮还没开始或已经结束返回 false。 */
  steer(text: string, images: string[]): Promise<boolean>;
}

export interface AppServerDispatchOptions {
  ctx: TaskRuntimeContext;
  home: string;
  prompt: string;
  images: string[];
  resumeThreadId: string | null;
  /** 接旧对话的第一轮：从这个对话复制一份接着聊（原对话不动）。 */
  forkThreadId?: string | null;
  model: string | null;
  extraDirs: string[];
  register(run: CodexAppServerRun): void;
  unregister(): void;
}

/**
 * 结果：
 * - "done"：这一轮已经跑完（成功、失败、被停止都算），状态和消息都已经报给任务了。
 * - "unavailable"：app-server 没能启动 / 握手（比如 Codex 版本太老没有这个命令），什么都还没发生，调用方改用 exec。
 */
export type AppServerOutcome = { kind: "done" } | { kind: "unavailable"; reason: string };

/** Xgent 的权限等级 → Codex 的审批策略和沙箱（和 T3 Code 等客户端的对应方式一致）。 */
export function codexAppServerPolicy(permissionMode: TaskRuntimeContext["permissionMode"], planMode: boolean) {
  if (planMode) return { approvalPolicy: "never", approvalsReviewer: "user", sandbox: "read-only" } as const;
  if (permissionMode === "full") return { approvalPolicy: "never", approvalsReviewer: "user", sandbox: "danger-full-access" } as const;
  // 帮我批准：Codex 自带的自动审核先判断，拿不准的才来问人（等同 exec 的 --approve-for-me）。
  if (permissionMode === "auto") return { approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: "workspace-write" } as const;
  // 请求批准：除了明确安全的只读命令，跑命令、改文件、调 MCP 工具都先问。
  return { approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: config.codex.sandboxMode } as const;
}

/**
 * Codex 默认只等约 1 秒，那时还没启动完的 MCP，这一轮直接不带、也不报错（exec 和 app-server 一样，0.162.1 实测）。
 * 所以勾上的 MCP 标成 required，让 Codex 等到它启动完（默认最多 30 秒）。代价是其中一个起不来时整个对话建不起来，
 * 要把报错里点到名的那几个去掉 required 再来一次：这一轮照常进行，只是用不到它们。返回值就是这几个名字。
 */
export function codexFailedRequiredMcp(error: string, required: string[]): string[] {
  if (!/required MCP servers failed to initialize/i.test(error)) return [];
  return required.filter((name) => new RegExp(`(?:failed to initialize:|;) ${name}: `).test(error));
}

/** 上面那种情况记一句说明：哪个没起来、Codex 给的原因。 */
export function codexMcpFailureNote(error: string, failed: string[], label: (name: string) => string): string {
  let reason = error.split(/failed to initialize: /i).pop()!.split("\n")[0].replace(/\s*\(code -?\d+\)\s*$/, "").trim();
  for (const name of failed) reason = reason.replaceAll(`${name}: `, `${label(name)}: `); // 中文名的 MCP 在 Codex 里是英文代号
  return `MCP ${failed.map((name) => `「${label(name)}」`).join("")}没启动起来，这一轮 Codex 用不到它：${reason.slice(0, 300)}`;
}

/**
 * 这一轮要带上的 MCP，写成 thread 的 config 覆盖（`mcp_servers.<名字>.xxx`），只在这个对话里生效，不写进 config.toml。
 * 用带点的键而不是整张 mcp_servers 表：整张表会把用户自己配的 MCP 全部顶掉。
 */
export async function codexMcpConfigOverrides(servers: McpServerSpec[], log: (message: string) => void): Promise<Record<string, JsonValue>> {
  const overrides: Record<string, JsonValue> = {};
  for (const server of servers) {
    const name = safeMcpName(server.name);
    if (server.transport === "http") {
      if (!server.url) continue;
      // 要 OAuth 登录的 HTTP MCP，Codex 会自己去开浏览器授权然后干等，先握手问一下，要登录的跳过。
      const probe = await probeHttpMcpServer(server.url, 10_000);
      if (probe.authRequired) {
        log(
          `[mcp] 「${server.name}」要先登录授权（${probe.message}），这一轮 Codex 用不到它。` +
            `确实要在 Codex 里用的话，在终端运行 codex mcp add ${name} --url ${server.url}，在弹出的页面里完成授权`
        );
        continue;
      }
      overrides[`mcp_servers.${name}`] = {
        url: server.url,
        required: true,
        ...(server.headers && Object.keys(server.headers).length ? { http_headers: server.headers } : {}),
      };
    } else {
      if (!server.command) continue;
      overrides[`mcp_servers.${name}`] = {
        command: server.command,
        args: server.args ?? [],
        required: true,
        ...(server.env && Object.keys(server.env).length ? { env: server.env } : {}),
      };
    }
  }
  return overrides;
}

function relPath(workspacePath: string, file: string): string {
  return workspaceRelative(workspacePath, file);
}

function mapKind(kind: { type?: string } | string | undefined): FileChange["action"] {
  const type = typeof kind === "string" ? kind : kind?.type;
  if (type === "add") return "created";
  if (type === "delete") return "deleted";
  return "modified";
}

/** 新建文件时 Codex 给的 diff 是文件全文，补成统一 diff 格式，Diff 页才能按「新增」显示。 */
export function toUnifiedDiff(file: string, kind: { type?: string } | undefined, diff: string | undefined): string | undefined {
  if (!diff) return undefined;
  if (/^(---|@@|diff --git)/m.test(diff)) return diff;
  const lines = diff.replace(/\n$/, "").split("\n");
  if (kind?.type === "add") return `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n`;
  if (kind?.type === "delete") return `--- a/${file}\n+++ /dev/null\n@@ -1,${lines.length} +0,0 @@\n${lines.map((l) => `-${l}`).join("\n")}\n`;
  return diff;
}

const toCodexDecision = (decision: ApprovalDecision) =>
  decision === "deny" ? "decline" : decision === "approve_always" ? "acceptForSession" : "accept";

export async function dispatchViaAppServer(opts: AppServerDispatchOptions): Promise<AppServerOutcome> {
  const { ctx, home } = opts;
  const originalNames = new Map(ctx.mcpServers.map((server) => [safeMcpName(server.name), server.name]));
  const mcpLabel = (name: string | undefined) => originalNames.get(name ?? "") ?? name;
  let child: ChildProcess;
  try {
    child = spawnCli(config.codex.bin, ["app-server"], { cwd: ctx.workspacePath, preferCmdShim: true, env: codexEnvForHome(home) });
  } catch (err) {
    return { kind: "unavailable", reason: (err as Error).message };
  }
  const rpc = new StdioRpc(child, "Codex app-server");
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString("utf8")).slice(-8000);
  });
  let exited = false;
  const exitedPromise = new Promise<number | null>((resolve) => {
    child.on("error", (err) => {
      exited = true;
      rpc.fail(err.message);
      resolve(null);
    });
    child.on("close", (code) => {
      exited = true;
      rpc.fail(`Codex app-server 已退出（exit ${code}）`);
      resolve(code);
    });
  });
  const shutdown = () => {
    child.stdin?.end();
    setTimeout(() => {
      if (!exited) killProcessTree(child);
    }, 1500).unref();
  };

  // 1. 握手：失败说明这个 Codex 用不了 app-server，交给 exec。
  try {
    await rpc.request("initialize", { clientInfo: { name: "xgent_hub", title: "Xgent Hub", version: "1" }, capabilities: { experimentalApi: true, requestAttestation: false } }, INIT_TIMEOUT_MS);
    rpc.notify("initialized");
  } catch (err) {
    killProcessTree(child);
    const tail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300);
    return { kind: "unavailable", reason: `${(err as Error).message}${tail ? `：${tail}` : ""}` };
  }

  // 从这里起出的事都报给任务，不再退回 exec。
  let turnId: string | null = null;
  let threadId: string | null = null;
  let stoppedReason: string | null = null;
  let finished = false;
  let waitingApprovals = 0;
  const usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
  let sawUsage = false;
  const fileChangesByItem = new Map<string, { path: string; kind?: { type?: string } }[]>();
  let resolveTurn!: (turn: any) => void;
  const turnDone = new Promise<any>((resolve) => (resolveTurn = resolve));

  const stop = (reason: string) => {
    if (stoppedReason) return;
    stoppedReason = reason;
    if (threadId && turnId) void rpc.request("turn/interrupt", { threadId, turnId }, INTERRUPT_GRACE_MS).catch(() => undefined);
    setTimeout(() => {
      if (!exited) killProcessTree(child);
      resolveTurn(null);
    }, INTERRUPT_GRACE_MS).unref();
  };
  const steer = async (text: string, images: string[]) => {
    if (!threadId || !turnId || finished || stoppedReason || exited) return false;
    const steerInput = [{ type: "text", text, text_elements: [] }, ...images.map((image) => ({ type: "localImage", path: image }))];
    // expectedTurnId：这一轮刚好结束、换成下一轮时 Codex 会拒绝，不会塞错地方
    await rpc.request("turn/steer", { threadId, input: steerInput, expectedTurnId: turnId }, INIT_TIMEOUT_MS);
    ctx.log(`插话：${text.length > 80 ? `${text.slice(0, 80)}…` : text}`);
    return true;
  };
  opts.register({ child, stop, steer });

  const approve = async (input: { command: string; riskLevel: RiskLevel; reason: string; cwd?: string | null }) => {
    waitingApprovals += 1;
    try {
      ctx.log(`${input.reason}，等待审批：${input.command}`);
      const result = await ctx.requestApproval({ command: input.command, cwd: input.cwd || ctx.workspacePath, riskLevel: input.riskLevel, reason: input.reason });
      ctx.log(`审批结果：${result.decision === "deny" ? "拒绝" : "允许"} ${input.command}${result.note ? `（${result.note}）` : ""}`);
      return result.decision;
    } finally {
      waitingApprovals -= 1;
      if (waitingApprovals === 0 && !finished && !stoppedReason) ctx.setStatus("running");
    }
  };

  // 等你回答问题时任务也是「待处理」；回答完（或跳过）恢复「运行中」。
  const ask = async (request: QuestionRequest) => {
    waitingApprovals += 1;
    try {
      ctx.log(`${request.reason}：${request.title}`);
      return (await ctx.askUser!(request)) ?? null;
    } finally {
      waitingApprovals -= 1;
      if (waitingApprovals === 0 && !finished && !stoppedReason) ctx.setStatus("running");
    }
  };

  rpc.onRequest = async (method, params) => {
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const command = String(params.command ?? "（Codex 没给出命令）");
        const risk = scanRisk(command);
        const reason = [`Codex 请求执行命令`, params.reason, risk?.reason].filter(Boolean).join("：");
        return { decision: toCodexDecision(await approve({ command, riskLevel: risk?.riskLevel ?? "medium", reason, cwd: params.cwd })) };
      }
      case "item/fileChange/requestApproval": {
        const files = (fileChangesByItem.get(String(params.itemId)) ?? []).map((c) => relPath(ctx.workspacePath, c.path));
        const command = files.length ? `修改文件 ${files.join(", ")}` : "修改文件";
        const reason = [`Codex 请求修改文件`, params.reason].filter(Boolean).join("：");
        return { decision: toCodexDecision(await approve({ command, riskLevel: "medium", reason })) };
      }
      case "item/permissions/requestApproval": {
        const command = `扩大权限 ${JSON.stringify(params.permissions ?? {}).slice(0, 300)}`;
        const decision = await approve({ command, riskLevel: "high", reason: `Codex 请求额外权限${params.reason ? `：${params.reason}` : ""}`, cwd: params.cwd });
        return decision === "deny" ? { permissions: {}, scope: "turn" } : { permissions: params.permissions ?? {}, scope: decision === "approve_always" ? "session" : "turn" };
      }
      case "mcpServer/elicitation/request": {
        // Codex 把「要不要让这个 MCP 工具跑」也做成了 elicitation，带 codex_approval_kind=mcp_tool_call。
        if (params._meta?.codex_approval_kind === "mcp_tool_call") {
          const command = `${mcpLabel(params.serverName) ?? "MCP"} · ${String(params.message ?? "").replace(/^Allow the .+? MCP server to run tool /, "调用工具 ").slice(0, 200)}`;
          const decision = await approve({ command, riskLevel: "medium", reason: `Codex 请求调用 MCP 工具` });
          return { action: decision === "deny" ? "decline" : "accept", content: {}, _meta: null };
        }
        // MCP 要你填表单或打开网页：在任务页弹出问答卡片，等你回答。
        const form = ctx.askUser ? fromMcpElicitation({ ...params, serverName: mcpLabel(params.serverName) }) : null;
        if (!form) {
          ctx.log(`[codex] MCP「${mcpLabel(params.serverName) ?? ""}」要你填写信息（${String(params.message ?? "").slice(0, 200)}），格式看不懂，已取消`);
          return { action: "cancel", content: null, _meta: null };
        }
        const answers = await ask(form);
        if (!answers) {
          ctx.log(`[codex] MCP「${mcpLabel(params.serverName) ?? ""}」的请求你跳过了`);
          return { action: "decline", content: null, _meta: null };
        }
        return { action: "accept", content: form.toContent(answers), _meta: null };
      }
      case "item/tool/requestUserInput": {
        if (!ctx.askUser) {
          ctx.log("[codex] Codex 想向你提问，这里没法回答，已跳过（它会按自己的判断继续）");
          return { answers: {} };
        }
        const answers = await ask(fromCodexUserInput(params));
        if (!answers) ctx.log("[codex] Codex 的提问你跳过了，它会按自己的判断继续");
        return toCodexUserInputResponse(answers);
      }
      default:
        ctx.log(`[codex] 收到 Xgent 还不支持的请求 ${method}，已回复不支持`);
        throw Object.assign(new Error(`Xgent 不支持 ${method}`), { code: -32601 });
    }
  };

  let draftItemId: unknown = null;
  rpc.onNotification = (method, params) => {
    switch (method) {
      case "thread/status/changed":
        if (params.status?.activeFlags?.includes?.("waitingOnApproval")) ctx.setStatus("needs_approval");
        break;
      case "item/started":
        if (params.item?.type === "fileChange" && Array.isArray(params.item.changes)) fileChangesByItem.set(String(params.item.id), params.item.changes);
        break;
      // 回复 / 计划正在写：边收边显示，写完由下面的 item/completed 给整段
      case "item/agentMessage/delta":
      case "item/plan/delta":
        if (typeof params.delta === "string") {
          ctx.replyDelta?.(params.delta, { restart: params.itemId !== draftItemId });
          draftItemId = params.itemId;
        }
        break;
      case "item/completed": {
        const item = params.item ?? {};
        // 平时 Codex 不停下来问，而是把问题和选项附在回复里（delivery: async），一起交给界面做成按钮。
        if (item.type === "agentMessage" && item.text) ctx.agentMessage(item.text, Array.isArray(item.questions) && item.questions.length ? { questions: item.questions } : undefined);
        // 计划模式下 Codex 把方案单独作为 plan 项给出来。
        else if (item.type === "plan" && item.text) ctx.agentMessage(item.text);
        else if (item.type === "commandExecution") {
          const note = item.status === "declined" ? "\n（已拒绝，没有执行）\n" : item.exitCode != null ? `\n(exit ${item.exitCode})\n` : "\n";
          ctx.terminal(`$ ${item.command}\n${item.aggregatedOutput ?? ""}${note}`);
        } else if (item.type === "fileChange" && Array.isArray(item.changes)) {
          if (item.status === "completed") {
            for (const change of item.changes) {
              const rel = relPath(ctx.workspacePath, change.path);
              ctx.fileChange(rel, mapKind(change.kind), toUnifiedDiff(rel, change.kind, change.diff));
            }
          } else if (item.status === "declined") {
            ctx.terminal(`[改文件已拒绝] ${item.changes.map((c: { path: string }) => relPath(ctx.workspacePath, c.path)).join(", ")}\n`);
          }
        } else if (item.type === "mcpToolCall") {
          const result = item.error ? `失败：${item.error.message ?? JSON.stringify(item.error)}` : JSON.stringify(item.result?.content ?? item.result ?? "").slice(0, 2000);
          ctx.terminal(`$ [mcp] ${mcpLabel(item.server)}.${item.tool} ${JSON.stringify(item.arguments ?? {}).slice(0, 300)}\n${result}\n`);
        }
        break;
      }
      case "thread/tokenUsage/updated": {
        // last 是这一次模型调用的用量，一轮里加起来就是这一轮的用量；total 是整个对话累计的。
        const last = params.tokenUsage?.last;
        if (last) {
          sawUsage = true;
          usage.input_tokens += Number(last.inputTokens) || 0;
          usage.cached_input_tokens += Number(last.cachedInputTokens) || 0;
          usage.output_tokens += Number(last.outputTokens) || 0;
        }
        break;
      }
      case "error":
        ctx.log(`[codex] ${params.error?.message ?? JSON.stringify(params)}${params.willRetry ? "（Codex 会自动重试）" : ""}`);
        break;
      case "turn/completed":
        resolveTurn(params.turn ?? null);
        break;
      default:
        break;
    }
  };

  const policy = codexAppServerPolicy(ctx.permissionMode, ctx.planMode);
  const reportTimeout = () => {
    ctx.agentMessage(`Codex 运行超时（${config.codex.timeoutSec}s），已终止。做到一半的改动可能已经写进工作区。`);
    ctx.setStatus("failed");
  };
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = !stoppedReason; // 用户刚点了停止的算停止
    stop("超时");
  }, config.codex.timeoutSec * 1000);

  try {
    const mcp = ctx.mcpServers.length ? await codexMcpConfigOverrides(ctx.mcpServers, ctx.log) : {};
    if (Object.keys(mcp).length) ctx.log(`已挂载 MCP（只在这个对话里生效）: ${Object.keys(mcp).map((k) => mcpLabel(k.slice("mcp_servers.".length))).join(", ")}`);
    const threadParams = {
      cwd: ctx.workspacePath,
      approvalPolicy: policy.approvalPolicy,
      approvalsReviewer: policy.approvalsReviewer,
      sandbox: policy.sandbox,
      ...(opts.model ? { model: opts.model } : {}),
      config: {
        ...mcp,
        ...(opts.extraDirs.length && policy.sandbox === "workspace-write" ? { "sandbox_workspace_write.writable_roots": opts.extraDirs } : {}),
      },
    };
    ctx.terminal(
      `$ codex app-server  (${opts.resumeThreadId ? `续接 ${opts.resumeThreadId}` : opts.forkThreadId ? `复制旧对话 ${opts.forkThreadId} 接着聊` : "新对话"}，审批=${policy.approvalPolicy}${policy.approvalsReviewer === "auto_review" ? "/自动审核" : ""}，沙箱=${policy.sandbox})\n`
    );
    ctx.setStatus("running");
    const startThread = () =>
      opts.resumeThreadId
        ? rpc.request("thread/resume", { threadId: opts.resumeThreadId, ...threadParams, excludeTurns: true }, INIT_TIMEOUT_MS)
        : opts.forkThreadId
          ? rpc.request("thread/fork", { threadId: opts.forkThreadId, ...threadParams, excludeTurns: true }, INIT_TIMEOUT_MS)
          : rpc.request("thread/start", threadParams, INIT_TIMEOUT_MS);
    let started;
    try {
      started = await startThread();
    } catch (err) {
      const message = (err as Error).message;
      const failed = codexFailedRequiredMcp(message, Object.keys(mcp).map((key) => key.slice("mcp_servers.".length)));
      if (!failed.length || stoppedReason) throw err;
      ctx.log(codexMcpFailureNote(message, failed, (name) => mcpLabel(name) ?? name));
      for (const name of failed) delete (mcp[`mcp_servers.${name}`] as Record<string, JsonValue>).required; // threadParams.config 里是同一个对象
      started = await startThread();
    }
    threadId = String(started.thread?.id ?? opts.resumeThreadId);
    ctx.setSessionKey(threadId);
    if (!ctx.model && typeof started.model === "string" && started.model) ctx.reportModel?.(started.model);

    const input = [
      { type: "text", text: opts.prompt, text_elements: [] },
      ...opts.images.map((image) => ({ type: "localImage", path: image })),
    ];
    // 协作模式每一轮都明说：计划模式用 Codex 自己的 plan 模式（它会停下来问你问题，见 item/tool/requestUserInput），
    // 平时用 default。模式会记在对话里，不明说的话上一轮的计划模式会带到下一轮。需要 initialize 时打开 experimentalApi。
    const modeModel = opts.model || (typeof started.model === "string" ? started.model : "");
    const collaborationMode = modeModel
      ? { collaborationMode: { mode: ctx.planMode ? "plan" : "default", settings: { model: modeModel, reasoning_effort: null, developer_instructions: null } } }
      : {};
    const turn = await rpc.request("turn/start", { threadId, input, ...collaborationMode }, INIT_TIMEOUT_MS);
    turnId = String(turn.turn?.id ?? "");
    if (stoppedReason) void rpc.request("turn/interrupt", { threadId, turnId }, INTERRUPT_GRACE_MS).catch(() => undefined);

    const completed = await Promise.race([turnDone, exitedPromise.then(() => null)]);
    finished = true;
    if (sawUsage) ctx.reportUsage?.(usage);
    if (timedOut) reportTimeout();
    else if (stoppedReason) {
      ctx.log(`codex 已停止：${stoppedReason}`);
    } else if (!completed) {
      const detail = stderr.trim().split("\n").slice(-5).join("\n") || "（没有输出）";
      ctx.agentMessage(`Codex 中途退出了，这一轮没有完成。\n\n真实报错：\n${detail}`);
      ctx.setStatus("failed");
    } else if (completed.status === "failed") {
      const reason = completed.error?.message ?? "未知原因";
      ctx.log(`[codex] turn failed: ${reason}`);
      ctx.agentMessage(`Codex 这一轮失败了：${reason}`);
      ctx.setStatus("failed");
    } else if (completed.status === "interrupted") {
      ctx.log("codex 这一轮被中断");
      ctx.setStatus("review");
    } else {
      ctx.setStatus("review");
    }
  } catch (err) {
    finished = true;
    if (timedOut) reportTimeout();
    else if (!stoppedReason) {
      const detail = stderr.trim().split("\n").slice(-3).join("\n");
      ctx.agentMessage(`调用 Codex 失败：${(err as Error).message}${detail ? `\n\n${detail}` : ""}`);
      ctx.setStatus("failed");
    } else {
      ctx.log(`codex 已停止：${stoppedReason}`);
    }
  } finally {
    clearTimeout(timeout);
    opts.unregister();
    // 进程关了，还在等的审批答复送不回去了，别在审批页留着没用的按钮。
    if (waitingApprovals > 0) ctx.cancelPendingApprovals?.("Codex 已经结束，这条审批自动取消");
    shutdown();
  }
  return { kind: "done" };
}
