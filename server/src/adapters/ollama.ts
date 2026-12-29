import { config } from "../config.ts";
import type { AskOptions, AgentAdapter, McpServerSpec, TaskRuntimeContext, TurnInput } from "./types.ts";
import { runtimeKeyOf } from "./types.ts";
import type { ModelOption } from "../types.ts";
import { askSignal, httpAskError, networkAskError, streamAskError } from "./askErrors.ts";
import { dropOllamaImages, IMAGES_DROPPED_NOTICE, readChatImages, withImageFallback } from "./chatImages.ts";
import type { OllamaChatMessage } from "./chatImages.ts";
import { askWithImages, type ChatImage } from "./chatImages.ts";
import { ApiConversationStore, apiSystemPrompt, ollamaCodec } from "./apiConversation.ts";
import { CHAT_TOOL_STEPS, openToolSet, runToolLoop, toolsPrompt, usedToolsNote, type ModelTurn, type OpenAiToolDef, type ToolCall, type ToolHost } from "./toolLoop.ts";

// Ollama adapter：直连本机 Ollama（`ollama serve`，默认 127.0.0.1:11434）的原生 API
// （不是 OpenAI 兼容层）。/api/tags 拿真实已安装的模型列表用于下拉框，/api/chat 走
// stream:true 的 NDJSON 流式响应。模型本身只会对话；勾了 MCP 时 Xgent 把工具交给它、替它调用（见 toolLoop.ts）。

type ChatMessage = OllamaChatMessage;

const conversations = new ApiConversationStore<ChatMessage>(ollamaCodec, undefined, { name: "ollama" });
const runningOllamaRequests = new Map<string, AbortController>();

function keepAliveValue(): string | number | undefined {
  const value = config.ollama.keepAlive.trim();
  if (!value) return undefined;
  if (/^-?\d+$/.test(value)) return Number(value);
  return value;
}

async function fetchModels(): Promise<ModelOption[]> {
  try {
    const res = await fetch(`${config.ollama.baseUrl.replace(/\/$/, "")}/api/tags`);
    if (!res.ok) return [];
    const data = (await res.json()) as { models?: { name: string }[] };
    return (data.models ?? []).map((m) => ({ id: m.name, label: m.name }));
  } catch {
    return []; // ollama 没跑起来就正常返回空列表，不抛错——前端会话框自然显示"暂无模型"
  }
}

type OllamaLoopMessage =
  | ChatMessage
  | { role: "assistant"; content: string; tool_calls: Array<{ function: { name: string; arguments: Record<string, unknown> } }> }
  | { role: "tool"; content: string; tool_name: string };

