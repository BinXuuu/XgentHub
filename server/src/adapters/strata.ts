import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config.ts";
import type { AskOptions, AgentAdapter, McpServerSpec, TaskRuntimeContext, TurnInput } from "./types.ts";
import { runtimeKeyOf } from "./types.ts";
import type { ModelOption } from "../types.ts";
import { askSignal, httpAskError, networkAskError, streamAskError } from "./askErrors.ts";
import { ApiConversationStore, apiSystemPrompt, openAiCodec } from "./apiConversation.ts";
import {
  countOpenAiImages,
  dropOpenAiImages,
  IMAGES_DROPPED_NOTICE,
  openAiUserContent,
  readChatImages,
  askWithImages,
  withImageFallback,
  type OpenAiChatMessage,
} from "./chatImages.ts";
import { askOpenAiWithTools, openToolSet, runOpenAiTurn, streamOpenAiChat, toolsPrompt, usedToolsNote, type OpenAiLoopMessage, type OpenAiStreamOptions, type OpenAiToolDef } from "./toolLoop.ts";

// Strata（本机跑开源大模型的桌面程序 / strata 命令）：它提供 OpenAI 兼容接口。
// 不用手填，按顺序找：
//   1. 桌面版对外的 API 地址（默认 127.0.0.1:8791，就是 Strata「API 服务」页上写的那个），
//      Key 读它自己 state.json 里的 serving.apiKey（页面上「API 密钥」设的那个）；
//   2. 它内部的模型服务（进程文件 procs/*.json 里 role=server 的那个，比如 18500），Key 读那个服务的配置文件；
//   3. 再试常见端口（18500、strata launch 默认的 8080）。
// 每个地址都真的拿 Key 请求一次模型列表，通过了才用。配置里填了地址就只连填的地址；
// 填的 Key 只在「也填了地址」或「自动读不到能用的 Key」时才用，免得填错一个 Key 把自动读到的盖掉。
// 模型本身只会对话；任务 / 聊天里勾了 MCP 时，Xgent 把工具交给它、替它调用（见 toolLoop.ts）。

export interface StrataInstance {
  baseUrl: string;
  apiKey: string;
  /** 这个服务现在加载的模型（可能为空） */
  model: string;
  /** 怎么找到的：config = 配置里填的地址；desktop = 桌面版对外地址；local = 内部模型服务；probe = 试端口 */
  source: "config" | "desktop" | "local" | "probe";
  /** 地址能连上，但没有一个 Key 被接受 */
  keyRejected?: boolean;
}

interface StrataServerFile {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 桌面版的数据目录（从服务配置文件的位置推出来），里面有 state.json */
  desktopDataDir: string | null;
}

export interface StrataFiles {
  servers: StrataServerFile[];
  /** 桌面版对外 API 的 Key（state.json 的 serving.apiKey）；暂停对外服务时为空 */
  desktopKey: string;
  /** 桌面版上次加载的模型 */
  desktopModel: string;
}

const DESKTOP_PORTS = [8791, 8801];
const PROBE_PORTS = [18500, 8080];

/** Strata 存进程信息的目录（Windows 已实测；macOS / Linux 按惯例猜的几个位置） */
function strataDataRoots(): string[] {
  // 测试用：指定了 XGENT_STRATA_DATA_DIR 就只看那里。
  // 注意别用 STRATA_DATA_DIR 当开关：Strata 安装时会把它设成用户环境变量（指向它的程序目录）。
  if (testDataDir()) return [testDataDir()!];
  const home = os.homedir();
  const roots = [
    process.env.STRATA_DATA_DIR?.trim(),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Strata"),
    // 有的启动方式拿不到 LOCALAPPDATA，按 Windows 默认位置再看一次
    path.join(home, "AppData", "Local", "Strata"),
    path.join(home, "Library", "Application Support", "Strata"),
    process.env.XDG_DATA_HOME && path.join(process.env.XDG_DATA_HOME, "Strata"),
    path.join(home, ".local", "share", "Strata"),
    path.join(home, ".local", "share", "strata"),
  ];
  return [...new Set(roots.filter((item): item is string => Boolean(item)))];
}

function testDataDir(): string | null {
  return process.env.XGENT_STRATA_DATA_DIR?.trim() || null;
}

