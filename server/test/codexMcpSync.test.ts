import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("codex-mcp-sync");
const home = path.join(env.root, "codex-home");
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-test-0000" }));
process.env.CODEX_HOME = home;
process.env.CODEX_ACCOUNTS_DIR = path.join(env.root, "codex-accounts");

const fakeScript = path.resolve(import.meta.dirname, "fixtures", "fake-codex.cjs");
const logFile = path.join(env.root, "codex-calls.jsonl");
const listFile = path.join(env.root, "mcp-list.json");
const shim = path.join(env.root, process.platform === "win32" ? "fake-codex.cmd" : "fake-codex.sh");
if (process.platform === "win32") fs.writeFileSync(shim, `@"${process.execPath}" "${fakeScript}" %*\r\n`);
else fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
process.env.CODEX_BIN = shim;
process.env.FAKE_CODEX_LOG = logFile;
process.env.FAKE_CODEX_MCP_LIST = listFile;

const { db } = await import("../src/db/index.ts");
const { safeMcpName } = await import("../src/adapters/mcpNames.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { createMcpServer } = await import("../src/services/mcpServerService.ts");
const { createRole, roleAgentId } = await import("../src/services/roleService.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const { listTaskRuns } = await import("../src/services/coreModelService.ts");

after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 500));
  await waitForSnapshotsIdle();
  db.close();
  env.cleanup();
});

const logLines = (): any[] => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
/** 每次 thread/start 带的 config 覆盖（app-server 模式下 MCP 就挂在这里）。 */
const threadConfigs = () => logLines().filter((entry) => entry.rpc === "thread/start").map((entry) => entry.params.config as Record<string, any>);

const mcpAdds = () => logLines().map((entry) => entry.args as string[] | undefined).filter((args): args is string[] => Boolean(args) && args![0] === "mcp" && args![1] === "add");

async function runRoleTask(agentId: string, title: string) {
  const dir = path.join(env.root, `ws-${title}`);
  fs.mkdirSync(dir, { recursive: true });
  const workspace = createWorkspace({ name: title, path: dir, allowedAgentKinds: [] });
  const task = taskManager.createTask({ agentId, workspaceId: workspace.id, title, prompt: "检查一下", permissionMode: "supervised", actor: "test" });
  await waitFor(() => (taskManager.getTask(task.id)?.status === "review" && listTaskRuns(task.id).at(-1)?.finishedAt ? true : null), {
    timeoutMs: 15_000,
    description: `${title} to finish`,
  });
}

test("app-server: MCP is passed to this conversation only (thread config), paths with spaces stay whole, nothing is written to config.toml", async () => {
  const mcp = createMcpServer({
    name: "demo desk",
    transport: "stdio",
    command: "C:\\Program Files\\nodejs\\node.exe",
    args: ["D:\\工具\\示例桥接\\dist\\mcp-stdio.js"],
    env: { DESK_TOKEN_FILE: "D:\\工具\\示例桥接\\data\\token" },
  });
  const role = createRole({ name: "值班台", baseAgentId: "codex", baseAgentKind: "codex", mcpServerIds: [mcp.id] });
  const before = { adds: mcpAdds().length, starts: threadConfigs().length };

  await runRoleTask(roleAgentId(role.id), "per-thread");
  const config = threadConfigs().slice(before.starts).at(-1)!;
  assert.deepEqual(config["mcp_servers.agenthub-demo-desk"], {
    command: "C:\\Program Files\\nodejs\\node.exe",
    args: ["D:\\工具\\示例桥接\\dist\\mcp-stdio.js"],
    required: true,
    env: { DESK_TOKEN_FILE: "D:\\工具\\示例桥接\\data\\token" },
  });
  assert.equal(mcpAdds().length, before.adds, "no `codex mcp add` in app-server mode");
});

