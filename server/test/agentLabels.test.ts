import assert from "node:assert/strict";
import test from "node:test";
import { agentNameMap, agentNameOf } from "../../web/src/utils/agentLabels.ts";

test("chats and tasks show the agent's name, never its internal id", () => {
  const roles = [{ id: "r1", name: "小助手" }, { id: "r2", name: "停用的角色" }];
  const chat = { agentId: "role:r1", agentKind: "custom-api" as const };

  // 刚打开页面：Agent 列表还没到，角色列表已经到了
  const early = agentNameMap([], roles);
  assert.equal(agentNameOf(early, chat), "小助手");
  assert.equal(agentNameOf(early, { agentId: "codex", agentKind: "codex" }), "Codex");

  const names = agentNameMap([{ id: "role:r1", name: "小助手" }, { id: "codex#work", name: "Codex（工作号）" }], roles);
  assert.equal(agentNameOf(names, chat), "小助手");
  assert.equal(agentNameOf(names, { agentId: "codex#work", agentKind: "codex" }), "Codex（工作号）");
  // 停用的角色不在 Agent 列表里
  assert.equal(agentNameOf(names, { agentId: "role:r2", agentKind: "antigravity" }), "停用的角色");
  // 已经删掉的：说是哪一类
  assert.equal(agentNameOf(names, { agentId: "custom:gone", agentKind: "custom-api" }), "Custom API");
});
