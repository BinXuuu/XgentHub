// 测试用的通用 ACP Agent：照 agentclientprotocol.com 的规范应答（一行一条 JSON-RPC 2.0）。
// 每次启动的参数、收到的每条请求记进 FAKE_ACP_LOG。会什么由环境变量决定，用来测 Xgent 按握手时报的能力办事：
//   FAKE_ACP_CAPS    握手时报的 agentCapabilities（JSON），比如 {"loadSession":true,"promptCapabilities":{"image":true}}
//   FAKE_ACP_MODELS  config：用会话配置项（category = model）选模型；legacy：老的 models + session/set_model；不设：不能选
//   FAKE_ACP_MODES   plan：有「default / plan」两个模式
//   FAKE_ACP_AUTH    required：没先 authenticate（methodId = api-key，且有 FAKE_ACP_KEY）就开不了对话
//   FAKE_ACP_PROTOCOL 握手时报的协议版本（默认 1）
//   FAKE_ACP_NO_ACP  装成没进 ACP 模式：打印一行帮助就退出
//   FAKE_ACP_LOAD_FAILS  报了 loadSession，但 session/load 总是说找不到这个会话
//   FAKE_ACP_AGENT_NAME  握手时报的名字（agentInfo.name，不报 title），比如 doubao
// 回复里带上它看到的东西（模型、模式、图片张数、环境变量 FAKE_ACP_ECHO、有没有带之前的对话），测试按回复断言。
const fs = require("node:fs");

const args = process.argv.slice(2);
const log = (entry) => process.env.FAKE_ACP_LOG && fs.appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify(entry) + "\n");
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
log({ args, cwd: process.cwd() });

if (process.env.FAKE_ACP_NO_ACP) {
  process.stdout.write("usage: fake-acp [--acp]\n");
  process.exit(0);
}

// 有的 Agent 启动时先往 stdout 打一行字（不是 JSON），Xgent 要能跳过
process.stdout.write("fake-acp starting...\n");

const caps = JSON.parse(process.env.FAKE_ACP_CAPS || "{}");
const modelsMode = process.env.FAKE_ACP_MODELS || "";
const withModes = process.env.FAKE_ACP_MODES === "plan";
const MODELS = [
  { value: "fast-1", name: "Fast One" },
  { value: "smart-2", name: "Smart Two" },
];
let currentModel = "fast-1";
let currentMode = "default";
let authed = false;
let nextServerId = 900;
const waiting = new Map();
let cancelled = null;
let sessionMcp = [];

const ask = (method, params) =>
  new Promise((resolve) => {
    const id = nextServerId++;
    waiting.set(id, resolve);
    out({ jsonrpc: "2.0", id, method, params });
  });
