import { refreshDoubaoLogin, ensureDoubaoLoginChecked } from "../adapters/doubaoCli.ts";
import { ensureGrokLoginsChecked, refreshGrokLogin } from "../adapters/grokCli.ts";
import { setDashboardQuotaVisible } from "../services/agentDashboardService.ts";
import { rankAutoPickAgents } from "../services/autoPickService.ts";
import { rememberQuotaText, setAutoPickPreference } from "../services/quotaPriorityService.ts";
import { recordAntigravityAccessProbe } from "../services/antigravityAccessService.ts";
import type { FastifyInstance } from "fastify";
import { requireAuth } from "../auth.ts";
import { createCustomAdapter } from "../adapters/custom.ts";
import { probeAcpAgent } from "../adapters/customAcp.ts";
import { toDescriptor } from "../adapters/registry.ts";
import { taskManager } from "../services/taskManager.ts";
import { getAgentConfig, updateAgentConfig } from "../services/agentConfigService.ts";
import { getAdapter, isProtectedAgent, listAdapters } from "../adapters/registry.ts";
import { ensureLocalServicesChecked } from "../services/localServiceStatus.ts";
import { createCustomAgent, deleteCustomAgent, getCustomAgent, type CreateCustomAgentInput } from "../services/customAgentService.ts";
import { hideAgent } from "../services/agentVisibilityService.ts";
import { deleteAccountNote, setAccountNote } from "../services/accountNoteService.ts";
import { diagnoseAgent } from "../services/agentDiagnosticsService.ts";
import { setAgentDisconnected } from "../services/agentConnectionService.ts";
import { getCliInstallJob, isCliInstallTarget, startCliInstall } from "../services/cliInstallService.ts";
import { cancelBrowserLogin, getBrowserLogin, submitBrowserLoginCode } from "../services/browserLogin.ts";
import {
  clearAgentApiKey,
  createAgentAccount,
  deleteAgentAccount,
  loginAgentAccount,
  logoutAgentAccount,
  renameAgentAccount,
} from "../services/agentAccountService.ts";

