// Xgent 自带的「网页搜索与抓取」MCP：用 Bing 搜索（国内也能用），把网页转成纯文字。
// 不依赖第三方包：自己按 MCP 的 stdio 协议（一行一个 JSON-RPC 消息）收发。
// 这里放纯函数和请求处理，方便测试；启动入口在 webToolsServer.ts。

import { ProxyAgent } from "undici";

export const SERVER_INFO = { name: "xgent-web", version: "1.0.0" };
const DEFAULT_PROTOCOL = "2025-06-18";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const MAX_PAGE_BYTES = 5 * 1024 * 1024;

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", middot: "·", hellip: "…", mdash: "—", ndash: "–", laquo: "«", raquo: "»", copy: "©", reg: "®" };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n = code[1]?.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

/** Bing 有时给的是跳转链接（bing.com/ck/a?...&u=a1<base64>），还原成真正的地址。 */
export function unwrapBingUrl(href: string): string {
  const url = decodeEntities(href);
  try {
    const parsed = new URL(url);
    if (!/(^|\.)bing\.com$/i.test(parsed.hostname) || !parsed.pathname.startsWith("/ck/")) return url;
    const u = parsed.searchParams.get("u");
    if (!u?.startsWith("a1")) return url;
    const decoded = Buffer.from(u.slice(2).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return /^https?:\/\//i.test(decoded) ? decoded : url;
  } catch {
    return url;
  }
}

/** 从 Bing 搜索结果页里取出每条结果的标题、地址和摘要。 */
export function parseBingResults(html: string): SearchResult[] {
  const results: SearchResult[] = [];
  const blocks = html.split(/<li class="b_algo"/).slice(1);
  for (const raw of blocks) {
    const block = raw.split(/<\/li>\s*<li class="/)[0] ?? raw;
    const link = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!link) continue;
    const url = unwrapBingUrl(link[1]!);
    if (!/^https?:\/\//i.test(url)) continue;
    const snippetMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/) ?? block.match(/<div class="b_caption"[^>]*>([\s\S]*?)<\/div>/);
    results.push({ title: stripTags(link[2]!), url, snippet: snippetMatch ? stripTags(snippetMatch[1]!).replace(/^网页\s*/, "").replace(/\s*…?\s*(阅读更多|Read more)$/i, "…") : "" });
  }
  return results;
}

/** 网页 HTML → 便于模型阅读的纯文字：去掉脚本、样式、导航，块级标签换行。 */
export function htmlToText(html: string): { title: string; text: string } {
  const title = stripTags(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  let body = html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html;
  body = body
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(nav|footer|aside)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<h([1-6])\b[^>]*>/gi, (_m, level: string) => `\n\n${"#".repeat(Number(level))} `)
    .replace(/<\/(p|div|section|article|h[1-6]|tr|table|ul|ol|pre|blockquote|header|main)>/gi, "\n")
    .replace(/<(td|th)\b[^>]*>/gi, " | ");
  const text = decodeEntities(body.replace(/<[^>]+>/g, ""))
    .split("\n")
    .map((line) => line.replace(/[ \t ]+/g, " ").trim())
    .filter((line, index, lines) => line || (lines[index - 1] ?? "") !== "")
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

function proxyDispatcher() {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  return proxy ? new ProxyAgent(proxy) : undefined;
}

async function fetchText(url: string, timeoutMs: number): Promise<{ status: number; contentType: string; body: string; finalUrl: string }> {
  const dispatcher = proxyDispatcher();
  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT, "accept-language": "zh-CN,zh;q=0.9,en;q=0.8", accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5" },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
    ...(dispatcher ? { dispatcher } : {}),
  } as RequestInit);
  const contentType = res.headers.get("content-type") ?? "";
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    while (size < MAX_PAGE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
    await reader.cancel().catch(() => {});
  }
  const charset = contentType.match(/charset=([\w-]+)/i)?.[1]?.toLowerCase();
  const bytes = Buffer.concat(chunks);
  let body = new TextDecoder(charset && charset !== "utf-8" && charset !== "utf8" ? charset : "utf-8", { fatal: false }).decode(bytes);
  // 网页自己在 <meta charset> 里写了 GBK 之类，按它重新解码
  const metaCharset = !charset ? body.slice(0, 4000).match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1]?.toLowerCase() : undefined;
  if (metaCharset && metaCharset !== "utf-8" && metaCharset !== "utf8") {
    try {
      body = new TextDecoder(metaCharset).decode(bytes);
    } catch {
      // 不认识的编码，保持 UTF-8
    }
  }
  return { status: res.status, contentType, body, finalUrl: res.url || url };
}

