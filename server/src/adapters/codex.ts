import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "../config.ts";
import { scanRisk, shouldGate } from "./riskPolicy.ts";
import { cliAvailable, killOnAbort, killProcessTree, onProcessDone, spawnCli } from "./winSpawn.ts";
import { buildWorkspacePrompt } from "./workspacePrompt.ts";
import { workspaceRelative } from "./workspacePath.ts";
import type { AgentAdapter, AskOptions, McpServerSpec, TaskRuntimeContext, TurnInput } from "./types.ts";
import { runtimeKeyOf } from "./types.ts";
import type { AgentAccountInfo, FileChange, ModelOption } from "../types.ts";
import { codexEnvForHome, defaultCodexHome, readCodexAccountInfo } from "../services/codexAccountService.ts";
import { probeHttpMcpServer } from "../services/mcpServerService.ts";
import { ASK_TIMEOUT_MS, ASK_TIMEOUT_SEC, cliAskError } from "./askErrors.ts";
import { codexFailedRequiredMcp, codexMcpFailureNote, dispatchViaAppServer } from "./codexAppServer.ts";
import { codexConversations, codexHasSession, forkCodexThread } from "./codexHistory.ts";
import { safeMcpName } from "./mcpNames.ts";
import { askWorkDir } from "./askWorkDir.ts";
import { codexQuotaCache, type CodexRateLimitSnapshot } from "./codexQuota.ts";

const execFileAsync = promisify(execFile);
const runningCodexProcesses = new Map<string, { child: ChildProcess; kill: (reason: string) => void; steer?: (text: string, images: string[]) => Promise<boolean> }>();

// Codex 桌面端那个模型选择器背后读的就是这份本地缓存（~/.codex/models_cache.json），CLI 自己
// 每次调用也会顺带刷新它——实测这台机器上这份缓存的 fetched_at 在我们这次会话里就被刷新过。
// 不用额外发请求去拉模型列表，直接读这份文件，跟官方客户端看到的选项保持一致。
// visibility !== "list" 的条目（比如已经退役或内部专用的）跟桌面端一样不展示。
interface CodexModelsCache {
  models?: { slug?: string; display_name?: string; visibility?: string; priority?: number }[];
}

function readCodexModelsCache(home: string = defaultCodexHome()): ModelOption[] {
  const cachePath = path.join(home, "models_cache.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8")) as CodexModelsCache;
    return (parsed.models ?? [])
      .filter((m) => m.visibility === "list" && m.slug && m.display_name)
      .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
      .map((m) => ({ id: m.slug!, label: m.display_name! }));
  } catch {
    return [];
  }
}

/**
 * Codex 没有"按次传参"的 MCP 机制，必须先 `codex mcp add` 注册进 ~/.codex/config.toml 才能被
 * `codex exec` 用到——而且一旦注册，这台机器上所有 codex 调用都能看到它，不是任务级隔离，
 * 这是 Codex CLI 自己的限制。name 统一带 agenthub- 前缀，这里只增不删/不碰其它条目，
 * 保证用户自己手动 `codex mcp add` 配的（比如 cad-drafting）绝不会被动到。
 */
function runCodexCli(args: string[], home: string, timeoutMs = 60_000): Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }> {
  return new Promise((resolve) => {
    const child = spawnCli(config.codex.bin, args, { cwd: process.cwd(), preferCmdShim: true, env: codexEnvForHome(home) });
    child.stdin?.end();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr || err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
    });
  });
}

// `codex mcp add --url` 遇到要 OAuth 的服务（比如 Cloudflare 那几个）会当场打开浏览器授权页，然后干等 5 分钟回调，
// 任务就一直卡在「运行中」。所以注册 HTTP MCP 之前先握手问一下：要登录的跳过并说明，注册本身也加超时兜底。
const MCP_AUTH_PROBE_TIMEOUT_MS = 10_000;
const MCP_ADD_TIMEOUT_MS = 30_000;

interface CodexMcpTransport {
  type?: string;
  command?: string | null;
  args?: string[] | null;
  env?: Record<string, string> | null;
  url?: string | null;
}

async function listCodexMcpServers(home: string): Promise<Map<string, CodexMcpTransport>> {
  try {
    const { code, stdout } = await runCodexCli(["mcp", "list", "--json"], home);
    if (code !== 0) return new Map();
    const parsed = JSON.parse(stdout) as { name?: string; transport?: CodexMcpTransport }[];
    return new Map(parsed.filter((item) => typeof item.name === "string").map((item) => [item.name!, item.transport ?? {}]));
  } catch {
    return new Map();
  }
}

const sameEnv = (a: Record<string, string> | null | undefined, b: Record<string, string> | undefined) =>
  JSON.stringify(Object.entries(a ?? {}).sort()) === JSON.stringify(Object.entries(b ?? {}).sort());

