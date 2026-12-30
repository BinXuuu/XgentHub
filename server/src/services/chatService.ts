import { replyDrafts } from "./replyDrafts.ts";
import { nanoid } from "nanoid";
import { db } from "../db/index.ts";
import { bus } from "../eventBus.ts";
import { PASTED_TEXT_RE, expandPastedText } from "./pastedText.ts";
import { getAdapter } from "../adapters/registry.ts";
import { assertConnected } from "./agentConnectionService.ts";
import { resolveMcpServers } from "./mcpServerService.ts";
import { buildLibraryContext } from "./resourceLibraryService.ts";
import { buildSkillReadAccess } from "./skillAccessService.ts";
import { getKnowledgeEntriesByIds, selectTurnKnowledge } from "./knowledgeService.ts";
import type { AgentKind, ChatStatus, MessageRole } from "../types.ts";

function safeJsonParse<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

interface ChatRow {
  id: string;
  agent_id: string;
  agent_kind: AgentKind;
  title: string;
  model: string | null;
  status: ChatStatus;
  mcp_server_ids: string;
  tool_ids: string;
  skill_ids: string;
  knowledge_ids: string;
  created_at: string;
  updated_at: string;
}

interface ChatMessageRow {
  id: string;
  chat_id: string;
  role: MessageRole;
  content: string;
  images: string;
  created_at: string;
}

export interface ChatConversation {
  id: string;
  agentId: string;
  agentKind: AgentKind;
  title: string;
  model: string | null;
  status: ChatStatus;
  mcpServerIds: string[];
  toolIds: string[];
  skillIds: string[];
  knowledgeIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: string;
  chatId: string;
  role: MessageRole;
  content: string;
  images: string[];
  createdAt: string;
}

/** 建的时候没起名：库里存空，第一句话到了再定；在那之前显示这个。 */
export const UNNAMED_CHAT_TITLE = "新聊天";
const AUTO_TITLE_MAX_CHARS = 30;