export function registerAgentRoutes(app: FastifyInstance) {
  app.post<{ Params: { id: string } }>("/api/agents/:id/check-connection", { preHandler: requireAuth }, async (req, reply) => {
    const adapter = getAdapter(req.params.id);
    if (!adapter || adapter.kind !== "antigravity" || adapter.roleInfo || !adapter.ask) return reply.code(400).send({ error: "此连接检查用于 Antigravity 主账号" });
    const email = adapter.account?.().email ?? null;
    let error: string | null = null;
    try {
      const answer = await adapter.ask("连接检查：只回复 XGENT_CONNECTION_OK。不要使用工具，不读取或修改任何文件，不执行命令。");
      if (answer?.trim() !== "XGENT_CONNECTION_OK") error = "连接检查没有收到预期确认，未标记为验证通过。请检查 Antigravity 当前账号和平台提示。";
    } catch (err) { error = (err as Error).message; }
    recordAntigravityAccessProbe(email, error);
    return { ok: !error, message: error || "连接检查通过，当前账号可以调用默认模型。", account: adapter.account?.() };
  });
  // 设置页的「断开连接 / 重新连接」：只是让 Xgent 不用它，不动它自己的登录和密钥。
  app.put<{ Params: { id: string }; Body: { connected?: unknown } }>("/api/agents/:id/connection", { preHandler: requireAuth }, async (req, reply) => {
    const adapter = getAdapter(req.params.id);
    if (!adapter) return reply.code(404).send({ error: "这个 Agent 不存在" });
    if (adapter.roleInfo) return reply.code(400).send({ error: "要在它用的底座上断开" });
    if (typeof req.body?.connected !== "boolean") return reply.code(400).send({ error: "connected 必须为布尔值" });
    setAgentDisconnected(req.params.id, !req.body.connected);
    return toDescriptor(adapter);
  });
  app.put<{ Params: { id: string }; Body: { visible?: unknown } }>("/api/agents/:id/dashboard-quota", { preHandler: requireAuth }, async (req, reply) => {
    if (!getAdapter(req.params.id)) return reply.code(404).send({ error: "这个 Agent 不存在" });
    if (typeof req.body?.visible !== "boolean") return reply.code(400).send({ error: "额度显示开关必须为布尔值" });
    setDashboardQuotaVisible(req.params.id, req.body.visible);
    return { agentId: req.params.id, showQuotaOnDashboard: req.body.visible };
  });
  // 新建任务「自动挑选」：参加的账号按额度排队。order 是左边栏的顺序（逗号分隔），同一档里按它排。
  app.get<{ Querystring: { order?: string; refresh?: string } }>("/api/agents/auto-pick", { preHandler: requireAuth }, async (req) => {
    // 豆包 CLI、Grok 的登录状态是后台查的，和 /api/agents 一样先等查完，不然它们会被当成没登录漏掉。
    await Promise.all([ensureDoubaoLoginChecked(), ensureGrokLoginsChecked()]);
    return rankAutoPickAgents(String(req.query.order ?? "").split(",").map(id => id.trim()).filter(Boolean).slice(0, 500), req.query.refresh === "1");
  });
  app.put<{ Params: { id: string }; Body: { autoPick?: unknown; expiresOn?: unknown } }>("/api/agents/:id/auto-pick", { preHandler: requireAuth }, async (req, reply) => {
    const adapter = getAdapter(req.params.id);
    if (!adapter || adapter.roleInfo) return reply.code(404).send({ error: "这个 Agent 不存在" });
    try {
      const saved = setAutoPickPreference(req.params.id, req.body ?? {});
      return { agentId: req.params.id, autoPick: saved.autoPick, subscriptionExpiresOn: saved.expiresOn };
    } catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
  });
  // 豆包 CLI、Grok 的登录要联网核对，得等几秒。quick=1 不等：先给上次核对的结果，核对在后台接着做。
  app.get<{ Querystring: { quick?: string } }>("/api/agents", { preHandler: requireAuth }, async (req) => {
    if (req.query.quick !== "1") await Promise.all([ensureDoubaoLoginChecked(), ensureGrokLoginsChecked(), ensureLocalServicesChecked(listAdapters())]);
    return taskManager.listAgents();
  });

  app.get("/api/agents/hidden", { preHandler: requireAuth }, async () => taskManager.listHiddenAgents());

  app.post<{ Params: { id: string } }>("/api/agents/:id/restore", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return taskManager.restoreAgent(req.params.id);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.post<{ Body: CreateCustomAgentInput }>("/api/agents/custom", { preHandler: requireAuth }, async (req, reply) => {
    try {
      const created = createCustomAgent(req.body ?? { template: "api" });
      return toDescriptor(createCustomAdapter(created));
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  // 添加 ACP Agent 之前先试一下：启动它、握手、开个空对话看看有哪些模型，然后关掉。不发提示词，不花额度。
  app.post<{ Body: { command?: string; args?: string; env?: string; authMethod?: string } }>(
    "/api/agents/acp-probe",
    { preHandler: requireAuth },
    async (req, reply) => {
      const body = req.body ?? {};
      if (!body.command?.trim()) return reply.code(400).send({ error: "请填写启动命令" });
      return probeAcpAgent({ command: body.command, args: body.args ?? "", env: body.env ?? "", authMethod: body.authMethod }, { refresh: true });
    }
  );

  // ---- 账号：Codex、Claude Code 每个账号一个独立的配置目录；Antigravity 只有一个账号 ----
  app.post<{ Body: { kind?: string; name?: string; copyConfig?: boolean } }>("/api/agents/accounts", { preHandler: requireAuth }, async (req) => {
    const created = createAgentAccount(req.body ?? {});
    const adapter = getAdapter(created.id);
    if (!adapter) throw new Error("账号创建失败");
    return toDescriptor(adapter);
  });

  app.put<{ Params: { id: string }; Body: { note?: string } }>("/api/agents/:id/account-note", { preHandler: requireAuth }, async (req, reply) => {
    const adapter = getAdapter(req.params.id);
    if (!adapter?.account) return reply.code(400).send({ error: "这个底座没有账号，不能写备注" });
    setAccountNote(req.params.id, String(req.body?.note ?? ""));
    return toDescriptor(adapter);
  });

  app.put<{ Params: { id: string }; Body: { name?: string } }>("/api/agents/:id/account", { preHandler: requireAuth }, async (req) => {
    renameAgentAccount(req.params.id, req.body?.name ?? "");
    taskManager.invalidateOptions(req.params.id);
    return toDescriptor(getAdapter(req.params.id)!);
  });

  app.post<{ Params: { id: string }; Body: { method?: "browser" | "apikey"; apiKey?: string; baseUrl?: string } }>(
    "/api/agents/:id/account-login",
    { preHandler: requireAuth },
    async (req) => {
      const result = await loginAgentAccount(req.params.id, getAdapter(req.params.id)?.name ?? req.params.id, req.body ?? {});
      taskManager.invalidateOptions(req.params.id);
      return { ok: true, ...result };
    }
  );

  app.post<{ Params: { id: string } }>("/api/agents/:id/account-logout", { preHandler: requireAuth }, async (req) => {
    await logoutAgentAccount(req.params.id);
    taskManager.invalidateOptions(req.params.id);
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/agents/:id/account-api-key", { preHandler: requireAuth }, async (req) => {
    clearAgentApiKey(req.params.id);
    taskManager.invalidateOptions(req.params.id);
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>("/api/agents/:id/config", { preHandler: requireAuth }, async (req) => {
    return getAgentConfig(req.params.id);
  });

  app.put<{ Params: { id: string }; Body: { values?: Record<string, string> } }>(
    "/api/agents/:id/config",
    { preHandler: requireAuth },
    async (req) => {
      const result = updateAgentConfig(req.params.id, req.body.values ?? {});
      taskManager.invalidateOptions(req.params.id);
      return result;
    }
  );

  app.get<{ Params: { id: string }; Querystring: { refresh?: string } }>(
    "/api/agents/:id/models",
    { preHandler: requireAuth },
    async (req) => taskManager.listModels(req.params.id, req.query.refresh === "1")
  );

  // 不选模型时会用哪个：配置里填了就是它；API 底座没填的话自动挑一个。说不准返回 null。
  app.get<{ Params: { id: string } }>("/api/agents/:id/default-model", { preHandler: requireAuth }, async (req) => {
    const adapter = getAdapter(req.params.id);
    if (!adapter?.isConfigured()) return { model: null };
    return { model: adapter.defaultModel?.() || (await adapter.autoModel?.()) || null };
  });

  app.get<{ Params: { id: string }; Querystring: { refresh?: string } }>("/api/agents/:id/usage", { preHandler: requireAuth }, async (req) => {
    // Custom adapters are rebuilt on lookup: use the same instance for the query and auth result.
    const adapter = getAdapter(req.params.id);
    try {
      const text = await adapter?.getUsageSummary?.({ refresh: req.query.refresh === "1" }) ?? null;
      // 记下来：接续名单按额度排序时要用最近一次读到的。
      if (adapter) rememberQuotaText(req.params.id, text);
      return { text, authenticated: adapter?.usageAuthenticated?.() ?? null };
    } catch { return { text: null, authenticated: null }; }
  });

  // 「网址 + 浏览器」式登录的进度、交验证码、取消（见 browserLogin.ts）。
  app.get<{ Params: { loginId: string } }>("/api/agent-login/:loginId", { preHandler: requireAuth }, async (req, reply) => {
    const session = getBrowserLogin(req.params.loginId);
    if (!session) return reply.code(404).send({ error: "这次登录的记录不在了（Xgent 重启过？），请重新点「登录」" });
    if (session.status === "succeeded" && session.agentId === "doubao-cli") await refreshDoubaoLogin();
    if (session.status === "succeeded" && session.agentId === "grok-build") await refreshGrokLogin("grok-build", true);
    // 登录好了，模型列表等跟着账号走的缓存要重新取。
    if (session.status === "succeeded" && getAdapter(session.agentId)) taskManager.invalidateOptions(session.agentId);
    return session;
  });

  app.post<{ Params: { loginId: string }; Body: { code?: string } }>("/api/agent-login/:loginId/code", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return submitBrowserLoginCode(req.params.loginId, String(req.body?.code ?? ""));
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.delete<{ Params: { loginId: string } }>("/api/agent-login/:loginId", { preHandler: requireAuth }, async (req) => {
    return cancelBrowserLogin(req.params.loginId) ?? { ok: true };
  });

  // 配置向导的「一键安装」：只接受 cliInstallService 里写死的几个名字。
  app.post<{ Body: { target?: unknown } }>("/api/agent-setup/install", { preHandler: requireAuth }, async (req, reply) => {
    const target = req.body?.target;
    if (!isCliInstallTarget(target)) return reply.code(400).send({ error: "不支持一键安装这个" });
    try {
      return startCliInstall(target);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.get<{ Params: { jobId: string } }>("/api/agent-setup/install/:jobId", { preHandler: requireAuth }, async (req, reply) => {
    const job = getCliInstallJob(req.params.jobId);
    if (!job) return reply.code(404).send({ error: "安装记录不存在了（Xgent 重启过？），请重新点「一键安装」" });
    return job;
  });

  app.get<{ Params: { id: string }; Querystring: { refresh?: string } }>("/api/agents/:id/diagnostics", { preHandler: requireAuth }, async (req) => {
    return diagnoseAgent(req.params.id, { refresh: req.query.refresh === "1" });
  });

  app.get<{ Params: { id: string }; Querystring: { refresh?: string } }>(
    "/api/agents/:id/sub-agents",
    { preHandler: requireAuth },
    async (req) => taskManager.listSubAgents(req.params.id, req.query.refresh === "1")
  );

  app.delete<{ Params: { id: string } }>("/api/agents/:id", { preHandler: requireAuth }, async (req, reply) => {
    if (isProtectedAgent(req.params.id)) {
      return reply.code(400).send({ error: "推荐接入不能删除或隐藏" });
    }
    const custom = getCustomAgent(req.params.id);
    const accountHome = deleteAgentAccount(req.params.id);
    if (accountHome) {
      deleteAccountNote(req.params.id);
      setAgentDisconnected(req.params.id, false); // 账号 id 删掉后可能再用到
      taskManager.invalidateOptions(req.params.id);
      return { ok: true, home: accountHome };
    }
    if (custom) {
      deleteCustomAgent(req.params.id);
    } else {
      const adapter = getAdapter(req.params.id);
      if (!adapter) throw new Error("这个 Agent 不存在");
      hideAgent(req.params.id);
    }
    setAgentDisconnected(req.params.id, false); // 删掉的、藏起来的，找回来时是连着的
    taskManager.invalidateOptions(req.params.id);
    return { ok: true };
  });
}
