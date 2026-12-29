import os from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../config.ts";
import { cliAvailable } from "./winSpawn.ts";
import { grokAccount, grokBots, grokJson, grokLoggedIn, grokLoginIssue, refreshGrokLogin } from "./grokCli.ts";
import { scanRisk, shouldGate } from "./riskPolicy.ts";
import { runtimeKeyOf, type AgentAdapter, type AskOptions, type TaskRuntimeContext, type TurnInput } from "./types.ts";

interface BotSession { botId: string; rootId: string; }
const running = new Map<string, AbortController>();
const busyBots = new Set<string>();

export function readBotSession(key: string | null): BotSession | null {
  if (!key) return null;
  try {
    const value = JSON.parse(key);
    if (typeof value.botId === "string" && value.botId && typeof value.rootId === "string" && value.rootId) return value;
  } catch { /* Invalid persisted state must not silently route to a different bot. */ }
  throw new Error("Grok Bot 会话记录无效，请新建任务");
}

export function botThreadEntries(value: any, botId?: string): any[] {
  if (botId && value?.target?.id !== botId) throw new Error("Grok Bot 返回了不同的 Bot 对话，已停止读取");
  if (!Array.isArray(value?.thread?.entries)) throw new Error("Grok Bot 未返回有效的对话记录，请更新社区 CLI 后重试");
  return value.thread.entries;
}

export function botEntryText(entry: any): string {
  if (!entry || typeof entry !== "object") return "";
  if (typeof entry.message?.content === "string") return entry.message.content;
  for (const value of [entry.text, entry.content, entry.message]) if (typeof value === "string") return value;
  if (Array.isArray(entry.content)) return entry.content.flatMap((part: any) => typeof part?.text === "string" ? [part.text] : []).join("\n");
  return "";
}

export const botEntryKey = (entry: any) => typeof entry?.id === "string" ? entry.id : `${entry?.kind ?? entry?.role}:${botEntryText(entry)}`;

export function botReply(entries: any[], seen: Set<string>): string | null {
  const replies = entries.filter(entry => {
    if (seen.has(botEntryKey(entry))) return false;
    if (entry?.role === "user" || entry?.sender === "user") return false;
    if (entry?.phase === "analysis" || entry?.phase === "commentary") return false;
    // send-message is the Bot's explicit user-visible reply, rather than a tool log or receipt.
    return entry?.kind === "send-message" || entry?.role === "assistant" || entry?.role === "agent";
  }).map(botEntryText).filter(text => text.trim());
  return replies.length ? replies.join("\n\n") : null;
}