test("app-server: an HTTP MCP that needs OAuth login is left out (Codex would open a browser and wait), the open one is passed with its URL", async () => {
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.url === "/locked") {
        res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource"' }).end();
        return;
      }
      const message = body ? JSON.parse(body) : {};
      if (message.id === undefined) return void res.writeHead(202).end();
      const result = message.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "open" } } : {};
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const locked = createMcpServer({ name: "locked2", transport: "http", url: `http://127.0.0.1:${port}/locked` });
    const open = createMcpServer({ name: "open2", transport: "http", url: `http://127.0.0.1:${port}/open`, headers: { "X-Team": "blue" } });
    const role = createRole({ name: "http2", baseAgentId: "codex", baseAgentKind: "codex", mcpServerIds: [locked.id, open.id] });
    const starts = threadConfigs().length;

    await runRoleTask(roleAgentId(role.id), "http2");
    const config = threadConfigs().slice(starts).at(-1)!;
    assert.deepEqual(config["mcp_servers.agenthub-open2"], { url: `http://127.0.0.1:${port}/open`, required: true, http_headers: { "X-Team": "blue" } });
    assert.equal(config["mcp_servers.agenthub-locked2"], undefined);
    const task = taskManager.listTasks().find((item) => item.title === "http2")!;
    const logs = taskManager.listEvents(task.id).filter((event) => event.type === "log").map((event) => String((event.payload as { message?: string }).message));
    assert.ok(logs.some((message) => message.includes("「agenthub-locked2」要先登录授权")), logs.join("\n"));
  } finally {
    server.close();
  }
});

test("exec fallback (Codex without app-server): a same-name Codex MCP entry with the wrong command is re-registered, and paths with spaces stay whole", async () => {
  process.env.FAKE_CODEX_NO_APP_SERVER = "1";
  try {
    await execFallbackReRegisters();
  } finally {
    delete process.env.FAKE_CODEX_NO_APP_SERVER;
  }
});

async function execFallbackReRegisters() {
  const mcp = createMcpServer({
    name: "demo bridge",
    transport: "stdio",
    command: "C:\\Program Files\\nodejs\\node.exe",
    args: ["D:\\工具\\示例桥接\\dist\\mcp-stdio.js"],
    env: { BRIDGE_TOKEN_FILE: "D:\\工具\\示例桥接\\data\\token" },
  });
  const role = createRole({ name: "助手", baseAgentId: "codex", baseAgentKind: "codex", mcpServerIds: [mcp.id] });
  // 以前写坏的条目：名字一样，但 command 在空格处被拆开了。
  fs.writeFileSync(
    listFile,
    JSON.stringify([
      {
        name: "agenthub-demo-bridge",
        transport: { type: "stdio", command: '"C:\\Program', args: ['Files\\nodejs\\node.exe"', "D:\\工具\\示例桥接\\dist\\mcp-stdio.js"], env: { BRIDGE_TOKEN_FILE: "D:\\工具\\示例桥接\\data\\token" } },
      },
    ])
  );

  await runRoleTask(roleAgentId(role.id), "first");
  assert.deepEqual(mcpAdds(), [
    ["mcp", "add", "agenthub-demo-bridge", "--env", "BRIDGE_TOKEN_FILE=D:\\工具\\示例桥接\\data\\token", "--", "C:\\Program Files\\nodejs\\node.exe", "D:\\工具\\示例桥接\\dist\\mcp-stdio.js"],
  ]);

  const first = taskManager.listTasks().find((item) => item.title === "first")!;
  const logs = taskManager.listEvents(first.id).filter((event) => event.type === "log").map((event) => String((event.payload as { message?: string }).message));
  assert.ok(logs.some((message) => message.includes("Codex app-server 用不了") && message.includes("改用 codex exec")), logs.join("\n"));

  // 注册好之后同一个进程里不再重复 add。
  await runRoleTask(roleAgentId(role.id), "second");
  assert.equal(mcpAdds().length, 1);
}

test("exec fallback: an HTTP MCP that needs OAuth login is skipped instead of running `codex mcp add` (which would open a browser and wait 5 minutes)", async () => {
  process.env.FAKE_CODEX_NO_APP_SERVER = "1";
  try {
    await execFallbackSkipsOAuth();
  } finally {
    delete process.env.FAKE_CODEX_NO_APP_SERVER;
  }
});

async function execFallbackSkipsOAuth() {
  const http = await import("node:http");
  // 一个要登录的（401），一个能直接握手的。
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.url === "/locked") {
        res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource"' }).end();
        return;
      }
      const message = body ? JSON.parse(body) : {};
      if (message.id === undefined) return void res.writeHead(202).end();
      const result = message.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "open" } } : {};
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const locked = createMcpServer({ name: "locked", transport: "http", url: `http://127.0.0.1:${port}/locked` });
    const open = createMcpServer({ name: "open", transport: "http", url: `http://127.0.0.1:${port}/open` });
    const role = createRole({ name: "http", baseAgentId: "codex", baseAgentKind: "codex", mcpServerIds: [locked.id, open.id] });
    fs.writeFileSync(listFile, "[]");
    const before = mcpAdds().length;

    await runRoleTask(roleAgentId(role.id), "http");
    assert.deepEqual(mcpAdds().slice(before), [["mcp", "add", "agenthub-open", "--url", `http://127.0.0.1:${port}/open`]]);
    const task = taskManager.listTasks().find((item) => item.title === "http")!;
    const logs = taskManager.listEvents(task.id).filter((event) => event.type === "log").map((event) => String((event.payload as { message?: string }).message));
    assert.ok(logs.some((message) => message.includes("「agenthub-locked」要先登录授权") && message.includes("已跳过")), logs.join("\n"));
  } finally {
    server.close();
  }
}

