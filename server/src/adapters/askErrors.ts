import "../config.ts"; // 先加载 .env，AGENTHUB_ASK_TIMEOUT_SEC 才读得到
// ask()（聊天、AI 智能拆分用的一次性问答）失败时抛出的错误：带上是哪个 Agent、为什么失败，
// 聊天据此把这一轮标成"失败"并把原因显示给用户，而不是笼统的"没有返回内容"。

function clip(text: string, max = 300): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** HTTP 接口返回非 2xx：读出响应体里的报错（常见的 {error:{message}} / {error} / {message} 格式优先）。 */
export async function httpAskError(agentName: string, res: Response): Promise<Error> {
  let body = "";
  try {
    body = await res.text();
  } catch {
    // 读不到响应体就只报状态码
  }
  return httpBodyAskError(agentName, res.status, body);
}

/** 同上，响应体已经读出来时用（流式请求）。 */
export function httpBodyAskError(agentName: string, status: number, body: string): Error {
  let detail = body;
  try {
    const json = JSON.parse(body);
    const message = json?.error?.message ?? json?.error ?? json?.message;
    if (typeof message === "string") detail = message;
  } catch {
    // 不是 JSON 就原样给
  }
  return new Error(`${agentName} 返回 HTTP ${status}${detail.trim() ? `：${clip(detail)}` : ""}`);
}

/** 请求没走通（服务没启动、地址写错、一直不回、中途断线）：把网络代码换成看得懂的话。 */
export function networkAskError(agentName: string, err: unknown): Error {
  if ((err as Error)?.name === "TimeoutError") return new Error(`等了 ${Math.round(ASK_TIMEOUT_SEC / 60)} 分钟，${agentName} 还没回复完，已超时`);
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
  switch (cause?.code) {
    // 5 分钟是 Node 自带的上限
    case "UND_ERR_HEADERS_TIMEOUT":
      return new Error(`等了 5 分钟，${agentName} 一直没有回应`);
    case "UND_ERR_BODY_TIMEOUT":
      return new Error(`${agentName} 回到一半停住了，5 分钟没有新内容`);
    case "UND_ERR_SOCKET":
    case "ECONNRESET":
    case "EPIPE":
      return new Error(`和 ${agentName} 的连接断了`);
    case "ECONNREFUSED":
      return new Error(`连不上 ${agentName}：对方没有开着，或者地址、端口填错了`);
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return new Error(`连不上 ${agentName}：找不到这个地址，检查网络和填的地址`);
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return new Error(`连不上 ${agentName}：对方没有响应，检查网络或代理`);
  }
  return new Error(`连不上 ${agentName}：${clip(cause?.code ?? cause?.message ?? (err as Error)?.message ?? String(err))}`);
}

/** 流式请求里抛出来的错误：网络问题换成看得懂的话，别的（接口自己的报错）原样给。 */
export function streamAskError(agentName: string, err: unknown): Error {
  const { name, message } = err as Error;
  return name === "TimeoutError" || message === "fetch failed" || message === "terminated" ? networkAskError(agentName, err) : (err as Error);
}

/** 命令行 Agent 退出码非 0 或没有任何输出。 */
export function cliAskError(agentName: string, code: number | null, output: string): Error {
  const detail = clip(output, 500);
  return new Error(`${agentName} 调用失败（退出码 ${code ?? "未知"}）${detail ? `：${detail}` : "，没有输出"}`);
}

/**
 * 一次性问答（聊天、AI 智能拆分）等多久算超时。以前 60 秒，复杂一点的问题 Agent 还在想就被判失败；
 * 默认放宽到 10 分钟，可以在 .env 里用 AGENTHUB_ASK_TIMEOUT_SEC 调。
 */
export const ASK_TIMEOUT_SEC = Math.max(30, Number(process.env.AGENTHUB_ASK_TIMEOUT_SEC) || 600);
export const ASK_TIMEOUT_MS = ASK_TIMEOUT_SEC * 1000;

/** 一次性问答的请求用：到时限，或者聊天页点了「停止」，哪个先到就断开。 */
export function askSignal(stop?: AbortSignal): AbortSignal {
  const limit = AbortSignal.timeout(ASK_TIMEOUT_MS);
  return stop ? AbortSignal.any([stop, limit]) : limit;
}
