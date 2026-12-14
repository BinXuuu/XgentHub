import os from "node:os";
import { randomUUID } from "node:crypto";
import { config } from "../config.ts";
import { spawnCli, killProcessTree, cliAvailable } from "./winSpawn.ts";
import { dispatchViaAcp, type AcpRun } from "./antigravityAcp.ts";
import { buildWorkspacePrompt } from "./workspacePrompt.ts";
import { runtimeKeyOf, type AgentAdapter, type TaskRuntimeContext, type TurnInput } from "./types.ts";
import type { AgentAccountInfo, ModelOption } from "../types.ts";

const running = new Map<string, AcpRun>();
let loggedIn = false;
let userId: string | null = null;
let checkedAt = 0;
let checking: Promise<void> | null = null;

export function runDoubaoCommand(args: string[], timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnCli(config.doubaoCli.bin, args, { preferCmdShim: true });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { killProcessTree(child); reject(new Error("豆包 CLI 查询超时")); }, timeoutMs);
    child.stdin?.end();
    child.stdout?.on("data", d => { stdout = (stdout + d.toString()).slice(-1_000_000); });
    child.stderr?.on("data", d => { stderr = (stderr + d.toString()).slice(-4000); });
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("close", code => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || stdout.trim() || `豆包 CLI 退出码 ${code}`));
    });
  });
}

export async function refreshDoubaoLogin(): Promise<void> {
  if (checking) return checking;
  checking = runDoubaoCommand(["auth", "status", "--verify"])
    .then(text => {
      loggedIn = true;
      userId = /用户\s*ID[：:]\s*(\d+)/i.exec(text)?.[1] ?? null;
    }, () => { loggedIn = false; userId = null; })
    .finally(() => { checkedAt = Date.now(); checking = null; });
  return checking;
}

export async function ensureDoubaoLoginChecked() {
  if (Date.now() - checkedAt > 30_000) await refreshDoubaoLogin();
}

export function parseDoubaoModels(text: string): ModelOption[] {
  const parsed = JSON.parse(text);
  const models = parsed.result?.models ?? parsed.models ?? parsed.data ?? parsed.result ?? parsed;
  if (!Array.isArray(models)) return [];
  return models.flatMap((model: any) => {
    const id = typeof model === "string" ? model : model.id ?? model.model_id ?? model.modelId;
    if (!id) return [];
    return [{ id: String(id), label: String(model.display_name ?? model.displayName ?? model.name ?? id) }];
  });
}

export class DoubaoCliAdapter implements AgentAdapter {
  readonly kind = "doubao-cli" as const;
  readonly name = "豆包 CLI";
  readonly description = "通过豆包官方 CLI 的 ACP 协议运行本地任务，支持续聊、停止和工具审批";
  readonly supportsMcp = true;
  isConfigured() { return cliAvailable(config.doubaoCli.bin); }
  configHint() { return "使用豆包 CLI 账号；在账号区扫码登录，无需火山方舟 API Key"; }
  account(): AgentAccountInfo {
    if (Date.now() - checkedAt > 30_000 && this.isConfigured()) void refreshDoubaoLogin();
    return { id: this.kind, name: "默认账号", home: os.homedir(), isDefault: true, supportsMultiple: false,
      loggedIn, authMode: loggedIn ? "doubao" : null, email: null, plan: null, apiKeyHint: null, baseUrl: null };
  }
  async discoverWorkspaces() { return []; }
  defaultModel() { return null; }
  async getUsageSummary(options?: { refresh?: boolean }): Promise<string | null> {
    if (options?.refresh || Date.now() - checkedAt > 30_000) await refreshDoubaoLogin();
    return ["豆包账号额度",
      `账号：${loggedIn ? `已登录${userId ? `（尾号 ${userId.slice(-6)}）` : ""}` : "未登录"}`,
      "关联入口：豆包 CLI；桌面桥接使用桌面当前账号",
      `额度状态：${loggedIn ? "当前未提供自动额度查询，请在豆包桌面端查看订阅与额度管理" : "请先在 Agent 中扫码登录豆包"}`,
      "额度说明：这里尚未读取到真实余额；同账号的两个入口不重复列卡或相加",
      `快照时间：${new Date(checkedAt || Date.now()).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}`,
    ].join("\n");
  }
  async listModels() {
    try { const text = await runDoubaoCommand(["model", "list", "--json"]); loggedIn = true; checkedAt = Date.now(); return parseDoubaoModels(text); }
    catch { await refreshDoubaoLogin(); return []; }
  }
  private async dispatch(ctx: TaskRuntimeContext, input: TurnInput) {
    await refreshDoubaoLogin();
    if (!loggedIn) { ctx.agentMessage("豆包 CLI 尚未登录：请在 Agent → 豆包 CLI 的账号区扫码登录，再重试。"); ctx.setStatus("failed"); return; }
    const args = ["acp", "serve", "-C", ctx.workspacePath,
      ...(ctx.permissionMode === "full" ? ["--permission-mode", "bypass_permissions"] : []),
      ...(ctx.model ? ["--model", ctx.model] : [])];
    if (ctx.mcpServers.some(s => s.transport === "http")) ctx.log("豆包 CLI 当前接入仅传递 stdio MCP；HTTP MCP 未挂载。");
    const outcome = await dispatchViaAcp({ ctx,
      runtime: { label: "豆包 CLI", bin: config.doubaoCli.bin, args, timeoutSec: config.doubaoCli.timeoutSec, loginCommand: "doubao login" },
      prompt: buildWorkspacePrompt(ctx.workspacePath, input.text, ctx.workspacePrompt, ctx.workspaceKnowledge, input.images, ctx.workspaceAccessPaths),
      images: [], resumeSessionId: ctx.sessionKey, model: null, effort: null, extraDirs: [], mcpServers: ctx.mcpServers,
      register: run => running.set(runtimeKeyOf(ctx), run), unregister: () => { running.delete(runtimeKeyOf(ctx)); },
    });
    if (outcome.kind === "unavailable") { ctx.agentMessage(`豆包 CLI ACP 无法启动：${outcome.reason}`); ctx.setStatus("failed"); }
  }
  async run(ctx: TaskRuntimeContext, input: TurnInput) { await this.dispatch(ctx, input); }
  async continueTask(ctx: TaskRuntimeContext, input: TurnInput) { await this.dispatch(ctx, input); }
  async stop(ctx: TaskRuntimeContext) { running.get(runtimeKeyOf(ctx))?.stop("用户停止"); ctx.setStatus("stopped"); }
  async ask(prompt: string, options?: { model?: string | null }) {
    const messages: string[] = [];
    let status = "running";
    const ctx = {
      taskId: randomUUID(), runtimeKey: randomUUID(), workspacePath: os.tmpdir(), permissionMode: "supervised",
      model: options?.model ?? null, sessionKey: null, workspacePrompt: "", workspaceKnowledge: [], workspaceAccessPaths: [], mcpServers: [],
      agentMessage: (text: string) => messages.push(text), log: () => {}, terminal: () => {}, fileChange: () => {},
      setSessionKey: () => {}, setStatus: (value: string) => { status = value; },
      requestApproval: async () => ({ decision: "deny", note: "一次性问答不允许执行工具操作" }),
    } as unknown as TaskRuntimeContext;
    await this.dispatch(ctx, { text: prompt, images: [] });
    if (status === "failed") throw new Error(messages.join("\n"));
    return messages.join("\n") || null;
  }
}
