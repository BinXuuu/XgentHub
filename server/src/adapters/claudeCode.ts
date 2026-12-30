import fs from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { config } from "../config.ts";
import { scanRisk, shouldGate } from "./riskPolicy.ts";
import { cliAvailable, killOnAbort, killProcessTree, spawnCli } from "./winSpawn.ts";
import { claudeConversations, claudeHasSession } from "./claudeHistory.ts";
import { buildWorkspacePrompt } from "./workspacePrompt.ts";
import { askWorkDir } from "./askWorkDir.ts";
import { workspaceRelative } from "./workspacePath.ts";
import { cleanupTempMcpConfigFile, writeTempMcpConfigFile } from "./mcpConfigFile.ts";
import { restoreMcpNames, safeMcpName } from "./mcpNames.ts";
import { ASK_TIMEOUT_MS } from "./askErrors.ts";
import type { AskOptions, AgentAdapter, McpServerSpec, TaskRuntimeContext, TurnInput } from "./types.ts";
import { runtimeKeyOf } from "./types.ts";
import type { AgentAccountInfo, ModelOption, RiskLevel } from "../types.ts";
import {
  claudeEnvForAgent,
  DEFAULT_CLAUDE_AGENT_ID,
  defaultClaudeConfigDir,
  readClaudeAccountInfo,
} from "../services/claudeAccountService.ts";

// `claude --help` 里 --model 的说明："Provide an alias for the latest model (e.g. 'fable',
// 'opus', or 'sonnet') or a model's full name"——这几个别名本来就会自动指向当前最新版本，
// 跟 Claude 官方客户端模型选择器里那几档（Opus/Sonnet/Fable/Haiku + 版本号）是同一回事，
// 不用像 Codex 那样去读一份内部缓存文件，用这几个公开别名已经足够稳定。
const CLAUDE_CODE_MODEL_OPTIONS: ModelOption[] = [
  { id: "opus", label: "Opus（最新版）" },
  { id: "sonnet", label: "Sonnet（最新版）" },
  { id: "haiku", label: "Haiku（最新版）" },
  { id: "fable", label: "Fable（最新版，按量计费）" },
];

const runningClaudeCodeProcesses = new Map<string, { child: ChildProcess; kill: (reason: string) => void }>();

/**
 * 跟 Claude Code 同一套 headless 协议（-p / stream-json / --resume / control_request）的命令行。
 * CodeBuddy Code（WorkBuddy 同账号）就是照着 Claude Code 做的，任务派发、审批、一次性问答都共用这里的实现。
 */
export interface StreamJsonCli {
  /** 给用户看的名字，例如 "Claude Code"、"CodeBuddy"。 */
  label: string;
  bin: string;
  baseArgs: string[];
  env?: NodeJS.ProcessEnv;
  /** Claude Code 要显式加 --permission-prompt-tool stdio 才会把权限询问发到 stdout。 */
  permissionPromptFlag: boolean;
  /** 支持 --include-partial-messages（回复边写边给）。 */
  partialMessages?: boolean;
  /**
   * 权限答复的格式：Claude Code 认 { behavior: "allow" | "deny" }，CodeBuddy 认 { allowed: boolean, reason }
   * （CodeBuddy 收到 behavior 格式会一律当成拒绝，2026-10-27 对着真 codebuddy 2.177.0 实测）。
   */
  permissionAnswerStyle: "claude" | "codebuddy";
  /** CLI 没登录时回的那句话（匹配到就换成 loginHint，这一轮记为失败）。 */
  notLoggedInPattern?: RegExp;
  loginHint?: string;
  /** 找不到可执行文件时的提示。 */
  missingBinaryHint: string;
  /** 用 npm 的 .cmd 启动而不是 .ps1：npm 生成的 PowerShell 启动脚本不转发 stdin，prompt 送不进去会一直卡着。 */
  preferCmdShim?: boolean;
  /** 任务没选模型时用的模型（配置页里填的默认模型）。 */
  defaultModel?: string;
  /** 图片能不能作为图片块（base64）随消息发进去。只有 Claude Code 开了；CodeBuddy 没验证过，仍只在提示词里写路径。 */
  nativeImages?: boolean;
}

const IMAGE_MEDIA_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

/** 把本机图片读成 Anthropic 消息里的图片块；读不了、格式不支持的跳过并说明。 */
export function claudeImageBlocks(images: string[], log: (message: string) => void): unknown[] {
  const blocks: unknown[] = [];
  for (const image of images) {
    const mediaType = IMAGE_MEDIA_TYPES[path.extname(image).toLowerCase()];
    try {
      if (!mediaType) throw new Error("不支持的图片格式");
      blocks.push({ type: "image", source: { type: "base64", media_type: mediaType, data: fs.readFileSync(image).toString("base64") } });
    } catch (err) {
      log(`图片 ${image} 没能直接发给 Claude Code（${(err as Error).message}），只在提示词里写了路径`);
    }
  }
  return blocks;
}