/** Codex 里登记的内容和 Xgent 这边的配置一致才算「已注册」；只看名字的话，配置改过或以前写坏的条目永远不会被更新。 */
function codexMcpMatches(registered: CodexMcpTransport, server: McpServerSpec): boolean {
  if (server.transport === "http") return registered.url === server.url;
  return (
    registered.command === server.command &&
    JSON.stringify(registered.args ?? []) === JSON.stringify(server.args ?? []) &&
    sameEnv(registered.env, server.env)
  );
}

// 实测 `codex mcp list --json` 单次就要 ~6s（真的 spawn 一个子进程，不是读本地文件那么快）。
// dispatch() 每一轮对话都会调一次 ensureCodexMcpServersRegistered，如果不缓存，相当于每条
// 消息都白白多等 6 秒。这里用进程内存缓存记住"这一轮 AgentHub 进程里已经确认注册过"的名字，
// 同名 server 第二次起直接跳过 list/add。代价：如果用户在终端手动 `codex mcp remove` 了某个
// agenthub- 条目，AgentHub 要到下次重启才会发现并补注册——用这个小概率换掉每轮必等的几秒延迟。
// 每个 Codex 账号有自己的 config.toml，注册情况按账号目录分开记。
const confirmedRegisteredCodexNames = new Set<string>();
/** 要先登录授权、没注册进去的（也记在上面那个里，免得每轮重新探测）。 */
const codexSkippedForLogin = new Set<string>();

/** 返回这批里确实已经在 Codex 里的那些（注册时用的名字）。 */
async function ensureCodexMcpServersRegistered(servers: McpServerSpec[], log: (message: string) => void, home: string): Promise<string[]> {
  // 配置内容也算进 key：在 Xgent 里改了某个 MCP 的命令/参数，下一轮会重新核对并更新到 Codex。
  const keyOf = new Map(servers.map((server) => [server.name, `${home.toLowerCase()}|${JSON.stringify(server)}`]));
  const cacheKey = (name: string) => keyOf.get(name)!;
  const uncached = servers.filter((server) => !confirmedRegisteredCodexNames.has(cacheKey(server.name)));
  const ready = () =>
    servers
      .filter((server) => confirmedRegisteredCodexNames.has(cacheKey(server.name)) && !codexSkippedForLogin.has(cacheKey(server.name)))
      .map((server) => safeMcpName(server.name));
  if (uncached.length === 0) return ready();

  const registered = await listCodexMcpServers(home);
  const missing: McpServerSpec[] = [];
  for (const server of uncached) {
    const current = registered.get(safeMcpName(server.name));
    if (current && codexMcpMatches(current, server)) confirmedRegisteredCodexNames.add(cacheKey(server.name));
    else missing.push(server); // 没注册，或内容和 Xgent 里的配置不一致：`codex mcp add` 同名会整条覆盖
  }
  if (missing.length === 0) return ready();

  for (const server of missing) {
    try {
      const name = safeMcpName(server.name);
      const args = ["mcp", "add", name];
      if (server.transport === "http") {
        if (!server.url) continue;
        const probe = await probeHttpMcpServer(server.url, MCP_AUTH_PROBE_TIMEOUT_MS);
        if (probe.authRequired) {
          // 记进缓存：这个进程里不再每轮都问一遍、刷一遍同样的提示。
          confirmedRegisteredCodexNames.add(cacheKey(server.name));
          codexSkippedForLogin.add(cacheKey(server.name));
          log(
            `[mcp] 「${server.name}」要先登录授权（${probe.message}），注册进 Codex 会弹出浏览器授权页并卡住任务，已跳过，这一轮 Codex 用不到它。` +
              `确实要在 Codex 里用的话，在终端运行 codex mcp add ${name} --url ${server.url}，在弹出的页面里完成授权`
          );
          continue;
        }
        args.push("--url", server.url);
        if (server.headers && Object.keys(server.headers).length) {
          log(`[mcp] Codex 的 mcp add 不支持自定义 HTTP header，"${server.name}" 的 header 配置已忽略`);
        }
      } else {
        if (!server.command) continue;
        for (const [key, value] of Object.entries(server.env ?? {})) args.push("--env", `${key}=${value}`);
        args.push("--", server.command, ...(server.args ?? []));
      }
      const result = await runCodexCli(args, home, MCP_ADD_TIMEOUT_MS);
      if (result.timedOut) log(`[mcp] 注册 "${server.name}" 到 Codex 超过 ${MCP_ADD_TIMEOUT_MS / 1000} 秒没结束（可能在等浏览器里的登录授权），已中止，先接着跑任务`);
      else if (result.code !== 0) log(`[mcp] 注册 "${server.name}" 到 Codex 失败：${result.stderr.trim() || `exit ${result.code}`}`);
      else confirmedRegisteredCodexNames.add(cacheKey(server.name));
    } catch (err) {
      log(`[mcp] 注册 "${server.name}" 到 Codex 失败：${(err as Error).message}`);
    }
  }
  return ready();
}
const RATE_LIMIT_TAIL_BYTES = 4 * 1024 * 1024;
const RATE_LIMIT_SCAN_FILE_LIMIT = 120;