test("Chinese-named MCPs reach Codex under distinct English aliases, on both the app-server and the exec path", async () => {
  const make = (name: string) => createMcpServer({ name, transport: "stdio", command: "node", args: [`${name}.js`] });
  const [first, second] = [make("分步思考"), make("长期记忆")];
  const role = createRole({ name: "记事员", baseAgentId: "codex", baseAgentKind: "codex", mcpServerIds: [first.id, second.id] });
  const starts = threadConfigs().length;

  await runRoleTask(roleAgentId(role.id), "chinese-names");
  const config = threadConfigs().slice(starts).at(-1)!;
  const keys = Object.keys(config).filter((key) => key.startsWith("mcp_servers."));
  assert.equal(keys.length, 2, keys.join(", "));
  for (const key of keys) assert.match(key, /^mcp_servers\.agenthub-[0-9a-f]{8}$/);
  assert.deepEqual(keys.map((key) => config[key].args[0]).sort(), ["分步思考.js", "长期记忆.js"]);
  const task = taskManager.listTasks().find((item) => item.title === "chinese-names")!;
  const logs = taskManager.listEvents(task.id).filter((event) => event.type === "log").map((event) => String((event.payload as { message?: string }).message));
  assert.ok(logs.some((message) => message.includes("已挂载 MCP") && message.includes("agenthub-分步思考")), logs.join("\n"));

  const adds = mcpAdds().length;
  process.env.FAKE_CODEX_NO_APP_SERVER = "1";
  try {
    await runRoleTask(roleAgentId(role.id), "chinese-names-exec");
  } finally {
    delete process.env.FAKE_CODEX_NO_APP_SERVER;
  }
  assert.deepEqual(mcpAdds().slice(adds).map((args) => `mcp_servers.${args[2]}`).sort(), keys.sort());
});

test("chat (codex exec): only attached MCPs that really got into Codex are pre-approved", async () => {
  const { getAdapter } = await import("../src/adapters/registry.ts");
  const { resolveMcpServers } = await import("../src/services/mcpServerService.ts");
  const http = await import("node:http");
  const server = http.createServer((_req, res) => res.writeHead(401, { "www-authenticate": "Bearer" }).end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    // 要登录的 HTTP MCP 没注册进 Codex：给它单独加一条审批设置，Codex 会因为缺命令/地址起不来
    const locked = createMcpServer({ name: "chat locked", transport: "http", url: `http://127.0.0.1:${port}/locked` });
    const notes = createMcpServer({ name: "聊天笔记", transport: "stdio", command: "node", args: ["notes.js"] });
    const servers = resolveMcpServers([locked.id, notes.id]);
    fs.writeFileSync(listFile, "[]");
    await getAdapter("codex")!.ask!("记一下", { mcpServers: servers });
    const exec = logLines().map((entry) => entry.args as string[] | undefined).filter((args) => args?.[0] === "exec").at(-1)!;
    const overrides = exec.filter((_, i) => exec[i - 1] === "-c");
    const name = safeMcpName(servers[1]!.name);
    assert.deepEqual(overrides, [`mcp_servers.${name}.default_tools_approval_mode=approve`, `mcp_servers.${name}.required=true`]);
  } finally {
    server.close();
  }
});

// Codex 默认只等约 1 秒，勾上的 MCP 要标 required 才会等它启动完；其中一个起不来时 Codex 整个对话建不起来。
async function brokenAndSlow(tag: string) {
  const { resolveMcpServers } = await import("../src/services/mcpServerService.ts");
  const slow = createMcpServer({ name: `慢服务 ${tag}`, transport: "stdio", command: "node", args: ["slow.js"] });
  const broken = createMcpServer({ name: `broken ${tag}`, transport: "stdio", command: "node", args: ["broken.js"] });
  const [slowName, brokenName] = resolveMcpServers([slow.id, broken.id]).map((server) => safeMcpName(server.name)) as [string, string];
  const role = createRole({ name: tag, baseAgentId: "codex", baseAgentKind: "codex", mcpServerIds: [slow.id, broken.id] });
  return { slow, broken, slowName, brokenName, agentId: roleAgentId(role.id) };
}

