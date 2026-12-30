import path from "node:path";
import type { AgentAdapter } from "../adapters/types.ts";
import { config } from "../config.ts";
import { readJsonFile, writeJsonAtomic } from "./jsonStore.ts";

/**
 * 设置页里「断开连接」的底座：Xgent 不再用它——选底座的地方不列，新任务、接着做、换底座、聊天都不接。
 * 只记在 Xgent 这边，它自己的登录和密钥一概不动，「重新连接」就回来。拿它当底座的 Agent 一起停。
 */
const storePath = path.join(config.dataDir, "disconnected-agents.json");

function readIds(): string[] {
  return readJsonFile<unknown[]>(storePath, [], Array.isArray).filter((item): item is string => typeof item === "string");
}

export function setAgentDisconnected(agentId: string, disconnected: boolean): void {
  const rest = readIds().filter((id) => id !== agentId);
  writeJsonAtomic(storePath, disconnected ? [...rest, agentId].sort() : rest);
}

export function isDisconnected(adapter: AgentAdapter): boolean {
  return readIds().includes(adapter.roleInfo?.baseAgentId ?? adapter.id ?? adapter.kind);
}

export function disconnectedMessage(adapter: AgentAdapter): string {
  const who = adapter.roleInfo ? `「${adapter.name}」用的底座` : `「${adapter.name}」`;
  return `${who}已经断开连接了。到底座的设置页点「重新连接」，或者换一个底座。`;
}

export function assertConnected(adapter: AgentAdapter): void {
  if (isDisconnected(adapter)) throw new Error(disconnectedMessage(adapter));
}
