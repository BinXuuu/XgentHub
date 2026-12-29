import fs from "node:fs";
import { SKILL_READER_NAME } from "../mcp/skillFiles.ts";
import type { McpServerSpec, TaskRuntimeContext } from "./types.ts";
import type { OpenAiChatMessage } from "./chatImages.ts";
import { connectMcp, mcpHttpDispatcher, type McpCallResult, type McpSession, type McpToolInfo } from "../services/mcpClient.ts";

// 只会对话的 Agent（自定义 API、Strata、Ollama）用的「工具循环」：
// 1. 这一轮开始时把任务勾选的 MCP 都连上，列出工具，交给模型；
// 2. 模型说要调用哪个工具，Xgent 去调用，把结果发回给模型；
// 3. 模型不再调用工具时，它说的话就是这一轮的回答。
// 任务里每轮最多调用 MAX_TOOL_STEPS 次（聊天是 CHAT_TOOL_STEPS 次）；到上限就不再给工具，让它根据已有结果回答。
// 权限：计划模式只给只读工具；受监督模式下会改动内容的工具先进审批队列；自动 / 完全访问直接调用。

/** 任务：做一个小项目要写很多文件，给够；要中途打断可以按暂停。 */
export const MAX_TOOL_STEPS = 100;
/** 聊天是随口问答，上限小一些。 */
export const CHAT_TOOL_STEPS = 20;
const CONNECT_TIMEOUT_MS = 30_000;
const TOOL_TIMEOUT_MS = 120_000;
const MAX_RESULT_CHARS = 20_000;
const TERMINAL_PREVIEW_CHARS = 600;

/** 工具循环用到的那部分任务上下文。聊天里没有审批和权限模式，就不传那几项（工具直接调用）。 */
export type ToolHost = Pick<TaskRuntimeContext, "log" | "terminal"> &
  Partial<Pick<TaskRuntimeContext, "requestApproval" | "setStatus" | "permissionMode" | "planMode" | "workspacePath">>;

export interface LoopTool {
  /** 发给模型的名字（只含字母数字 _ -，重名会加后缀）。 */
  name: string;
  /** MCP 里的原名。 */
  mcpName: string;
  serverLabel: string;
  description: string;
  parameters: Record<string, unknown>;
  readOnly: boolean;
  /** 会不会改动 / 删除已有内容（MCP 的 destructiveHint，没标就当会）。 */
  destructive: boolean;
  session: McpSession;
}

export interface OpenAiToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ToolCall {
  id: string;
  name: string;
  /** 模型给的原始 JSON 字符串。 */
  arguments: string;
}

export interface ModelTurn {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
}

export interface ToolSet {
  tools: LoopTool[];
  defs: OpenAiToolDef[];
  /** 连上的 MCP 名字（给系统提示用）。 */
  servers: string[];
  close(): void;
}

export const EMPTY_TOOLSET: ToolSet = { tools: [], defs: [], servers: [], close() {} };

export function serverLabel(spec: McpServerSpec): string {
  return spec.name.replace(/^agenthub-/, "");
}

function safeName(name: string, used: Set<string>): string {
  const base = (name.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^_+|_+$/g, "") || "tool").slice(0, 60);
  let candidate = base;
  for (let n = 2; used.has(candidate); n++) candidate = `${base.slice(0, 57)}_${n}`;
  used.add(candidate);
  return candidate;
}

function toLoopTool(info: McpToolInfo, session: McpSession, label: string, used: Set<string>): LoopTool {
  const readOnly = info.annotations?.readOnlyHint === true;
  const schema = info.inputSchema && typeof info.inputSchema === "object" ? info.inputSchema : {};
  return {
    name: safeName(info.name, used),
    mcpName: info.name,
    serverLabel: label,
    description: `${(info.description ?? info.annotations?.title ?? "").trim().slice(0, 1000)}（来自 MCP：${label}）`,
    parameters: { type: "object", properties: {}, ...schema },
    readOnly,
    destructive: readOnly ? false : info.annotations?.destructiveHint !== false,
    session,
  };
}