function claudeCli(env: NodeJS.ProcessEnv | undefined): StreamJsonCli {
  return {
    label: "Claude Code",
    bin: config.claudeCode.bin,
    baseArgs: config.claudeCode.args,
    env,
    permissionPromptFlag: true,
    permissionAnswerStyle: "claude",
    nativeImages: true,
    partialMessages: true,
    missingBinaryHint:
      `Claude Code adapter 尚未接通：未在本机 PATH 中找到 "${config.claudeCode.bin}"。\n` +
      `安装 Claude Code CLI 并设置 CLAUDE_CODE_BIN 后即可使用 headless 模式驱动任务。`,
  };
}

// Claude Code adapter：通过本机 `claude` CLI 的 headless 模式（-p/--print，
// --output-format stream-json）驱动任务，逐行解析 JSONL 事件流。
// 参数（-p/--output-format/--model/-r/--allow-dangerously-skip-permissions）已经对照
// 桌面版自带的 claude.exe --help 核实过存在；实测调用时该 exe 作为独立子进程拿不到
// 桌面应用的登录态（"OAuth session expired and could not be refreshed"），要用的话
// 需要单独给这个 claude.exe 做一次登录（或配置 ANTHROPIC_API_KEY）。
// 逐工具审批：「请求批准」「帮我批准」两档用 --input-format stream-json + --permission-prompt-tool stdio，
// Claude Code 每次要做需要授权的操作（写文件、跑会改东西的命令……）都会在 stdout 发一条
// control_request(can_use_tool) 并停下来等；这里把它转成 AgentHub 的审批（审批页、needs_approval 状态、通知），
// 用户点了之后再用 control_response 把允许/拒绝送回去。只读操作 Claude Code 自己会放行，不会来问。

const MONTH_TO_NUM: Record<string, string> = {
  jan: "1",
  feb: "2",
  mar: "3",
  apr: "4",
  may: "5",
  jun: "6",
  jul: "7",
  aug: "8",
  sep: "9",
  oct: "10",
  nov: "11",
  dec: "12",
};

const CLAUDE_USAGE_CACHE_DIR = path.join(config.dataDir, "usage-cache");
/** 每个账号一份额度快照：默认账号沿用原来的 claude-code.json。 */
function usageCacheFile(agentId: string): string {
  return path.join(CLAUDE_USAGE_CACHE_DIR, `${agentId.replace(/[^a-zA-Z0-9-]+/g, "_")}.json`);
}
const pendingUsageRefresh = new Map<string, Promise<void>>();

interface ClaudeUsageSnapshot {
  timestamp: string;
  rawText: string;
  summary: string;
}

// "Sep 15, 9:30pm (Asia/Shanghai)" -> "9月15日 21:30（Asia/Shanghai）"
function translateResetTime(raw: string): string {
  const m = raw.match(/^([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)$/i);
  if (!m) return raw;
  const [, mon, day, hourStr, minStr, ampm, tz] = m;
  const monthNum = MONTH_TO_NUM[mon.toLowerCase()];
  if (!monthNum) return raw;
  let hour = parseInt(hourStr, 10) % 12;
  if (ampm.toLowerCase() === "pm") hour += 12;
  return `${monthNum}月${day}日 ${String(hour).padStart(2, "0")}:${minStr ?? "00"}（${tz}）`;
}

// claude CLI 的 /usage 只输出英文，这里把 "Current session/week: N% used · resets ..."
// 转成中文，日期/时区解析失败就原样保留那一段，不影响百分比这个最关键的数字。
// 新版 CLI 在中间多了进度（"· 1h 21m of 5h ·"、"· day 5 of 7 ·"），中间这些段跳过。
export function translateUsageLine(raw: string): string {
  const m = raw.match(/^Current (session|week)(?:\s*\(([^)]*)\))?:\s*(\d+)%\s*used(?:\s*·(?!\s*resets\b)[^·]*)*(?:\s*·\s*resets\s*(.+))?$/i);
  if (!m) return raw;
  const [, scope, extra, percent, resetsRaw] = m;
  const label = scope.toLowerCase() === "session" ? "当前会话" : "本周额度";
  const extraCn = extra ? `（${extra.toLowerCase() === "all models" ? "全部模型" : extra}）` : "";
  const reset = resetsRaw?.trim() ? `，${translateResetTime(resetsRaw.trim())} 重置` : "";
  // CLI 给的是已用多少，页面上统一显示剩余多少（和 Antigravity 一样）。
  return `${label}${extraCn}：剩余 ${Math.max(0, 100 - Number(percent))}%${reset}`;
}

function formatSnapshotTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function formatUsageSummary(text: string): string {
  const keyLines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^Current (session|week)/i.test(line));
  return keyLines.length ? ["Claude Code 额度", ...keyLines.map(translateUsageLine)].join("\n") : text.slice(0, 300);
}

/** 额度快照多新就不用重查（用户手动刷新不受限）。 */
const USAGE_REFRESH_MIN_INTERVAL_MS = 5 * 60 * 1000;

