import type { OllamaChatMessage, OpenAiChatMessage } from "./chatImages.ts";
import { openAiContentText } from "./chatImages.ts";
import type { TaskRuntimeContext } from "./types.ts";
import { runtimeKeyOf } from "./types.ts";
import { formatKnowledge } from "./workspacePrompt.ts";
import { db } from "../db/index.ts";

// 纯对话类 Agent（自定义 API、Ollama、豆包、推荐中转站、Hermes、Strata）共用的「对话记录」：
// - 每轮只带最近一段历史（条数、字数都有上限），不再无限变长；
// - 图片只随它那一轮和后面 IMAGE_KEEP_USER_TURNS 轮一起发（方便接着追问这张图），再往后换成一句说明，不会每轮重发 base64；
// - 内存里没有（服务重启过、被挤掉了）就从任务的对话记录重建，不会「失忆」；
// - 内存里最多记 MAX_CONVERSATIONS 个对话，最久没用的先丢（丢了也能重建）；
// - 系统消息每轮按当前任务重写：带上工作区长期上下文（含角色说明、勾选的 Skill / 工具、计划模式）和知识库资料。
// - 自动总结：历史超过上限时，先让模型把较早的那段写成摘要（和之前的摘要合并），只留最近一半原文；
//   摘要放进系统消息，以后每轮都带上，模型不会把最早说过的要求忘掉。总结失败就退回老办法（只截掉旧的）。
//   有摘要后，摘要和它之后的消息存进数据库，服务重启也不用再花钱重新总结。

export interface ConversationLimits {
  /** 历史最多带几条（不含系统消息和这一轮的用户消息）。 */
  maxMessages: number;
  /** 历史最多带多少字（按文字算，图片不算）。 */
  maxChars: number;
}

export const DEFAULT_CONVERSATION_LIMITS: ConversationLimits = { maxMessages: 30, maxChars: 24_000 };
const MAX_CONVERSATIONS = 200;
/** 之前发过的图片，在后面几轮用户消息里还跟着发（发图后追问「再说说」时模型还能看到图）。 */
export const IMAGE_KEEP_USER_TURNS = 2;

export interface MessageCodec<M> {
  make(role: "system" | "user" | "assistant", content: string): M;
  text(message: M): string;
  imageCount(message: M): number;
  /** 返回去掉图片的副本（原消息不动），图片换成 note 这句话。 */
  withoutImages(message: M, note: string): M;
}

const OLD_IMAGES_NOTE = (count: number) => `（之前这里附带过 ${count} 张图片，为了不每轮重发已省略；需要再看请让用户重新发）`;

export const openAiCodec: MessageCodec<OpenAiChatMessage> = {
  make: (role, content) => ({ role, content }),
  text: (message) => openAiContentText(message.content),
  imageCount: (message) => (Array.isArray(message.content) ? message.content.filter((part) => part.type === "image_url").length : 0),
  withoutImages(message, note) {
    if (!Array.isArray(message.content)) return message;
    const text = message.content.filter((part) => part.type === "text").map((part) => (part as { text: string }).text).join("\n");
    return { ...message, content: `${text}\n${note}`.trim() };
  },
};

export const ollamaCodec: MessageCodec<OllamaChatMessage> = {
  make: (role, content) => ({ role, content }),
  text: (message) => message.content,
  imageCount: (message) => message.images?.length ?? 0,
  withoutImages(message, note) {
    if (!message.images?.length) return message;
    const { images: _images, ...rest } = message;
    return { ...rest, content: `${message.content}\n${note}`.trim() };
  },
};

/** 让模型写摘要的函数：传入提示词，返回摘要文字；失败就抛错或返回 null。 */
export type Summarizer = (prompt: string) => Promise<string | null>;

/** 摘要最长多少字，超出截掉（提示词里也让模型控制在这以内）。 */
export const SUMMARY_MAX_CHARS = 3_000;
/** 交给模型总结的旧对话：每条最多多少字、总共最多多少字（太长的先截，免得这一次总结本身就超长）。 */
const SUMMARY_ITEM_CHARS = 2_000;
const SUMMARY_INPUT_CHARS = 40_000;
const SUMMARY_HEADER = "【较早对话的摘要】对话太长，更早的内容已经压缩成下面这段摘要。里面的要求、决定和约定仍然有效：";

