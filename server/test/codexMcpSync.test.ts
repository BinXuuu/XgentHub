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
    assert.deepEqual(config["mcp_servers.agenthub-open2"], { url: `http://127.0.0.1:${port}/open`, http_headers: { "X-Team": "blue" } });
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
