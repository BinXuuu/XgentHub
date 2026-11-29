import type { FastifyInstance } from "fastify";
import { requireAuth } from "../auth.ts";
import {
  automationUnreadCount,
  createAutomation,
  deleteAutomation,
  getAutomation,
  listAutomationRuns,
  listAutomations,
  markAutomationRunsRead,
  regenerateWebhookToken,
  runAutomation,
  setAutomationStatus,
  triggerAutomationWebhook,
  updateAutomation,
  type AutomationInput,
} from "../services/automationService.ts";
import type { AutomationStatus } from "../types.ts";

/** 常见平台的事件名放进提示词，Agent 一看就知道是什么事（比如 GitHub push）。 */
function describeWebhookSource(headers: Record<string, string | string[] | undefined>): string | null {
  const pick = (name: string) => {
    const value = headers[name];
    return (Array.isArray(value) ? value[0] : value)?.trim() || null;
  };
  const github = pick("x-github-event");
  if (github) return `GitHub 事件：${github}`;
  const gitlab = pick("x-gitlab-event");
  if (gitlab) return `GitLab 事件：${gitlab}`;
  const gitea = pick("x-gitea-event");
  if (gitea) return `Gitea 事件：${gitea}`;
  return null;
}

/** 请求体转成给 Agent 看的文字：JSON 排版好，其它原样。 */
function webhookPayloadText(body: unknown): string | null {
  if (body === undefined || body === null || body === "") return null;
  if (typeof body === "string") return body;
  if (Buffer.isBuffer(body)) return body.toString("utf8");
  try {
    return JSON.stringify(body, null, 2);
  } catch {
    return String(body);
  }
}

export function registerAutomationRoutes(app: FastifyInstance) {
  app.get("/api/automations", { preHandler: requireAuth }, async () => listAutomations());

  app.get("/api/automations/unread-count", { preHandler: requireAuth }, async () => ({ count: automationUnreadCount() }));

  app.post<{ Body: AutomationInput }>("/api/automations", { preHandler: requireAuth }, async (req, reply) => {
    try {
      reply.code(201);
      return createAutomation(req.body ?? ({} as AutomationInput));
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.put<{ Params: { id: string }; Body: AutomationInput }>("/api/automations/:id", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return updateAutomation(req.params.id, req.body ?? ({} as AutomationInput));
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.post<{ Params: { id: string }; Body: { status?: AutomationStatus } }>("/api/automations/:id/status", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return setAutomationStatus(req.params.id, req.body?.status ?? "ACTIVE");
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.post<{ Params: { id: string } }>("/api/automations/:id/run", { preHandler: requireAuth }, async (req, reply) => {
    if (!getAutomation(req.params.id)) {
      reply.code(404);
      return { error: "找不到这个定时任务" };
    }
    return runAutomation(req.params.id, "manual");
  });

  app.post<{ Params: { id: string } }>("/api/automations/:id/webhook/regenerate", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return regenerateWebhookToken(req.params.id);
    } catch (err) {
      reply.code(404);
      return { error: (err as Error).message };
    }
  });

  // Webhook 触发：不用登录，地址里那串密钥就是凭证。放在单独的作用域里，任何格式的请求体都收（JSON 照常解析，其它当文字）。
  void app.register(async (scope) => {
    scope.addContentTypeParser("*", { parseAs: "string" }, (_req, body, done) => done(null, body));
    scope.post<{ Params: { token: string } }>("/api/hooks/automations/:token", async (req, reply) => {
      const result = triggerAutomationWebhook(req.params.token, webhookPayloadText(req.body), describeWebhookSource(req.headers));
      reply.code(result.code);
      if (result.code !== 202) return { ok: false, error: result.error };
      const { run } = result;
      return { ok: run.status !== "failed", runId: run.id, status: run.status, taskId: run.taskId, message: run.message };
    });
  });

  app.get<{ Params: { id: string } }>("/api/automations/:id/runs", { preHandler: requireAuth }, async (req) => listAutomationRuns(req.params.id));

  app.post<{ Params: { id: string }; Body: { runId?: string } }>("/api/automations/:id/read", { preHandler: requireAuth }, async (req) => {
    markAutomationRunsRead(req.params.id, req.body?.runId);
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/automations/:id", { preHandler: requireAuth }, async (req, reply) => {
    try {
      deleteAutomation(req.params.id);
      return { ok: true };
    } catch (err) {
      reply.code(404);
      return { error: (err as Error).message };
    }
  });
}
