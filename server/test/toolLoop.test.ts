import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { openToolSet, runOpenAiTurn, streamOpenAiChat, toolsPrompt, usedToolsNote, type ToolHost } from "../src/adapters/toolLoop.ts";

// 假的 OpenAI 兼容接口：按 model 名决定怎么回，记下每次请求。
const requests: any[] = [];
const sse = (res: http.ServerResponse, chunks: object[]) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.end("data: [DONE]\n\n");
};
const toolCallChunks = (calls: Array<{ name: string; args: string }>) => [
  { choices: [{ delta: { reasoning_content: "想一想" } }] },
  ...calls.flatMap((call, index) => [
    { choices: [{ delta: { tool_calls: [{ index, id: `c${index}`, type: "function", function: { name: call.name, arguments: "" } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index, function: { arguments: call.args.slice(0, 5) } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index, function: { arguments: call.args.slice(5) } }] } }] },
  ]),
];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const json = JSON.parse(body);
    requests.push(json);
    const toolResults = json.messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
    if (json.model === "no-tools" && json.tools) {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "this model does not support tools" } }));
    }
    if (json.tools && json.model === "loop-forever") return sse(res, toolCallChunks([{ name: "read_note", args: '{"name":"again"}' }]));
    if (json.tools && !toolResults.length) {
      if (json.model === "writer") return sse(res, toolCallChunks([{ name: "write_note", args: '{"text":"hello"}' }, { name: "append_log", args: "{}" }]));
      if (json.model === "reader") return sse(res, toolCallChunks([{ name: "read_note", args: '{"name":"a"}' }]));
    }
    return sse(res, [{ choices: [{ delta: { content: `看到了：${toolResults.join(" | ") || "无"}` } }] }]);
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
after(() => server.close());

const fixture = path.join(import.meta.dirname, "fixtures", "fake-mcp-tools.cjs");
const spec = { name: "agenthub-笔记", transport: "stdio" as const, command: process.execPath, args: [fixture] };

function host(extra: Partial<ToolHost> = {}) {
  let terminal = "";
  const logs: string[] = [];
  const h: ToolHost = { log: (m) => logs.push(m), terminal: (t) => (terminal += t), workspacePath: "D:\\ws", ...extra };
  return { h, logs, terminal: () => terminal };
}

async function turn(model: string, h: ToolHost, maxSteps?: number) {
  requests.length = 0;
  const toolSet = await openToolSet(h, [spec]);
  try {
    const signal = new AbortController().signal;
    return {
      toolSet,
      result: await runOpenAiTurn({
        host: h,
        toolSet,
        messages: [{ role: "user", content: "帮我看看" }],
        signal,
        maxSteps,
        stream: (messages, tools) => streamOpenAiChat({ host: h, url, headers: {}, model, messages, tools, signal, httpError: (s, b) => new Error(`API 返回 ${s}: ${b}`) }),
      }),
    };
  } finally {
    toolSet.close();
  }
}

test("模型调用工具 → Xgent 去调 MCP → 结果发回模型 → 模型回答", async () => {
  const { h, terminal } = host({ permissionMode: "full" });
  const { result, toolSet } = await turn("reader", h);
  assert.equal(result.turn.content, "看到了：笔记内容：a");
  assert.deepEqual([...result.used], [["read_note", 1]]);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].tools.length, 3);
  const assistant = requests[1].messages.find((m: any) => m.role === "assistant");
  assert.deepEqual(assistant.tool_calls, [{ id: "c0", type: "function", function: { name: "read_note", arguments: '{"name":"a"}' } }]);
  assert.equal(assistant.reasoning_content, "想一想");
  assert.deepEqual(requests[1].messages.at(-1), { role: "tool", tool_call_id: "c0", content: "笔记内容：a" });
  assert.match(terminal(), /【调用工具】笔记 · read_note/);
  assert.match(toolsPrompt(toolSet, "D:\\ws") ?? "", /来自：笔记[\s\S]*D:\\ws/);
  assert.match(usedToolsNote(result.used), /read_note/);
});

test("受监督模式：会改动内容的工具先审批，拒绝后告诉模型；不破坏内容的直接调用", async () => {
  const approvals: string[] = [];
  const { h } = host({
    permissionMode: "supervised",
    requestApproval: async (input) => {
      approvals.push(input.command);
      return { decision: "deny", note: "先别写" };
    },
    setStatus: () => {},
  });
  const { result } = await turn("writer", h);
  assert.equal(approvals.length, 1);
  assert.match(approvals[0]!, /write_note[\s\S]*hello/);
  assert.match(result.turn.content, /用户拒绝了这次调用（先别写）[\s\S]*\| 已追加/);
});

test("完全访问不审批；计划模式只给只读工具", async () => {
  let asked = 0;
  const full = host({ permissionMode: "full", requestApproval: async () => (asked++, { decision: "approve", note: null }) });
  const { result } = await turn("writer", full.h);
  assert.equal(asked, 0);
  assert.equal(result.turn.content, "看到了：已写入：hello | 已追加");

  const plan = host({ planMode: true });
  const set = await openToolSet(plan.h, [spec]);
  set.close();
  assert.deepEqual(set.tools.map((tool) => tool.name), ["read_note"]);
});

test("接口不支持工具时退回不带工具再请求一次", async () => {
  const { h, logs } = host();
  const { result } = await turn("no-tools", h);
  assert.equal(result.turn.content, "看到了：无");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].tools, undefined);
  assert.ok(logs.some((line) => line.includes("不支持工具调用")));
});

test("调用次数到上限后不再给工具，让模型直接回答", async () => {
  const { h } = host({ permissionMode: "full" });
  const { result } = await turn("loop-forever", h, 2);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].tools, undefined);
  assert.match(requests[2].messages.at(-1).content, /已达上限 2 次/);
  assert.deepEqual([...result.used], [["read_note", 2]]);
});

test("MCP 连不上时跳过它，写日志，不影响这一轮", async () => {
  const { h, logs } = host();
  const set = await openToolSet(h, [{ name: "agenthub-坏的", transport: "stdio", command: process.execPath, args: ["-e", "process.exit(2)"] }]);
  assert.equal(set.tools.length, 0);
  assert.ok(logs.some((line) => line.includes("MCP「坏的」没连上")));
});