/** 连上这一轮的所有 MCP 并列出工具。连不上的跳过并写日志，不影响其它的。 */
export async function openToolSet(host: ToolHost, specs: McpServerSpec[] | undefined): Promise<ToolSet> {
  if (!specs?.length) return EMPTY_TOOLSET;
  // 工作区文件夹不在了（被删 / 移动）也能启动 MCP，只是不在那个目录里
  const cwd = host.workspacePath && fs.existsSync(host.workspacePath) ? host.workspacePath : process.cwd();
  const results = await Promise.all(
    specs.map(async (spec) => {
      const label = serverLabel(spec);
      try {
        const session = await connectMcp(spec, { cwd, timeoutMs: CONNECT_TIMEOUT_MS, dispatcher: spec.url ? mcpHttpDispatcher(spec.url) : undefined });
        try {
          return { label, session, infos: await session.listTools() };
        } catch (err) {
          session.close();
          throw err;
        }
      } catch (err) {
        host.log(`MCP「${label}」没连上，这一轮先不用它：${(err as Error).message}`);
        return null;
      }
    })
  );
  const used = new Set<string>();
  const tools: LoopTool[] = [];
  const sessions: McpSession[] = [];
  const servers: string[] = [];
  let hidden = 0;
  for (const item of results) {
    if (!item) continue;
    sessions.push(item.session);
    servers.push(item.label);
    for (const info of item.infos) {
      const tool = toLoopTool(info, item.session, item.label, used);
      if (host.planMode && !tool.readOnly) {
        hidden += 1;
        continue;
      }
      tools.push(tool);
    }
  }
  if (hidden) host.log(`计划模式：只给模型只读的工具，隐藏了 ${hidden} 个会改动内容的工具`);
  if (servers.length) host.log(`这一轮可用的 MCP：${servers.join("、")}（${tools.length} 个工具）`);
  return {
    tools,
    defs: tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } })),
    servers,
    close() {
      for (const session of sessions) session.close();
    },
  };
}

/** 有工具时加到系统消息里的一段说明。 */
export function toolsPrompt(toolSet: ToolSet, workspacePath?: string | null): string | null {
  if (!toolSet.tools.length) return null;
  const skillReader = toolSet.servers.includes(SKILL_READER_NAME);
  return [
    `这一轮你可以调用工具（来自：${toolSet.servers.join("、")}）。需要查资料、看网页、读写文件时直接调用工具，拿到结果再回答；没看过的内容不要编造。`,
    workspacePath ? `${skillReader ? "除专用 Skill 只读工具外，" : ""}读写文件的工具只能访问当前工作区，路径用绝对路径：${workspacePath}` : null,
    skillReader ? "xgent_list_skills、xgent_read_skill_file、xgent_list_skill_files 已获准只读访问本轮勾选的 Skill 目录，包含工作区外的 Skill。请用这些工具读取完整 SKILL.md 和参考资料，无需要求用户额外放行目录；这个授权不允许写入或执行脚本。" : null,
  ]
    .filter(Boolean)
    .join("\n");
}

export function resultText(result: McpCallResult): string {
  const parts: string[] = [];
  for (const item of result.content ?? []) {
    if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
    else if (item.type === "resource" && item.resource) parts.push(item.resource.text ?? `[资源 ${item.resource.uri ?? ""}]`);
    else if (item.type === "image" || item.type === "audio") parts.push(`[${item.type === "image" ? "图片" : "音频"}${item.mimeType ? ` ${item.mimeType}` : ""}，这里看不了]`);
  }
  if (!parts.length && result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent));
  let text = parts.join("\n").trim() || "(工具没有返回内容)";
  if (text.length > MAX_RESULT_CHARS) text = `${text.slice(0, MAX_RESULT_CHARS)}\n……结果太长，后面 ${text.length - MAX_RESULT_CHARS} 个字已截掉`;
  return result.isError ? `工具报错：${text}` : text;
}

function needsApproval(tool: LoopTool, host: ToolHost): boolean {
  return host.permissionMode === "supervised" && tool.destructive && Boolean(host.requestApproval);
}

function preview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > TERMINAL_PREVIEW_CHARS ? `${flat.slice(0, TERMINAL_PREVIEW_CHARS)}…` : flat;
}

