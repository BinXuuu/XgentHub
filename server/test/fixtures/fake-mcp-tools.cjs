// 测试工具循环用的假 MCP：read_note 只读；write_note 会改动内容（destructive）；append_log 会写但不破坏已有内容。
let buffer = "";
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const tools = [
  { name: "read_note", description: "读笔记", inputSchema: { type: "object", properties: { name: { type: "string" } } }, annotations: { readOnlyHint: true } },
  { name: "write_note", description: "写笔记", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: "append_log", description: "追加日志", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: false, destructiveHint: false } },
];
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const msg = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (msg.id === undefined) continue;
    if (msg.method === "initialize") out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-tools", version: "1" } } });
    else if (msg.method === "tools/list") out({ jsonrpc: "2.0", id: msg.id, result: { tools } });
    else if (msg.method === "tools/call") {
      const { name, arguments: args } = msg.params;
      const text = name === "read_note" ? `笔记内容：${args.name}` : name === "write_note" ? `已写入：${args.text}` : "已追加";
      out({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } });
    } else out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
  }
});
process.stdin.on("end", () => process.exit(0));