/** 桌面版的数据目录（有 state.json 的那个）：Strata 安装时设的 STRATA_HOME 下的 data。 */
function desktopDataDirsFromEnv(): string[] {
  if (testDataDir()) return [];
  const home = process.env.STRATA_HOME?.trim();
  return home ? [path.join(home, "data")] : [];
}

/** 本机装没装过 Strata（看它的数据目录在不在）。 */
export function strataInstalled(): boolean {
  return strataDataRoots().some((root) => fs.existsSync(path.join(root, "procs"))) || desktopDataDirsFromEnv().some((dir) => fs.existsSync(path.join(dir, "state.json")));
}

function argValue(cmd: string[], flag: string): string | null {
  const index = cmd.indexOf(flag);
  return index >= 0 && index + 1 < cmd.length ? cmd[index + 1]! : null;
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * 读 Strata 自己的文件：进程文件里 role=server 的服务（地址、Key、模型），
 * 以及桌面版 state.json 里对外 API 的 Key。不看进程活没活（有的启动方式查不了别的进程），
 * 能不能用由 resolveStrata 真的请求一次来判断。
 */
export function readStrataFiles(): StrataFiles {
  const servers: StrataServerFile[] = [];
  for (const root of strataDataRoots()) {
    const dir = path.join(root, "procs");
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
    } catch {
      continue;
    }
    for (const file of files) {
      const proc = readJson(path.join(dir, file)) as { role?: string; cmd?: string[] } | null;
      if (!proc || proc.role !== "server" || !Array.isArray(proc.cmd)) continue;
      const port = Number(argValue(proc.cmd, "--port"));
      if (!Number.isInteger(port) || port <= 0) continue;
      const rawHost = argValue(proc.cmd, "--host") || "127.0.0.1";
      const host = rawHost === "0.0.0.0" || rawHost === "::" ? "127.0.0.1" : rawHost;
      const configFile = argValue(proc.cmd, "--config");
      const settings = configFile ? readJson(configFile) : null;
      servers.push({
        baseUrl: `http://${host}:${port}`,
        apiKey: typeof settings?.api_key === "string" ? settings.api_key : "",
        model: typeof settings?.model_name === "string" ? settings.model_name : "",
        // …\Desktop\data\native-instances\<id>.json → …\Desktop\data
        desktopDataDir: configFile ? path.dirname(path.dirname(configFile)) : null,
      });
    }
  }
  let desktopKey = "";
  let desktopModel = "";
  const desktopDirs = [...servers.map((server) => server.desktopDataDir).filter((item): item is string => Boolean(item)), ...desktopDataDirsFromEnv()];
  for (const dir of new Set(desktopDirs.map((dir) => path.resolve(dir)))) {
    const state = readJson(path.join(dir, "state.json"));
    if (!desktopKey && typeof state?.serving?.apiKey === "string" && !state.serving.pauseServing) desktopKey = state.serving.apiKey;
    const host = readJson(path.join(dir, "native-host.json"));
    if (!desktopModel && typeof host?.lastLoaded?.model === "string") desktopModel = host.lastLoaded.model;
  }
  return { servers, desktopKey, desktopModel };
}

type ModelsProbe = { status: number; loaded: string } | null;

/** 拿某个 Key 请求一次模型列表：连不上返回 null；连上了返回状态码和加载着的模型。 */
async function probeModels(baseUrl: string, apiKey: string): Promise<ModelsProbe> {
  try {
    const res = await fetch(`${baseUrl}/v1/models`, {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(2_500),
    });
    if (!res.ok) return { status: res.status, loaded: "" };
    const data = (await res.json().catch(() => ({}))) as { data?: { id: string; status?: { value?: string } }[] };
    const list = data.data ?? [];
    return { status: res.status, loaded: (list.find((item) => item.status?.value === "loaded") ?? list[0])?.id ?? "" };
  } catch {
    return null;
  }
}

async function isStrataEndpoint(url: string, check: (json: any) => boolean): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1_500) });
    if (!res.ok) return false;
    return check(await res.json());
  } catch {
    return false;
  }
}

let resolveCache: { at: number; value: StrataInstance | null } | null = null;
let lastResolved: StrataInstance | null = null;

/** 测试用：清掉几秒的缓存。 */
export function resetStrataCache() {
  resolveCache = null;
  lastResolved = null;
}