function parseArgs(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

const ollamaLoopMessages = {
  assistantMessage(turn: ModelTurn): OllamaLoopMessage {
    return { role: "assistant", content: turn.content, tool_calls: turn.toolCalls.map((call) => ({ function: { name: call.name, arguments: parseArgs(call.arguments) } })) };
  },
  toolMessage(call: ToolCall, text: string): OllamaLoopMessage {
    return { role: "tool", content: text, tool_name: call.name };
  },
  userNote(text: string): OllamaLoopMessage {
    return { role: "user", content: text };
  },
};

/** 流式请求一次 /api/chat（NDJSON）；带工具时把 tools 一起发，工具调用从 message.tool_calls 里取。 */
async function streamChat(
  host: Pick<ToolHost, "terminal"> & { replyDelta?: TaskRuntimeContext["replyDelta"] },
  model: string,
  messages: OllamaLoopMessage[],
  tools: OpenAiToolDef[] | undefined,
  signal: AbortSignal
): Promise<ModelTurn> {
  const url = `${config.ollama.baseUrl.replace(/\/$/, "")}/api/chat`;
  const keepAlive = keepAliveValue();
  host.terminal(`$ POST ${url} (model=${model}, stream=true${keepAlive !== undefined ? `, keep_alive=${keepAlive}` : ""}${tools?.length ? `, tools=${tools.length}` : ""})\n`);

  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages, stream: true, ...(tools?.length ? { tools } : {}), ...(keepAlive !== undefined ? { keep_alive: keepAlive } : {}) }),
    signal,
  });

  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => "");
    throw new Error(`Ollama 服务返回 ${res.status}: ${body.slice(0, 500)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let reasoning = "";
  let phase: "none" | "thinking" | "answer" = "none";
  const toolCalls: ToolCall[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let json: any;
      try {
        json = JSON.parse(line);
      } catch {
        continue; // 分片不完整的一行，忽略
      }
      if (json?.error) throw new Error(json.error);
      const thinking: string | undefined = json?.message?.thinking;
      if (thinking) {
        if (phase !== "thinking") host.terminal("\n【思考】\n");
        phase = "thinking";
        reasoning += thinking;
        host.terminal(thinking);
      }
      const delta: string | undefined = json?.message?.content;
      if (delta) {
        if (phase === "thinking") host.terminal("\n\n【回答】\n");
        phase = "answer";
        host.replyDelta?.(delta, { restart: !content });
        content += delta;
        host.terminal(delta);
      }
      for (const call of json?.message?.tool_calls ?? []) {
        const name = call?.function?.name;
        if (typeof name !== "string" || !name) continue;
        const args = call.function.arguments;
        toolCalls.push({ id: `call_${toolCalls.length}`, name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) });
      }
    }
  }
  return { content, reasoning, toolCalls };
}

/** 一次性问答用：不走流式、不写 ctx.terminal，直接拿完整回复文本。查不到/失败返回 null。 */
/** 用户消息：图片放在 images 里（纯 base64）。 */
function userMessage(prompt: string, images: ChatImage[]): ChatMessage {
  return { role: "user", content: prompt, ...(images.length ? { images: images.map((image) => image.base64) } : {}) };
}

async function askOnce(prompt: string, images: ChatImage[], requestedModel?: string | null, stop?: AbortSignal): Promise<string | null> {
  const model = requestedModel || config.ollama.defaultModel;
  if (!model) throw new Error("Ollama 没有指定模型：请选一个已安装的模型，或设置 OLLAMA_MODEL");
  let res: Response;
  try {
    res = await fetch(`${config.ollama.baseUrl.replace(/\/$/, "")}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [userMessage(prompt, images)], stream: false }),
      signal: askSignal(stop),
    });
  } catch (err) {
    throw networkAskError("Ollama", err);
  }
  if (!res.ok) throw await httpAskError("Ollama", res);
  const json = (await res.json()) as any;
  const text = json?.message?.content;
  return typeof text === "string" && text.trim() ? text : null;
}

/** 聊天里带 MCP 的一次性问答：工具直接调用，回答末尾附一行用了哪些工具。 */
async function askWithTools(
  prompt: string,
  images: ChatImage[],
  mcpServers: McpServerSpec[],
  requestedModel?: string | null,
  onDelta?: AskOptions["onDelta"],
  stop?: AbortSignal
): Promise<string | null> {
  const model = requestedModel || config.ollama.defaultModel;
  if (!model) throw new Error("Ollama 没有指定模型：请选一个已安装的模型，或设置 OLLAMA_MODEL");
  const host: ToolHost & { replyDelta?: AskOptions["onDelta"] } = { log: (message) => console.warn(`[聊天工具] ${message}`), terminal: () => {}, replyDelta: onDelta };
  const toolSet = await openToolSet(host, mcpServers);
  const signal = askSignal(stop);
  try {
    const system = toolsPrompt(toolSet);
    const { turn, used } = await runToolLoop<OllamaLoopMessage>({
      host,
      messages: [...(system ? [{ role: "system" as const, content: system }] : []), userMessage(prompt, images)],
      toolSet,
      signal,
      maxSteps: CHAT_TOOL_STEPS,
      send: (messages, defs) => streamChat(host, model, messages, defs, signal),
      ...ollamaLoopMessages,
    });
    return turn.content.trim() ? `${turn.content}${usedToolsNote(used)}` : null;
  } catch (err) {
    throw streamAskError("Ollama", err);
  } finally {
    toolSet.close();
  }
}