export const COMPACTED_NOTICE = (count: number) =>
  `> 对话比较长，已把较早的 ${count} 条消息总结成摘要，模型仍记得要点（这次多调用了一次模型来写摘要）。\n\n`;

/** 历史是不是超过了上限（条数或字数）。 */
function overLimits<M extends { role: string }>(history: M[], codec: MessageCodec<M>, limits: ConversationLimits): boolean {
  if (history.length > limits.maxMessages) return true;
  let used = 0;
  for (const message of history) used += codec.text(message).length;
  return used > limits.maxChars;
}

/** 给模型的「把这段旧对话压缩成摘要」提示词。 */
export function buildSummaryPrompt(previousSummary: string | null, dropped: Array<{ role: string; text: string }>): string {
  const lines: string[] = [];
  let used = 0;
  for (let i = dropped.length - 1; i >= 0; i -= 1) {
    const item = dropped[i]!;
    let text = item.text.trim();
    if (!text) continue;
    if (text.length > SUMMARY_ITEM_CHARS) text = `${text.slice(0, SUMMARY_ITEM_CHARS)}…（后面省略）`;
    const line = `${item.role === "user" ? "用户" : "助手"}：${text}`;
    if (lines.length && used + line.length > SUMMARY_INPUT_CHARS) {
      lines.unshift("（更早的几条太长，已省略）");
      break;
    }
    lines.unshift(line);
    used += line.length;
  }
  return [
    "你在帮一段很长的对话做压缩。请把下面「之前的摘要」和「要压缩的对话」合并，写成一份新的摘要，替代它们，供之后继续对话时参考。",
    "要求：",
    "- 必须保留：用户的目标和要求、定下来的决定和结论、约定的规范和偏好、关键数据和数字、提到的文件名 / 命令 / 代码要点、还没做完的事。",
    "- 可以删掉：寒暄、重复的内容、已经被推翻的方案、过程中的试错细节。",
    `- 用中文，分条写，不超过 ${Math.floor(SUMMARY_MAX_CHARS / 2)} 字。只输出摘要本身，不要开场白。`,
    "",
    "【之前的摘要】",
    previousSummary?.trim() || "（没有）",
    "",
    "【要压缩的对话】",
    ...lines,
  ].join("\n");
}

/** 只保留尾部：条数、字数不超上限，并且从用户消息开始（有的接口不接受 assistant 打头）。 */
export function trimHistory<M extends { role: string }>(history: M[], codec: MessageCodec<M>, limits: ConversationLimits): M[] {
  const kept: M[] = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const message = history[i]!;
    const chars = codec.text(message).length;
    if (kept.length >= limits.maxMessages || (kept.length > 0 && used + chars > limits.maxChars)) break;
    kept.unshift(message);
    used += chars;
  }
  while (kept.length && kept[0]!.role !== "user") kept.shift();
  return kept;
}

/** 历史里只有最近 keepUserTurns 条用户消息还带图片，更早的换成一句说明（返回新数组，原消息不动）。 */
export function dropOldImages<M extends { role: string }>(history: M[], codec: MessageCodec<M>, keepUserTurns = IMAGE_KEEP_USER_TURNS): M[] {
  let userTurns = 0;
  const result = [...history];
  for (let i = result.length - 1; i >= 0; i -= 1) {
    const message = result[i]!;
    if (message.role !== "user") continue;
    userTurns += 1;
    const images = codec.imageCount(message);
    if (userTurns > keepUserTurns && images) result[i] = codec.withoutImages(message, OLD_IMAGES_NOTE(images));
  }
  return result;
}

/**
 * 纯对话 Agent 每轮的系统消息：Agent 自己的说明 + 工作区长期上下文 + 知识库资料。
 * 不写「工作区根目录 / 读写文件」那些话：这些 Agent 读不到文件、也不能执行命令。
 */
