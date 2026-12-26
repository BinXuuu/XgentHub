import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("ollama-tools");
const { config } = await import("../src/config.ts");
const { db } = await import("../src/db/index.ts");
const { OllamaAdapter } = await import("../src/adapters/ollama.ts");

// 假 Ollama：/api/chat 第一次（带 tools、还没有工具结果）让模型调用 read_note，之后把工具结果原样说出来。
const bodies: any[] = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const json = JSON.parse(body);
    bodies.push(json);
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    const toolResults = json.messages.filter((m: any) => m.role === "tool");
    if (json.tools && !toolResults.length) {
      res.write(JSON.stringify({ message: { role: "assistant", thinking: "要读笔记" }, done: false }) + "\n");
      res.write(JSON.stringify({ message: { role: "assistant", content: "", tool_calls: [{ function: { name: "read_note", arguments: { name: "b" } } }] }, done: false }) + "\n");
    } else {
      res.write(JSON.stringify({ message: { role: "assistant", content: `结果：${toolResults.map((m: any) => `${m.tool_name}=${m.content}`).join(",")}` }, done: false }) + "\n");
    }
    res.end(JSON.stringify({ done: true }) + "\n");
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const saved = { ...config.ollama };
config.ollama.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  Object.assign(config.ollama, saved);
  server.close();
  db.close();
  env.cleanup();
});

test("Ollama 原生接口也走工具循环：tool_calls 的参数是对象，结果用 tool_name 发回", async () => {
  const messages: string[] = [];
  let terminal = "";
  const ctx: any = {
    taskId: "o1",
    runtimeKey: "o1",
    model: "qwen3:8b",
    workspacePath: process.cwd(),
    permissionMode: "full",
    planMode: false,
    mcpServers: [{ name: "agenthub-笔记", transport: "stdio", command: process.execPath, args: [path.join(import.meta.dirname, "fixtures", "fake-mcp-tools.cjs")] }],
    log: () => {},
    terminal: (text: string) => (terminal += text),
    agentMessage: (content: string) => messages.push(content),
    setStatus: () => {},
    setSessionKey: () => {},
  };
  await new OllamaAdapter().run(ctx, { text: "读笔记 b", images: [] });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].tools.length, 3);
  assert.deepEqual(bodies[1].messages.at(-2), { role: "assistant", content: "", tool_calls: [{ function: { name: "read_note", arguments: { name: "b" } } }] });
  assert.deepEqual(bodies[1].messages.at(-1), { role: "tool", content: "笔记内容：b", tool_name: "read_note" });
  assert.match(messages[0]!, /^结果：read_note=笔记内容：b[\s\S]*这一轮调用了工具：read_note/);
  assert.match(terminal, /【思考】[\s\S]*【调用工具】笔记 · read_note/);
  assert.match(bodies[0].messages[0].content, /这一轮你可以调用工具（来自：笔记）/);
});