function readUsageSnapshot(agentId: string): ClaudeUsageSnapshot | null {
  try {
    const file = usageCacheFile(agentId);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as ClaudeUsageSnapshot;
    if (!parsed?.timestamp || !parsed?.summary) return null;
    // 按原文重新整理一遍，显示格式改了以后旧快照也跟着变。
    return parsed.rawText ? { ...parsed, summary: formatUsageSummary(parsed.rawText) } : parsed;
  } catch {
    return null;
  }
}

function writeUsageSnapshot(agentId: string, rawText: string): void {
  const snapshot: ClaudeUsageSnapshot = {
    timestamp: new Date().toISOString(),
    rawText,
    summary: formatUsageSummary(rawText),
  };
  fs.mkdirSync(CLAUDE_USAGE_CACHE_DIR, { recursive: true });
  fs.writeFileSync(usageCacheFile(agentId), JSON.stringify(snapshot, null, 2), "utf8");
}

function refreshUsageSnapshotInBackground(agentId: string, env: NodeJS.ProcessEnv | undefined): void {
  if (pendingUsageRefresh.has(agentId)) return;
  pendingUsageRefresh.set(
    agentId,
    runUsageCommand(env)
      .then((text) => {
        if (text) writeUsageSnapshot(agentId, text);
      })
      .catch(() => undefined)
      .finally(() => {
        pendingUsageRefresh.delete(agentId);
      })
  );
}

function isMissingBinaryError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT");
}

function samePath(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();
}

function additionalWorkspaceDirs(ctx: TaskRuntimeContext): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const raw of ctx.workspaceAccessPaths ?? []) {
    const value = raw.trim();
    if (!value || samePath(value, ctx.workspacePath)) continue;
    const key = value.replace(/[\\/]+$/, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(value);
  }
  return dirs;
}

// `assistant` 事件里已经带了完整的文本块，最后的 `result` 事件对纯文本回复来说
// 只是把同样的内容再吐一遍——两个都转发会导致 Chat 里同一句话出现两次，
// 所以每次 dispatch 都开一个新的 handler，记住这一轮有没有已经转发过文本。
function createLineHandler(ctx: TaskRuntimeContext, cli: StreamJsonCli, state: { notLoggedIn: boolean }) {
  let sawAssistantText = false;
  let textBlockStarted = false;
  const say = (text: string) => {
    if (cli.notLoggedInPattern?.test(text)) {
      if (state.notLoggedIn) return;
      state.notLoggedIn = true;
      ctx.agentMessage(cli.loginHint ?? text);
      return;
    }
    ctx.agentMessage(text);
  };
  return function forwardStreamJsonLine(line: string) {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const evt = JSON.parse(trimmed);
      if (typeof evt?.session_id === "string" && evt.session_id) ctx.setSessionKey(evt.session_id);
      const type = evt?.type;
      if (type === "stream_event") {
        // 子 Agent（parent_tool_use_id 非空）的增量不显示
        const part = evt.parent_tool_use_id ? null : evt.event;
        if (part?.type === "content_block_start" && part.content_block?.type === "text") textBlockStarted = true;
        else if (part?.type === "content_block_delta" && part.delta?.type === "text_delta" && part.delta.text) {
          ctx.replyDelta?.(part.delta.text, { restart: textBlockStarted });
          textBlockStarted = false;
        }
        return;
      }
      // 启动事件里带着这次实际用的模型（没选模型时就是 Claude Code 自己的默认模型）。
      if (type === "system" && evt.subtype === "init" && typeof evt.model === "string" && evt.model) ctx.reportModel?.(evt.model);
      if (type === "assistant" || type === "message") {
        const content = evt.message?.content ?? evt.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block?.type === "text" && block.text) {
              say(block.text);
              sawAssistantText = true;
            } else if (block?.type === "tool_use") {
              ctx.terminal(`$ [tool_use] ${restoreMcpNames(String(block.name), ctx.mcpServers)} ${JSON.stringify(block.input ?? {})}\n`);
            }
          }
        } else if (typeof content === "string") {
          say(content);
          sawAssistantText = true;
        }
      } else if (type === "result") {
        if (evt.usage) ctx.reportUsage?.(evt.usage);
        // 只有前面没拿到过任何文本块时才用 result 兜底，避免重复
        if (!sawAssistantText && typeof evt.result === "string") say(evt.result);
      } else if (type === "tool_result" || type === "tool_use_result") {
        ctx.terminal(`${typeof evt.output === "string" ? evt.output : JSON.stringify(evt.output ?? evt)}\n`);
      } else {
        ctx.log(`[${cli.label}] ${trimmed.slice(0, 500)}`);
      }
    } catch {
      ctx.terminal(line + "\n");
    }
  };
}

