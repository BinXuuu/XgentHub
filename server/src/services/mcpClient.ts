import { ProxyAgent } from "undici";
import { killProcessTree, spawnCli } from "../adapters/winSpawn.ts";
import type { McpServerSpec } from "../adapters/types.ts";

// 一直连着的 MCP 客户端：一轮对话里先握手、列工具，之后可以反复 tools/call，用完 close()。
// （mcpProbe.ts 是「测试连接」用的，握完手就断开。）

const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "xgent-hub", version: "1" };
const MAX_TOOL_PAGES = 10;

// Node 内置 fetch 不读 HTTP(S)_PROXY，外部 HTTP MCP 要手动走代理；本机地址不走。
const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
let proxyDispatcher: ProxyAgent | undefined;

export function mcpHttpDispatcher(url: string): unknown {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "::1" || host.startsWith("127.")) return undefined;
  } catch {
    return undefined;
  }
  if (!proxyUrl) return undefined;
  return (proxyDispatcher ??= new ProxyAgent(proxyUrl));
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean; title?: string };
}

export interface McpCallResult {
  content?: Array<{ type: string; text?: string; mimeType?: string; resource?: { uri?: string; text?: string } }>;
  structuredContent?: unknown;
  isError?: boolean;
}

interface JsonRpcResponse {
  id?: number | string;
  result?: any;
  error?: { code?: number; message?: string };
}

