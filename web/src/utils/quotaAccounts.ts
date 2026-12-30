import type { AgentDescriptor } from "../api/types";

/** Installed CLIs and local service URLs are not proof of a signed-in account. */
export function isQuotaAccountEligible(agent: AgentDescriptor): boolean {
  if (!agent.supportsUsage || !agent.configured || agent.disconnected || agent.role || agent.showQuotaOnDashboard === false) return false;
  if (agent.account) return agent.account.loggedIn;
  // These adapters require an API key in isConfigured(). Local services do not.
  return ["tokenezgo", "doubao", "custom-api"].includes(agent.kind);
}