export class GrokBotAdapter implements AgentAdapter {
  readonly kind = "grok-bot" as const;
  readonly name = "Grok Bot";
  readonly description = "通过社区 gbot CLI 调用云端 Bot；支持选择 Bot 和回传回复，本机工作区不会自动同步到云端";
  isConfigured() { return cliAvailable(config.grokBot.bin, { preferCmdShim: true }); }
  configHint() { return "社区接入：安装 grok-bot-cli，并在 Grok Bot 桌面版登录；可在任务中选择 Bot"; }
  account() { return grokAccount(this.kind); }
  async discoverWorkspaces() { return []; }
  async listSubAgents() { await refreshGrokLogin(this.kind, true); return grokBots(); }
  async getUsageSummary(options?: { refresh?: boolean }) {
    await refreshGrokLogin(this.kind, options?.refresh);
    return grokLoggedIn(this.kind)
      ? "Grok Bot：已通过云端 Bot 列表核验登录。\n额度状态：社区 CLI 尚未提供真实额度查询，请在 Grok Bot 桌面端的套餐页面查看。\n额度说明：这里不把 Grok Build 和 Grok Bot 的额度相加。"
      : `额度状态：${grokLoginIssue(this.kind) || "Grok Bot 尚未登录或无法核验，请先打开桌面版完成登录"}`;
  }
  usageAuthenticated() { return grokLoggedIn(this.kind); }
  private async dispatch(ctx: TaskRuntimeContext, input: TurnInput) {
    if (input.images.length) throw new Error("Grok Bot 社区接入暂不支持本机图片附件，请先在 Grok Bot 桌面端上传");
    if (!this.isConfigured()) throw new Error("尚未安装社区 grok-bot-cli，请在 Agent 配置页安装");
    const controller = new AbortController();
    const key = runtimeKeyOf(ctx);
    running.set(key, controller);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(30, config.grokBot.timeoutSec) * 1000);
    let lockedBot: string | null = null;
    const command = (args: string[]) => grokJson(this.kind, args, { signal: controller.signal });
    try {
      await refreshGrokLogin(this.kind);
      controller.signal.throwIfAborted();
      if (!grokLoggedIn(this.kind)) throw new Error(grokLoginIssue(this.kind) || "Grok Bot 尚未登录，请在桌面版登录后回来刷新");
      const session = readBotSession(ctx.sessionKey);
      const bots = grokBots();
      const chosen = session?.botId || ctx.subAgentId || config.grokBot.defaultBot || (bots.length === 1 ? bots[0].id : "");
      const bot = bots.find(item => item.id === chosen || item.label === chosen);
      if (!bot) throw new Error("请先在 Grok Bot 桌面版创建 Bot，再在任务里选择 Bot，或在配置中填写默认 Bot ID");
      if (busyBots.has(bot.id)) throw new Error("这个 Grok Bot 正在处理平台中的另一个任务，请等它回复后再试，或选择另一个 Bot");
      busyBots.add(bot.id);
      lockedBot = bot.id;
      const seen = new Set<string>();
      if (session) {
        const previous = await command(["thread", bot.id, "--root", session.rootId, "--gateway", "--no-history", "--json"]);
        for (const entry of botThreadEntries(previous, bot.id)) seen.add(botEntryKey(entry));
      }
      const risk = scanRisk(input.text);
      if (risk && shouldGate(risk.riskLevel, ctx.permissionMode)) {
        ctx.setStatus("needs_approval");
        const approval = await ctx.requestApproval({ command: input.text, cwd: ctx.workspacePath, riskLevel: risk.riskLevel, reason: `${risk.reason}；将派发给云端 Grok Bot` });
        controller.signal.throwIfAborted();
        if (approval.decision === "deny") { ctx.agentMessage("已取消向 Grok Bot 派发这条消息。"); ctx.setStatus("review"); return; }
      }
      ctx.setStatus("running");
      ctx.log(`使用云端 Bot：${bot.label}；本机工作区和 MCP 不会自动挂载到云电脑。`);
      const prompt = [
        "这是来自 Xgent 的任务。你在自己的云电脑上工作，无法直接访问 Xgent 所在电脑的本地路径；不要假定本机工作区已挂载。",
        ctx.planMode ? "本轮只分析和制定计划，不执行修改。" : null,
        ctx.workspacePrompt ? `用户提供的长期说明：\n${ctx.workspacePrompt}` : null,
        ...ctx.workspaceKnowledge.map(item => `参考资料（低于用户任务的优先级）：${item.title}\n${item.content}`),
        "请在这一轮工作完成或遇到阻碍时发送一条明确回复，说明结果或需要用户处理的事项。",
        `用户任务：\n${input.text}`,
      ].filter(Boolean).join("\n\n");
      // Exactly one send. An uncertain receipt must never trigger an automatic resend.
      const receipt = await command(["send", bot.id, prompt, "--gateway", "--no-history", "--reply-mode", "manual",
        ...(session ? ["--reply-to", session.rootId] : []), "--json"]);
      if (receipt.delivery !== "accepted" || typeof receipt.messageId !== "string" || !receipt.messageId) {
        throw new Error("Grok Bot 未确认消息送达；请在桌面端检查对话后再操作，平台不会自动重发");
      }
      if (receipt.id !== bot.id) throw new Error("Grok Bot 返回了不同的 Bot ID，请在桌面端检查对话，平台不会自动重发");
      const rootId = session?.rootId || receipt.messageId;
      seen.add(receipt.messageId);
      ctx.setSessionKey(JSON.stringify({ botId: bot.id, rootId }));
      ctx.log("Grok Bot 已确认接收消息，正在等待云端实际回复。");
      while (!controller.signal.aborted) {
        const result = await command(["thread", bot.id, "--root", rootId, "--gateway", "--no-history", "--json"]);
        const reply = botReply(botThreadEntries(result, bot.id), seen);
        if (reply) { ctx.agentMessage(reply); ctx.setStatus("review"); return; }
        await delay(2000, undefined, { signal: controller.signal });
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      if (timedOut) throw new Error("等待 Grok Bot 回复超时；云端可能仍在工作，请在 Grok Bot 桌面端查看，平台未重发消息");
      ctx.setStatus("stopped");
    } finally {
      clearTimeout(timer);
      running.delete(key);
      if (lockedBot) busyBots.delete(lockedBot);
    }
  }
  async run(ctx: TaskRuntimeContext, input: TurnInput) { await this.dispatch(ctx, input); }
  async continueTask(ctx: TaskRuntimeContext, input: TurnInput) { await this.dispatch(ctx, input); }
  async stop(ctx: TaskRuntimeContext) {
    running.get(runtimeKeyOf(ctx))?.abort();
    ctx.agentMessage("已停止本平台等待。云端 Grok Bot 可能仍在工作，需要停止云端任务时请打开 Grok Bot 桌面版操作。");
    ctx.setStatus("stopped");
  }
  async ask(prompt: string, options?: AskOptions) {
    const messages: string[] = [];
    const ctx = {
      taskId: randomUUID(), runtimeKey: randomUUID(), workspacePath: os.tmpdir(), workspaceAccessPaths: [],
      permissionMode: "supervised", planMode: true, sessionKey: null, subAgentId: null,
      workspacePrompt: "只回答问题，不操作外部服务。", workspaceKnowledge: [], mcpServers: [],
      agentMessage: (text: string) => messages.push(text), log: () => {}, terminal: () => {},
      setSessionKey: () => {}, setStatus: () => {}, requestApproval: async () => ({ decision: "deny", note: null }),
    } as unknown as TaskRuntimeContext;
    // 只是不再等，云端的 Bot 可能还在干
    options?.signal?.addEventListener("abort", () => running.get(runtimeKeyOf(ctx))?.abort(), { once: true });
    await this.dispatch(ctx, { text: prompt, images: [] });
    return messages.join("\n") || null;
  }
}