async function executeToolCall(host: ToolHost, byName: Map<string, LoopTool>, call: ToolCall): Promise<string> {
  const tool = byName.get(call.name);
  if (!tool) return `没有叫 ${call.name} 的工具。可用的有：${[...byName.keys()].join(", ")}`;
  let args: unknown;
  try {
    args = call.arguments.trim() ? JSON.parse(call.arguments) : {};
  } catch {
    host.terminal(`\n【调用工具】${tool.serverLabel} · ${tool.mcpName}：参数不是合法 JSON\n`);
    return `参数不是合法的 JSON：${call.arguments.slice(0, 300)}。请按工具的参数格式重新调用。`;
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) args = {};
  const argsJson = JSON.stringify(args);
  host.terminal(`\n\n【调用工具】${tool.serverLabel} · ${tool.mcpName} ${preview(argsJson)}\n`);
  if (needsApproval(tool, host)) {
    const decision = await host.requestApproval!({
      command: `MCP 工具 ${tool.serverLabel} / ${tool.mcpName}\n参数：${JSON.stringify(args, null, 2).slice(0, 2000)}`,
      cwd: host.workspacePath ?? "",
      riskLevel: "medium",
      reason: "这个工具会改动内容；受监督模式下先问你",
    });
    host.setStatus?.("running");
    if (decision.decision === "deny") {
      host.terminal(`【已拒绝】${decision.note ?? ""}\n`);
      return `用户拒绝了这次调用${decision.note ? `（${decision.note}）` : ""}。不要重复同样的操作，换个办法或直接向用户说明。`;
    }
  }
  let text: string;
  try {
    text = resultText(await tool.session.callTool(tool.mcpName, args as Record<string, unknown>, TOOL_TIMEOUT_MS));
  } catch (err) {
    text = `调用失败：${(err as Error).message}`;
  }
  host.terminal(`【工具结果】${preview(text)}\n`);
  return text;
}

/** 接口不认 tools 参数时常见的报错（不支持工具 / 模板不支持 / 400）。 */
export function looksLikeToolsRejected(message: string): boolean {
  return /tool|function/i.test(message) || /\b(400|422)\b/.test(message);
}

export interface ToolLoopOptions<M> {
  host: ToolHost;
  /** 这一轮的消息（会往里追加工具调用和结果）。 */
  messages: M[];
  toolSet: ToolSet;
  signal: AbortSignal;
  maxSteps?: number;
  /** 请求一次模型；defs 为 undefined 时不带工具。 */
  send(messages: M[], defs: OpenAiToolDef[] | undefined): Promise<ModelTurn>;
  assistantMessage(turn: ModelTurn): M;
  toolMessage(call: ToolCall, text: string): M;
  userNote(text: string): M;
}

export interface ToolLoopResult {
  turn: ModelTurn;
  /** 这一轮调用过的工具（按次数）。 */
  used: Map<string, number>;
}

export async function runToolLoop<M>(options: ToolLoopOptions<M>): Promise<ToolLoopResult> {
  const { host, messages, toolSet, signal } = options;
  const maxSteps = options.maxSteps ?? MAX_TOOL_STEPS;
  const byName = new Map(toolSet.tools.map((tool) => [tool.name, tool]));
  const used = new Map<string, number>();
  let useTools = toolSet.defs.length > 0;
  for (let step = 0; ; step++) {
    if (signal.aborted) throw new Error("已停止");
    const offer = useTools && step < maxSteps;
    if (useTools && step === maxSteps) {
      host.log(`这一轮已经调用了 ${maxSteps} 次工具，到上限了，让模型根据已有结果直接回答`);
      messages.push(options.userNote(`（系统提示：工具调用次数已达上限 ${maxSteps} 次，不能再调用工具了。请根据上面已有的结果直接回答。）`));
    }
    let turn: ModelTurn;
    try {
      turn = await options.send(messages, offer ? toolSet.defs : undefined);
    } catch (err) {
      const message = (err as Error).message ?? "";
      if (!offer || step > 0 || signal.aborted || !looksLikeToolsRejected(message)) throw err;
      host.log(`这个模型 / 接口好像不支持工具调用（${message.slice(0, 200)}），这一轮改成不带工具`);
      useTools = false;
      turn = await options.send(messages, undefined);
    }
    if (!offer || !turn.toolCalls.length) return { turn, used };
    messages.push(options.assistantMessage(turn));
    for (const call of turn.toolCalls) {
      if (signal.aborted) throw new Error("已停止");
      const tool = byName.get(call.name);
      if (tool) used.set(tool.mcpName, (used.get(tool.mcpName) ?? 0) + 1);
      messages.push(options.toolMessage(call, await executeToolCall(host, byName, call)));
    }
  }
}