/** 最近一次找到的 Strata（给不能等网络的地方用，比如配置提示、默认模型）。 */
export function lastFoundStrata(): StrataInstance | null {
  return lastResolved;
}

/** 找到要连的 Strata（见文件开头的顺序）。都没有返回 null；连上了但 Key 都不对时返回 keyRejected。 */
export async function resolveStrata(): Promise<StrataInstance | null> {
  if (resolveCache && Date.now() - resolveCache.at < 3_000) return resolveCache.value;
  const value = await resolveUncached();
  resolveCache = { at: Date.now(), value };
  if (value) lastResolved = value;
  return value;
}

async function resolveUncached(): Promise<StrataInstance | null> {
  const files = readStrataFiles();
  const configuredUrl = config.strata.baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
  const configuredKey = config.strata.apiKey.trim();
  const autoKeys = [files.desktopKey, ...files.servers.map((server) => server.apiKey)].filter(Boolean);
  const fallbackModel = files.servers[0]?.model || files.desktopModel;
  let rejected: StrataInstance | null = null;

  /** 按顺序试 Key，第一个被接受的就用；地址连不上返回 null。 */
  const attempt = async (baseUrl: string, keys: string[], source: StrataInstance["source"]): Promise<StrataInstance | null> => {
    const tried = [...new Set(keys)];
    if (!tried.length) tried.push("");
    for (const apiKey of tried) {
      const result = await probeModels(baseUrl, apiKey);
      if (!result) return null;
      if (result.status === 200) return { baseUrl, apiKey, model: result.loaded || fallbackModel, source };
      if (result.status !== 401 && result.status !== 403) break;
    }
    rejected ??= { baseUrl, apiKey: tried[0]!, model: fallbackModel, source, keyRejected: true };
    return null;
  };

  if (configuredUrl) {
    return (await attempt(configuredUrl, [configuredKey, ...autoKeys], "config")) ?? rejected ?? { baseUrl: configuredUrl, apiKey: configuredKey, model: fallbackModel, source: "config" };
  }
  // 桌面版用 STRATA_PORT 换过端口时只看那个端口
  const desktopPorts = Number(process.env.STRATA_PORT) > 0 ? [Number(process.env.STRATA_PORT)] : DESKTOP_PORTS;
  for (const port of desktopPorts) {
    const baseUrl = `http://127.0.0.1:${port}`;
    if (!(await isStrataEndpoint(`${baseUrl}/api/health`, (json) => json?.ok === true && "backend" in json))) continue;
    const found = await attempt(baseUrl, [files.desktopKey, configuredKey].filter(Boolean), "desktop");
    if (found) return found;
  }
  for (const server of files.servers) {
    const found = await attempt(server.baseUrl, [server.apiKey, configuredKey].filter(Boolean), "local");
    if (found) return found;
  }
  for (const port of PROBE_PORTS) {
    const baseUrl = `http://127.0.0.1:${port}`;
    if (!(await isStrataEndpoint(`${baseUrl}/health`, (json) => json?.service === "strata"))) continue;
    const found = await attempt(baseUrl, [...autoKeys, configuredKey], "probe");
    if (found) return found;
  }
  return rejected;
}

function authHeaders(instance: StrataInstance): Record<string, string> {
  return instance.apiKey ? { authorization: `Bearer ${instance.apiKey}` } : {};
}

const NOT_RUNNING = "没找到正在运行的 Strata：打开 Strata 桌面版并加载一个模型（或在终端运行 strata launch），再回来刷新。";

function explainHttp(status: number, body: string): string {
  if (status === 401 || status === 403) return "Strata 拒绝了请求：API Key 不对。一般会自动读取，配置里的 API Key 留空就行；连别的电脑上的 Strata 时，填它「API 服务」页上的密钥。";
  return `Strata 返回 ${status}：${body.slice(0, 500)}`;
}

export interface StrataModelsResult {
  instance: StrataInstance | null;
  models: ModelOption[];
  error?: string;
}

