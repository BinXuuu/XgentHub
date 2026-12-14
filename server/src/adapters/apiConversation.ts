import type { OllamaChatMessage, OpenAiChatMessage } from "./chatImages.ts";
import { openAiContentText } from "./chatImages.ts";
import type { TaskRuntimeContext } from "./types.ts";
import { runtimeKeyOf } from "./types.ts";
import { formatKnowledge } from "./workspacePrompt.ts";

// 纯对话类 Agent（自定义 API、Ollama、豆包、推荐中转站、Hermes、Strata）共用的「对话记录」：
// - 每轮只带最近一段历史（条数、字数都有上限），不再无限变长；
// - 图片只随它那一轮和后面 IMAGE_KEEP_USER_TURNS 轮一起发（方便接着追问这张图），再往后换成一句说明，不会每轮重发 base64；
// - 内存里没有（服务重启过、被挤掉了）就从任务的对话记录重建，不会「失忆」；
// - 内存里最多记 MAX_CONVERSATIONS 个对话，最久没用的先丢（丢了也能重建）；
// - 系统消息每轮按当前任务重写：带上工作区长期上下文（含角色说明、勾选的 Skill / 工具、计划模式）和知识库资料。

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

export class ApiConversationStore<M extends { role: string }> {
  private readonly conversations = new Map<string, M[]>();
  private readonly codec: MessageCodec<M>;
  private readonly limits: ConversationLimits;

  constructor(codec: MessageCodec<M>, limits: ConversationLimits = DEFAULT_CONVERSATION_LIMITS) {
    this.codec = codec;
    this.limits = limits;
  }

  /**
   * 拼这一轮要发的消息：[系统消息, 最近的历史（图片已去掉）, 本轮用户消息]。
   * 调用成功后用 commit(回复) 记下这一轮；失败就不记，下一轮不会多出一条没有回复的用户消息。
   */
  prepare(
    ctx: TaskRuntimeContext,
    system: string,
    user: M,
    options: {
      /** 任务第一轮 / 转交过来的第一轮（run）：从头开始，不接内存里或对话记录里的旧历史（转交时前文已经写在提示词里）。 */
      fresh: boolean;
      /** 同一个模块里有多个 Agent 共用这份记录时（自定义 API）区分开。 */
      keyPrefix?: string;
    }
  ): { messages: M[]; commit(reply: string): void } {
    const key = `${options.keyPrefix ?? ""}${runtimeKeyOf(ctx)}`;
    const previous = options.fresh ? [] : this.conversations.get(key) ?? this.rebuild(ctx);
    const history = dropOldImages(trimHistory(previous, this.codec, this.limits), this.codec);
    const messages = [this.codec.make("system", system), ...history, user];
    return {
      messages,
      commit: (reply: string) => {
        // 用 messages 里的那条（模型不收图片时重试会把图片去掉，之后也就不再带）。
        const sent = messages[messages.length - 1]!;
        const next = trimHistory(dropOldImages([...history, sent, this.codec.make("assistant", reply)], this.codec), this.codec, {
          maxMessages: this.limits.maxMessages * 2,
          maxChars: this.limits.maxChars * 2,
        });
        this.conversations.delete(key);
        this.conversations.set(key, next);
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

  private rebuild(ctx: TaskRuntimeContext): M[] {
    const earlier = ctx.previousMessages?.() ?? [];
    return earlier.filter((item) => item.content.trim()).map((item) => this.codec.make(item.role, item.content));
  }
}