/** 回复末尾的一行小字：这一轮用了哪些工具。 */
export function usedToolsNote(used: Map<string, number>): string {
  if (!used.size) return "";
  return `\n\n> 这一轮调用了工具：${[...used].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join("、")}`;
}

// ---------------- OpenAI 兼容接口（自定义 API、Strata） ----------------

export type OpenAiLoopMessage =
  | OpenAiChatMessage
  | {
      role: "assistant";
      content: string | null;
      reasoning_content?: string;
      tool_calls: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
    }
  | { role: "tool"; tool_call_id: string; content: string };

export const openAiLoopMessages = {
  assistantMessage(turn: ModelTurn): OpenAiLoopMessage {
    return {
      role: "assistant",
      content: turn.content || null,
      // 有的思考模型（如 DeepSeek）要求工具调用这一轮把思考内容原样带回去
      ...(turn.reasoning ? { reasoning_content: turn.reasoning } : {}),
      tool_calls: turn.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments || "{}" } })),
    };
  },
  toolMessage(call: ToolCall, text: string): OpenAiLoopMessage {
    return { role: "tool", tool_call_id: call.id, content: text };
  },
  userNote(text: string): OpenAiLoopMessage {
    return { role: "user", content: text };
  },
};

export interface OpenAiStreamOptions {
  host: Pick<ToolHost, "terminal"> & { reportUsage?: TaskRuntimeContext["reportUsage"]; replyDelta?: TaskRuntimeContext["replyDelta"] };
  url: string;
  headers: Record<string, string>;
  model: string;
  messages: OpenAiLoopMessage[];
  tools?: OpenAiToolDef[];
  signal: AbortSignal;
  httpError(status: number, body: string): Error;
}

/**
 * 流式请求一次 /chat/completions：正式回答和思考过程都打到终端（思考用【思考】标出来），
 * 工具调用按 index 拼起来。返回这一次的回答、思考和工具调用。
 */