/** 读 Strata 的模型列表（诊断页也用）。 */
export async function fetchStrataModels(): Promise<StrataModelsResult> {
  const instance = await resolveStrata();
  if (!instance) return { instance: null, models: [], error: NOT_RUNNING };
  try {
    const res = await fetch(`${instance.baseUrl}/v1/models`, { headers: authHeaders(instance), signal: AbortSignal.timeout(5_000) });
    if (!res.ok) {
      const fallback = instance.model ? [{ id: instance.model, label: `${instance.model}（正在加载的模型）` }] : [];
      return { instance, models: fallback, error: explainHttp(res.status, await res.text().catch(() => "")) };
    }
    const data = (await res.json()) as { data?: { id: string; status?: { value?: string } }[] };
    const models = (data.data ?? []).map((item) => ({ id: item.id, label: item.status?.value === "loaded" ? `${item.id}（已加载）` : item.id }));
    return { instance, models };
  } catch (error) {
    return { instance, models: [], error: `连不上 Strata（${instance.baseUrl}）：${(error as Error).message}` };
  }
}

type ChatMessage = OpenAiChatMessage;
const conversations = new ApiConversationStore<ChatMessage>(openAiCodec, undefined, { name: "strata" });
const runningRequests = new Map<string, AbortController>();

/** 流式请求一次 Strata（带不带工具都走这里）。 */
function streamStrata(host: OpenAiStreamOptions["host"], instance: StrataInstance, model: string, messages: OpenAiLoopMessage[], tools: OpenAiToolDef[] | undefined, signal: AbortSignal) {
  return streamOpenAiChat({
    host,
    url: `${instance.baseUrl}/v1/chat/completions`,
    headers: authHeaders(instance),
    model,
    messages,
    tools,
    signal,
    httpError: (status, body) => new Error(explainHttp(status, body)),
  });
}

/**
 * 给模型的说明。没有工具时说清楚它只能对话，免得答应去读文件、跑命令；
 * 有工具时（任务勾了 MCP）后面会再接一段工具说明，这里就不说「读不到文件」。
 */
export function strataSystemPrompt(workspacePath: string, hasTools = false): string {
  return (
    `你是通过 Xgent Hub 调用的本机 Strata 模型，简洁、准确地回答。\n` +
    `当前工作区：${workspacePath}` +
    (hasTools
      ? ""
      : `\n你在这里只能对话：读不到工作区里的文件，也不能执行命令。需要文件内容时，请用户把内容或命令输出贴给你，不要假装看过文件。`)
  );
}

async function dispatch(ctx: TaskRuntimeContext, input: TurnInput, fresh: boolean): Promise<void> {
  const instance = await resolveStrata();
  if (!instance) {
    ctx.agentMessage(NOT_RUNNING);
    ctx.setStatus("failed");
    return;
  }
  const model = ctx.model || config.strata.defaultModel || instance.model;
  if (!model) {
    ctx.agentMessage("Strata 还没加载模型：在 Strata 里选一个模型加载好，或者在新建任务时从下拉框选模型。");
    ctx.setStatus("failed");
    return;
  }
  const images = readChatImages(input.images, ctx.log, "Strata");
  const key = runtimeKeyOf(ctx);
  const controller = new AbortController();
  runningRequests.set(key, controller);
  ctx.setStatus("running");
  const toolSet = await openToolSet(ctx, ctx.mcpServers);
  try {
    // 系统消息每一轮都按当前工作区重写：任务中途换了工作区，模型也能知道
    const tools = toolsPrompt(toolSet, ctx.workspacePath);
    const { messages: history, commit, notice } = await conversations.prepare(
      ctx,
      [apiSystemPrompt(strataSystemPrompt(ctx.workspacePath, Boolean(tools)), ctx), tools].filter(Boolean).join("\n\n"),
      { role: "user", content: openAiUserContent(input.text, images) },
      { fresh, summarize: (prompt) => new StrataAdapter().ask(prompt, { model }) }
    );
    if (controller.signal.aborted) return;
    const { result, dropped } = await withImageFallback(
      { countImages: () => countOpenAiImages(history), dropImages: () => dropOpenAiImages(history), signal: controller.signal, log: ctx.log, label: "Strata" },
      () =>
        runOpenAiTurn({
          host: ctx,
          toolSet,
          messages: history,
          signal: controller.signal,
          stream: (messages, defs) => streamStrata(ctx, instance, model, messages, defs, controller.signal),
        })
    );
    const { content, reasoning } = result.turn;
    const reply = content.trim()
      ? content
      : reasoning.trim()
        ? `（模型只给出了思考过程，没有给出正式回答）\n\n${reasoning}`
        : "(空响应)";
    commit(content || reasoning);
    ctx.agentMessage(`${notice}${dropped ? IMAGES_DROPPED_NOTICE : ""}${reply}${usedToolsNote(result.used)}`);
    ctx.setStatus("review");
  } catch (error) {
    if (controller.signal.aborted) return;
    const message = (error as Error).message;
    ctx.log(`调用 Strata 失败：${message}`);
    ctx.agentMessage(/fetch failed|ECONNREFUSED|connect/i.test(message) ? `连不上 Strata（${instance.baseUrl}）。${NOT_RUNNING}` : `调用 Strata 失败：${message}`);
    ctx.setStatus("failed");
  } finally {
    toolSet.close();
    if (runningRequests.get(key) === controller) runningRequests.delete(key);
  }
}

