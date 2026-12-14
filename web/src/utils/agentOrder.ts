import type { AgentDescriptor } from "../api/types";

export const AGENT_ORDER_KEY = "xgent.sidebar.agentOrder";
export const AGENT_ORDER_CHANGED = "xgent:agent-order-changed";
export const DEFAULT_AGENT_ORDER = [
  "tokenezgo", "codex", "claude-code", "codebuddy", "deepseek-harness", "antigravity",
  "grok-build", "grok-bot", "ark-cli", "openclaw", "doubao-cli", "doubao", "hermes", "ollama", "strata", "mock",
];

export function readAgentOrder(): string[] {
  if (typeof window === "undefined") return [...DEFAULT_AGENT_ORDER];
  try {
    const stored = JSON.parse(window.localStorage.getItem(AGENT_ORDER_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [...DEFAULT_AGENT_ORDER];
  } catch { return [...DEFAULT_AGENT_ORDER]; }
}

export function persistAgentOrder(order: string[]) {
  if (typeof window === "undefined") return;
  try { window.localStorage.setItem(AGENT_ORDER_KEY, JSON.stringify(order)); } catch { /* Keep this window in sync if storage is unavailable. */ }
  window.dispatchEvent(new CustomEvent(AGENT_ORDER_CHANGED, { detail: order }));
}

export function orderItems<T extends { id: string }>(items: T[], order: string[], fallbackOrder: string[] = []): T[] {
  const indexes = new Map([...fallbackOrder, ...order].map((id, index) => [id, index]));
  return [...items].sort((a, b) => (indexes.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (indexes.get(b.id) ?? Number.MAX_SAFE_INTEGER));
}

/** Use the complete sidebar list before filtering out ineligible quota accounts. */
export function orderAgents(agents: AgentDescriptor[], order: string[]): AgentDescriptor[] {
  const ordered = orderItems(agents.filter(agent => !agent.role), order, DEFAULT_AGENT_ORDER);
  const fresh = ordered.filter(agent => agent.account && !agent.account.isDefault && !order.includes(agent.id));
  const result = ordered.filter(agent => !fresh.includes(agent));
  for (const account of fresh) {
    let anchor = result.length - 1;
    result.forEach((agent, index) => { if (agent.kind === account.kind) anchor = index; });
    result.splice(anchor + 1, 0, account);
  }
  return result;
}
