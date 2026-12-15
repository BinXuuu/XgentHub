import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupTempMcpConfigFile, writeTempMcpConfigFile } from "../src/adapters/mcpConfigFile.ts";

const servers = [{ name: "demo", transport: "stdio" as const, command: "node", args: ["server.js"] }];

test("a split subtask's runtime key (task:subtask) still gets a valid temp MCP config folder", () => {
  const file = writeTempMcpConfigFile("task_demo123:sub_demo456", servers);
  try {
    assert.ok(fs.existsSync(file));
    const folder = path.basename(path.dirname(file));
    assert.equal(path.dirname(path.dirname(file)), os.tmpdir());
    assert.match(folder, /^agenthub-mcp-[A-Za-z0-9_-]+$/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { mcpServers: { demo: { command: "node", args: ["server.js"] } } });
  } finally {
    cleanupTempMcpConfigFile(file);
  }
  assert.equal(fs.existsSync(path.dirname(file)), false);
});

test("odd or very long labels are cut down to a safe folder name", () => {
  for (const label of ["", "a/b\\c*?<>|\"", "x".repeat(500)]) {
    const file = writeTempMcpConfigFile(label, servers);
    try {
      assert.ok(fs.existsSync(file));
      assert.ok(path.basename(path.dirname(file)).length < 100);
      assert.equal(path.dirname(path.dirname(file)), os.tmpdir());
    } finally {
      cleanupTempMcpConfigFile(file);
    }
  }
});