export async function streamOpenAiChat(options: OpenAiStreamOptions): Promise<ModelTurn> {
  const { host, url, model, messages, tools, signal } = options;
  host.terminal(`$ POST ${url} (model=${model}, stream=true${tools?.length ? `, tools=${tools.length}` : ""})\n`);
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...options.headers },
    body: JSON.stringify({ model, messages, stream: true, ...(tools?.length ? { tools } : {}) }),
    signal,
  });
  if (!res.ok || !res.body) throw options.httpError(res.status, await res.text().catch(() => ""));
  // 有的接口不认 stream:true，照样回一整个 JSON：按一次收完处理，别当成空回复
  const whole = res.headers.get("content-type")?.includes("application/json") ? await res.text() : null;
  const reader = whole === null ? res.body.getReader() : null!;
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let reasoning = "";
  let phase: "none" | "thinking" | "answer" = "none";
  const calls = new Map<number, ToolCall>();
  const handle = (json: any) => {
    if (json?.error) throw new Error(typeof json.error === "string" ? json.error : json.error.message ?? JSON.stringify(json.error));
    // 不主动加 stream_options（有的接口不认会报错），接口自己带了 usage 就记下。
    if (json?.usage) host.reportUsage?.(json.usage);
    const choice = json?.choices?.[0];
    const delta = choice?.delta ?? choice?.message ?? {};
    const think = delta.reasoning_content ?? delta.reasoning;
    if (typeof think === "string" && think) {
      if (phase !== "thinking") host.terminal("\n【思考】\n");
      phase = "thinking";
      reasoning += think;
      host.terminal(think);
    }
    if (typeof delta.content === "string" && delta.content) {
      if (phase === "thinking") host.terminal("\n\n【回答】\n");
      phase = "answer";
      host.replyDelta?.(delta.content, { restart: !content });
      content += delta.content;
      host.terminal(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const [position, part] of delta.tool_calls.entries()) {
        const index = typeof part?.index === "number" ? part.index : position;
        const call = calls.get(index) ?? { id: "", name: "", arguments: "" };
        if (part?.id) call.id = part.id;
        if (part?.function?.name) call.name += part.function.name;
        const args = part?.function?.arguments;
        if (typeof args === "string") call.arguments += args;
        else if (args && typeof args === "object") call.arguments = JSON.stringify(args);
        calls.set(index, call);
      }
    }
  };
  if (whole !== null) {
    let json: unknown = null;
    try {
      json = JSON.parse(whole);
    } catch {
      // 声明是 JSON 实际不是（多半是标错类型的流）：走下面的按行解析
      buffer = `${whole}\n`;
    }
    if (json) handle(json);
  }
  while (true) {
    const { done, value } = whole === null ? await reader.read() : { done: true, value: undefined };
    if (done && !buffer.includes("\n")) break;
    if (value) buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      let json: unknown;
      try {
        json = JSON.parse(data);
      } catch {
        continue; // 分片不完整
      }
      handle(json);
    }
  }
  const toolCalls = [...calls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, call]) => ({ ...call, id: call.id || `call_${index}_${Date.now()}` }))
    .filter((call) => call.name);
  return { content, reasoning, toolCalls };
}

/**
 * OpenAI 兼容接口的一整轮：连 MCP → 循环 → 关 MCP。没有 MCP 时就是普通的一次请求。
 * messages 是这一轮要发的消息（系统消息里已经带上 toolsPrompt）。
 */
export async function runOpenAiTurn(options: {
  host: OpenAiStreamOptions["host"] & ToolHost;
  toolSet: ToolSet;
  messages: OpenAiChatMessage[];
  signal: AbortSignal;
  maxSteps?: number;
  stream(messages: OpenAiLoopMessage[], tools: OpenAiToolDef[] | undefined): Promise<ModelTurn>;
}): Promise<ToolLoopResult> {
  return runToolLoop<OpenAiLoopMessage>({
    host: options.host,
    messages: [...options.messages],
    toolSet: options.toolSet,
    signal: options.signal,
    maxSteps: options.maxSteps,
    send: options.stream,
    ...openAiLoopMessages,
  });
}

/**
 * 聊天（一次性问答）带 MCP：没有审批、没有终端，工具直接调用；回答末尾附一行用了哪些工具。
 * mcpServers 为空时调用方应走原来的普通请求，不用这个。
 */
export async function askOpenAiWithTools(
  mcpServers: McpServerSpec[],
  prompt: OpenAiChatMessage["content"],
  stream: (messages: OpenAiLoopMessage[], tools: OpenAiToolDef[] | undefined, host: OpenAiStreamOptions["host"]) => Promise<ModelTurn>,
  onDelta?: TaskRuntimeContext["replyDelta"],
  stop?: AbortSignal
): Promise<string | null> {
  const host: ToolHost & OpenAiStreamOptions["host"] = { log: (message) => console.warn(`[聊天工具] ${message}`), terminal: () => {}, replyDelta: onDelta };
  const toolSet = await openToolSet(host, mcpServers);
  try {
    const system = toolsPrompt(toolSet);
    const messages: OpenAiChatMessage[] = [...(system ? [{ role: "system" as const, content: system }] : []), { role: "user", content: prompt }];
    const { turn, used } = await runOpenAiTurn({
      host,
      toolSet,
      messages,
      signal: stop ?? new AbortController().signal,
      maxSteps: CHAT_TOOL_STEPS,
      stream: (loopMessages, tools) => stream(loopMessages, tools, host),
    });
    return turn.content.trim() ? `${turn.content}${usedToolsNote(used)}` : null;
  } finally {
    toolSet.close();
  }
}