// Codex adapter：基于官方 `codex exec --json` 非交互模式（不是简单包一层 chat completions）。
// `codex exec` 会在一个真实的 OS 级沙箱（--sandbox read-only|workspace-write|danger-full-access）
// 里自主跑完一整个 turn（读文件、跑命令、改文件），并把过程以 JSONL 事件流打到 stdout，
// 这比其它几个 adapter 更进一步：文件系统/网络访问本身就被沙箱限制住了，
// AgentHub 这层的 riskPolicy 预检只是在此之上再加一道闸门。
//
// 已确认的事件类型（`codex exec --sandbox workspace-write --json "<prompt>"` 实测得到）：
//   thread.started            { thread_id }
//   turn.started / turn.completed
//   item.completed  type=agent_message      { text }
//   item.started/completed type=command_execution  { command, aggregated_output, exit_code, status }
//   item.started/completed type=file_change  { changes: [{ path, kind }] }  —— 不带 diff 正文
//   item.completed  type=error               { message }（例如实验特性提示，不一定是致命错误）
// file_change 事件本身不带 diff，这里在 workspace 是 git 仓库时用 `git diff` 尽力补全 diff 正文。

function isMissingBinaryError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT");
}

async function tryGitDiff(workspacePath: string, absoluteFilePath: string): Promise<string | undefined> {
  try {
    const rel = workspaceRelative(workspacePath, absoluteFilePath);
    const { stdout } = await execFileAsync("git", ["diff", "--", rel], { cwd: workspacePath, maxBuffer: 10 * 1024 * 1024 });
    return stdout.trim() ? stdout : undefined;
  } catch {
    return undefined; // 不是 git 仓库，或 git 不可用：跳过，仍然记录文件改动本身
  }
}

function mapFileAction(kind: string): FileChange["action"] {
  if (kind === "add" || kind === "create") return "created";
  if (kind === "delete" || kind === "remove") return "deleted";
  return "modified";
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

/** Codex 自己的默认模型：~/.codex/config.toml 顶层的 model = "..."（第一个 [段落] 之前）。 */
function readCodexDefaultModel(home: string = defaultCodexHome()): string | null {
  try {
    const text = fs.readFileSync(path.join(home, "config.toml"), "utf8");
    const topLevel = text.split(/^\s*\[/m)[0] ?? "";
    return topLevel.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * 这一轮实际用哪个模型：指定了就用指定的；没指定时用 Codex 配置里的默认模型——
 * 但如果它已经不在可用模型列表里（OpenAI 下架了旧模型，比如 ChatGPT 账号不能再用 gpt-5.5），
 * 就改用可用列表里的第一个，免得"默认"整个用不了。返回 null 表示交给 Codex 自己的默认。
 */
export function resolveCodexModel(explicit?: string | null, home: string = defaultCodexHome()): { model: string | null; fallbackFrom: string | null } {
  if (explicit?.trim()) return { model: explicit.trim(), fallbackFrom: null };
  const available = readCodexModelsCache(home);
  if (available.length === 0) return { model: null, fallbackFrom: null };
  const configured = readCodexDefaultModel(home);
  if (configured && available.some((option) => option.id === configured)) return { model: null, fallbackFrom: null };
  return { model: available[0]!.id, fallbackFrom: configured };
}

function collectJsonlFiles(root: string, out: { path: string; mtimeMs: number }[], limit = 3000) {
  if (!fs.existsSync(root) || out.length >= limit) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= limit) return;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFiles(full, out, limit);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    try {
      out.push({ path: full, mtimeMs: fs.statSync(full).mtimeMs });
    } catch {
      // Ignore files that disappear while Codex rotates session logs.
    }
  }
}

function readFileTail(filePath: string, maxBytes = RATE_LIMIT_TAIL_BYTES): string {
  const stat = fs.statSync(filePath);
  const size = Math.min(stat.size, maxBytes);
  const buffer = Buffer.alloc(size);
  const fd = fs.openSync(filePath, "r");
  try {
    fs.readSync(fd, buffer, 0, size, Math.max(0, stat.size - size));
  } finally {
    fs.closeSync(fd);
  }
  return buffer.toString("utf8");
}

function findLatestRateLimitSnapshot(home: string): CodexRateLimitSnapshot | null {
  const files: { path: string; mtimeMs: number }[] = [];
  collectJsonlFiles(path.join(home, "sessions"), files);
  collectJsonlFiles(path.join(home, "archived_sessions"), files);

  // 要的是"时间最新"的那条额度记录，不是"最近改过的文件里的第一条"：老会话文件也会被 Codex 改动（续接、追加别的事件），
  // 它末尾的额度记录可能是好几天前的，以前就因此一直显示旧快照。一个文件里的记录不会比它的修改时间更新，
  // 所以扫到修改时间早于已找到记录的文件就可以停。
  // Codex 现在一次会写两条：limit_id "codex" 带 5 小时 / 7 天额度，紧跟着一条 "premium" 只有点数、额度窗口是 null。
  // 优先要带额度窗口的；一条都没有时才退而用只有点数的。
  let best: CodexRateLimitSnapshot | null = null;
  let bestMs = 0;
  let creditsOnly: CodexRateLimitSnapshot | null = null;
  let creditsOnlyMs = 0;
  for (const file of files.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, RATE_LIMIT_SCAN_FILE_LIMIT)) {
    if (best && file.mtimeMs < bestMs) break;
    let text = "";
    try {
      text = readFileTail(file.path);
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/).filter(Boolean).reverse();
    for (const line of lines) {
      if (!line.includes("rate_limits")) continue;
      try {
        const evt = JSON.parse(line);
        const rateLimits = evt?.payload?.rate_limits;
        const timestamp = evt?.timestamp ?? new Date(file.mtimeMs).toISOString();
        const ms = new Date(timestamp).getTime();
        if (rateLimits?.primary || rateLimits?.secondary) {
          if (!best || ms > bestMs) {
            best = { timestamp, rateLimits };
            bestMs = ms;
          }
          break; // 这个文件里最新的一条已经拿到（倒序读），看下一个文件
        }
        if (rateLimits?.credits && (!creditsOnly || ms > creditsOnlyMs)) {
          creditsOnly = { timestamp, rateLimits };
          creditsOnlyMs = ms;
        }
      } catch {
        // Continue scanning older lines.
      }
    }
  }
  return best ?? creditsOnly;
}

function formatCodexResetTime(value?: number): string {
  if (!value || !Number.isFinite(value)) return "重置时间未知";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value * 1000));
}

