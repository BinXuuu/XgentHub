import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

// 豆包 CLI、Grok、通用 ACP Agent 的聊天：勾上的 MCP 要挂上、只放行它们的调用。用假 ACP Agent 验证。
const env = setupIsolatedDb("acp-chat-mcp");
const fakeScript = path.resolve(import.meta.dirname, "fixtures", "fake-acp.cjs");
const logFile = path.join(env.root, "acp-calls.jsonl");
const shim = path.join(env.root, process.platform === "win32" ? "fake-acp.cmd" : "fake-acp.sh");
if (process.platform === "win32") fs.writeFileSync(shim, `@"${process.execPath}" "${fakeScript}" %*\r\n`);
else fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
process.env.FAKE_ACP_LOG = logFile;

const { db } = await import("../src/db/index.ts");
const { createCustomAgent } = await import("../src/services/customAgentService.ts");
const { createMcpServer } = await import("../src/services/mcpServerService.ts");
const { chatService } = await import("../src/services/chatService.ts");
const { attachedMcpCall, doubaoMcpServers } = await import("../src/adapters/antigravityAcp.ts");

after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 300));
  db.close();
  env.cleanup();
});

const notes = createMcpServer({ name: "聊天笔记", transport: "stdio", command: "node", args: ["notes.js"] });

/** 用带着这些环境变量的假 Agent 聊一句，返回回复和它 session/new 收到的 MCP。 */
async function chatOnce(name: string, envLines: string, message: string) {
  const agent = createCustomAgent({ template: "acp", name, command: shim, args: "--acp", env: envLines });
  const chat = chatService.createChat({ agentId: agent.id, title: name, mcpServerIds: [notes.id] });
  const { agentMessage } = await chatService.sendMessage(chat.id, message);
  const calls = fs.readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return { reply: agentMessage.content, mounted: calls.filter((c) => c.rpc === "session/new").at(-1).params.mcpServers };
}

test("an ACP chat mounts the chosen MCPs, allows calls to them and refuses a command posing as one", async () => {
  const { reply, mounted } = await chatOnce("通用", "", "调一下工具");
  assert.deepEqual(mounted.map((s: { name: string; command: string }) => [s.name, s.command]), [["agenthub-聊天笔记", "node"]]);
  assert.match(reply, /工具=yes,yes,no/);
});

test("Doubao starts MCPs with only the env it is given, so it gets the basic variables and a full command path", async () => {
  const { mounted } = await chatOnce("豆包", "FAKE_ACP_AGENT_NAME=doubao", "你好");
  assert.ok(path.isAbsolute(mounted[0].command), mounted[0].command);
  const names = mounted[0].env.map((e: { name: string }) => e.name);
  assert.ok(names.includes("PATH"), names.join());
  if (process.platform === "win32") assert.ok(names.includes("SYSTEMROOT"), names.join());

  // 自己配的变量优先，大小写不同也不重复给
  const [own] = doubaoMcpServers([{ name: "a", transport: "stdio", command: "no-such-command", env: { Path: "mine" } }]);
  assert.equal(own!.command, "no-such-command");
  assert.deepEqual(Object.keys(own!.env!).filter((key) => key.toUpperCase() === "PATH"), ["Path"]);
  assert.equal(own!.env!.Path, "mine");
});

test("only a permission request that spells out an attached server counts as an MCP call", () => {
  const servers = [{ name: "agenthub-notes", transport: "stdio" as const, command: "node" }];
  for (const call of [
    { title: "agenthub-notes / save", kind: "other" },
    { title: "agenthub-notes__save", kind: "other" },
    { title: "save", rawInput: { tool_name: "agenthub-notes__save" } },
    { title: "mcp__agenthub-notes__save" },
  ]) assert.equal(attachedMcpCall(call, servers), "agenthub-notes", JSON.stringify(call));
  for (const call of [
    { title: "Bash", kind: "execute" },
    { title: "agenthub-notes / save", kind: "execute" },
    { title: "agenthub-notes__save", kind: "edit" },
    { title: "agenthub-other / save", kind: "other" },
    { title: "agenthub-notes-extra / save", kind: "other" },
    { title: "Write agenthub-notes__save", kind: "other" },
  ]) assert.equal(attachedMcpCall(call, servers), null, JSON.stringify(call));
});