// claude CLI 的内置 /usage 命令能在 headless 模式下拿到真实的订阅额度信息
// （"Current session: 19% used · resets ..." / "Current week: 12% used · resets ..."），
// 这一步本身不计费（total_cost_usd 是 0）。拿不到就安静返回 null，不影响任务执行。
function runUsageCommand(env: NodeJS.ProcessEnv | undefined): Promise<string | null> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnCli(config.claudeCode.bin, ["-p", "/usage", "--output-format", "json"], { env });
    } catch {
      resolve(null);
      return;
    }
    child.stdin?.end();
    let stdout = "";
    child.stdout?.on("data", (d) => (stdout += d.toString("utf8")));
    child.on("error", () => resolve(null));
    const timeout = setTimeout(() => {
      child.kill();
      resolve(null);
    }, 20000);
    child.on("close", () => {
      clearTimeout(timeout);
      try {
        const parsed = JSON.parse(stdout);
        resolve(typeof parsed.result === "string" ? parsed.result : null);
      } catch {
        resolve(null);
      }
    });
  });
}

// 聊天、拆分规划这类一次性问答只让看和查：不给跑命令、改文件的工具，用户自己设置里的放行规则也不能让它们回来。
// ToolSearch 用来加载 MCP 工具；CodeBuddy 加载后还要靠 DeferExecuteTool 去调（Claude Code 没有这个工具，写了也不影响）。
const ASK_BUILTIN_TOOLS = "Read,Glob,Grep,WebSearch,WebFetch,ToolSearch,DeferExecuteTool";

/** 这类问答没人能点审批，所以要用到的提前放行，其余一律拒绝（dontAsk）。图片在工作目录外面，要单独让它能读。 */
export function askPermissionArgs(mcpServers: McpServerSpec[] | undefined, images: string[] = []): string[] {
  const args: string[] = [];
  const imageDirs = [...new Set(images.map((image) => path.dirname(image)))];
  if (imageDirs.length) args.push("--add-dir", ...imageDirs);
  args.push("--tools", ASK_BUILTIN_TOOLS, "--permission-mode", "dontAsk");
  if (mcpServers?.length) {
    // 一项一个参数：CodeBuddy 不会把逗号连起来的名单拆开
    args.push("--allowedTools", ...mcpServers.map((server) => `mcp__${safeMcpName(server.name)}`), "DeferExecuteTool", "WebSearch", "WebFetch");
  }
  return args;
}

// 一次性问答用：同样走 claude -p "<prompt>" --output-format json，不计入真实对话 session，不绑定 Task。
// 失败（启动不了、超时、退出码非 0、返回报错）直接抛出带原因的错误，聊天据此显示"失败"而不是"没有返回内容"。
export function runAskCommand(
  prompt: string,
  cli: StreamJsonCli,
  { model, mcpServers, onDelta, images, signal }: AskOptions = {}
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let child;
    let mcpConfigPath: string | null = null;
    try {
      // 走 .cmd 启动时，cmd.exe 在第一个换行处就把整行命令截断了（后面的参数也一起丢）；多行的问题改从 stdin 送。
      const promptViaStdin = Boolean(cli.preferCmdShim);
      const stream = Boolean(onDelta && cli.partialMessages);
      const args = ["-p", ...(promptViaStdin ? [] : [prompt]), "--output-format", ...(stream ? ["stream-json", "--verbose", "--include-partial-messages"] : ["json"])];
      if (model) args.push("--model", model);
      if (mcpServers?.length) {
        mcpConfigPath = writeTempMcpConfigFile(`ask-${Date.now()}`, mcpServers, safeMcpName);
        args.push("--mcp-config", mcpConfigPath);
      }
      args.push(...askPermissionArgs(mcpServers, images));
      child = spawnCli(cli.bin, args, { cwd: askWorkDir(), env: cli.env, preferCmdShim: cli.preferCmdShim });
      child.stdin?.end(promptViaStdin ? prompt : undefined);
      killOnAbort(signal, child);
    } catch (err) {
      cleanupTempMcpConfigFile(mcpConfigPath);
      reject(new Error(`启动 ${cli.label} 失败：${(err as Error).message}`));
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      cleanupTempMcpConfigFile(mcpConfigPath);
      fn();
    };
    let pending = "";
    let textBlockStarted = false;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      stdout += d;
      if (!onDelta) return;
      pending += d;
      let index: number;
      while ((index = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, index).trim();
        pending = pending.slice(index + 1);
        if (!line.includes('"stream_event"')) continue;
        try {
          const evt = JSON.parse(line);
          const part = evt.parent_tool_use_id ? null : evt.event;
          if (part?.type === "content_block_start" && part.content_block?.type === "text") textBlockStarted = true;
          else if (part?.type === "content_block_delta" && part.delta?.type === "text_delta" && part.delta.text) {
            onDelta(part.delta.text, { restart: textBlockStarted });
            textBlockStarted = false;
          }
        } catch {
          // 忽略不完整的行
        }
      }
    });
    child.stderr?.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => finish(() => reject(new Error(`启动 ${cli.label} 失败：${err.message}`))));
    // 带 MCP 工具调用的一次性问答比纯文本慢得多（工具本身的启动/调用耗时），给够余量。
    const timeoutMs = ASK_TIMEOUT_MS;
    const timeout = setTimeout(() => {
      killProcessTree(child);
      finish(() => reject(new Error(`${cli.label} ${timeoutMs / 1000} 秒内没有回复，已超时`)));
    }, timeoutMs);
    child.on("close", (code) => {
      finish(() => {
        let parsed: any = null;
        try {
          parsed = JSON.parse(stdout);
        } catch {
          // 流式输出是一行一个事件，结果在 type=result 那一行；都不是的话多半是启动阶段就报错了，下面用 stderr/stdout 拼原因
          const last = stdout.split(/\r?\n/).findLast((line) => line.includes('"type":"result"'));
          try {
            if (last) parsed = JSON.parse(last);
          } catch {
            // 保持 null
          }
        }
        // CodeBuddy 的 json 输出是整段消息数组，最后一条 type=result 才是 Claude Code 那种单个结果对象。
        if (Array.isArray(parsed)) parsed = parsed.findLast((item: any) => item?.type === "result") ?? null;
        if (parsed && parsed.is_error) {
          const message = typeof parsed.result === "string" && parsed.result.trim() ? parsed.result.trim() : `${cli.label} 返回了错误`;
          reject(new Error(cli.notLoggedInPattern?.test(message) && cli.loginHint ? cli.loginHint : message));
          return;
        }
        if (parsed && typeof parsed.result === "string") {
          resolve(parsed.result.trim() ? parsed.result : null);
          return;
        }
        const detail = (stderr || stdout).trim().slice(-500);
        reject(new Error(detail ? `${cli.label} 调用失败（退出码 ${code}）：${detail}` : `${cli.label} 调用失败（退出码 ${code}），没有输出`));
      });
    });
  });
}

