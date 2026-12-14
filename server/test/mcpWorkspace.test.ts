import test, { after } from "node:test";
import assert from "node:assert/strict";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("mcp-workspace");
const { db } = await import("../src/db/index.ts");
const { createMcpServer, resolveMcpServers } = await import("../src/services/mcpServerService.ts");

after(() => {
  db.close();
  env.cleanup();
});

test("{workspace} 在启动参数和环境变量里换成当前工作区；没有工作区时跳过这个 MCP", () => {
  const files = createMcpServer({ name: "读写文件", transport: "stdio", command: "node", args: ["fs.js", "{workspace}"], env: { ROOT: "{workspace}/sub" } });
  const plain = createMcpServer({ name: "普通", transport: "stdio", command: "node", args: ["plain.js"] });
  const workspace = "D:\\projects\\demo";

  const resolved = resolveMcpServers([files.id, plain.id], { workspacePath: workspace });
  assert.equal(resolved.length, 2);
  assert.deepEqual(resolved[0]!.args, ["fs.js", workspace]);
  assert.deepEqual(resolved[0]!.env, { ROOT: `${workspace}/sub` });
  assert.deepEqual(resolved[1]!.args, ["plain.js"]);

  const noWorkspace = resolveMcpServers([files.id, plain.id]);
  assert.deepEqual(noWorkspace.map((item) => item.args), [["plain.js"]]);
});
