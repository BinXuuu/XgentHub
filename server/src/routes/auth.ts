import type { FastifyInstance } from "fastify";
import { config } from "../config.ts";
import { createSession, destroySession, isValidSession, SESSION_COOKIE } from "../auth.ts";
import { consumePairCode } from "../services/pairingService.ts";
import { recordAudit } from "../services/auditService.ts";

function pairPage(title: string, text: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f7fb;color:#0f172a;
font:15px/1.6 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}main{max-width:420px;margin:24px;padding:24px;
background:#fff;border:1px solid #e2e8f0;border-radius:12px}h1{font-size:19px;margin:0 0 8px}p{margin:0;color:#475569}</style></head>
<body><main><h1>${title}</h1><p>${text}</p></main></body></html>`;
}

const SESSION_COOKIE_OPTIONS = { httpOnly: true, sameSite: "lax" as const, path: "/", maxAge: 30 * 24 * 60 * 60 };

export function registerAuthRoutes(app: FastifyInstance) {
  app.get("/api/session", async (req) => {
    const cookie = req.cookies?.[SESSION_COOKIE];
    const requiresToken = Boolean(config.adminToken);
    const authenticated = !requiresToken || isValidSession(cookie);
    return { authenticated, requiresToken };
  });

  app.post<{ Body: { token?: string } }>("/api/login", async (req, reply) => {
    if (!config.adminToken) {
      return { ok: true };
    }
    const token = req.body?.token ?? "";
    if (token !== config.adminToken) {
      reply.code(401);
      return { ok: false, error: "令牌不正确" };
    }
    const sessionId = createSession();
    reply.setCookie(SESSION_COOKIE, sessionId, SESSION_COOKIE_OPTIONS);
    return { ok: true };
  });

  // 手机扫设置页的二维码打开这里：配对码有效就直接登录并跳到首页。配对码只能用一次、10 分钟内有效。
  app.get<{ Querystring: { c?: string } }>("/api/pair", async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!consumePairCode(String(req.query.c ?? ""))) {
      reply.code(410).type("text/html; charset=utf-8");
      return pairPage("这个二维码已经失效", "扫码登录的二维码只能用一次，10 分钟内有效。请在电脑上的 Xgent「设置 → 手机访问」里换一个新的二维码再扫。");
    }
    if (config.adminToken) {
      reply.setCookie(SESSION_COOKIE, createSession(), SESSION_COOKIE_OPTIONS);
      recordAudit({ actor: "admin", agentId: null, taskId: null, action: "phone_pair_login", detail: { ip: req.ip } });
    }
    return reply.redirect("/", 302);
  });

  app.post("/api/logout", async (req, reply) => {
    const cookie = req.cookies?.[SESSION_COOKIE];
    if (cookie) destroySession(cookie);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });
}