function permissionAnswer(cli: StreamJsonCli, allowed: boolean, input: Record<string, unknown>, denyMessage: string): Record<string, unknown> {
  if (cli.permissionAnswerStyle === "codebuddy") return allowed ? { allowed: true, updatedInput: input } : { allowed: false, reason: denyMessage };
  return allowed ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: denyMessage };
}

const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

interface CanUseToolRequest {
  tool_name?: string;
  display_name?: string;
  input?: Record<string, unknown>;
  description?: string;
  blocked_path?: string;
}

/** 把 Claude Code 的一次权限询问翻译成审批页里能看懂的一条：要做什么、为什么问、风险多大。 */
/** workspacePath 给了时，改文件类的路径写成相对工作区的（和 Codex、Antigravity 的审批卡片一致）。 */
export function describeToolPermission(request: CanUseToolRequest, cliLabel = "Claude Code", workspacePath?: string): { command: string; reason: string; riskLevel: RiskLevel } {
  const tool = request.tool_name ?? "未知工具";
  const label = request.display_name || tool;
  const input = request.input ?? {};
  const str = (value: unknown) => (typeof value === "string" ? value : "");
  let command: string;
  if (SHELL_TOOLS.has(tool)) command = str(input.command) || `${label}（空命令）`;
  else if (EDIT_TOOLS.has(tool)) {
    const file = str(input.file_path) || str(input.notebook_path);
    command = `${label} ${workspacePath ? workspaceRelative(workspacePath, file) : file}`.trim();
  }
  else if (tool === "WebFetch") command = `WebFetch ${str(input.url)}`.trim();
  else {
    // Claude Code 给 MCP 工具的显示名不带是哪个 MCP，从工具全名里取出来放前面
    const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
    const name = mcp ? `${mcp[1].replace(/^agenthub-/, "")} · ${request.display_name || mcp[2]}` : label;
    command = `${name} ${JSON.stringify(input).slice(0, 300)}`;
  }
  const risk = scanRisk(command);
  const detail = [
    request.description && request.description !== command ? request.description : null,
    request.blocked_path ? `涉及路径：${request.blocked_path}` : null,
    risk ? `风险：${risk.reason}` : null,
  ]
    .filter(Boolean)
    .join("；");
  return {
    command,
    reason: `${cliLabel} 请求使用 ${label}${detail ? `：${detail}` : ""}`,
    riskLevel: risk?.riskLevel ?? (SHELL_TOOLS.has(tool) || EDIT_TOOLS.has(tool) ? "medium" : "low"),
  };
}