function formatRateWindow(label: string, window?: { used_percent?: number; window_minutes?: number; resets_at?: number }): string | null {
  if (!window || typeof window.used_percent !== "number") return null;
  if (window.resets_at && window.resets_at * 1000 <= Date.now()) return `${label}：待更新（上次窗口已重置）`;
  // Codex 给的是已用多少，页面上统一显示剩余多少。
  const remaining = Math.max(0, Math.round((100 - window.used_percent) * 10) / 10);
  return `${label}：剩余 ${remaining}%，${formatCodexResetTime(window.resets_at)} 重置`;
}

export function formatCodexRateLimitSnapshot(snapshot: CodexRateLimitSnapshot): string {
  const { rateLimits } = snapshot;
  const lines = [
    "Codex 额度",
    formatRateWindow("5 小时额度", rateLimits.primary),
    formatRateWindow("7 天额度", rateLimits.secondary),
  ].filter(Boolean) as string[];

  if (rateLimits.credits) {
    const balance =
      rateLimits.credits.unlimited ? "无限" : rateLimits.credits.has_credits ? rateLimits.credits.balance ?? "未知" : rateLimits.credits.balance ?? "0";
    lines.push(`点数余额：${balance}`);
  }
  if (rateLimits.plan_type) lines.push(`套餐类型：${rateLimits.plan_type}`);
  lines.push(`快照时间：${formatCodexResetTime(Math.floor(new Date(snapshot.timestamp).getTime() / 1000))}`);
  return lines.join("\n");
}

async function handleLine(ctx: TaskRuntimeContext, line: string): Promise<void> {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return;
  let evt: any;
  try {
    evt = JSON.parse(trimmed);
  } catch {
    return;
  }

  switch (evt.type) {
    case "thread.started":
      if (evt.thread_id) ctx.setSessionKey(evt.thread_id);
      break;
    case "item.completed": {
      const item = evt.item ?? {};
      if (item.type === "agent_message" && item.text) {
        ctx.agentMessage(item.text);
      } else if (item.type === "command_execution") {
        ctx.terminal(`$ ${item.command}\n${item.aggregated_output ?? ""}${item.exit_code != null ? `\n(exit ${item.exit_code})\n` : ""}`);
      } else if (item.type === "file_change" && Array.isArray(item.changes)) {
        for (const change of item.changes) {
          const diff = await tryGitDiff(ctx.workspacePath, change.path);
          ctx.fileChange(workspaceRelative(ctx.workspacePath, change.path), mapFileAction(change.kind), diff);
        }
      } else if (item.type === "error") {
        ctx.log(`[codex] ${item.message ?? "unknown error"}`);
      }
      break;
    }
    case "turn.completed":
      if (evt.usage) ctx.reportUsage?.(evt.usage);
      ctx.setStatus("review");
      break;
    case "turn.failed": {
      const reason = evt.error?.message ?? JSON.stringify(evt.error ?? evt);
      ctx.log(`[codex] turn failed: ${reason}`);
      // 原因也发到对话里：不然像 Key 不对、登录过期这种失败，用户只看到"失败"，要翻日志才知道为什么。
      ctx.agentMessage(`Codex 这一轮失败了：${reason}`);
      ctx.setStatus("failed");
      break;
    }
    case "error":
      ctx.log(`[codex] ${evt.message ?? JSON.stringify(evt)}`);
      break;
    default:
      break; // turn.started 等无需展示的事件
  }
}

