// 测试用的假 codex CLI：把每次启动时的参数和 CODEX_HOME 记进 FAKE_CODEX_LOG，
// `exec` 时按真实 `codex exec --json` 的事件格式回一句话，用来确认不同账号各自带上了自己的账号目录。
const fs = require("node:fs");

const args = process.argv.slice(2);
if (process.env.FAKE_CODEX_LOG) {
  fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ args, codexHome: process.env.CODEX_HOME ?? null }) + "\n");
}
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
// 名字里带 broken 的 MCP 装成起不来：标了 required 时和真 codex 0.162 一样，整个对话建不起来。
const requiredFailure = (names) =>
  `error creating thread: Fatal error: Failed to initialize session: required MCP servers failed to initialize: ${names.map((n) => `${n}: program not found`).join("; ")}`;

if (args[0] === "app-server") {
  // 按真实 `codex app-server`（0.162 实测）的 JSON-RPC 格式应答。FAKE_CODEX_NO_APP_SERVER=1 时装成老版本：没有这个命令。
  if (process.env.FAKE_CODEX_NO_APP_SERVER) {
    process.stderr.write("error: unrecognized subcommand 'app-server'\n");
    process.exit(2);
  }
  const logRpc = (entry) => process.env.FAKE_CODEX_LOG && fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(entry) + "\n");
  let nextServerId = 1000;
  const waiting = new Map();
  let wakeSlowTurn = null;
  const ask = (method, params) =>
    new Promise((resolve) => {
      const id = nextServerId++;
      waiting.set(id, resolve);
      out({ jsonrpc: "2.0", id, method, params });
    });
  const notify = (method, params) => out({ jsonrpc: "2.0", method, params });
  const runTurn = async (threadId, text) => {
    const turnId = "fake-turn";
    let note = "";
    if (text.includes("需要审批")) {
      notify("item/started", { threadId, turnId, item: { type: "commandExecution", id: "cmd-1", command: "rm -rf build", status: "inProgress" } });
      const reply = await ask("item/commandExecution/requestApproval", { kind: "command", threadId, turnId, itemId: "cmd-1", command: "rm -rf build", cwd: process.cwd() });
      const declined = reply.result?.decision === "decline";
      notify("item/completed", { threadId, turnId, item: { type: "commandExecution", id: "cmd-1", command: "rm -rf build", status: declined ? "declined" : "completed", aggregatedOutput: declined ? null : "removed", exitCode: declined ? null : 0 } });
      note = ` 审批=${reply.result?.decision}`;
    }
    if (text.includes("问我")) {
      // 计划模式下 Codex 会停下来问（item/tool/requestUserInput），回答原样写进回复里方便测试核对。
      const reply = await ask("item/tool/requestUserInput", {
        threadId, turnId, itemId: "ask-1", isBlocking: true, autoResolutionMs: null,
        questions: [{ id: "color", header: "颜色", question: "喜欢哪个颜色？", isOther: true, isSecret: false, options: [{ label: "红", description: "暖色" }, { label: "蓝", description: "冷色" }] }],
      });
      note += ` 回答=${JSON.stringify(reply.result)}`;
    }
    if (text.includes("填表")) {
      const reply = await ask("mcpServer/elicitation/request", {
        threadId, turnId, serverName: "deploy", mode: "form", _meta: null, message: "部署前要确认几项",
        requestedSchema: {
          type: "object",
          properties: {
            port: { type: "integer", title: "端口" },
            env: { type: "string", title: "环境", enum: ["dev", "prod"], enumNames: ["开发", "正式"] },
            confirm: { type: "boolean", title: "确认部署" },
          },
          required: ["port"],
        },
      });
      note += ` 表单=${JSON.stringify(reply.result)}`;
    }
    if (text.includes("带选项")) {
      // 平时 Codex 不停下来问，而是把问题放进回复里（delivery: async）。
      notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: "m0", text: "选哪个？ A 还是 B", delivery: "async", questions: [{ title: "选哪个？", options: ["A", "B"] }] } });
    }
    if (text.includes("改文件")) {
      const file = require("node:path").join(process.cwd(), "made-by-codex.txt");
      notify("item/started", { threadId, turnId, item: { type: "fileChange", id: "fc-1", status: "inProgress", changes: [{ path: file, kind: { type: "add" }, diff: "hello\n" }] } });
      fs.writeFileSync(file, "hello\n");
      notify("item/completed", { threadId, turnId, item: { type: "fileChange", id: "fc-1", status: "completed", changes: [{ path: file, kind: { type: "add" }, diff: "hello\n" }] } });
    }
    notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: "m1", text: `来自 ${process.env.CODEX_HOME ?? "默认目录"}${note}` } });
    notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { last: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 7 }, total: {} } });
    // 慢一点：一直等，直到被停止或收到插话（turn/steer）
    if (text.includes("慢一点")) await new Promise((resolve) => {
      wakeSlowTurn = resolve;
      setTimeout(resolve, 60_000);
    });
    notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", error: null, items: [] } });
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
      if (msg.id === undefined) continue; // initialized 之类的通知
      logRpc({ rpc: msg.method, params: msg.params, codexHome: process.env.CODEX_HOME ?? null });
      const reply = (result) => out({ jsonrpc: "2.0", id: msg.id, result });
      // 接旧对话用的几个接口：内容来自 FAKE_CODEX_THREADS 指向的 JSON（{ threads, turns }）
      const history = process.env.FAKE_CODEX_THREADS ? JSON.parse(fs.readFileSync(process.env.FAKE_CODEX_THREADS, "utf8")) : { threads: [], turns: {} };
      const known = () => history.threads.find((thread) => thread.id === msg.params.threadId);
      const missing = () => out({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: `no rollout found for thread id ${msg.params.threadId}` } });
      if (msg.method === "initialize") reply({ userAgent: "fake" });
      else if (msg.method === "thread/list") reply({ data: history.threads, nextCursor: null });
      else if (msg.method === "thread/read") known() ? reply({ thread: known() }) : missing();
      else if (msg.method === "thread/turns/list") reply({ data: history.turns[msg.params.threadId] ?? [], nextCursor: null });
      else if (msg.method === "thread/fork") known() ? reply({ thread: { id: "forked-thread", forkedFromId: msg.params.threadId }, model: "gpt-fake" }) : missing();
      else if (msg.method === "thread/start" || msg.method === "thread/resume") {
        const broken = Object.entries(msg.params.config ?? {})
          .filter(([key, value]) => key.startsWith("mcp_servers.") && key.includes("broken") && value.required)
          .map(([key]) => key.slice("mcp_servers.".length));
        if (broken.length) out({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: requiredFailure(broken) } });
        else reply({ thread: { id: msg.params.threadId ?? "fake-thread" }, model: "gpt-fake" });
      }
      else if (msg.method === "turn/start") {
        reply({ turn: { id: "fake-turn", status: "inProgress", items: [] } });
        const text = (msg.params.input ?? []).map((part) => part.text ?? "").join("\n");
        void runTurn(msg.params.threadId, text);
      } else if (msg.method === "turn/steer") {
        if (msg.params.expectedTurnId !== "fake-turn") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "expectedTurnId does not match the active turn" } });
          continue;
        }
        reply({ turnId: "fake-turn" });
        const steerText = (msg.params.input ?? []).map((part) => part.text ?? "").join(" ");
        notify("item/completed", { threadId: msg.params.threadId, turnId: "fake-turn", item: { type: "agentMessage", id: "m-steer", text: `收到插话：${steerText}` } });
        wakeSlowTurn?.();
      } else if (msg.method === "turn/interrupt") {
        reply({});
        notify("turn/completed", { threadId: msg.params.threadId, turn: { id: "fake-turn", status: "interrupted", error: null, items: [] } });
      } else out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown" } });
    }
  });
  process.stdin.on("end", () => process.exit(0));
} else if (args[0] === "exec") {
  let input = "";
  process.stdin.on("data", (chunk) => (input += chunk.toString("utf8")));
  process.stdin.on("end", () => {
    const broken = args.map((arg) => /^mcp_servers\.([^.]*broken[^.]*)\.required=true$/.exec(arg)?.[1]).filter(Boolean);
    if (broken.length) {
      process.stderr.write(`Error: thread/start: thread/start failed: ${requiredFailure(broken)} (code -32603)\n`, () => process.exit(1));
      return;
    }
    // 像真 codex 一样：退出后还留着一个占住管道的后台进程（真的那个是启动时同步插件库的 git）。
    if (process.env.FAKE_CODEX_LINGER) {
      const lingering = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit", detached: true });
      fs.writeFileSync(process.env.FAKE_CODEX_LINGER, String(lingering.pid));
      lingering.unref();
    }
    // 续接时和真的一样回报被续接的那个对话编号
    out({ type: "thread.started", thread_id: args[1] === "resume" ? args.at(-2) : "fake-thread" });
    out({ type: "turn.started" });
    out({ type: "item.completed", item: { type: "agent_message", text: `来自 ${process.env.CODEX_HOME ?? "默认目录"}` } });
    out({ type: "turn.completed" });
    process.exit(0);
  });
} else if (args[0] === "mcp" && args[1] === "list") {
  // FAKE_CODEX_MCP_LIST 指向一个 JSON 文件，内容按真实 `codex mcp list --json` 的格式写。
  const file = process.env.FAKE_CODEX_MCP_LIST;
  process.stdout.write(file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "[]");
  process.exit(0);
} else if (args[0] === "login" && args[1] === "status") {
  process.stdout.write("Not logged in\n");
  process.exit(1);
} else {
  process.exit(0);
}
