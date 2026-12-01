import type { FastifyInstance } from "fastify";
import { requireAuth } from "../auth.ts";
import { getModelPrices, getUsageStats, setModelPrice, type ModelPrice } from "../services/usageStatsService.ts";

// 「用量」页：最近 7 / 30 / 90 天的 token 统计，以及你给各模型填的单价。
export function registerUsageRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { days?: string } }>("/api/usage/stats", { preHandler: requireAuth }, async (req) => getUsageStats(Number(req.query.days) || 30));

  app.get("/api/usage/prices", { preHandler: requireAuth }, async () => getModelPrices());

  app.put<{ Body: { model?: string; price?: ModelPrice | null } }>("/api/usage/prices", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return setModelPrice(String(req.body?.model ?? ""), req.body?.price ?? null);
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });
}