async function dispatch(ctx: TaskRuntimeContext, input: TurnInput, resumeSessionId: string | null, home: string): Promise<void> {
  const text = input.text;
  const prompt = buildWorkspacePrompt(ctx.workspacePath, text, ctx.workspacePrompt, ctx.workspaceKnowledge, input.images, ctx.workspaceAccessPaths);
  const risk = scanRisk(text);
  if (risk && shouldGate(risk.riskLevel, ctx.permissionMode)) {
    ctx.log(`检测到潜在高风险内容（${risk.reason}），先进入审批队列再派发给 Codex`);
    const decision = await ctx.requestApproval({
      command: text,
      cwd: ctx.workspacePath,
      riskLevel: risk.riskLevel,
      reason: risk.reason,
    });
    if (decision.decision === "deny") {
      ctx.agentMessage(`已取消派发给 Codex（原因：${decision.note ?? "用户拒绝"}）。`);
      ctx.setStatus("review");
      return;
    }
  }

  if (input.images.length) ctx.log(`附带 ${input.images.length} 张图片：${input.images.join(", ")}`);
  const resolvedModel = resolveCodexModel(ctx.model, home);
  if (resolvedModel.model && !ctx.model) {
    ctx.log(
      resolvedModel.fallbackFrom
        ? `Codex 配置里的默认模型 ${resolvedModel.fallbackFrom} 已不可用，这一轮改用当前可用的第一个模型 ${resolvedModel.model}`
        : `Codex 配置里没有默认模型，这一轮用当前可用的第一个模型 ${resolvedModel.model}`
    );
  }
  const modelArgs = resolvedModel.model ? ["-m", resolvedModel.model] : [];
  if (!ctx.model) {
    const used = resolvedModel.model ?? readCodexDefaultModel(home);
    if (used) ctx.reportModel?.(used);
  }
  const extraDirs = additionalWorkspaceDirs(ctx);
  if (extraDirs.length && !resumeSessionId) ctx.log(`额外允许目录: ${extraDirs.join(", ")}`);
  // 接旧对话的第一轮：复制一份接着聊
  const forkId = resumeSessionId ? null : (ctx.forkSessionId ?? null);

  // 默认走 app-server（能逐条审批、带 diff、MCP 只挂在这个对话上）；本机 Codex 太老没有 app-server、
  // 或者设了 CODEX_TRANSPORT=exec，就用下面原来的 `codex exec --json`。
  if (config.codex.transport !== "exec") {
    const outcome = await dispatchViaAppServer({
      ctx,
      home,
      prompt,
      images: input.images,
      resumeThreadId: resumeSessionId,
      forkThreadId: forkId,
      model: resolvedModel.model,
      extraDirs,
      register: (run) => runningCodexProcesses.set(runtimeKeyOf(ctx), { child: run.child, kill: run.stop, steer: run.steer }),
      unregister: () => runningCodexProcesses.delete(runtimeKeyOf(ctx)),
    });
    if (outcome.kind === "done") return;
    ctx.log(`Codex app-server 用不了（${outcome.reason}），这一轮改用 codex exec`);
  }
  if (forkId) {
    // codex exec 没法边接边复制：先复制好，再按新对话续接
    try {
      resumeSessionId = await forkCodexThread(home, forkId, ctx.workspacePath);
    } catch (err) {
      ctx.agentMessage(`接不上旧对话：${(err as Error).message}`);
      ctx.setStatus("failed");
      return;
    }
    ctx.setSessionKey(resumeSessionId);
  }

  let requiredMcp: string[] = [];
  if (ctx.mcpServers.length) {
    requiredMcp = await ensureCodexMcpServersRegistered(ctx.mcpServers, ctx.log, home);
    ctx.log(`已确保 MCP 在 Codex 注册: ${ctx.mcpServers.map((s) => s.name).join(", ")}`);
  }
  const mcpLabels = new Map(ctx.mcpServers.map((server) => [safeMcpName(server.name), server.name]));
  const imageArgs = input.images.flatMap((img) => ["--image", img]);
  const addDirArgs = extraDirs.flatMap((dir) => ["--add-dir", dir]);

  // 权限等级映射到 Codex 真实的 --sandbox / --approve-for-me / --dangerously-bypass-approvals-and-sandbox。
  // 计划模式压过权限等级：一律 read-only 沙箱、不带任何跳过审批的参数。
  const sandboxMode = ctx.planMode ? "read-only" : ctx.permissionMode === "full" ? "danger-full-access" : config.codex.sandboxMode;
  const permissionArgs = ctx.planMode
    ? []
    : ctx.permissionMode === "auto"
      ? ["--approve-for-me"]
      : ctx.permissionMode === "full"
        ? ["--dangerously-bypass-approvals-and-sandbox"]
        : [];
  if (ctx.planMode) ctx.log("计划模式：Codex 以 read-only 沙箱运行，这一轮不会改文件");
  if (ctx.permissionMode !== "supervised" && !ctx.planMode) {
    ctx.log(`权限等级: ${ctx.permissionMode}${ctx.permissionMode === "full" ? "（完全访问，无沙箱限制）" : ""}`);
  }
  // --skip-git-repo-check 在 `resume` 子命令自己的 --help 里没列出来，但实测不加会直接报
  // "Not inside a trusted directory and --skip-git-repo-check was not specified" 并以 exit code 1
  // 退出、不产生任何事件——之前漏加了，续接对话时百分之百会炸。
  // 把多行 prompt 从 stdin 送进去，而不是当命令行参数传给 codex。
  // Windows 上 npm 安装的 codex 通常是 shim：.ps1 会被 -C/--cd 触发参数绑定问题；
  // .cmd 又容易把带空格的 -C 路径拆坏。这里不传 -C，直接用 spawn cwd 进入工作区。
  // `codex exec ... -` / `codex exec resume ... -` 是官方支持的 stdin prompt 形式。
  // 实测 `exec resume` 不沿用原会话的沙箱，而是取 Codex 自己的默认配置，所以计划模式下续接要显式压成 read-only。
  const resumePermissionArgs = ctx.planMode
    ? ["-c", 'sandbox_mode="read-only"']
    : ctx.permissionMode === "full"
      ? ["--dangerously-bypass-approvals-and-sandbox"]
      : [];
  // --approve-for-me 自带 workspace-write 沙箱，codex 0.154 起不允许再同时传 --sandbox（会直接 exit 2、不产生任何事件）。
  const approveForMe = permissionArgs.includes("--approve-for-me");
  // required：让 Codex 等勾上的 MCP 启动完再开始（见 codexFailedRequiredMcp）。
  const buildArgs = (required: string[]) => {
    const requiredArgs = required.flatMap((name) => ["-c", `mcp_servers.${name}.required=true`]);
    return resumeSessionId
      ? ["exec", "resume", "--json", "--skip-git-repo-check", ...requiredArgs, ...imageArgs, ...modelArgs, ...resumePermissionArgs, resumeSessionId, "-"]
      : [
          "exec",
          ...(approveForMe ? [] : ["--sandbox", sandboxMode]),
          "--skip-git-repo-check",
          "--json",
          ...requiredArgs,
          ...addDirArgs,
          ...imageArgs,
          ...modelArgs,
          ...permissionArgs,
          "-",
        ];
  };

  ctx.log(`沙箱模式: ${approveForMe ? "workspace-write（--approve-for-me 自带）" : sandboxMode}`);
  ctx.setStatus("running");

  // 返回值：这次因为起不来、要去掉后重跑的 MCP；空数组就是这一轮结束了。
  const run = (required: string[]) => new Promise<string[]>((resolve) => {
    const args = buildArgs(required);
    ctx.terminal(`$ codex ${args.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ")} < prompt\n`);
    const child = spawnCli(config.codex.bin, args, { cwd: ctx.workspacePath, preferCmdShim: true, env: codexEnvForHome(home) });
    child.stdin!.end(prompt);

    let buffer = "";
    let sawItem = false;
    let stoppedReason: string | null = null;
    const pendingLines: Promise<void>[] = [];
    const cleanupRunningProcess = () => {
      if (runningCodexProcesses.get(runtimeKeyOf(ctx))?.child === child) runningCodexProcesses.delete(runtimeKeyOf(ctx));
    };
    runningCodexProcesses.set(runtimeKeyOf(ctx), {
      child,
      kill: (reason: string) => {
        stoppedReason = reason;
        killProcessTree(child);
      },
    });

    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.trim()) sawItem = true;
        pendingLines.push(handleLine(ctx, line));
      }
    });
    let stderrBuf = "";
    child.stderr!.on("data", (d: Buffer) => {
      const text = d.toString("utf8").trim();
      if (text) {
        stderrBuf += text + "\n";
        ctx.log(`[codex:stderr] ${text.slice(0, 500)}`);
      }
    });

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = !stoppedReason; // 用户刚点了停止的算停止
      killProcessTree(child);
    }, config.codex.timeoutSec * 1000);

    child.on("error", (err) => {
      clearTimeout(timeout);
      cleanupRunningProcess();
      if (isMissingBinaryError(err)) {
        ctx.agentMessage(
          `Codex adapter 尚未接通：未在本机 PATH 中找到 "${config.codex.bin}"。\n` +
            `安装：npm install -g @openai/codex ，然后 codex login 完成登录。`
        );
      } else {
        ctx.agentMessage(`调用 Codex 失败：${err.message}`);
      }
      ctx.setStatus("failed");
      resolve([]);
    });

    onProcessDone(child, async (code) => {
      clearTimeout(timeout);
      cleanupRunningProcess();
      if (buffer.trim()) pendingLines.push(handleLine(ctx, buffer));
      await Promise.all(pendingLines);
      if (stoppedReason) {
        ctx.log(`codex 进程已停止：${stoppedReason}`);
        resolve([]);
        return;
      }
      if (timedOut) {
        ctx.agentMessage(`Codex 运行超时（${config.codex.timeoutSec}s），已终止。做到一半的改动可能已经写进工作区。`);
        ctx.setStatus("failed");
        resolve([]);
        return;
      }
      const failed = code !== 0 ? codexFailedRequiredMcp(stderrBuf, required) : [];
      if (failed.length) {
        ctx.log(codexMcpFailureNote(stderrBuf, failed, (name) => mcpLabels.get(name) ?? name));
        resolve(failed);
        return;
      }
      if (code !== 0 && !sawItem) {
        // stderr 里通常就是真实原因（信任目录检查、登录过期、参数错误……），直接原文带给用户，
        // 不要武断猜是"没登录"——之前这里写死猜登录问题，掩盖了真实报错，排查全靠事后翻日志。
        const detail = stderrBuf.trim() || "（没有 stderr 输出）";
        ctx.agentMessage(`Codex 调用失败（exit code ${code}），且未收到任何事件。\n\n真实报错：\n${detail}`);
        ctx.setStatus("failed");
      } else if (code !== 0) {
        ctx.log(`codex 进程退出码 ${code}`);
      }
      resolve([]);
    });
  });

  for (let failed = await run(requiredMcp); failed.length; failed = await run(requiredMcp)) {
    requiredMcp = requiredMcp.filter((name) => !failed.includes(name));
  }
}

