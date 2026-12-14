import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.ts";
import { tailAgyLogFile } from "./agyRunLog.ts";
import { spawnOnHiddenDesktop } from "./hiddenDesktop.ts";
import { StdioRpc, stderrTail } from "./jsonRpcStdio.ts";
import { scanRisk, shouldGate } from "./riskPolicy.ts";
import { killProcessTree, resolveCliBinary, spawnCli } from "./winSpawn.ts";
import { workspaceRelative } from "./workspacePath.ts";
import { verificationFailure } from "./verificationFailure.ts";
import type { McpServerSpec, TaskRuntimeContext } from "./types.ts";
import type { ApprovalDecision, RiskLevel } from "../types.ts";

// Antigravity 的 ACP 模式（Agent Client Protocol，`agy acp`）：一行一条 JSON-RPC。2026-11-28 对着 agy 1.5.14 实测：
// - 跑命令、调 MCP 工具之前，agy 发 session/request_permission 停下来等答复，可以接进 Xgent 的审批队列；
//   以前的无界面模式（agy -p）没法问，要权限的操作直接被拒绝，只能让用户改成「完全访问」。
// - MCP 在 session/new 里按对话传（stdio 类型），不用 `agy mcp add` 写进全局配置。
// - 用老办法（-p）建的对话可以用 session/load 接着聊（会先把历史重播一遍，那部分不转发）。
// - 模型用 session/set_model 设，填错的模型 agy 会直接报 Unknown model ID。
// - 结束时 session/prompt 的返回里带用量（inputTokens 不含缓存命中，cachedReadTokens 单独给）。
// 每一轮起一个进程、这一轮结束就关掉，和以前一样不常驻。

const INIT_TIMEOUT_MS = 60_000;
const CANCEL_GRACE_MS = 4_000;
const EXIT_GRACE_MS = 8_000;

export interface AcpRun {
  child: ChildProcess;
  stop(reason: string): void;
}