export async function dispatchStreamJson(ctx: TaskRuntimeContext, input: TurnInput, resumeSessionId: string | null, cli: StreamJsonCli): Promise<void> {
  const text = input.text;
  const prompt = buildWorkspacePrompt(ctx.workspacePath, text, ctx.workspacePrompt, ctx.workspaceKnowledge, input.images, ctx.workspaceAccessPaths);
  const risk = scanRisk(text);
  if (risk && shouldGate(risk.riskLevel, ctx.permissionMode)) {
    ctx.log(`检测到潜在高风险内容（${risk.reason}），先进入审批队列再派发给 ${cli.label}`);
    const decision = await ctx.requestApproval({
      command: text,
      cwd: ctx.workspacePath,
      riskLevel: risk.riskLevel,
      reason: risk.reason,
    });
    if (decision.decision === "deny") {
      ctx.agentMessage(`已取消派发给 ${cli.label}（原因：${decision.note ?? "用户拒绝"}）。`);
      ctx.setStatus("review");
      return;
    }
  }

  const args = [...cli.baseArgs];
  const extraDirs = additionalWorkspaceDirs(ctx);
  if (extraDirs.length) {
    args.push("--add-dir", ...extraDirs);
    ctx.log(`额外允许目录: ${extraDirs.join(", ")}`);
  }
  if (resumeSessionId) args.push("--resume", resumeSessionId);
  // 接旧对话的第一轮：复制出一个新对话接着聊，原对话不动
  if (resumeSessionId && resumeSessionId === ctx.forkSessionId) args.push("--fork-session");
  const model = ctx.model || cli.defaultModel;
  if (model) args.push("--model", model);
  // full 权限对应 claude CLI 真实的跳过权限模式。--allow-dangerously-skip-permissions 只是在交互 UI 里允许选择，
  // headless 模式需要直接启用 --dangerously-skip-permissions，否则仍会被 Claude Code 自己的目录/工具策略拦截。
  if (ctx.planMode) {
    // 实测 -p 下 plan 模式不会改工作区文件，只输出计划（会在 ~/.claude/plans 留一份计划文件）；这一轮不能叠加跳过权限。
    args.push("--permission-mode", "plan");
    ctx.log(`计划模式：${cli.label} 以 --permission-mode plan 运行，这一轮不会改文件`);
  } else if (ctx.permissionMode === "full") {
    args.push("--dangerously-skip-permissions");
  } else if (ctx.permissionMode === "auto") {
    // "帮我批准"：Claude Code 自己的 auto 模式先自动放行低风险操作，拿不准的再来问（走下面的审批）。
    args.push("--permission-mode", "auto");
  }
  // 「请求批准」「帮我批准」：需要授权的操作交给 AgentHub 审批。计划模式本身不改文件、有自己的批准流程；完全访问不需要问。
  // 输出得是 stream-json 才能收到权限询问，用户在 CLAUDE_CODE_ARGS 里改掉了就退回老办法（没人回答 = 直接拒绝）。
  const streamJsonOutput = args.join(" ").includes("stream-json");
  const interactivePermissions = !ctx.planMode && ctx.permissionMode !== "full" && streamJsonOutput;
  // 图片：消息用 stream-json 输入，图片作为图片块直接发进去（和 Claude 官方 SDK 一样）。不支持的 CLI 只在提示词里写路径。
  const imageBlocks = cli.nativeImages && streamJsonOutput && input.images.length ? claudeImageBlocks(input.images, ctx.log) : [];
  if (input.images.length) {
    ctx.log(
      imageBlocks.length
        ? `附带 ${imageBlocks.length} 张图片，直接发给 ${cli.label}`
        : `${cli.label} 这里暂不支持直接发图片，已把 ${input.images.length} 张图片路径写入提示词作为兜底`
    );
  }
  // 边写边显示：让 CLI 把回复的小段增量也吐出来（stream_event），完整文字照旧由 assistant 事件给
  if (cli.partialMessages && streamJsonOutput && !args.includes("--include-partial-messages")) args.push("--include-partial-messages");
  const jsonInput = interactivePermissions || imageBlocks.length > 0;
  if (jsonInput && !args.includes("--input-format")) args.push("--input-format", "stream-json");
  if (interactivePermissions) {
    if (cli.permissionPromptFlag) args.push("--permission-prompt-tool", "stdio");
    ctx.log(`权限确认：${cli.label} 需要授权的操作会进审批页等你批准`);
  }
  let mcpConfigPath: string | null = null;
  if (ctx.mcpServers.length) {
    mcpConfigPath = writeTempMcpConfigFile(runtimeKeyOf(ctx), ctx.mcpServers, safeMcpName);
    args.push("--mcp-config", mcpConfigPath);
    ctx.log(`已挂载 MCP: ${ctx.mcpServers.map((s) => s.name).join(", ")}`);
  }
  ctx.terminal(`$ ${cli.bin} ${args.join(" ")} < stdin\n`);
  ctx.setStatus("running");

  await new Promise<void>((resolve) => {
    const child = spawnCli(cli.bin, args, { cwd: ctx.workspacePath, env: cli.env, preferCmdShim: cli.preferCmdShim });
    // stream-json 输入时 stdin 要一直开着（权限答复从这里送回去），等 result 出来再关。
    const content = imageBlocks.length ? [{ type: "text", text: prompt }, ...imageBlocks] : prompt;
    if (jsonInput) child.stdin!.write(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
    else child.stdin!.end(prompt);
    const runState = { notLoggedIn: false };
    const forwardStreamJsonLine = createLineHandler(ctx, cli, runState);
    let processClosed = false;
    let waitingApprovals = 0;

    const sendToClaude = (message: unknown) => {
      if (processClosed || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };

    const answerPermission = async (requestId: string, request: CanUseToolRequest) => {
      const named = (value: string | undefined) => (value === undefined ? value : restoreMcpNames(value, ctx.mcpServers));
      const shown = { ...request, tool_name: named(request.tool_name), display_name: named(request.display_name) };
      const { command, reason, riskLevel } = describeToolPermission(shown, cli.label, ctx.workspacePath);
      ctx.log(`${reason}，等待审批：${command}`);
      waitingApprovals += 1;
      let decision: Awaited<ReturnType<TaskRuntimeContext["requestApproval"]>>;
      try {
        decision = await ctx.requestApproval({ command, cwd: ctx.workspacePath, riskLevel, reason });
      } finally {
        waitingApprovals -= 1;
      }
      if (processClosed) return;
      const allowed = decision.decision !== "deny";
      ctx.log(`审批结果：${allowed ? "允许" : "拒绝"} ${command}${decision.note ? `（${decision.note}）` : ""}`);
      sendToClaude({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: permissionAnswer(cli, allowed, request.input ?? {}, decision.note ? `用户在 AgentHub 拒绝了这一步：${decision.note}` : "用户在 AgentHub 拒绝了这一步"),
        },
      });
      if (waitingApprovals === 0) ctx.setStatus("running");
    };

    /** stream-json 输入时拦截权限询问和最终结果（结果出来要关 stdin），其余照常转发。 */
    const handleLine = (line: string) => {
      if (jsonInput) {
        let evt: any = null;
        try {
          evt = JSON.parse(line.trim());
        } catch {
          // 不是 JSON 就交给通用转发
        }
        if (evt?.type === "control_request") {
          const request = evt.request ?? {};
          if (request.subtype === "can_use_tool") {
            void answerPermission(String(evt.request_id), request).catch((err) => ctx.log(`处理权限询问出错：${(err as Error).message}`));
          } else {
            sendToClaude({ type: "control_response", response: { subtype: "error", request_id: evt.request_id, error: `AgentHub 不支持 ${request.subtype}` } });
          }
          return;
        }
        if (evt?.type === "control_response" || evt?.type === "control_cancel_request") return;
        if (evt?.type === "result") {
          forwardStreamJsonLine(line);
          child.stdin?.end();
          return;
        }
      }
      forwardStreamJsonLine(line);
    };

    let stderr = "";
    let sawOutput = false;
    let buffer = "";
    let stoppedReason: string | null = null;
    const cleanupRunningProcess = () => {
      if (runningClaudeCodeProcesses.get(runtimeKeyOf(ctx))?.child === child) runningClaudeCodeProcesses.delete(runtimeKeyOf(ctx));
    };
    runningClaudeCodeProcesses.set(runtimeKeyOf(ctx), {
      child,
      kill: (reason: string) => {
        stoppedReason = reason;
        killProcessTree(child);
      },
    });

    child.stdout!.on("data", (chunk: Buffer) => {
      sawOutput = true;
      buffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        handleLine(line);
      }
    });
    child.stderr!.on("data", (d) => (stderr += d.toString("utf8")));

    child.on("error", (err) => {
      processClosed = true;
      cleanupRunningProcess();
      cleanupTempMcpConfigFile(mcpConfigPath);
      if (isMissingBinaryError(err)) {
        ctx.agentMessage(cli.missingBinaryHint);
      } else {
        ctx.agentMessage(`调用 ${cli.label} 失败：${err.message}`);
      }
      ctx.setStatus("failed");
      resolve();
    });

    child.on("close", (code) => {
      processClosed = true;
      cleanupRunningProcess();
      cleanupTempMcpConfigFile(mcpConfigPath);
      // 进程没了，还在等的审批答复也送不回去了，别在审批页留着没用的按钮。
      if (waitingApprovals > 0) ctx.cancelPendingApprovals?.(`${cli.label} 已经结束，这条审批自动取消`);
      if (stoppedReason) {
        ctx.log(`${cli.label} 进程已停止：${stoppedReason}`);
        resolve();
        return;
      }
      if (buffer.trim()) handleLine(buffer);
      if (stderr.trim()) ctx.terminal(stderr);
      if (runState.notLoggedIn) {
        ctx.setStatus("failed");
      } else if (code !== 0) {
        ctx.log(`${cli.label} 进程退出码 ${code}`);
        if (!sawOutput) ctx.agentMessage(`${cli.label} 调用失败（exit code ${code}）：\n${stderr.trim()}`);
        ctx.setStatus("failed", stderr.trim() || undefined);
      } else {
        ctx.setStatus("review");
      }
      resolve();
    });
  });
}