/** 另外添加的 Codex 账号；不传就是默认账号（~/.codex，内置的 "codex"）。 */
export interface CodexAccountOptions {
  id: string;
  name: string;
  home: string;
}

export class CodexAdapter implements AgentAdapter {
  readonly id?: string;
  readonly kind = "codex" as const;
  readonly enforcesPlanMode = true as const;
  readonly name: string;
  readonly description = "通过 `codex app-server` 驱动任务（逐条审批、真实 OS 沙箱），用不了时退回 `codex exec --json`";
  readonly supportsMcp = true as const;
  readonly conversations = codexConversations(() => this.home);
  private readonly accountOptions: CodexAccountOptions | null;

  constructor(account?: CodexAccountOptions) {
    this.accountOptions = account ?? null;
    if (account) {
      this.id = account.id;
      this.name = `Codex（${account.name}）`;
    } else {
      this.name = "Codex";
    }
  }

  /** 这个账号的 CODEX_HOME。默认账号每次现取：测试会改 CODEX_HOME 环境变量。 */
  get home(): string {
    return this.accountOptions?.home ?? defaultCodexHome();
  }

  hasSession(sessionKey: string): boolean {
    return codexHasSession(this.home, sessionKey);
  }

  account(): AgentAccountInfo {
    return readCodexAccountInfo({
      id: this.accountOptions?.id ?? "codex",
      name: this.accountOptions?.name ?? "默认账号",
      home: this.home,
      isDefault: !this.accountOptions,
    });
  }

