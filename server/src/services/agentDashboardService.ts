import path from "node:path";
import { config } from "../config.ts";
import { readJsonFile, writeJsonAtomic } from "./jsonStore.ts";

const storePath = path.join(config.dataDir, "agent-dashboard-preferences.json");

function readPreferences(): Record<string, boolean> {
  const parsed = readJsonFile<Record<string, unknown>>(storePath, {}, value => Boolean(value) && typeof value === "object" && !Array.isArray(value));
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));
}

export function dashboardQuotaVisible(agentId: string): boolean {
  return readPreferences()[agentId] !== false;
}

export function setDashboardQuotaVisible(agentId: string, visible: boolean): void {
  if (typeof visible !== "boolean") throw new Error("额度显示开关必须为布尔值");
  writeJsonAtomic(storePath, { ...readPreferences(), [agentId]: visible });
}