/** 用一段话的第一行当聊天名称；只有图片或只有粘贴的长文本时返回空，等下一句。 */
export function chatTitleFromMessage(text: string): string {
  const line = text
    .replace(PASTED_TEXT_RE, "")
    .split("\n")
    .map((item) => item.trim().replace(/^(?:[#>*-]+\s+)+/, "").replace(/\s+/g, " "))
    .find(Boolean) ?? "";
  const chars = [...line];
  return chars.length > AUTO_TITLE_MAX_CHARS ? `${chars.slice(0, AUTO_TITLE_MAX_CHARS).join("")}…` : line;
}

function toChat(row: ChatRow): ChatConversation {
  return {
    id: row.id,
    agentId: row.agent_id,
    agentKind: row.agent_kind,
    title: row.title || UNNAMED_CHAT_TITLE,
    model: row.model ?? null,
    status: row.status ?? "idle",
    mcpServerIds: safeJsonParse(row.mcp_server_ids ?? "[]", []),
    toolIds: safeJsonParse(row.tool_ids ?? "[]", []),
    skillIds: safeJsonParse(row.skill_ids ?? "[]", []),
    knowledgeIds: safeJsonParse(row.knowledge_ids ?? "[]", []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMessage(row: ChatMessageRow): ChatMessage {
  return {
    id: row.id,
    chatId: row.chat_id,
    role: row.role,
    content: row.content,
    images: JSON.parse(row.images || "[]") as string[],
    createdAt: row.created_at,
  };
}

// 聊天有变化就说一声，别的设备上开着的聊天列表和聊天页据此刷新。紧挨着的几次（存消息 + 改状态）并成一次。
const changedChats = new Set<string>();

function announceChange(chatId: string): void {
  if (changedChats.size === 0) {
    setImmediate(() => {
      const ids = [...changedChats];
      changedChats.clear();
      for (const id of ids) bus.emit("dashboard", { kind: "chat_changed", chatId: id });
    });
  }
  changedChats.add(chatId);
}

function insertMessage(chatId: string, role: MessageRole, content: string, images: string[] = []): ChatMessage {
  const now = new Date().toISOString();
  const id = nanoid();
  db.prepare("INSERT INTO chat_messages (id, chat_id, role, content, images, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    id,
    chatId,
    role,
    content,
    JSON.stringify(images),
    now
  );
  db.prepare("UPDATE chats SET updated_at = ? WHERE id = ?").run(now, chatId);
  announceChange(chatId);
  return {
    id,
    chatId,
    role,
    content,
    images,
    createdAt: now,
  };
}

const HISTORY_MAX_MESSAGES = 20;
const HISTORY_MAX_CHARS = 8000;
const HISTORY_ITEM_CHARS = 1500;
const CHAT_FAILURE_PREFIX = "调用失败：";
const CHAT_STOPPED_TEXT = "已停止，这一轮还没有写出内容。";

/**
 * 聊天的 ask() 是一次性调用，Agent 自己不记得前文，所以每轮把之前的对话带上：
 * 从最新往前取，最多 20 条、约 8000 字，单条过长截断，再按时间顺序排好。
 */
export function formatChatHistory(messages: Pick<ChatMessage, "role" | "content" | "images">[]): string | null {
  // 「调用失败：…」「已停止…」只是给用户看的说明，不是 Agent 说的话，不带进历史。
  const conversation = messages.filter(
    (message) => message.role === "user" || (message.role === "agent" && !message.content.startsWith(CHAT_FAILURE_PREFIX) && message.content !== CHAT_STOPPED_TEXT)
  );
  const picked: string[] = [];
  let used = 0;
  let omitted = false;
  for (let i = conversation.length - 1; i >= 0; i--) {
    const message = conversation[i];
    let text = message.content.trim();
    if (text.length > HISTORY_ITEM_CHARS) text = `${text.slice(0, HISTORY_ITEM_CHARS - 1)}…`;
    if (message.images.length) text = `${text}${text ? " " : ""}[附图 ${message.images.length} 张]`;
    if (!text) continue;
    const line = `${message.role === "user" ? "用户" : "你（Agent）"}：${text}`;
    if (picked.length >= HISTORY_MAX_MESSAGES || (picked.length > 0 && used + line.length > HISTORY_MAX_CHARS)) {
      omitted = true;
      break;
    }
    picked.push(line);
    used += line.length;
  }
  if (picked.length === 0) return null;
  return [
    `以下是这个聊天之前的对话记录（按时间顺序${omitted ? "，更早的已省略" : ""}），用来理解上下文：`,
    ...picked.reverse(),
  ].join("\n\n");
}

// 勾选的 Skill/工具/知识库和之前的对话每轮拼在前面，不进聊天记录。
// 聊天的 Agent 是角色时，角色自带的知识组也按任务同样的规则带上（小组整组、大组挑相关的）。
export function buildChatPrompt(
  chat: Pick<ChatConversation, "skillIds" | "toolIds" | "knowledgeIds">,
  userText: string,
  history: Pick<ChatMessage, "role" | "content" | "images">[] = [],
  roleKnowledgeGroupIds: string[] = []
): string {
  const library = buildLibraryContext(chat, userText);
  const picked = getKnowledgeEntriesByIds(chat.knowledgeIds);
  const pickedIds = new Set(picked.map((entry) => entry.id));
  const knowledge = [...picked, ...selectTurnKnowledge(roleKnowledgeGroupIds, userText).filter((entry) => !pickedIds.has(entry.id))];
  const historyBlock = formatChatHistory(history);
  if (!library && knowledge.length === 0 && !historyBlock) return userText;
  const knowledgeBlock = knowledge.length
    ? [
        "这次对话的知识库资料（参考用，优先级低于用户本轮消息）：",
        ...knowledge.map((entry, index) => `${index + 1}. ${entry.title}\n${entry.content}`),
      ].join("\n\n")
    : null;
  return [library, knowledgeBlock, historyBlock, "用户本轮消息：", userText].filter(Boolean).join("\n\n");
}

function setChatStatus(chatId: string, status: ChatStatus): void {
  const now = new Date().toISOString();
  db.prepare("UPDATE chats SET status = ?, updated_at = ? WHERE id = ?").run(status, now, chatId);
  announceChange(chatId);
}

/** 正在回复的聊天，点「停止」时用 */
const replying = new Map<string, AbortController>();

/** 等结果，但点了「停止」就不再等：有的 Agent 收到停止要过一会儿才真正退出。 */
function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("已停止")), { once: true });
    work.then(resolve, reject);
  });
}

export const chatService = {
  listChats(): ChatConversation[] {
    return (db.prepare("SELECT * FROM chats ORDER BY updated_at DESC, rowid DESC").all() as unknown as ChatRow[]).map(toChat);
  },

  getChat(id: string): ChatConversation | null {
    const row = db.prepare("SELECT * FROM chats WHERE id = ?").get(id) as ChatRow | undefined;
    return row ? toChat(row) : null;
  },

  createChat(input: { agentId: string; title?: string; model?: string | null; mcpServerIds?: string[] }): ChatConversation {
    const agent = getAdapter(input.agentId);
    if (!agent) throw new Error("找不到这个 Agent");
    if (!agent.isConfigured()) throw new Error("这个 Agent 还没有配置好");
    assertConnected(agent);
    const title = input.title?.trim() ?? "";
    const role = agent.roleInfo ?? null;
    const model = input.model?.trim() || role?.model || null;
    const mcpServerIds = [...new Set(input.mcpServerIds ?? role?.mcpServerIds ?? [])];
    const now = new Date().toISOString();
    const id = nanoid();
    db.prepare(
      "INSERT INTO chats (id, agent_id, agent_kind, title, model, status, mcp_server_ids, tool_ids, skill_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      id,
      input.agentId,
      agent.kind,
      title,
      model,
      "idle",
      JSON.stringify(mcpServerIds),
      JSON.stringify(role?.toolIds ?? []),
      JSON.stringify(role?.skillIds ?? []),
      now,
      now
    );
    announceChange(id);
    return this.getChat(id)!;
  },

  renameChat(id: string, title: string): ChatConversation {
    const trimmed = title.trim();
    if (!trimmed) throw new Error("聊天名称为必填项");
    const chat = this.getChat(id);
    if (!chat) throw new Error("找不到这个聊天");
    const now = new Date().toISOString();
    db.prepare("UPDATE chats SET title = ?, updated_at = ? WHERE id = ?").run(trimmed, now, id);
    announceChange(id);
    return { ...chat, title: trimmed, updatedAt: now };
  },

  updateChatModel(id: string, model: string | null): ChatConversation {
    const chat = this.getChat(id);
    if (!chat) throw new Error("找不到这个聊天");
    const normalized = model?.trim() || null;
    const now = new Date().toISOString();
    db.prepare("UPDATE chats SET model = ?, updated_at = ? WHERE id = ?").run(normalized, now, id);
    announceChange(id);
    return { ...chat, model: normalized, updatedAt: now };
  },

  setChatMcpServers(id: string, mcpServerIds: string[]): ChatConversation {
    const chat = this.getChat(id);
    if (!chat) throw new Error("找不到这个聊天");
    const deduped = [...new Set(mcpServerIds)];
    const now = new Date().toISOString();
    db.prepare("UPDATE chats SET mcp_server_ids = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(deduped), now, id);
    announceChange(id);
    return { ...chat, mcpServerIds: deduped, updatedAt: now };
  },

  setChatTools(id: string, toolIds: string[]): ChatConversation {
    const chat = this.getChat(id);
    if (!chat) throw new Error("找不到这个聊天");
    const deduped = [...new Set(toolIds)];
    const now = new Date().toISOString();
    db.prepare("UPDATE chats SET tool_ids = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(deduped), now, id);
    announceChange(id);
    return { ...chat, toolIds: deduped, updatedAt: now };
  },

  setChatSkills(id: string, skillIds: string[]): ChatConversation {
    const chat = this.getChat(id);
    if (!chat) throw new Error("找不到这个聊天");
    const deduped = [...new Set(skillIds)];
    const now = new Date().toISOString();
    db.prepare("UPDATE chats SET skill_ids = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(deduped), now, id);
    announceChange(id);
    return { ...chat, skillIds: deduped, updatedAt: now };
  },

  setChatKnowledge(id: string, knowledgeIds: string[]): ChatConversation {
    const chat = this.getChat(id);
    if (!chat) throw new Error("找不到这个聊天");
    const deduped = [...new Set(knowledgeIds)];
    const now = new Date().toISOString();
    db.prepare("UPDATE chats SET knowledge_ids = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(deduped), now, id);
    announceChange(id);
    return { ...chat, knowledgeIds: deduped, updatedAt: now };
  },

  updateChatAgent(id: string, agentId: string): ChatConversation {
    const chat = this.getChat(id);
    if (!chat) throw new Error("找不到这个聊天");
    const agent = getAdapter(agentId);
    if (!agent) throw new Error("找不到这个 Agent");
    if (!agent.isConfigured()) throw new Error("这个 Agent 还没有配置好");
    assertConnected(agent);
    const now = new Date().toISOString();
    db.prepare("UPDATE chats SET agent_id = ?, agent_kind = ?, model = NULL, updated_at = ? WHERE id = ?").run(agentId, agent.kind, now, id);
    announceChange(id);
    return { ...chat, agentId, agentKind: agent.kind, model: null, updatedAt: now };
  },

  deleteChat(id: string): void {
    const result = db.prepare("DELETE FROM chats WHERE id = ?").run(id);
    if (result.changes === 0) throw new Error("找不到这个聊天");
    replying.get(id)?.abort();
    announceChange(id);
  },

  /** 停下正在写的回复，已经写出来的部分留着。返回 false：现在没有在回复。 */
  stopReply(id: string): boolean {
    const controller = replying.get(id);
    controller?.abort();
    return Boolean(controller);
  },

  listMessages(chatId: string): ChatMessage[] {
    return (db.prepare("SELECT * FROM chat_messages WHERE chat_id = ? ORDER BY created_at ASC, rowid ASC").all(chatId) as unknown as ChatMessageRow[]).map(
      toMessage
    );
  },

  async sendMessage(chatId: string, content: string, images: string[] = []): Promise<{ userMessage: ChatMessage; agentMessage: ChatMessage }> {
    const chat = this.getChat(chatId);
    if (!chat) throw new Error("找不到这个聊天");
    if (chat.status === "running") throw new Error("Agent 正在回复，请等这一轮完成后再发送");
    const text = content.trim();
    if (!text && images.length === 0) throw new Error("消息或图片不能为空");
    const agent = getAdapter(chat.agentId);
    if (!agent) throw new Error("找不到这个 Agent");
    if (!agent.isConfigured()) throw new Error("这个 Agent 还没有配置好");
    assertConnected(agent);
    if (!agent.ask) throw new Error("这个 Agent 暂不支持纯聊天");

    const history = this.listMessages(chatId);
    const autoTitle = chatTitleFromMessage(text);
    if (autoTitle) db.prepare("UPDATE chats SET title = ? WHERE id = ? AND title = ''").run(autoTitle, chatId);
    const userMessage = insertMessage(chatId, "user", text, images);
    const imageNote = images.length > 0 ? `\n\n图片附件路径：\n${images.map((image, index) => `${index + 1}. ${image}`).join("\n")}` : "";
    const skillIds = [...new Set([...chat.skillIds, ...(agent.roleInfo?.skillIds ?? [])])];
    const skillAccess = agent.supportsMcp ? buildSkillReadAccess(skillIds) : null;
    const mcpServers = [...resolveMcpServers([...new Set([...chat.mcpServerIds, ...(agent.roleInfo?.mcpServerIds ?? [])])]), ...(skillAccess?.server ? [skillAccess.server] : [])];
    const controller = new AbortController();
    replying.set(chatId, controller);
    const channel = `chat:${chatId}`;
    // 这一轮结束后才到的片段不要，不然页面上会多出一个永远写不完的气泡
    let open = true;
    const close = () => {
      open = false;
      return replyDrafts.take(channel, "reply").trim();
    };
    let answer: string;
    let status: ChatStatus = "idle";
    setChatStatus(chatId, "running");
    try {
      const prompt = buildChatPrompt({ ...chat, skillIds }, `${expandPastedText(text) || "请查看图片附件。"}${imageNote}`, history, agent.roleInfo?.knowledgeGroupIds ?? []);
      const asked = agent.ask([skillAccess?.prompt, prompt].filter(Boolean).join("\n\n"), {
        model: chat.model,
        mcpServers,
        images,
        signal: controller.signal,
        onDelta: (delta, options) => {
          if (open) replyDrafts.push(channel, "reply", delta, options);
        },
      });
      answer = (await untilStopped(asked, controller.signal))?.trim() || "没有返回内容";
    } catch (err) {
      // 停止、断线时，已经写出来的文字留下
      const written = close();
      if (controller.signal.aborted) {
        answer = written ? `${written}\n\n> 这一轮中途停了，上面是停下之前已经写出来的部分。` : CHAT_STOPPED_TEXT;
      } else {
        status = "failed";
        const reason = (err as Error).message;
        answer = written ? `${written}\n\n> 写到这里断了：${reason}` : `${CHAT_FAILURE_PREFIX}${reason}`;
      }
    } finally {
      close();
      replying.delete(chatId);
      skillAccess?.close();
    }
    if (!this.getChat(chatId)) throw new Error("这个聊天已经删除了");
    const agentMessage = insertMessage(chatId, "agent", answer);
    setChatStatus(chatId, status);
    return { userMessage, agentMessage };
  },
};