  isConfigured() {
    return cliAvailable(config.codex.bin, { preferCmdShim: true });
  }
  configHint() {
    const base = `使用 CODEX_BIN="${config.codex.bin}"，沙箱模式=${config.codex.sandboxMode}；需要本机已 npm i -g @openai/codex 并 codex login`;
    return this.accountOptions ? `${base}；账号目录 CODEX_HOME=${this.home}` : base;
  }
  async discoverWorkspaces() {
    return [];
  }

  defaultModel(): string | null {
    // 界面上显示的"默认模型"要和实际会用的一致：配置里的默认已下架时显示改用的那个。
    return resolveCodexModel(null, this.home).model ?? readCodexDefaultModel(this.home);
  }

  async listModels(): Promise<ModelOption[]> {
    return readCodexModelsCache(this.home);
  }

  async getUsageSummary(options?: { refresh?: boolean }): Promise<string | null> {
    const result = await codexQuotaCache.get(this.home, () => findLatestRateLimitSnapshot(this.home), options?.refresh);
    const snapshot = result.snapshot;
    if (!snapshot) {
      return `Codex 额度\n额度状态：${result.refreshing ? "后台更新中" : "暂时无法获取额度，请检查账号登录或稍后刷新"}`;
    }
    return formatCodexRateLimitSnapshot(snapshot) + `\n额度状态：${result.refreshing ? "后台更新中" : result.stale ? "旧快照，尚未同步最新额度" : "已同步"}`;
  }

  /**
   * 另外添加的账号没登录时，codex 会连试 10 次、最后只报 401，原因埋在日志里。先拦下来直接告诉用户。
   * 默认账号不拦：它可能用环境变量里的 Key 登录，auth.json 里看不出来。
   */
  private notLoggedInMessage(): string | null {
    if (!this.accountOptions || this.account().loggedIn) return null;
    return `「${this.name}」还没登录。请在左侧打开这个底座，在「Codex 账号」里点「登录 ChatGPT 账号」或「用 API Key 登录」，登录后再重试。`;
  }

