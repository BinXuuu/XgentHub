import type { FastifyInstance } from "fastify";
import { requireAuth } from "../auth.ts";
import { listNotifications, markAllNotificationsRead, markNotificationRead, markTaskNotificationsRead } from "../services/notificationService.ts";
import { getNotificationPreferences, updateNotificationPreferences } from "../services/notificationPreferences.ts";
import { getWecomBotStatus, sendWecomTest, updateWecomBotSettings } from "../services/wecomBotService.ts";
import { recordAudit } from "../services/auditService.ts";
import { getWecomAppStatus, sendWecomAppText, updateWecomAppSettings } from "../services/wecomAppService.ts";
import { isChannelKind, listNotificationChannels, updateNotificationChannel, testNotificationChannel } from "../services/notificationChannelService.ts";
import { startChannelLogin, getChannelLogin, cancelChannelLogin, openclawChannelStatus } from "../services/openclawChannelService.ts";

export function registerNotificationRoutes(app: FastifyInstance) {
  app.get("/api/notifications/channels", { preHandler: requireAuth }, async () => listNotificationChannels());
  app.put<{ Params: { kind: string } }>("/api/notifications/channels/:kind", { preHandler: requireAuth }, async (req, reply) => {
    if (!isChannelKind(req.params.kind)) return reply.code(400).send({ error: "不支持的渠道" });
    try { const result = updateNotificationChannel(req.params.kind, (req.body ?? {}) as Record<string, unknown>);
      recordAudit({ actor: "admin", agentId: null, taskId: null, action: "update_notification_channel", detail: { kind: result.kind, enabled: result.enabled } }); return result;
    } catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
  });
  app.post<{ Params: { kind: string } }>("/api/notifications/channels/:kind/test", { preHandler: requireAuth }, async (req, reply) => {
    if (!isChannelKind(req.params.kind)) return reply.code(400).send({ error: "不支持的渠道" });
    try { return await testNotificationChannel(req.params.kind); } catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
  });
  app.get("/api/notifications/openclaw/status", { preHandler: requireAuth }, async (_req, reply) => {
    try { return await openclawChannelStatus(); } catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
  });
  for (const action of ["start", "status", "cancel"] as const) {
    app.route<{ Params: { kind: string } }>({ method: action === "status" ? "GET" : "POST", url: `/api/notifications/openclaw/:kind/${action}`, preHandler: requireAuth,
      handler: async (req, reply) => {
        const kind = req.params.kind; if (kind !== "wechat" && kind !== "whatsapp") return reply.code(400).send({ error: "这个渠道不支持扫码连接" });
        const account = (req.body as { account?: unknown } | null)?.account;
        if (account !== undefined && typeof account !== "string") return reply.code(400).send({ error: "账号 ID 必须是字符串" });
        try { return action === "start" ? startChannelLogin(kind, account as string | undefined) : action === "cancel" ? cancelChannelLogin(kind) : getChannelLogin(kind); }
        catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
      } });
  }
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

  // 通知发到手机：企业微信群机器人。机器人地址只进不出，返回的状态里只有最后 4 位。
  app.get("/api/notifications/wecom", { preHandler: requireAuth }, async () => getWecomBotStatus());
  app.put("/api/notifications/wecom", { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const status = updateWecomBotSettings(body);
      if (typeof body.webhook === "string" || body.clear === true || typeof body.enabled === "boolean") {
        recordAudit({
          actor: "admin",
          agentId: null,
          taskId: null,
          action: "update_wecom_bot",
          detail: { enabled: status.enabled, keyTail: status.keyTail, changedWebhook: typeof body.webhook === "string", cleared: body.clear === true },
        });
      }
      return status;
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });
  app.post("/api/notifications/wecom/test", { preHandler: requireAuth }, async (_req, reply) => {
    try {
      return await sendWecomTest();
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  // 企业微信自建应用（双向）：Secret、EncodingAESKey 只进不出，返回里只说填没填。
  app.get("/api/notifications/wecom-app", { preHandler: requireAuth }, async () => getWecomAppStatus());
  app.put("/api/notifications/wecom-app", { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const status = await updateWecomAppSettings(body);
      recordAudit({
        actor: "admin",
        agentId: null,
        taskId: null,
        action: "update_wecom_app",
        detail: { enabled: status.enabled, corpId: status.corpId, agentId: status.agentId, userIds: status.userIds, callbackPort: status.callbackPort, allowHighRisk: status.allowHighRisk, changedSecret: Boolean(body.secret), changedAesKey: Boolean(body.encodingAesKey) },
      });
      return status;
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });
  app.post("/api/notifications/wecom-app/test", { preHandler: requireAuth }, async (_req, reply) => {
    try {
      await sendWecomAppText("测试消息：能看到这条，说明 Xgent 可以通过这个应用给你发消息了。回复「帮助」看能做什么。");
      return getWecomAppStatus();
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.post<{ Params: { taskId: string } }>("/api/notifications/read-task/:taskId", { preHandler: requireAuth }, async (req) => ({
    count: markTaskNotificationsRead(req.params.taskId),
  }));

  app.post("/api/notifications/read-all", { preHandler: requireAuth }, async () => ({ count: markAllNotificationsRead() }));
}
