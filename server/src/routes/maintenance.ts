import type { FastifyInstance } from "fastify";
import { requireAuth } from "../auth.ts";
import { busyTaskCount, keepAwake } from "../services/keepAwakeService.ts";
import { getMaintenanceSettings, updateMaintenanceSettings } from "../services/maintenanceSettings.ts";
import { cleanupStorage, getStorageReport, type CleanupTarget } from "../services/storageService.ts";

// 「设置 → 运行」：防睡眠、重启后自动接着做。顺带返回现在是不是正在阻止睡眠。
export function registerMaintenanceRoutes(app: FastifyInstance) {
  const view = () => ({ ...getMaintenanceSettings(), keepAwakeStatus: { ...keepAwake.status(), busyTasks: busyTaskCount() } });
  app.get("/api/settings/maintenance", { preHandler: requireAuth }, async () => view());
  app.put("/api/settings/maintenance", { preHandler: requireAuth }, async (req) => {
    updateMaintenanceSettings((req.body ?? {}) as Record<string, unknown>);
    keepAwake.sync();
    return view();
  });

  // 设置 → 存储：各部分占多少地方、清理
  app.get("/api/settings/storage", { preHandler: requireAuth }, async () => getStorageReport());
  app.post<{ Body: { target?: unknown; snapshotKeepDays?: unknown } }>("/api/settings/storage/cleanup", { preHandler: requireAuth }, async (req, reply) => {
    const target = req.body?.target;
    if (target !== "snapshots" && target !== "attachments" && target !== "database") {
      reply.code(400);
      return { error: "不认识要清理什么" };
    }
    const snapshotKeepDays = typeof req.body?.snapshotKeepDays === "number" ? req.body.snapshotKeepDays : undefined;
    const result = await cleanupStorage(target as CleanupTarget, { snapshotKeepDays });
    return { ...result, report: getStorageReport() };
  });
}