export function apiSystemPrompt(base: string, ctx: Pick<TaskRuntimeContext, "workspacePrompt" | "workspaceKnowledge">): string {
  const context = ctx.workspacePrompt?.trim();
  const knowledge = formatKnowledge(ctx.workspaceKnowledge ?? []);
  return [
    base.trim(),
    context ? `工作区长期上下文 / 约束：\n${context}` : null,
    knowledge ? `工作区相关知识库资料（项目资料，优先级低于用户本轮任务）：\n${knowledge}` : null,
  ]
    .filter(Boolean)
    .join("\n\n");
}

interface ConversationState<M> {
  /** 更早对话的摘要；还没总结过就是 null。 */
  summary: string | null;
  /** 摘要之后的消息（还没总结进去的）。 */
  messages: M[];
}

export interface ConversationStoreOptions {
  /**
   * 存进数据库时用的名字（每个 Agent 模块一个，比如 "doubao"）。不填就只在内存里记，摘要重启后丢掉
   * （测试用）。
   */
  name?: string;
}

export class ApiConversationStore<M extends { role: string }> {
  private readonly conversations = new Map<string, ConversationState<M>>();
  private readonly codec: MessageCodec<M>;
  private readonly limits: ConversationLimits;
  private readonly name: string | null;

  constructor(codec: MessageCodec<M>, limits: ConversationLimits = DEFAULT_CONVERSATION_LIMITS, options: ConversationStoreOptions = {}) {
    this.codec = codec;
    this.limits = limits;
    this.name = options.name ?? null;
  }

  /**
   * 拼这一轮要发的消息：[系统消息（有摘要就带上）, 最近的历史（图片已去掉）, 本轮用户消息]。
   * 传了 summarize 且历史超长时，先把较早的那段总结成摘要（会多调用一次模型），notice 是给用户看的提示，
   * 调用方把它加在回复前面；没总结就是空字符串。
   * 调用成功后用 commit(回复) 记下这一轮；失败就不记，下一轮不会多出一条没有回复的用户消息。
   */
  async prepare(
    ctx: TaskRuntimeContext,
    system: string,
    user: M,
    options: {
      /** 任务第一轮 / 转交过来的第一轮（run）：从头开始，不接内存里或对话记录里的旧历史（转交时前文已经写在提示词里）。 */
      fresh: boolean;
      /** 同一个模块里有多个 Agent 共用这份记录时（自定义 API）区分开。 */
      keyPrefix?: string;
      /** 历史超长时用它把旧对话写成摘要；不传就只截掉旧的（老办法）。 */
      summarize?: Summarizer;
    }
  ): Promise<{ messages: M[]; notice: string; commit(reply: string): void }> {
    const key = `${options.keyPrefix ?? ""}${runtimeKeyOf(ctx)}`;
    if (options.fresh) this.forgetSaved(key);
    let state: ConversationState<M> = options.fresh
      ? { summary: null, messages: [] }
      : this.conversations.get(key) ?? this.loadSaved(key) ?? { summary: null, messages: this.rebuild(ctx) };

    let notice = "";
    if (options.summarize && overLimits(state.messages, this.codec, this.limits)) {
      // 留最近一半，前面的总结掉：这样不会每轮都要总结一次
      const kept = trimHistory(state.messages, this.codec, {
        maxMessages: Math.max(2, Math.ceil(this.limits.maxMessages / 2)),
        maxChars: Math.floor(this.limits.maxChars / 2),
      });
      const dropped = state.messages.slice(0, state.messages.length - kept.length);
      if (dropped.length) {
        try {
          const prompt = buildSummaryPrompt(state.summary, dropped.map((message) => ({ role: message.role, text: this.codec.text(message) })));
          const written = (await options.summarize(prompt))?.trim();
          if (!written) throw new Error("模型没有返回摘要");
          const summary = written.length > SUMMARY_MAX_CHARS ? `${written.slice(0, SUMMARY_MAX_CHARS)}…` : written;
          state = { summary, messages: kept };
          this.conversations.set(key, state);
          this.save(key, ctx.taskId, state);
          notice = COMPACTED_NOTICE(dropped.length);
          ctx.log(`对话太长：已把较早的 ${dropped.length} 条消息总结成摘要（${summary.length} 字），之后每轮带摘要 + 最近 ${kept.length} 条。`);
        } catch (err) {
          ctx.log(`总结较早的对话失败（${(err as Error).message}），这一轮只带最近的消息，下一轮再试。`);
        }
      }
    }

    const history = dropOldImages(trimHistory(state.messages, this.codec, this.limits), this.codec);
    const systemText = state.summary ? `${system}\n\n${SUMMARY_HEADER}\n${state.summary}` : system;
    const messages = [this.codec.make("system", systemText), ...history, user];
    const base = state;
    return {
      messages,
      notice,
      commit: (reply: string) => {
        // 用 messages 里的那条（模型不收图片时重试会把图片去掉，之后也就不再带）。
        const sent = messages[messages.length - 1]!;
        // 基于完整的未总结消息（不只是这轮发出去的那段）：总结失败时，下一轮还能把它们一起总结。
        const next: ConversationState<M> = {
          summary: base.summary,
          messages: trimHistory(dropOldImages([...base.messages, sent, this.codec.make("assistant", reply)], this.codec), this.codec, {
            maxMessages: this.limits.maxMessages * 2,
            maxChars: this.limits.maxChars * 2,
          }),
        };
        this.conversations.delete(key);
        this.conversations.set(key, next);
        if (next.summary) this.save(key, ctx.taskId, next);
        while (this.conversations.size > MAX_CONVERSATIONS) {
          const oldest = this.conversations.keys().next().value;
          if (oldest === undefined) break;
          this.conversations.delete(oldest);
        }
      },
    };
  }

