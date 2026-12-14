import path from "node:path";
import { config } from "../config.ts";
import { readJsonFile, writeJsonAtomic } from "./jsonStore.ts";

// 「设置 → 运行」：Agent 干活时不让电脑睡眠、服务重启后自动接着跑被中断的任务。
// 存在服务端（数据目录里），网页、应用版、手机看到的是同一份。

export interface MaintenanceSettings {
  /** 有任务在跑（或等审批）时阻止电脑自动睡眠。合上笔记本盖子、手动点睡眠照样会睡。 */
  keepAwake: boolean;
  /** 服务重启（更新、崩溃、电脑重启）后，自动给被中断的任务发一句「接着做」。会花 token，默认关。 */
  resumeAfterRestart: boolean;
}

export const DEFAULT_MAINTENANCE_SETTINGS: MaintenanceSettings = { keepAwake: true, resumeAfterRestart: false };

const file = () => path.join(config.dataDir, "maintenance-settings.json");

export function getMaintenanceSettings(): MaintenanceSettings {
  const saved = readJsonFile<Partial<MaintenanceSettings>>(file(), {}, (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value));
  const result = { ...DEFAULT_MAINTENANCE_SETTINGS };
  for (const key of Object.keys(result) as (keyof MaintenanceSettings)[]) {
    if (typeof saved[key] === "boolean") result[key] = saved[key];
  }
  return result;
}

export function updateMaintenanceSettings(patch: Partial<Record<string, unknown>>): MaintenanceSettings {
  const next = getMaintenanceSettings();
  for (const key of Object.keys(next) as (keyof MaintenanceSettings)[]) {
    if (typeof patch[key] === "boolean") next[key] = patch[key] as boolean;
  }
  writeJsonAtomic(file(), next);
  return next;
}