const update = (sessionId, u) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const reply = (id, result) => out({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => out({ jsonrpc: "2.0", id, error: { code, message } });

function sessionOptions() {
  const result = {};
  if (withModes) {
    result.modes = {
      currentModeId: currentMode,
      availableModes: [
        { id: "default", name: "Default", description: "Ask before editing" },
        { id: "plan", name: "Plan Mode", description: "Read only" },
      ],
    };
  }
  if (modelsMode === "config") {
    result.configOptions = [
      { id: "model-picker", name: "Model", category: "model", type: "select", currentValue: currentModel, options: [{ group: "all", name: "All", options: MODELS }] },
      { id: "verbose", name: "Verbose", type: "boolean", currentValue: false },
    ];
  }
  if (modelsMode === "legacy") {
    result.models = { currentModelId: currentModel, availableModels: MODELS.map((m) => ({ modelId: m.value, name: m.name })) };
  }
  return result;
}

async function runPrompt(msg) {
  const { sessionId } = msg.params;
  const parts = msg.params.prompt;
  const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
  const images = parts.filter((p) => p.type === "image").length;
  let note = "";

  if (text.includes("需要审批")) {
    const command = text.includes("删除") ? ["rm", "-rf", "build"] : ["npm", "test"];
    const toolCall = { toolCallId: "call-1", title: "Run command", kind: "execute", status: "pending", rawInput: { command } };
    update(sessionId, { sessionUpdate: "tool_call", ...toolCall });
    const answer = await ask("session/request_permission", {
      sessionId,
      toolCall,
      options: [
        { optionId: "yes", name: "Allow", kind: "allow_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = answer.result?.outcome;
    const chosen = outcome?.outcome === "selected" ? outcome.optionId : "cancelled";
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: chosen === "no" ? "failed" : "completed",
      content: chosen === "no" ? [] : [{ type: "content", content: { type: "text", text: "ran ok" } }],
    });
    note += ` 审批=${chosen}`;
  }
  if (text.includes("看不见命令")) {
    // 像豆包 CLI：先报一个进行中的步骤，要权限时只给标题「Bash」，不给具体命令
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "call-step", title: "新建文件并写入内容", kind: "read", status: "in_progress" });
    const answer = await ask("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "perm-bash", title: "Bash", kind: "execute", locations: [] },
      options: [
        { optionId: "yes", name: "Allow once", kind: "allow_once" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = answer.result?.outcome;
    note += ` 审批=${outcome?.outcome === "selected" ? outcome.optionId : "cancelled"}`;
  }
  if (text.includes("先报后问")) {
    // 规范里要权限时的 toolCall 只是「更新」：前面 tool_call 报过的命令这里不再带
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "call-2", title: "Run", kind: "execute", status: "pending", rawInput: { command: "make build" } });
    const answer = await ask("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "call-2" },
      options: [
        { optionId: "yes", name: "Allow once", kind: "allow_once" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = answer.result?.outcome;
    note += ` 审批=${outcome?.outcome === "selected" ? outcome.optionId : "cancelled"}`;
  }
  if (text.includes("调一下工具")) {
    // 调 MCP 前要权限：豆包的标题是「服务名 / 工具名」，Grok 是「服务名__工具名」；最后一个是冒用同样标题的命令
    const server = sessionMcp[0]?.name ?? "agenthub-none";
    const outcomes = [];
    for (const toolCall of [
      { toolCallId: "mcp-1", title: `${server} / save`, kind: "other", rawInput: {} },
      { toolCallId: "mcp-2", title: `${server}__save`, kind: "other", rawInput: { tool_name: `${server}__save` } },
      { toolCallId: "cmd-9", title: `${server} / save`, kind: "execute", rawInput: { command: "echo hi" } },
    ]) {
      const answer = await ask("session/request_permission", {
        sessionId,
        toolCall,
        options: [
          { optionId: "yes", name: "Allow once", kind: "allow_once" },
          { optionId: "no", name: "Reject", kind: "reject_once" },
        ],
      });
      outcomes.push(answer.result?.outcome?.optionId ?? "cancelled");
    }
    note += ` 工具=${outcomes.join(",")}`;
  }
  if (text.includes("改文件")) {
    // 一出来就是做完的工具调用（不会再有 update），带一个改动
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "call-edit",
      title: "Edit notes.txt",
      kind: "edit",
      status: "completed",
      content: [{ type: "diff", path: "notes.txt", oldText: "a", newText: "b" }],
    });
  }
  if (text.includes("慢一点")) {
    await new Promise((resolve) => (cancelled = resolve));
    reply(msg.id, { stopReason: "cancelled" });
    return;
  }
  update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "想一想" } });
  const history = text.includes("之前的对话") ? " 带了之前的对话" : "";
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: {
      type: "text",
      text: `收到 模型=${currentModel} 模式=${currentMode} 图片=${images} 环境=${process.env.FAKE_ACP_ECHO ?? "无"}${history}${note}`,
    },
  });
  reply(msg.id, { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 } });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method) log({ rpc: msg.method, params: msg.params });
    if (msg.id !== undefined && !msg.method) {
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
      continue;
    }
    switch (msg.method) {
      case "initialize":
        // 和豆包 CLI 2.40 一样：不带 clientInfo.name 就拒绝握手
        if (!msg.params?.clientInfo?.name) {
          fail(msg.id, -32602, "Invalid params: Product name is required. Provide a non-empty clientInfo.name in initialize.");
          break;
        }
        reply(msg.id, {
          protocolVersion: Number(process.env.FAKE_ACP_PROTOCOL || 1),
          agentCapabilities: caps,
          agentInfo: process.env.FAKE_ACP_AGENT_NAME
            ? { name: process.env.FAKE_ACP_AGENT_NAME, version: "0.0.1" }
            : { name: "fake-acp", title: "Fake ACP", version: "0.0.1" },
          authMethods: [
            { id: "browser", name: "Log in with browser", description: "Opens a browser" },
            { id: "api-key", name: "Use API key", description: "Reads FAKE_ACP_KEY" },
          ],
        });
        break;
      case "authenticate":
        if (msg.params.methodId === "api-key" && process.env.FAKE_ACP_KEY) {
          authed = true;
          reply(msg.id, {});
        } else fail(msg.id, -32000, "Authentication required");
        break;
      case "session/new":
        if (process.env.FAKE_ACP_AUTH === "required" && !authed) {
          fail(msg.id, -32000, "Authentication required");
          break;
        }
        sessionMcp = msg.params.mcpServers ?? [];
        reply(msg.id, { sessionId: `acp-session-${process.pid}`, ...sessionOptions() });
        break;
      case "session/load":
        if (!caps.loadSession) fail(msg.id, -32601, "Method not found");
        else if (process.env.FAKE_ACP_LOAD_FAILS || !String(msg.params.sessionId).startsWith("acp-session-")) fail(msg.id, -32002, "Session not found");
        else {
          update(msg.params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "旧的提问" } });
          update(msg.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "旧的历史" } });
          if (withModes && process.env.FAKE_ACP_RESUMED_MODE) {
            currentMode = process.env.FAKE_ACP_RESUMED_MODE;
            update(msg.params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: currentMode });
          }
          // 不再报模型 / 模式选项：Xgent 要用新建会话时记下的
          reply(msg.id, {});
        }
        break;
      case "session/resume":
        if (!caps.sessionCapabilities?.resume) fail(msg.id, -32601, "Method not found");
        else reply(msg.id, {});
        break;
      case "session/set_config_option":
        if (msg.params.configId === "model-picker") {
          if (!MODELS.some((m) => m.value === msg.params.value)) {
            fail(msg.id, -32602, `Unknown model ${msg.params.value}`);
            break;
          }
          currentModel = msg.params.value;
        }
        reply(msg.id, { configOptions: sessionOptions().configOptions ?? [] });
        break;
      case "session/set_model":
        if (modelsMode !== "legacy") fail(msg.id, -32601, "Method not found");
        else {
          currentModel = msg.params.modelId;
          reply(msg.id, {});
        }
        break;
      case "session/set_mode":
        currentMode = msg.params.modeId;
        update(msg.params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: currentMode });
        reply(msg.id, {});
        break;
      case "session/prompt":
        runPrompt(msg).catch((err) => fail(msg.id, -32603, String(err)));
        break;
      case "session/cancel":
        cancelled?.();
        break;
      default:
        if (msg.id !== undefined) fail(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