const taskLogs = (title: string) => {
  const task = taskManager.listTasks().find((item) => item.title === title)!;
  return taskManager.listEvents(task.id).filter((event) => event.type === "log").map((event) => String((event.payload as { message?: string }).message)).join("\n");
};

test("app-server: an attached MCP that fails to start is dropped from the wait list and the task still runs", async () => {
  const { slowName, brokenName, agentId } = await brokenAndSlow("app");
  const before = threadConfigs().length;
  await runRoleTask(agentId, "broken-app");
  const [first, retry, ...more] = threadConfigs().slice(before);
  assert.equal(more.length, 0, "only one retry");
  assert.equal(first![`mcp_servers.${brokenName}`].required, true);
  assert.equal(retry![`mcp_servers.${brokenName}`].required, undefined);
  assert.equal(retry![`mcp_servers.${slowName}`].required, true, "the healthy one is still waited for");
  assert.match(taskLogs("broken-app"), /MCP 「agenthub-[^」]*broken[^」]*」没启动起来/);
});

test("chat and exec fallback: the same — one retry without requiring the broken MCP", async () => {
  const { getAdapter } = await import("../src/adapters/registry.ts");
  const { resolveMcpServers } = await import("../src/services/mcpServerService.ts");
  const execCalls = () => logLines().map((entry) => entry.args as string[] | undefined).filter((args): args is string[] => args?.[0] === "exec");
  const requiredIn = (args: string[]) => args.filter((arg) => arg.endsWith(".required=true"));
  fs.writeFileSync(listFile, "[]");

  const chat = await brokenAndSlow("chat");
  let before = execCalls().length;
  const reply = await getAdapter("codex")!.ask!("记一下", { mcpServers: resolveMcpServers([chat.slow.id, chat.broken.id]) });
  assert.match(reply ?? "", /来自/);
  assert.deepEqual(execCalls().slice(before).map(requiredIn), [
    [`mcp_servers.${chat.slowName}.required=true`, `mcp_servers.${chat.brokenName}.required=true`],
    [`mcp_servers.${chat.slowName}.required=true`],
  ]);

  process.env.FAKE_CODEX_NO_APP_SERVER = "1";
  try {
    const task = await brokenAndSlow("exec");
    before = execCalls().length;
    await runRoleTask(task.agentId, "broken-exec");
    assert.deepEqual(execCalls().slice(before).map(requiredIn), [
      [`mcp_servers.${task.slowName}.required=true`, `mcp_servers.${task.brokenName}.required=true`],
      [`mcp_servers.${task.slowName}.required=true`],
    ]);
    assert.match(taskLogs("broken-exec"), /没启动起来/);
  } finally {
    delete process.env.FAKE_CODEX_NO_APP_SERVER;
  }
});

// codex 退出后，它留下的后台进程还占着管道；等管道全关的话，回复要跟着晚几十秒。
test("chat and exec fallback: done as soon as codex exits, even while a background process still holds its pipes", async () => {
  const { getAdapter } = await import("../src/adapters/registry.ts");
  const pidFile = path.join(env.root, "lingering.pid");
  const stopLingering = () => {
    if (!fs.existsSync(pidFile)) return;
    try {
      process.kill(Number(fs.readFileSync(pidFile, "utf8")));
    } catch {
      // 已经自己结束了
    }
    fs.rmSync(pidFile);
  };
  process.env.FAKE_CODEX_LINGER = pidFile;
  try {
    const started = Date.now();
    assert.match((await getAdapter("codex")!.ask!("你好", {})) ?? "", /来自/);
    assert.ok(fs.existsSync(pidFile), "the fake left a process behind");
    assert.ok(Date.now() - started < 10_000, `chat took ${Date.now() - started}ms`);
    stopLingering();

    process.env.FAKE_CODEX_NO_APP_SERVER = "1";
    await runRoleTask("codex", "lingering"); // 自带 15 秒超时，后台进程要占 30 秒
    assert.ok(fs.existsSync(pidFile));
  } finally {
    delete process.env.FAKE_CODEX_LINGER;
    delete process.env.FAKE_CODEX_NO_APP_SERVER;
    stopLingering();
  }
});
