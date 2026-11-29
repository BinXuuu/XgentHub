import type { FastifyInstance } from "fastify";
import { requireAuth } from "../auth.ts";
import { listNotifications, markAllNotificationsRead, markNotificationRead, markTaskNotificationsRead } from "../services/notificationService.ts";
import { getNotificationPreferences, updateNotificationPreferences } from "../services/notificationPreferences.ts";

export function registerNotificationRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { unreadOnly?: string; limit?: string } }>("/api/notifications", { preHandler: requireAuth }, async (req) =>
    listNotifications({
      unreadOnly: req.query.unreadOnly === "1" || req.query.unreadOnly === "true",
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    })
  );

  app.post<{ Params: { id: string } }>("/api/notifications/:id/read", { preHandler: requireAuth }, async (req, reply) => {
    const notification = markNotificationRead(req.params.id);
    if (!notification) {
      reply.code(404);
      return { error: "not found" };
    }
    return notification;
  });

  // 哪些事弹系统通知（设置页「消息通知」）。
  app.get("/api/notifications/preferences", { preHandler: requireAuth }, async () => getNotificationPreferences());
  app.put("/api/notifications/preferences", { preHandler: requireAuth }, async (req) =>
    updateNotificationPreferences((req.body ?? {}) as Record<string, unknown>)
  );

  app.post<{ Params: { taskId: string } }>("/api/notifications/read-task/:taskId", { preHandler: requireAuth }, async (req) => ({
    count: markTaskNotificationsRead(req.params.taskId),
  }));

  app.post("/api/notifications/read-all", { preHandler: requireAuth }, async () => ({ count: markAllNotificationsRead() }));
}
