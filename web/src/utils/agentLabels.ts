import type { AgentDescriptor, AgentKind, AgentRole } from "../api/types";

const AGENT_LABELS: Partial<Record<AgentKind, string>> = {
  "claude-code": "Claude Code",
  codebuddy: "WorkBuddy",
  "deepseek-harness": "DeepSeek",
  codex: "Codex",
  antigravity: "Antigravity",
  openclaw: "OpenClaw",
  "ark-cli": "Ark CLI",
  hermes: "Hermes",
  ollama: "Ollama",
  strata: "Strata",
  tokenezgo: "Tokenezgo",
  "doubao-cli": "豆包 CLI",
  doubao: "Doubao",
  mock: "Mock",
  "custom-api": "Custom API",
  "custom-cli": "Custom CLI",
  "custom-acp": "ACP Agent",
};

/** 列表里显示的 Agent 种类 */
export function agentKindLabel(kind: AgentKind): string {
  return AGENT_LABELS[kind] ?? kind;
}

/** Agent 编号 → 名字 */
export type AgentNames = ReadonlyMap<string, string>;

/**
 * 角色的名字从角色列表里拿：停用的角色不在 Agent 列表里；Agent 列表还要核对登录状态，打开页面几秒后才到。
 * "role:" 和服务端 roleService 的 ROLE_AGENT_PREFIX 一致。
 */
export function agentNameMap(agents: Pick<AgentDescriptor, "id" | "name">[], roles: Pick<AgentRole, "id" | "name">[]): AgentNames {
  return new Map([...roles.map((role) => [`role:${role.id}`, role.name] as const), ...agents.map((agent) => [agent.id, agent.name] as const)]);
}

/** 聊天、任务用的 Agent 叫什么；找不到名字（已经删掉）就说是哪一类，不把内部编号摆出来 */
export function agentNameOf(names: AgentNames, item: { agentId: string; agentKind: AgentKind }): string {
  return names.get(item.agentId) ?? agentKindLabel(item.agentKind);
}
