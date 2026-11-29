import type { ChildProcess } from "node:child_process";

// stdio 上一行一条的 JSON-RPC 2.0：Codex 的 app-server、Antigravity 的 ACP（agy acp）都是这个格式。
// 两边都会主动发请求过来（要审批、要权限），所以这里既能发请求等回复，也能答复对方的请求。

interface RpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: { code?: number; message?: string; data?: unknown };
}

export class StdioRpc {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void }>();
  private buffer = "";
  private closed = false;
  private readonly child: ChildProcess;
  private readonly label: string;
  onNotification: (method: string, params: any) => void = () => {};
  onRequest: (method: string, params: any) => Promise<unknown> = async (method) => {
    throw Object.assign(new Error(`Xgent 不支持 ${method}`), { code: -32601 });
  };

  /** label 用在报错里，比如「Codex app-server 已经退出」。 */
  constructor(child: ChildProcess, label: string) {
    this.child = child;
    this.label = label;
    child.stdout!.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line.startsWith("{")) this.handle(line);
      }
    });
  }

  private handle(line: string) {
    let msg: RpcMessage;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method && msg.id !== undefined) {
      const id = msg.id;
      this.onRequest(msg.method, msg.params ?? {}).then(
        (result) => this.write({ jsonrpc: "2.0", id, result }),
        (err: Error & { code?: number }) => this.write({ jsonrpc: "2.0", id, error: { code: err.code ?? -32603, message: err.message } })
      );
      return;
    }
    if (msg.method) {
      this.onNotification(msg.method, msg.params ?? {});
      return;
    }
    if (typeof msg.id === "number") {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(Object.assign(new Error(msg.error.message ?? JSON.stringify(msg.error)), { code: msg.error.code }));
      else waiter.resolve(msg.result);
    }
  }

  private write(message: RpcMessage) {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed || this.child.stdin.writableEnded) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request<T = any>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`${this.label} 已经退出`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`${method} 超过 ${Math.round(timeoutMs / 1000)} 秒没有回复`));
          }, timeoutMs)
        : null;
      this.pending.set(id, {
        resolve: (value) => {
          if (timer) clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: unknown) {
    this.write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  /** 进程没了：所有还在等回复的请求都失败。 */
  fail(reason: string) {
    this.closed = true;
    for (const waiter of this.pending.values()) waiter.reject(new Error(reason));
    this.pending.clear();
  }
}

/** 进程最后几行 stderr，给报错用。 */
export function stderrTail(stderr: string, lines = 3): string {
  return stderr.trim().split(/\r?\n/).slice(-lines).join("\n").slice(0, 600);
}