  async run(ctx: TaskRuntimeContext, input: TurnInput): Promise<void> {
    const notLoggedIn = this.notLoggedInMessage();
    if (notLoggedIn) {
      ctx.agentMessage(notLoggedIn);
      ctx.setStatus("failed");
      return;
    }
    await dispatch(ctx, input, null, this.home);
  }

  async continueTask(ctx: TaskRuntimeContext, input: TurnInput): Promise<void> {
    const notLoggedIn = this.notLoggedInMessage();
    if (notLoggedIn) {
      ctx.agentMessage(notLoggedIn);
      ctx.setStatus("failed");
      return;
    }
    await dispatch(ctx, input, ctx.sessionKey, this.home);
  }

  /** 插话：只有走 app-server 的这一轮能插（codex exec 一跑起来就收不了新消息）。 */
  async steer(ctx: TaskRuntimeContext, input: TurnInput): Promise<boolean> {
    const running = runningCodexProcesses.get(runtimeKeyOf(ctx));
    if (!running?.steer) return false;
    return running.steer(input.text, input.images);
  }

  async stop(ctx: TaskRuntimeContext): Promise<void> {
    const running = runningCodexProcesses.get(runtimeKeyOf(ctx));
    if (running) {
      ctx.log("正在终止 Codex 进程树...");
      running.kill("用户停止");
    }
    ctx.setStatus("stopped");
  }

  /**
   * 一次性问答用：只读沙箱、不绑定真实 Task，直接拿 agent_message 文本。
   * 不经过审批闸门——--sandbox read-only 限制了它不能改文件/跑危险命令，勾上的 MCP 工具直接放行。
   * 查不到/失败返回 null。
   */
  async ask(prompt: string, options?: AskOptions): Promise<string | null> {
    const notLoggedIn = this.notLoggedInMessage();
    if (notLoggedIn) throw new Error(notLoggedIn);
    const mcpNames = options?.mcpServers?.length
      ? await ensureCodexMcpServersRegistered(options.mcpServers, (message) => console.warn(`[codex ask mcp] ${message}`), this.home)
      : [];
    options?.signal?.throwIfAborted();
    const askModel = resolveCodexModel(options?.model, this.home).model;
    const mcpLabels = new Map((options?.mcpServers ?? []).map((server) => [safeMcpName(server.name), server.name]));
    // required：让 Codex 等勾上的 MCP 启动完再开始（见 codexFailedRequiredMcp），起不来的去掉后重跑一次。
    const run = (required: string[]): Promise<string | null> => new Promise((resolve, reject) => {
      const args = ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--json"];
      // 聊天里没有地方点审批，Codex 会直接拒绝非只读的 MCP 工具：只给这次勾上的 MCP 免审批，命令和改文件仍被只读沙箱挡着。
      for (const name of mcpNames) args.push("-c", `mcp_servers.${name}.default_tools_approval_mode=approve`);
      for (const name of required) args.push("-c", `mcp_servers.${name}.required=true`);
      if (askModel) args.push("-m", askModel);
      args.push("-");
      let child;
      try {
        child = spawnCli(config.codex.bin, args, { cwd: askWorkDir(), preferCmdShim: true, env: codexEnvForHome(this.home) });
      } catch (err) {
        reject(new Error(`启动 Codex 失败：${(err as Error).message}`));
        return;
      }
      child.stdin!.end(prompt);
      killOnAbort(options?.signal, child);
      let buffer = "";
      let reply = "";
      let stderr = "";
      let failure: string | null = null;
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        fn();
      };
      child.stdout!.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line.startsWith("{")) continue;
          try {
            const evt = JSON.parse(line);
            if (evt.type === "item.completed" && evt.item?.type === "agent_message" && evt.item.text) {
              reply += evt.item.text;
            } else if (evt.type === "turn.failed") {
              failure = evt.error?.message ?? JSON.stringify(evt.error ?? evt);
            } else if (evt.type === "error" && evt.message) {
              failure = String(evt.message);
            }
          } catch {
            // 忽略解析失败的行
          }
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      const timeout = setTimeout(() => {
        killProcessTree(child);
        finish(() => (reply.trim() ? resolve(reply) : reject(new Error(`Codex ${ASK_TIMEOUT_SEC} 秒内没有回复，已超时`))));
      }, ASK_TIMEOUT_MS);
      child.on("error", (err) => finish(() => reject(new Error(`启动 Codex 失败：${err.message}`))));
      onProcessDone(child, (code) => {
        finish(() => {
          const failed = !reply.trim() && code !== 0 && !options?.signal?.aborted ? codexFailedRequiredMcp(stderr, required) : [];
          if (reply.trim()) resolve(reply);
          else if (failed.length) {
            console.warn(`[codex ask mcp] ${codexMcpFailureNote(stderr, failed, (name) => mcpLabels.get(name) ?? name)}`);
            resolve(run(required.filter((name) => !failed.includes(name))));
          } else if (failure) reject(new Error(`Codex 调用失败：${failure}`));
          else if (code !== 0) reject(cliAskError("Codex", code, stderr));
          else resolve(null);
        });
      });
    });
    return run(mcpNames);
  }
}
