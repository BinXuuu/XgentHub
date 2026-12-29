import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("claude-ask-permissions");
const { askPermissionArgs, describeToolPermission } = await import("../src/adapters/claudeCode.ts");
const { safeMcpName, restoreMcpNames } = await import("../src/adapters/mcpNames.ts");
const { writeTempMcpConfigFile, cleanupTempMcpConfigFile } = await import("../src/adapters/mcpConfigFile.ts");
const { db } = await import("../src/db/index.ts");

after(() => {
  db.close();
  env.cleanup();
});

const chinese = ["agenthub-分步思考", "agenthub-长期记忆"].map((name) => ({ name, transport: "stdio" as const, command: "node" }));

test("chat: no command or file-writing tools, nothing skips permissions, only the attached MCPs are let through", () => {
  const image = path.join(env.root, "uploads", "a.png");
  const args = askPermissionArgs([...chinese, { name: "agenthub-memory", transport: "stdio", command: "node" }], [image]);
  assert.ok(!args.includes("--dangerously-skip-permissions"));
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(value("--permission-mode"), "dontAsk");
  assert.equal(value("--add-dir"), path.dirname(image));
  const tools = value("--tools").split(",");
  for (const banned of ["Bash", "PowerShell", "Write", "Edit", "NotebookEdit", "Task", "Agent"]) assert.ok(!tools.includes(banned), banned);
  // 一项一个参数，逗号连起来 CodeBuddy 认不出
  const allowed = args.slice(args.indexOf("--allowedTools") + 1);
  assert.deepEqual(allowed, [...chinese.map((s) => `mcp__${safeMcpName(s.name)}`), "mcp__agenthub-memory", "DeferExecuteTool", "WebSearch", "WebFetch"]);

  const plain = askPermissionArgs([]);
  assert.ok(!plain.includes("--allowedTools") && !plain.includes("--add-dir"));
  assert.equal(plain[plain.indexOf("--permission-mode") + 1], "dontAsk");
});

test("Chinese MCP names get distinct English aliases in the config file, and cards and logs show the original name", () => {
  const [first, second] = chinese.map((s) => safeMcpName(s.name));
  assert.match(first, /^agenthub-[0-9a-f]{8}$/);
  assert.notEqual(first, second);
  assert.equal(safeMcpName("agenthub-cad-drafting"), "agenthub-cad-drafting");

  const file = writeTempMcpConfigFile("t", chinese, safeMcpName);
  try {
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers), [first, second]);
  } finally {
    cleanupTempMcpConfigFile(file);
  }

  assert.equal(restoreMcpNames(`mcp__${second}__remember`, chinese), "mcp__agenthub-长期记忆__remember");
  const card = describeToolPermission({ tool_name: restoreMcpNames(`mcp__${first}__remember`, chinese), display_name: "Remember", input: {} });
  assert.equal(card.command, "分步思考 · Remember {}");
});