async function dispatch(ctx: TaskRuntimeContext, input: TurnInput, fresh: boolean): Promise<void> {
  const model = ctx.model || config.ollama.defaultModel;
  if (!model) {
    ctx.agentMessage("没有指定模型：新建任务时请从下拉框选择一个已安装的 Ollama 模型，或设置 OLLAMA_MODEL 作为默认值。");
    ctx.setStatus("failed");
    return;
  }
  const images = readChatImages(input.images, ctx.log, "Ollama");

  const controller = new AbortController();
  runningOllamaRequests.set(runtimeKeyOf(ctx), controller);
  ctx.setStatus("running");
  const toolSet = await openToolSet(ctx, ctx.mcpServers);
  try {
    const tools = toolsPrompt(toolSet, ctx.workspacePath);
    const { messages: history, commit, notice } = await conversations.prepare(
      ctx,
      [apiSystemPrompt("你是通过 Xgent Hub 调用的本机 Ollama 模型，像结对编程助手一样简洁地回答问题。", ctx), tools].filter(Boolean).join("\n\n"),
      { role: "user", content: input.text, ...(images.length ? { images: images.map((image) => image.base64) } : {}) },
      { fresh, summarize: (prompt) => askOnce(prompt, [], model) }
    );
    if (controller.signal.aborted) return;
    const { result, dropped } = await withImageFallback(
      {
        countImages: () => history.reduce((sum, message) => sum + (message.images?.length ?? 0), 0),
        dropImages: () => dropOllamaImages(history),
        signal: controller.signal,
        log: ctx.log,
        label: "Ollama",
      },
      () =>
        runToolLoop<OllamaLoopMessage>({
          host: ctx,
          messages: [...history],
          toolSet,
          signal: controller.signal,
          send: (messages, defs) => streamChat(ctx, model, messages, defs, controller.signal),
          ...ollamaLoopMessages,
        })
    );
    const reply = result.turn.content;
    commit(reply);
    ctx.agentMessage(`${notice}${dropped ? IMAGES_DROPPED_NOTICE : ""}${reply || "(空响应)"}${usedToolsNote(result.used)}`);
    ctx.setStatus("review");
  } catch (err) {
    // stop() 已经把状态设成 stopped 了，这里不要再改回 failed 盖过去。
    if (controller.signal.aborted) return;
    ctx.log(`调用 Ollama 失败：${(err as Error).message}`);
    ctx.agentMessage(
      `无法连接 Ollama（${config.ollama.baseUrl}）：${streamAskError("Ollama", err).message}\n` +
        `请确认本机已经 \`ollama serve\`，且模型 "${model}" 已经 \`ollama pull\` 过。`
    );
    ctx.setStatus("failed");
  } finally {
    toolSet.close();
    if (runningOllamaRequests.get(runtimeKeyOf(ctx)) === controller) runningOllamaRequests.delete(runtimeKeyOf(ctx));
  }
}

export class OllamaAdapter implements AgentAdapter {
  readonly kind = "ollama" as const;
  readonly name = "Ollama";
  readonly description = "直连本机 Ollama，用你已安装的本地模型对话";
  /** 模型自己不会连 MCP，Xgent 替它连、替它调用（见 toolLoop.ts）。 */
  readonly supportsMcp = true;

  isConfigured() {
    return Boolean(config.ollama.baseUrl);
  }
  configHint() {
    return `OLLAMA_BASE_URL=${config.ollama.baseUrl}；OLLAMA_KEEP_ALIVE=${config.ollama.keepAlive || "默认"}；需要本机已 \`ollama serve\` 且至少 pull 过一个模型`;
  }
  async discoverWorkspaces() {
    return [];
  }
  defaultModel(): string | null {
    return config.ollama.defaultModel || null;
  }

  async listModels(): Promise<ModelOption[]> {
    return fetchModels();
  }

  async run(ctx: TaskRuntimeContext, input: TurnInput): Promise<void> {
    ctx.setSessionKey(`ollama-${runtimeKeyOf(ctx)}`);
    await dispatch(ctx, input, true);
  }

  async continueTask(ctx: TaskRuntimeContext, input: TurnInput): Promise<void> {
    await dispatch(ctx, input, false);
  }

  async ask(prompt: string, options?: AskOptions): Promise<string | null> {
    return askWithImages(options?.images, "Ollama", (images) =>
      options?.mcpServers?.length || options?.onDelta ? askWithTools(prompt, images, options.mcpServers ?? [], options.model, options.onDelta, options.signal) : askOnce(prompt, images, options?.model, options?.signal),
      options?.signal
    );
  }

  async stop(ctx: TaskRuntimeContext): Promise<void> {
    const controller = runningOllamaRequests.get(runtimeKeyOf(ctx));
    if (controller) {
      ctx.log("正在终止 Ollama 请求...");
      controller.abort();
    }
    ctx.setStatus("stopped");
  }
}