export function stopStreamJsonRun(ctx: TaskRuntimeContext, label: string): void {
  const running = runningClaudeCodeProcesses.get(runtimeKeyOf(ctx));
  if (running) {
    ctx.log(`正在终止 ${label} 进程树...`);
    running.kill("用户停止");
  }
  ctx.setStatus("stopped");
}

/** 另外添加的 Claude Code 账号；不传就是默认账号（~/.claude，内置的 "claude-code"）。 */
export interface ClaudeAccountOptions {
  id: string;
  name: string;
  home: string;
}

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly id?: string;
  readonly kind = "claude-code" as const;
  readonly enforcesPlanMode = true as const;
  readonly name: string;
  readonly description = "通过本机 claude CLI 的 headless 模式（stream-json）驱动任务";
  readonly supportsMcp = true as const;
  readonly conversations = claudeConversations(() => this.home);
  private readonly accountOptions: ClaudeAccountOptions | null;

  constructor(account?: ClaudeAccountOptions) {
    this.accountOptions = account ?? null;
    if (account) {
      this.id = account.id;
      this.name = `Claude Code（${account.name}）`;
    } else {
      this.name = "Claude Code";
    }
  }

  private get agentId(): string {
    return this.accountOptions?.id ?? DEFAULT_CLAUDE_AGENT_ID;
  }

  get home(): string {
    return this.accountOptions?.home ?? defaultClaudeConfigDir();
  }

  hasSession(sessionKey: string, workDir: string): boolean {
    return claudeHasSession(this.home, workDir, sessionKey);
  }

  /** 每次现取：改用 / 清除 API Key 后马上生效。 */
  private env(): NodeJS.ProcessEnv | undefined {
    return claudeEnvForAgent(this.agentId);
  }

  account(): AgentAccountInfo {
    return readClaudeAccountInfo({
      id: this.agentId,
      name: this.accountOptions?.name ?? "默认账号",
      home: this.home,
      isDefault: !this.accountOptions,
    });
  }

  /** 另外添加的账号没登录时直接拦下：不然 claude 只会回一句 "Not logged in"，用户不知道该去哪登录。默认账号不拦（可能用环境变量里的 Key）。 */
  private notLoggedInMessage(): string | null {
    if (!this.accountOptions || this.account().loggedIn) return null;
    return `「${this.name}」还没登录。请在左侧打开这个底座，在「账号」里点「登录 Claude 账号」或「用 API Key / 中转站」，登录后再重试。`;
  }

  isConfigured() {
    return cliAvailable(config.claudeCode.bin);
  }
  configHint() {
    const base = `使用 CLAUDE_CODE_BIN="${config.claudeCode.bin}"，需要本机已安装并登录 Claude Code CLI`;
    return this.accountOptions ? `${base}；账号目录 CLAUDE_CONFIG_DIR=${this.home}` : base;
  }
  async discoverWorkspaces() {
    return [];
  }

  async listModels(): Promise<ModelOption[]> {
    return CLAUDE_CODE_MODEL_OPTIONS;
  }

  async getUsageSummary(options?: { refresh?: boolean }): Promise<string | null> {
    const snapshot = readUsageSnapshot(this.agentId);
    // 额度卡片开着时每 2 分钟来查一次，每查一次都起一个 claude 进程太勤了：快照还新鲜就直接用，用户点「刷新」才强制重查。
    const age = snapshot ? Date.now() - Date.parse(snapshot.timestamp) : Infinity;
    const refreshing = Boolean(options?.refresh) || !(age >= 0 && age < USAGE_REFRESH_MIN_INTERVAL_MS);
    if (refreshing) refreshUsageSnapshotInBackground(this.agentId, this.env());
    if (!snapshot) {
      return "Claude Code 额度\n暂无本地额度快照：已在后台刷新，请稍后再点一次查询用量。";
    }
    return `${snapshot.summary}\n快照时间：${formatSnapshotTime(snapshot.timestamp)}${refreshing ? "\n后台刷新：已触发" : ""}`;
  }

  async run(ctx: TaskRuntimeContext, input: TurnInput): Promise<void> {
    const notLoggedIn = this.notLoggedInMessage();
    if (notLoggedIn) {
      ctx.agentMessage(notLoggedIn);
      ctx.setStatus("failed");
      return;
    }
    if (!ctx.forkSessionId) ctx.setSessionKey(`claude-code-${runtimeKeyOf(ctx)}`);
    await dispatchStreamJson(ctx, input, ctx.forkSessionId ?? null, claudeCli(this.env()));
  }

  async continueTask(ctx: TaskRuntimeContext, input: TurnInput): Promise<void> {
    const notLoggedIn = this.notLoggedInMessage();
    if (notLoggedIn) {
      ctx.agentMessage(notLoggedIn);
      ctx.setStatus("failed");
      return;
    }
    await dispatchStreamJson(ctx, input, ctx.forkSessionId ?? ctx.sessionKey, claudeCli(this.env()));
  }

  async ask(prompt: string, options?: AskOptions): Promise<string | null> {
    const notLoggedIn = this.notLoggedInMessage();
    if (notLoggedIn) throw new Error(notLoggedIn);
    return runAskCommand(prompt, claudeCli(this.env()), options);
  }

  async stop(ctx: TaskRuntimeContext): Promise<void> {
    stopStreamJsonRun(ctx, "Claude Code");
  }
}
