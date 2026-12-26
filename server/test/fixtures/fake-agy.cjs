// 测试用的假 agy：`acp` 按真实 `agy acp`（1.5.14 实测）的 JSON-RPC 格式应答；`-p` 按老的 stream-json 回一句话。
// 每次启动的参数、收到的每条请求记进 FAKE_AGY_LOG。FAKE_AGY_NO_ACP=1 时装成没有 acp 的老版本。
const fs = require("node:fs");

const args = process.argv.slice(2);
const log = (entry) => process.env.FAKE_AGY_LOG && fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(entry) + "\n");
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
log({ args });

if (args[0] === "acp") {
  if (process.env.FAKE_AGY_NO_ACP) {
    process.stderr.write("Error: unknown command \"acp\" for \"agy\"\n");
    process.exit(2);
  }
  let nextServerId = 500;
  const waiting = new Map();
  const ask = (method, params) =>
    new Promise((resolve) => {
      const id = nextServerId++;
      waiting.set(id, resolve);
      out({ jsonrpc: "2.0", id, method, params });
    });
  const update = (sessionId, u) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
  let cancelled = null;

  const runPrompt = async (msg) => {
    const { sessionId } = msg.params;
    const text = msg.params.prompt.map((p) => p.text ?? `[${p.type}:${p.mimeType}]`).join("\n");
    let note = "";
    if (text.includes("模拟账号验证")) {
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Verification Required" } });
      out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text.includes("需要审批")) {
      const command = text.includes("删除") ? "rm -rf build" : "npm test";
      const toolCall = { toolCallId: "call-1", name: "run_command", kind: "execute", title: command, status: "pending", rawInput: { CommandLine: command, toolSummary: "跑一下" } };
      update(sessionId, { sessionUpdate: "tool_call", ...toolCall, status: "in_progress" });
      const reply = await ask("session/request_permission", {
        sessionId,
        toolCall,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
      const chosen = reply.result?.outcome?.optionId ?? "cancelled";
      update(sessionId, { sessionUpdate: "tool_call_update", ...toolCall, status: chosen === "allow" ? "completed" : "failed", content: chosen === "allow" ? [{ type: "content", content: { type: "text", text: "ran ok" } }] : [] });
      note = ` 审批=${chosen}`;
      // 真 agy 被拒绝后常常一句话不说就结束这一轮。
      if (chosen === "deny" && text.includes("沉默")) {
        out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }
    }
    if (text.includes("慢一点")) {
      await new Promise((resolve) => (cancelled = resolve));
      out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
      return;
    }
    update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "想一想" } });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `完成${note}` } });
    if (text.includes("[image:image/png]")) update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " 收到图片" } });
    out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 7, cachedReadTokens: 40, cachedWriteTokens: 0, totalTokens: 147 } } });
  };

  let buffer = "";
  process.stdin.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && !msg.method) {
        waiting.get(msg.id)?.(msg);
        waiting.delete(msg.id);
        continue;
      }
      log({ rpc: msg.method, params: msg.params });
      if (msg.method === "session/cancel") {
        cancelled?.();
        continue;
      }
      if (msg.id === undefined) continue;
      const reply = (result) => out({ jsonrpc: "2.0", id: msg.id, result });
      // 豆包 CLI 2.40 起握手不带 clientInfo.name 就拒绝（fake-doubao 打开这个检查）
      if (msg.method === "initialize" && process.env.FAKE_AGY_REQUIRE_CLIENT_INFO && !msg.params?.clientInfo?.name)
        out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid params: Product name is required. Provide a non-empty clientInfo.name in initialize." } });
      else if (msg.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } });
      else if (msg.method === "session/new") reply({ sessionId: "fake-session", models: { currentModelId: "gemini-fake" } });
      else if (msg.method === "session/load") {
        update(msg.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "旧的历史" } });
        reply({});
      } else if (msg.method === "session/set_model") {
        if (msg.params.modelId === "bad-model") out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown model ID: bad-model" } });
        else reply({});
      } else if (msg.method === "session/prompt") void runPrompt(msg);
      else out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown" } });
    }
  });
  process.stdin.on("end", () => process.exit(0));
} else if (args.includes("-p")) {
  out({ event: "init", conversation_id: "conv-p", init: { model: "gemini-fake" } });
  out({ event: "result", result: { status: "SUCCESS", response: "来自 -p", conversation_id: "conv-p" } });
  process.exit(0);
} else {
  process.exit(0);
}