export async function webSearch(query: string, count: number): Promise<SearchResult[]> {
  const url = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&count=${Math.min(Math.max(count, 1), 20)}&setlang=zh-CN`;
  const page = await fetchText(url, 15_000);
  if (page.status !== 200) throw new Error(`Bing 返回 ${page.status}`);
  return parseBingResults(page.body).slice(0, count);
}

export async function fetchPage(url: string, maxChars: number, startAt = 0): Promise<string> {
  if (!/^https?:\/\//i.test(url)) throw new Error("只支持 http:// 或 https:// 开头的网址");
  const page = await fetchText(url, 20_000);
  if (page.status >= 400) throw new Error(`网页返回 ${page.status}`);
  const isHtml = /html|xml/i.test(page.contentType) || /^\s*<(!doctype|html)/i.test(page.body);
  const { title, text } = isHtml ? htmlToText(page.body) : { title: "", text: page.body };
  const slice = text.slice(startAt, startAt + maxChars);
  const rest = text.length - startAt - slice.length;
  const head = [title && `标题：${title}`, `网址：${page.finalUrl}`, startAt ? `（从第 ${startAt} 个字开始）` : ""].filter(Boolean).join("\n");
  const tail = rest > 0 ? `\n\n……还有 ${rest} 个字没显示；要继续读，用 fetch_url 并把 start_at 设为 ${startAt + slice.length}。` : "";
  return `${head}\n\n${slice || "（这个网页没有可读的文字）"}${tail}`;
}

export const TOOLS = [
  {
    name: "web_search",
    description: "用 Bing 搜索网页，返回标题、网址和摘要。需要最新信息、查资料时用。想看某条结果的全文，再用 fetch_url。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索词" },
        count: { type: "integer", description: "返回几条结果，1~20，默认 8", minimum: 1, maximum: 20 },
      },
      required: ["query"],
    },
    annotations: { title: "网页搜索", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "fetch_url",
    description: "打开一个网页，把正文转成纯文字返回（去掉了脚本、样式和导航）。太长时分段读取。",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "http:// 或 https:// 开头的网址" },
        max_chars: { type: "integer", description: "最多返回多少字，默认 8000，最多 40000", minimum: 500, maximum: 40000 },
        start_at: { type: "integer", description: "从第几个字开始读，用于接着读长网页，默认 0", minimum: 0 },
      },
      required: ["url"],
    },
    annotations: { title: "读取网页", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
];

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

export async function callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
  const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
  try {
    if (name === "web_search") {
      const query = String(args.query ?? "").trim();
      if (!query) return fail("query 不能为空");
      const count = Number.isInteger(args.count) ? Number(args.count) : 8;
      const results = await webSearch(query, count);
      if (!results.length) return ok(`没有搜到「${query}」的结果，换个说法再试。`);
      return ok(results.map((item, index) => `${index + 1}. ${item.title}\n   ${item.url}${item.snippet ? `\n   ${item.snippet}` : ""}`).join("\n\n"));
    }
    if (name === "fetch_url") {
      const maxChars = Math.min(Math.max(Number(args.max_chars) || 8000, 500), 40_000);
      const startAt = Math.max(Number(args.start_at) || 0, 0);
      return ok(await fetchPage(String(args.url ?? ""), maxChars, startAt));
    }
    return fail(`没有这个工具：${name}`);
  } catch (error) {
    const err = error as Error & { cause?: { code?: string } };
    return fail(`${name} 失败：${err.message}${err.cause?.code ? `（${err.cause.code}）` : ""}`);
  }
}

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: any;
}

/** 处理一条消息；通知（没有 id）返回 null，不用回。 */
export async function handleMessage(message: JsonRpcMessage): Promise<object | null> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
  const error = (code: number, text: string) => ({ jsonrpc: "2.0", id: message.id, error: { code, message: text } });
  if (message.id === undefined || message.id === null) return null;
  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : DEFAULT_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call":
      return reply(await callTool(String(message.params?.name ?? ""), message.params?.arguments ?? {}));
    default:
      return error(-32601, `不支持的方法：${message.method}`);
  }
}
