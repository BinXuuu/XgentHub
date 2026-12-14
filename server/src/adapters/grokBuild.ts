import os from "node:os";
import { randomUUID } from "node:crypto";
import { config } from "../config.ts";
import { cliAvailable } from "./winSpawn.ts";
import { dispatchViaAcp, type AcpRun } from "./antigravityAcp.ts";
import { buildWorkspacePrompt } from "./workspacePrompt.ts";
import { grokAccount, grokJson, grokLoggedIn, grokLoginIssue, refreshGrokLogin, runGrokCli } from "./grokCli.ts";
import { runtimeKeyOf, type AgentAdapter, type TaskRuntimeContext, type TurnInput } from "./types.ts";
import type { ModelOption } from "../types.ts";

const running = new Map<string, AcpRun>();
let usageCache: { key: string; at: number; text: string } | null = null;
let pendingUsage: Promise<string> | null = null;

export function formatGrokBuildUsage(data: any, email: string | null = null): string {
  const used = data?.usedPercent;
  const reset = typeof data?.resetsAt === "string" && Number.isFinite(Date.parse(data.resetsAt))
    ? new Date(data.resetsAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : null;
  const known = data?.status === "ok" && typeof used === "number" && Number.isFinite(used) && used >= 0 && used <= 100;
  return [
    "Grok Build 额度",
    email ? `账号：${email}` : null,
    typeof data?.plan === "string" ? `套餐：${data.plan}` : null,
    known ? `套餐额度：剩余 ${Math.round((100 - used) * 100) / 100}%${reset ? `，${reset} 重置` : ""}`
      : "额度状态：CLI 未返回可用的额度百分比，请在 Grok Build 套餐页面查看",
    data?.payAsYouGo?.mode === "disabled" ? "按量付费：未开启" : null,
    data?.partialFailure ? "额度说明：本次查询有部分信息未获取成功" : null,
    `快照时间：${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}`,
  ].filter(Boolean).join("\n");
}

export function parseGrokModels(text: string): ModelOption[] {
  // `grok models` currently emits text; tolerate a future JSON representation too.
  try {
    const data = JSON.parse(text);
    const rows = Array.isArray(data) ? data : data.models;
    if (Array.isArray(rows)) return rows.flatMap(model => {
      const id = typeof model === "string" ? model : model?.id;
      return typeof id === "string" ? [{ id, label: typeof model?.name === "string" ? model.name : id }] : [];
    });
  } catch { /* Text output. */ }
  return [...new Set(text.split(/\r?\n/).flatMap(line => {
    const match = /^\s*(?:[*•-]\s*)?([a-z][a-z0-9._:/-]+)(?:\s+|$)/.exec(line);
    return match && /grok|composer|claude|gemini|gpt|opus|sonnet|haiku|o[134]-/i.test(match[1]) ? [match[1]] : [];
  }))].map(id => ({ id, label: id }));
}

export class GrokBuildAdapter implements AgentAdapter {
  readonly kind = "grok-build" as const;
  readonly name = "Grok Build";
  readonly description = "Grok 官方编程 CLI；通过 ACP 运行本地任务、续聊，并将工具审批交给 Xgent";
  readonly supportsMcp = true;
  isConfigured() { return cliAvailable(config.grokBuild.bin); }
  configHint() { return "安装 Grok Build CLI 后，在账号区登录 Grok；复用终端的登录状态"; }
  account() { return grokAccount(this.kind); }
  defaultModel() { return config.grokBuild.defaultModel || null; }
  async discoverWorkspaces() { return []; }
  async listModels() {
    await refreshGrokLogin(this.kind);
    if (!grokLoggedIn(this.kind)) return [];
    return parseGrokModels(await runGrokCli(this.kind, ["models"]));
  }
  async getUsageSummary(options?: { refresh?: boolean }) {
    await refreshGrokLogin(this.kind, options?.refresh);
    if (!grokLoggedIn(this.kind)) return `额度状态：${grokLoginIssue(this.kind) || "Grok Build 尚未登录，请在账号区登录后查询额度"}`;
    const email = this.account().email;
    const key = `${config.grokBuild.bin}:${email}`;
    if (!options?.refresh && usageCache?.key === key && Date.now() - usageCache.at < 120_000) return usageCache.text;
    if (pendingUsage) return pendingUsage;
    pendingUsage = grokJson(this.kind, ["usage", "--json"])
      .then(data => {
        const text = formatGrokBuildUsage(data, email);
        usageCache = { key, at: Date.now(), text };
        return text;
      }, () => "额度状态：Grok Build 已登录；CLI 暂未返回真实额度，请在 Grok Build 的套餐页面查看。")
      .finally(() => { pendingUsage = null; });
    return pendingUsage;
  }
  usageAuthenticated() { return grokLoggedIn(this.kind); }
  private async dispatch(ctx: TaskRuntimeContext, input: TurnInput) {
    if (!this.isConfigured()) throw new Error("尚未安装 Grok Build CLI，请在 Agent 配置页安装");
    await refreshGrokLogin(this.kind);
    if (!grokLoggedIn(this.kind)) throw new Error("Grok Build 尚未登录，请在 Agent → Grok Build → 账号中登录");
    const args = [
      ...(ctx.planMode ? ["--permission-mode", "plan"] : []),
      ...ctx.workspaceAccessPaths.filter(dir => dir !== ctx.workspacePath).flatMap(dir => ["--add-dir", dir]),
      "agent", "--no-leader", ...(ctx.permissionMode === "full" && !ctx.planMode ? ["--always-approve"] : []), "stdio",
    ];
    const result = await dispatchViaAcp({ ctx,
      runtime: { label: this.name, bin: config.grokBuild.bin, args, timeoutSec: config.grokBuild.timeoutSec, loginCommand: "grok login", httpMcp: true },
      prompt: buildWorkspacePrompt(ctx.workspacePath, input.text, ctx.workspacePrompt, ctx.workspaceKnowledge, input.images, ctx.workspaceAccessPaths),
      images: input.images, resumeSessionId: ctx.sessionKey, model: ctx.model || this.defaultModel(), effort: null,
      extraDirs: [], mcpServers: ctx.mcpServers,
      register: run => running.set(runtimeKeyOf(ctx), run), unregister: () => { running.delete(runtimeKeyOf(ctx)); },
    });
    if (result.kind === "unavailable") throw new Error(`Grok Build ACP 无法启动：${result.reason}`);
  }
  async run(ctx: TaskRuntimeContext, input: TurnInput) { await this.dispatch(ctx, input); }
  async continueTask(ctx: TaskRuntimeContext, input: TurnInput) { await this.dispatch(ctx, input); }
  async stop(ctx: TaskRuntimeContext) { running.get(runtimeKeyOf(ctx))?.stop("用户停止"); ctx.setStatus("stopped"); }
  async ask(prompt: string, options?: { model?: string | null }) {
    const messages: string[] = [];
    let status = "running";
    const ctx = {
      taskId: randomUUID(), runtimeKey: randomUUID(), workspacePath: os.tmpdir(), workspaceAccessPaths: [],
      permissionMode: "supervised", planMode: true, model: options?.model ?? null, sessionKey: null,
      workspacePrompt: "只回答问题，不修改文件或执行命令。", workspaceKnowledge: [], mcpServers: [],
      agentMessage: (text: string) => messages.push(text), log: () => {}, terminal: () => {}, fileChange: () => {},
      setSessionKey: () => {}, setStatus: (value: string) => { status = value; },
      requestApproval: async () => ({ decision: "deny", note: "一次性问答不允许执行工具操作" }),
    } as unknown as TaskRuntimeContext;
    await this.dispatch(ctx, { text: prompt, images: [] });
    if (status === "failed") throw new Error(messages.join("\n"));
    return messages.join("\n") || null;
  }
}