function rpcError(method: string, error: NonNullable<JsonRpcResponse["error"]>): Error {
  return new Error(`${method} 返回错误：${error.message ?? JSON.stringify(error)}${error.code !== undefined ? `（${error.code}）` : ""}`);
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what}：${Math.round(ms / 1000)} 秒没有回应`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface McpSession {
  readonly spec: McpServerSpec;
  readonly serverName: string;
  listTools(): Promise<McpToolInfo[]>;
  callTool(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<McpCallResult>;
  close(): void;
}

abstract class BaseSession implements McpSession {
  readonly spec: McpServerSpec;
  serverName = "";
  protected constructor(spec: McpServerSpec) {
    this.spec = spec;
  }
  protected abstract call(method: string, params?: unknown): Promise<any>;
  protected abstract notify(method: string): Promise<void>;
  abstract close(): void;

  async handshake(timeoutMs: number): Promise<void> {
    const init = await withTimeout(this.call("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }), timeoutMs, "MCP 握手");
    this.serverName = init?.serverInfo?.name ?? this.spec.name;
    await this.notify("notifications/initialized");
  }

  async listTools(): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await withTimeout(this.call("tools/list", cursor ? { cursor } : {}), 30_000, "列出工具");
      for (const tool of result?.tools ?? []) if (typeof tool?.name === "string") tools.push(tool);
      cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools;
  }

  callTool(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<McpCallResult> {
    return withTimeout(this.call("tools/call", { name, arguments: args }), timeoutMs, `工具 ${name}`);
  }
}

class StdioSession extends BaseSession {
  private child: ReturnType<typeof spawnCli> | null = null;
  private buffer = "";
  private stderr = "";
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, { method: string; resolve: (value: any) => void; reject: (err: Error) => void }>();

  constructor(spec: McpServerSpec, cwd: string) {
    super(spec);
    this.child = spawnCli(spec.command!.trim(), spec.args ?? [], { cwd, env: { ...process.env, ...(spec.env ?? {}) } });
    this.child.stderr?.on("data", (chunk: Buffer) => (this.stderr = (this.stderr + chunk.toString("utf8")).slice(-4000)));
    this.child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
    this.child.on("error", (err) => this.failAll(`启动失败：${err.message}`));
    this.child.on("close", (code) => this.failAll(`程序退出了（exit ${code ?? "?"}）${this.stderrTail()}`));
  }

  private stderrTail() {
    return this.stderr.trim() ? `；程序输出：${this.stderr.trim().slice(-300)}` : "";
  }

  private failAll(message: string) {
    this.closed = true;
    for (const entry of this.pending.values()) entry.reject(new Error(message));
    this.pending.clear();
  }

  private onData(chunk: Buffer) {
    this.buffer += chunk.toString("utf8");
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line.startsWith("{")) continue;
      let message: JsonRpcResponse;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const entry = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
      if (!entry) continue;
      this.pending.delete(message.id as number);
      if (message.error) entry.reject(rpcError(entry.method, message.error));
      else entry.resolve(message.result);
    }
  }

  protected call(method: string, params?: unknown): Promise<any> {
    if (this.closed) return Promise.reject(new Error(`MCP 已断开${this.stderrTail()}`));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { method, resolve, reject });
      this.child?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  protected async notify(method: string): Promise<void> {
    if (!this.closed) this.child?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  }

  close() {
    if (!this.child) return;
    this.failAll("已关闭");
    try {
      this.child.stdin?.end();
    } catch {
      // 进程可能已经退出
    }
    killProcessTree(this.child);
    this.child = null;
  }
}

/** 从 Streamable HTTP 的响应里取出 id 对应的回复：普通 JSON，或 SSE 流里的某个 data 事件。 */
async function readHttpReply(res: Response, id: number): Promise<JsonRpcResponse> {
  const type = res.headers.get("content-type") ?? "";
  if (!type.includes("text/event-stream")) return (await res.json()) as JsonRpcResponse;
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const event = buffer.slice(0, index);
        buffer = buffer.slice(index).replace(/^\r?\n\r?\n/, "");
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        try {
          const message = JSON.parse(data) as JsonRpcResponse;
          if (message.id === id) return message;
        } catch {
          // 不是 JSON 的事件
        }
      }
      if (done) throw new Error("服务端没有返回结果就关闭了连接");
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

class HttpSession extends BaseSession {
  private sessionId: string | null = null;
  private nextId = 1;
  private readonly controller = new AbortController();
  private readonly dispatcher: unknown;

  constructor(spec: McpServerSpec, dispatcher: unknown) {
    super(spec);
    this.dispatcher = dispatcher;
  }

  private post(payload: object) {
    return fetch(this.spec.url!, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(this.sessionId ? { "mcp-session-id": this.sessionId, "mcp-protocol-version": PROTOCOL_VERSION } : {}),
        ...(this.spec.headers ?? {}),
      },
      body: JSON.stringify(payload),
      signal: this.controller.signal,
      ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
    } as RequestInit);
  }

  protected async call(method: string, params?: unknown): Promise<any> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, params });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`${method} 失败：HTTP ${res.status}${res.status === 401 || res.status === 403 ? "（需要登录授权或令牌）" : ""}`);
    }
    this.sessionId = res.headers.get("mcp-session-id") ?? this.sessionId;
    const message = await readHttpReply(res, id);
    if (message.error) throw rpcError(method, message.error);
    return message.result;
  }

  protected async notify(method: string): Promise<void> {
    const res = await this.post({ jsonrpc: "2.0", method });
    void res.body?.cancel().catch(() => {});
  }

  close() {
    if (this.sessionId) {
      void fetch(this.spec.url!, {
        method: "DELETE",
        headers: { "mcp-session-id": this.sessionId, ...(this.spec.headers ?? {}) },
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
      } as RequestInit).catch(() => {});
      this.sessionId = null;
    }
    this.controller.abort();
  }
}

/** 连上一个 MCP 并握手；失败会抛出带原因的错误（进程已经清理掉）。 */
export async function connectMcp(spec: McpServerSpec, options: { cwd: string; timeoutMs: number; dispatcher?: unknown }): Promise<McpSession> {
  let session: StdioSession | HttpSession;
  if (spec.transport === "http") {
    if (!spec.url) throw new Error("没有填 URL");
    session = new HttpSession(spec, options.dispatcher);
  } else {
    if (!spec.command?.trim()) throw new Error("没有填启动命令");
    session = new StdioSession(spec, options.cwd);
  }
  try {
    await session.handshake(options.timeoutMs);
    return session;
  } catch (err) {
    session.close();
    throw err;
  }
}
