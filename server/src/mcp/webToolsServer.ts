// 「网页搜索与抓取」MCP 的启动入口：node --experimental-strip-types server/src/mcp/webToolsServer.ts
// 从标准输入一行读一条 JSON-RPC 消息，回复写到标准输出；日志只能写标准错误。
import readline from "node:readline";
import { handleMessage } from "./webTools.ts";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let message: any;
  try {
    message = JSON.parse(text);
  } catch {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "不是合法的 JSON" } })}\n`);
    return;
  }
  void handleMessage(message).then((reply) => {
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
  });
});
rl.on("close", () => process.exit(0));