export class StrataAdapter implements AgentAdapter {
  readonly kind = "strata" as const;
  readonly name = "Strata";
  readonly description = "直连本机 Strata，用它正在加载的本地模型对话（自动找地址和 Key）";
  /** 模型自己不会连 MCP，Xgent 替它连、替它调用（见 toolLoop.ts）。 */
  readonly supportsMcp = true;

  isConfigured() {
    return Boolean(config.strata.baseUrl.trim()) || strataInstalled() || Boolean(lastResolved);
  }
  configHint() {
    const found = lastResolved;
    if (config.strata.baseUrl.trim()) return `STRATA_BASE_URL=${config.strata.baseUrl}`;
    if (found && !found.keyRejected) return `已自动找到本机 Strata：${found.baseUrl}/v1${found.model ? `，正在加载 ${found.model}` : ""}`;
    return "打开 Strata 桌面版并加载一个模型（或 strata launch），Xgent Hub 会自动找到它";
  }
  async discoverWorkspaces() {
    return [];
  }
  defaultModel(): string | null {
    if (config.strata.defaultModel) return config.strata.defaultModel;
    if (lastResolved?.model) return lastResolved.model;
    const files = readStrataFiles();
    return files.servers[0]?.model || files.desktopModel || null;
  }
  async listModels(): Promise<ModelOption[]> {
    return (await fetchStrataModels()).models;
  }
  async run(ctx: TaskRuntimeContext, input: TurnInput): Promise<void> {
    ctx.setSessionKey(`strata-${runtimeKeyOf(ctx)}`);
    await dispatch(ctx, input, true);
  }
  async continueTask(ctx: TaskRuntimeContext, input: TurnInput): Promise<void> {
    await dispatch(ctx, input, false);
  }
  /** 一次性问答（拆分任务、总结、聊天）：只要正式回答；聊天页要边写边显示时走流式。 */
  async ask(prompt: string, options?: AskOptions): Promise<string | null> {
    const instance = await resolveStrata();
    if (!instance) throw new Error(NOT_RUNNING);
    options?.signal?.throwIfAborted();
    const model = options?.model || config.strata.defaultModel || instance.model;
    if (!model) throw new Error("Strata 还没加载模型");
    return askWithImages(options?.images, "Strata", async (images) => {
      const content = openAiUserContent(prompt, images);
      if (options?.mcpServers?.length || options?.onDelta) {
        try {
          return await askOpenAiWithTools(
            options.mcpServers ?? [],
            content,
            (messages, tools, host) => streamStrata(host, instance, model, messages, tools, askSignal(options.signal)),
            options.onDelta,
            options.signal
          );
        } catch (error) {
          throw streamAskError("Strata", error);
        }
      }
      let res: Response;
      try {
        res = await fetch(`${instance.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", ...authHeaders(instance) },
          body: JSON.stringify({ model, messages: [{ role: "user", content }], stream: false }),
          signal: askSignal(options?.signal),
        });
      } catch (error) {
        throw networkAskError("Strata", error);
      }
      if (!res.ok) throw await httpAskError("Strata", res);
      const json = (await res.json()) as any;
      const text = json?.choices?.[0]?.message?.content;
      return typeof text === "string" && text.trim() ? text : null;
    }, options?.signal);
  }
  async stop(ctx: TaskRuntimeContext): Promise<void> {
    const controller = runningRequests.get(runtimeKeyOf(ctx));
    if (controller) {
      ctx.log("正在终止 Strata 请求...");
      controller.abort();
    }
    ctx.setStatus("stopped");
  }
}