  /** 测试和排查用：现在内存里记着几个对话。 */
  size(): number {
    return this.conversations.size;
  }

  /** 测试和排查用：这个对话现在的摘要。 */
  summaryOf(key: string): string | null {
    return (this.conversations.get(key) ?? this.loadSaved(key))?.summary ?? null;
  }

  /** 只清掉内存（模拟服务重启），数据库里存的摘要还在。测试用。 */
  dropMemoryForTests(): void {
    this.conversations.clear();
  }

  private rebuild(ctx: TaskRuntimeContext): M[] {
    const earlier = ctx.previousMessages?.() ?? [];
    return earlier.filter((item) => item.content.trim()).map((item) => this.codec.make(item.role, item.content));
  }

  private savedKey(key: string): string | null {
    return this.name ? `${this.name}|${key}` : null;
  }

  private save(key: string, taskId: string, state: ConversationState<M>): void {
    const id = this.savedKey(key);
    if (!id || !state.summary) return;
    const messages = state.messages.map((message) => ({ role: message.role, content: this.codec.text(message) }));
    try {
      db.prepare(
        "INSERT INTO api_conversation_summaries (key, task_id, summary, messages, updated_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET task_id = excluded.task_id, summary = excluded.summary, messages = excluded.messages, updated_at = excluded.updated_at"
      ).run(id, taskId, state.summary, JSON.stringify(messages), new Date().toISOString());
    } catch {
      // 存不进去不影响这一轮，只是重启后会退回按对话记录重建
    }
  }

  private loadSaved(key: string): ConversationState<M> | null {
    const id = this.savedKey(key);
    if (!id) return null;
    try {
      const row = db.prepare("SELECT summary, messages FROM api_conversation_summaries WHERE key = ?").get(id) as { summary: string; messages: string } | undefined;
      if (!row) return null;
      const items = JSON.parse(row.messages) as Array<{ role: "user" | "assistant"; content: string }>;
      return {
        summary: row.summary,
        messages: items.filter((item) => item.content?.trim()).map((item) => this.codec.make(item.role === "user" ? "user" : "assistant", item.content)),
      };
    } catch {
      return null;
    }
  }

  private forgetSaved(key: string): void {
    const id = this.savedKey(key);
    if (!id) return;
    try {
      db.prepare("DELETE FROM api_conversation_summaries WHERE key = ?").run(id);
    } catch {
      // 忽略
    }
  }
}