export interface AcpDispatchOptions {
  ctx: TaskRuntimeContext;
  /** Other ACP runtimes reuse the protocol without Antigravity-specific arguments. */
  runtime?: { label: string; bin: string; args: string[]; timeoutSec: number; loginCommand: string; httpMcp?: boolean };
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

interface AcpToolCall {
  toolCallId?: string;
  name?: string;
  title?: string;
  kind?: string;
  rawInput?: Record<string, unknown>;
  args?: Record<string, unknown>;
}

/** 把一次权限询问翻成审批页里能看懂的一条。 */
export function describeAcpPermission(toolCall: AcpToolCall, workspacePath: string, label = "Antigravity"): { command: string; reason: string; riskLevel: RiskLevel } {
  const input = toolCall.rawInput ?? toolCall.args ?? {};
  const str = (value: unknown) => (typeof value === "string" ? value : "");
  const kind = toolCall.kind ?? "other";
  let command: string;
  let what: string;
  if (kind === "execute") {
    command = str(input.CommandLine) || str(input.command) || toolCall.title || `（${label} 没给出命令）`;
    what = "执行命令";
  } else if (kind === "edit" || kind === "delete" || kind === "move") {
    const file = str(input.Path) || str(input.TargetFile) || str(input.path) || toolCall.title || "";
    command = `修改文件 ${workspaceRelative(workspacePath, file)}`.trim();
    what = "修改文件";
  } else {
    command = toolCall.title || toolCall.name || "（未知操作）";
    what = `使用 ${toolCall.name ?? "工具"}`;
  }
  const risk = scanRisk(command);
  return {
    command,
    reason: [`${label} 请求${what}`, risk?.reason].filter(Boolean).join("：") + (str(input.toolSummary) ? `（${str(input.toolSummary)}）` : ""),
    riskLevel: risk?.riskLevel ?? (kind === "execute" || kind === "edit" || kind === "delete" ? "medium" : "low"),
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

  let child: ChildProcess;
  try {
    const exe = resolveCliBinary(bin, { preferCmdShim: true });
    child = (exe && spawnOnHiddenDesktop(exe, args, { cwd: ctx.workspacePath, forwardStdin: true })) || spawnCli(bin, args, { cwd: ctx.workspacePath });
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
  try {
    await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, INIT_TIMEOUT_MS);
  } catch (err) {
    killProcessTree(child);
    removeLog();
    const tail = stderrTail(stderr);
    return { kind: "unavailable", reason: `${(err as Error).message}${tail ? `：${tail}` : ""}` };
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
    const { command, reason, riskLevel } = describeAcpPermission(params.toolCall ?? {}, ctx.workspacePath, label);
    let decision: ApprovalDecision;
    if (ctx.permissionMode === "auto" && !shouldGate(riskLevel, "auto")) {
      // 帮我批准：只有高风险的才问人，其余自动放行（和别的 Agent 的「帮我批准」一致）。
      ctx.log(`帮我批准：自动允许 ${command}`);
      decision = "approve_once";
    } else {
      waitingApprovals += 1;
      try {
        ctx.log(`${reason}，等待审批：${command}`);
        ctx.setStatus("needs_approval");
        const result = await ctx.requestApproval({ command, cwd: ctx.workspacePath, riskLevel, reason });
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
    if (method !== "session/update" || !live) return;
    const update = params.update ?? {};
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content?.type === "text" && typeof update.content.text === "string") text += update.content.text;
        break;
      case "tool_call":
        flushText();
        if (update.toolCallId) tools.set(update.toolCallId, update);
        break;
      case "tool_call_update": {
        const known = { ...(tools.get(update.toolCallId) ?? {}), ...update };
        if (update.toolCallId) tools.set(update.toolCallId, known);
        if (update.status !== "completed" && update.status !== "failed") break;
        const output = Array.isArray(update.content)
          ? update.content.map((part: any) => (part?.content?.type === "text" ? part.content.text : "")).filter(Boolean).join("\n")
          : "";
        const head = known.kind === "execute" ? String(known.rawInput?.CommandLine ?? known.title ?? "") : `[${tag}:${known.name ?? "tool"}] ${known.title ?? ""}`;
        ctx.terminal(`\n$ ${head}${update.status === "failed" ? "（失败 / 被拒绝）" : ""}\n${output ? `${output.slice(0, 4000)}\n` : ""}`);
        break;
      }
      default:
        break; // 思考过程、用量刷新、命令列表、标题……不展示
    }
  };

  const timeout = setTimeout(() => {
    ctx.log(`${label} 运行超时（${timeoutSec}s），已终止`);
    stop("超时");
  }, timeoutSec * 1000);

  try {
    const mcpServers = toAcpMcpServers(opts.mcpServers, opts.runtime?.httpMcp);
    if (mcpServers.length) ctx.log(`已挂载 MCP（只在这个对话里生效）: ${mcpServers.map((s) => s.name).join(", ")}`);
    ctx.terminal(
      `$ ${bin} ${opts.runtime ? opts.runtime.args.join(" ") : "acp"}  (${opts.resumeSessionId ? `续接 ${opts.resumeSessionId}` : "新对话"}，${ctx.permissionMode === "full" ? "完全访问：不询问权限" : ctx.permissionMode === "auto" ? "帮我批准：高风险操作才问你" : "请求批准：要权限的操作都问你"})\n`
    );
    ctx.setStatus("running");
    let session: any;
    if (opts.resumeSessionId) {
      try {
        session = await rpc.request("session/load", { sessionId: opts.resumeSessionId, cwd: ctx.workspacePath, mcpServers }, INIT_TIMEOUT_MS);
      } catch (err) {
        throw new Error(`接不上之前的 ${label} 对话（${opts.resumeSessionId}）：${(err as Error).message}`);
      }
      sessionId = opts.resumeSessionId;
    } else {
      session = await rpc.request("session/new", { cwd: ctx.workspacePath, mcpServers }, INIT_TIMEOUT_MS);
      sessionId = String(session?.sessionId ?? "");
      if (!sessionId) throw new Error(`${label} 没有返回对话 ID`);
    }
    ctx.setSessionKey(sessionId);

    if (opts.model) {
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
    const reported = opts.model || session?.models?.currentModelId;
    if (reported) ctx.reportModel?.(String(reported));

    const prompt: unknown[] = [{ type: "text", text: opts.prompt }];
    for (const image of opts.images) {
      const mimeType = IMAGE_MIME[path.extname(image).toLowerCase()];
      try {
        if (!mimeType) throw new Error("不支持的图片格式");
        prompt.push({ type: "image", mimeType, data: fs.readFileSync(image).toString("base64") });
      } catch (err) {
        ctx.log(`图片 ${image} 没能直接发给 ${label}（${(err as Error).message}），只在提示词里写了路径`);
      }
    }
    if (opts.images.length) ctx.log(`附带 ${opts.images.length} 张图片`);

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
    if (stoppedReason || stopReason === "cancelled") {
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
    if (stoppedReason) {
      ctx.log(`${label} 已停止：${stoppedReason}`);
    } else {
      const message = (err as Error).message;
      ctx.agentMessage(
        looksUnauthenticated(`${message}\n${stderr}`)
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
