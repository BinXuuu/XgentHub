import { useEffect, useMemo, useRef, useState } from "react";
import { AgentMark } from "./AgentMark";
import { ModelPicker } from "./ModelPicker";
import { defaultModelLabel, useDefaultModel } from "../hooks/useDefaultModel";
import { FindBar } from "./FindBar";
import { scrollToMessage, takeMessageFocus } from "../utils/messageFocus";
import type { ClipboardEvent, FormEvent } from "react";
import { ChevronDown, Image, Mic, PanelLeftOpen, Paperclip, SendHorizontal, Square } from "lucide-react";
import { api, ApiError } from "../api/client";
import type { AgentDescriptor, ChatConversation, ChatMessage, ModelOption } from "../api/types";
import { ChatKnowledgeTab, McpTab, SkillsTab, ToolsTab } from "./SelectionTabs";
import { RoleMemoryProposals } from "./RoleMemoryProposals";
import { AttachmentButton, AttachmentChips, type AttachmentButtonHandle } from "./AttachmentBar";
import { handleImageDrop, handleImagePaste } from "../utils/attachments";
import { alertDialog } from "../utils/dialog";
import { AgentText } from "./AgentText";
import { useSSE } from "../hooks/useSSE";
import { clearDraft, onDraftChanged, readDraft, restoreDraft, saveDraft } from "../utils/composerDraft";
import { applyReplyDraft, type ReplyDraft, type ReplyDraftPayload } from "../utils/replyDraft";
import { QuoteSelection, appendQuote } from "./QuoteSelection";
import { UserText } from "./UserText";
import { handleLongTextPaste } from "../utils/pastedText";
import { speechErrorMessage, speechUnavailableReason } from "../utils/speechInput";
import { agentNameOf, type AgentNames } from "../utils/agentLabels";
import { LOAD_NOW } from "../utils/imagePriority";

/** "正在回复"旁边显示已经等了多久：复杂问题可能要想好几分钟（超时是 10 分钟），让人知道它没卡住。 */
function ChatWaitingChip({ since }: { since: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - new Date(since).getTime()) / 1000));
  const elapsed = seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return <span className="agent-meta-chip chat-status-chip status-running">Agent 正在回复…已等 {elapsed}</span>;
}

interface Props {
  chatId: string;
  agents: AgentDescriptor[];
  agentNames: AgentNames;
  onBack: () => void;
  onChanged: () => void;
  /** 聊天列表收起来时给，点它展开。 */
  onShowList?: () => void;
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function attachmentUrl(path: string): string {
  return `/api/attachments/file?path=${encodeURIComponent(path)}`;
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? "图片";
}

export function ChatDetail({ chatId, agents, agentNames, onBack, onChanged, onShowList }: Props) {
  const [chat, setChat] = useState<ChatConversation | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // 没发出去的内容和任务页一样留着：看一眼别的聊天、别的页面再回来还在
  const draftKey = `chat:${chatId}`;
  const [draft, setDraft] = useState(() => readDraft(draftKey).text);
  const [images, setImages] = useState<string[]>(() => readDraft(draftKey).images);
  useEffect(() => saveDraft(draftKey, { text: draft, images }), [draftKey, draft, images]);
  useEffect(
    () =>
      onDraftChanged(draftKey, () => {
        const saved = readDraft(draftKey);
        setDraft(saved.text);
        setImages(saved.images);
      }),
    [draftKey]
  );
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [showAgentSwitch, setShowAgentSwitch] = useState(false);
  const [agentDraft, setAgentDraft] = useState("");
  const [savingAgent, setSavingAgent] = useState(false);
  const [showModelSwitch, setShowModelSwitch] = useState(false);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelDraft, setModelDraft] = useState("");
  const [loadingModels, setLoadingModels] = useState(false);
  const [savingModel, setSavingModel] = useState(false);
  const [tab, setTab] = useState<"chat" | "mcp" | "tools" | "skills" | "knowledge">("chat");
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const sentAtRef = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [speechSeconds, setSpeechSeconds] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const skipTitleBlurSaveRef = useRef(false);
  const renamingTitleRef = useRef(false);
  const attachRef = useRef<AttachmentButtonHandle>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const quoteIntoComposer = (quoted: string) => {
    setDraft((current) => appendQuote(current, quoted));
    window.setTimeout(() => {
      const box = composerRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    }, 0);
  };
  const speechRef = useRef<any>(null);
  const speechBaseRef = useRef("");
  const speechFinalRef = useRef("");
  const activeChatRef = useRef(chatId);
  const editingTitleRef = useRef(editingTitle);
  const refreshSequenceRef = useRef(0);
  activeChatRef.current = chatId;
  editingTitleRef.current = editingTitle;
  const agent = useMemo(() => agents.find((item) => item.id === chat?.agentId), [agents, chat?.agentId]);
  const agentName = chat ? agentNameOf(agentNames, chat) : "";
  const defaultModel = useDefaultModel(agent, messages.length);
  const selectedModelLabel = useMemo(() => {
    if (!chat?.model) return defaultModel ? `默认（${defaultModel}）` : "默认模型";
    return models.find((model) => model.id === chat.model)?.label ?? chat.model;
  }, [chat?.model, models, defaultModel]);
  const chatBusy = busy || chat?.status === "running";
  // 正在写的回复：发消息的请求要等整段写完才返回，这期间靠单独的实时通道显示
  const [drafts, setDrafts] = useState<ReplyDraft[]>([]);
  useEffect(() => setDrafts([]), [chatId]);
  // 写完的那段先留着，等正式消息拿到了一起换：中间不会空一下，也不会显示两遍
  const finishedDraftsRef = useRef(new Set<string>());
  const dropFinishedDrafts = () => {
    if (finishedDraftsRef.current.size === 0) return;
    const finished = finishedDraftsRef.current;
    finishedDraftsRef.current = new Set();
    setDrafts((prev) => prev.filter((item) => !finished.has(item.key)));
  };
  const syncFromServer = () => void refresh().catch(dropFinishedDrafts);
  useSSE<ReplyDraftPayload>(
    `/api/chats/${chatId}/stream`,
    "reply_draft",
    (payload) => {
      if (payload.done && payload.key) {
        finishedDraftsRef.current.add(payload.key);
        syncFromServer();
        return;
      }
      if (payload.key) finishedDraftsRef.current.delete(payload.key);
      setDrafts((prev) => applyReplyDraft(prev, payload));
    },
    syncFromServer
  );
  // 别的设备上发了消息、改了名、换了 Agent：这边跟着变
  useSSE<{ kind?: string; chatId?: string }>(
    "/api/dashboard/stream",
    "dashboard_event",
    (event) => {
      if (event?.kind === "chat_changed" && event.chatId === chatId) syncFromServer();
    },
    syncFromServer
  );
  useEffect(() => {
    const list = scrollRef.current;
    if (list && drafts.length && list.scrollHeight - list.scrollTop - list.clientHeight < 200) list.scrollTop = list.scrollHeight;
  }, [drafts]);
  const canSubmit = draft.trim().length > 0 || images.length > 0;

  async function refresh() {
    const sequence = ++refreshSequenceRef.current;
    const [nextChat, nextMessages] = await Promise.all([api.getChat(chatId), api.listChatMessages(chatId)]);
    if (activeChatRef.current !== chatId || sequence !== refreshSequenceRef.current) return;
    setChat(nextChat);
    if (!editingTitleRef.current) setTitleDraft(nextChat.title);
    setMessages(nextMessages);
    dropFinishedDrafts();
  }

  useEffect(() => {
    setError(null);
    setEditingTitle(false);
    setShowAgentSwitch(false);
    setAgentDraft("");
    setShowModelSwitch(false);
    setModels([]);
    setModelDraft("");
    setTab("chat");
    refresh().catch((err) => setError(err instanceof ApiError ? err.message : "加载失败"));
  }, [chatId]);

  // 从搜索结果跳到某条消息后，消息条数没变之前不再自动滚到底，免得刚跳过去又被拉回去。
  const focusedAtLengthRef = useRef<number | null>(null);

  useEffect(() => {
    if (focusedAtLengthRef.current === messages.length) return;
    focusedAtLengthRef.current = null;
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [messages.length]);

  // 从搜索结果点进来时，跳到命中的那条消息（放在滚到底部之后执行）。
  useEffect(() => {
    const target = takeMessageFocus(chatId, messages.map((m) => m.id));
    if (!target) return;
    focusedAtLengthRef.current = messages.length;
    scrollToMessage(scrollRef.current, target);
  }, [chatId, messages.length]);

  useEffect(() => {
    if (chat?.status !== "running") return;
    let refreshing = false;
    const timer = window.setInterval(() => {
      if (document.hidden || refreshing) return;
      refreshing = true;
      refresh()
        .then(onChanged)
        .catch((err) => setError(err instanceof ApiError ? err.message : "刷新聊天状态失败"))
        .finally(() => { refreshing = false; });
    }, 1800);
    return () => window.clearInterval(timer);
  }, [chat?.status, chatId, onChanged]);

  useEffect(() => {
    if (!listening) {
      setSpeechSeconds(0);
      return;
    }
    const timer = window.setInterval(() => setSpeechSeconds((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [listening]);

  useEffect(() => {
    return () => {
      speechRef.current?.stop?.();
      speechRef.current = null;
    };
  }, []);

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (handleLongTextPaste(event, (inserted, start, end) => setDraft((current) => current.slice(0, start) + inserted + current.slice(end)))) return;
    handleImagePaste(event, (files) => attachRef.current?.handleFiles(files));
  }

  function getSpeechRecognition() {
    return (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
  }

  function stopSpeechInput() {
    speechRef.current?.stop?.();
    speechRef.current = null;
    setListening(false);
  }

  function startSpeechInput() {
    // 桌面版（Electron）里浏览器自带的语音识别出不来字：别空转 2 秒，直接告诉用户用系统自带的语音输入
    const unavailable = speechUnavailableReason();
    if (unavailable) {
      setSpeechError(null);
      composerRef.current?.focus();
      void alertDialog(unavailable, { title: "用系统自带的语音输入" }).then(() => composerRef.current?.focus());
      return;
    }
    const SpeechRecognition = getSpeechRecognition();
    if (!SpeechRecognition) {
      setSpeechError("当前浏览器不支持语音输入");
      void alertDialog("当前浏览器不支持语音输入。建议用 Chrome / Edge，或后续接入本地 Whisper。", { title: "用不了语音输入" });
      return;
    }
    setSpeechError(null);
    speechRef.current?.stop?.();
    const recognition = new SpeechRecognition();
    speechRef.current = recognition;
    speechBaseRef.current = draft.trim();
    speechFinalRef.current = "";
    recognition.lang = "zh-CN";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.onresult = (event: any) => {
      let interim = "";
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const transcript = event.results[index]?.[0]?.transcript ?? "";
        if (event.results[index]?.isFinal) speechFinalRef.current += transcript;
        else interim += transcript;
      }
      const next = [speechBaseRef.current, speechFinalRef.current, interim].filter(Boolean).join(" ").trimStart();
      setDraft(next);
    };
    recognition.onerror = (event: any) => {
      setSpeechError(speechErrorMessage(event?.error));
      setListening(false);
    };
    recognition.onend = () => {
      setListening(false);
      speechRef.current = null;
    };
    try {
      recognition.start();
      setListening(true);
    } catch (err) {
      setSpeechError((err as Error).message);
      setListening(false);
    }
  }

  function toggleSpeechInput() {
    if (listening) stopSpeechInput();
    else startSpeechInput();
  }

  function openAgentSwitch() {
    if (!chat) return;
    setShowAgentSwitch(true);
    setShowModelSwitch(false);
    setAgentDraft(chat.agentId);
  }

  async function saveAgent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!chat || !agentDraft || agentDraft === chat.agentId) {
      setShowAgentSwitch(false);
      return;
    }
    setSavingAgent(true);
    setError(null);
    try {
      const updated = await api.updateChatAgent(chat.id, agentDraft);
      setChat(updated);
      setModels([]);
      setModelDraft("");
      setShowAgentSwitch(false);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "切换 Agent 失败");
    } finally {
      setSavingAgent(false);
    }
  }

  async function openModelSwitch() {
    if (!chat) return;
    setShowAgentSwitch(false);
    setShowModelSwitch(true);
    setModelDraft(chat.model ?? "");
    if (!agent?.supportsModelSelection) {
      setModels([]);
      return;
    }
    setLoadingModels(true);
    try {
      const nextModels = await api.listModels(chat.agentId, true);
      setModels(nextModels);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "模型列表加载失败");
    } finally {
      setLoadingModels(false);
    }
  }

  async function saveModel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!chat) return;
    setSavingModel(true);
    setError(null);
    try {
      const updated = await api.updateChatModel(chat.id, modelDraft || null);
      setChat(updated);
      setShowModelSwitch(false);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "切换模型失败");
    } finally {
      setSavingModel(false);
    }
  }

  async function saveMcpServers(ids: string[]) {
    const updated = await api.setChatMcpServers(chatId, ids);
    setChat(updated);
    onChanged();
  }

  async function send() {
    const text = draft.trim();
    if ((!text && images.length === 0) || chatBusy) return;
    const sendingImages = images;
    sentAtRef.current = Date.now();
    setBusy(true);
    setError(null);
    setChat((current) => (current ? { ...current, status: "running" } : current));
    clearDraft(draftKey);
    const optimisticMessage: ChatMessage = {
      id: `local:${Date.now()}`,
      chatId,
      role: "user",
      content: text,
      images: sendingImages,
      createdAt: new Date().toISOString(),
    };
    const known = new Set(messages.map((message) => message.id));
    setMessages((current) => [...current, optimisticMessage]);
    try {
      const request = api.sendChatMessage(chatId, text, sendingImages);
      window.setTimeout(onChanged, 250);
      await request;
      await refresh();
      onChanged();
    } catch (err) {
      setMessages((current) => current.filter((message) => message.id !== optimisticMessage.id));
      setError(err instanceof ApiError ? err.message : "发送失败");
      // 手机锁屏之类会把等回复的请求掐断，但消息其实已经送到了：那就不放回输入框，免得再发一遍
      const latest = err instanceof ApiError ? null : await api.listChatMessages(chatId).catch(() => null);
      if (latest?.findLast((message) => message.role === "user" && !known.has(message.id))?.content === text) {
        setError(null);
      } else {
        const current = readDraft(draftKey);
        if (!current.text && current.images.length === 0) restoreDraft(draftKey, { text, images: sendingImages });
      }
      syncFromServer();
    } finally {
      setBusy(false);
    }
  }

  async function stopReply() {
    // 双击「发送」时第二下会落在刚变成「停止」的按钮上，不算
    if (Date.now() - sentAtRef.current < 600) return;
    setStopping(true);
    setError(null);
    try {
      await api.stopChatReply(chatId);
      await refresh();
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError && err.status === 404 ? "「停止」要把 Xgent 关掉重新打开一次才能用" : `没有停下来：${(err as Error).message}`);
    } finally {
      setStopping(false);
    }
  }

  function openTitleEditor() {
    if (!chat) return;
    editingTitleRef.current = true;
    setTitleDraft(chat.title);
    setEditingTitle(true);
    window.setTimeout(() => {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }, 0);
  }

  function cancelTitleEditor() {
    skipTitleBlurSaveRef.current = true;
    setEditingTitle(false);
  }

  async function saveTitle() {
    if (!chat || renamingTitleRef.current) return;
    const nextTitle = titleDraft.trim();
    if (!nextTitle || nextTitle === chat.title) {
      setEditingTitle(false);
      return;
    }
    renamingTitleRef.current = true;
    setError(null);
    try {
      const updated = await api.renameChat(chat.id, nextTitle);
      setChat(updated);
      setEditingTitle(false);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "改名失败");
      window.setTimeout(() => titleInputRef.current?.focus(), 0);
    } finally {
      renamingTitleRef.current = false;
    }
  }

  if (!chat && !error) {
    return <div className="main-area-empty">正在加载聊天...</div>;
  }

  return (
    <div className="detail-pane chat-detail chat-simple-detail">
      <div className="detail-header">
        <div className="title-row">
          <button className="btn btn-ghost btn-sm back-btn" type="button" onClick={onBack}>
            ← 返回
          </button>
          {onShowList && (
            <button className="list-expand-btn" type="button" aria-label="展开聊天列表" title="展开聊天列表" onClick={onShowList}>
              <PanelLeftOpen size={16} />
            </button>
          )}
          {editingTitle ? (
            <div className="task-title-editor">
              <input
                ref={titleInputRef}
                className="field"
                value={titleDraft}
                onChange={(event) => setTitleDraft(event.target.value)}
                onBlur={() => {
                  if (skipTitleBlurSaveRef.current) {
                    skipTitleBlurSaveRef.current = false;
                    return;
                  }
                  void saveTitle();
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void saveTitle();
                  }
                  if (event.key === "Escape") {
                    cancelTitleEditor();
                  }
                }}
                aria-label="聊天名称"
              />
            </div>
          ) : (
            <div className="task-title-display">
              <h2 onDoubleClick={openTitleEditor} title="双击重命名">
                {chat?.title ?? "聊天"}
              </h2>
            </div>
          )}
        </div>
        <div className="meta-row">
          <span>聊天</span>
          <span className="agent-meta-chip">
            Agent：{agentName}
            <button className="meta-inline-button" type="button" onClick={openAgentSwitch} disabled={chatBusy}>
              切换
            </button>
          </span>
          <span className="agent-meta-chip">
            模型：{selectedModelLabel}
            <button className="meta-inline-button" type="button" onClick={openModelSwitch} disabled={chatBusy}>
              切换
            </button>
          </span>
          {chat?.status === "running" && <ChatWaitingChip since={chat.updatedAt} />}
          {chat?.status === "failed" && <span className="agent-meta-chip chat-status-chip status-failed">上一轮回复失败</span>}
        </div>
      </div>

      {showAgentSwitch && (
        <form className="workspace-switch-panel model-switch-panel" onSubmit={saveAgent}>
          <div className="workspace-switch-copy">
            <strong>切换 Agent</strong>
            <span>只影响这个聊天后续的新消息，历史对话会保留。</span>
          </div>
          <select className="field" value={agentDraft} onChange={(event) => setAgentDraft(event.target.value)} disabled={savingAgent}>
            {agents
              .filter((item) => item.configured && (!item.disconnected || item.id === chat?.agentId))
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} ({item.kind}){item.disconnected ? "（已断开）" : ""}
                </option>
              ))}
          </select>
          <button className="btn btn-primary btn-sm" type="submit" disabled={savingAgent || !agentDraft || agentDraft === chat?.agentId}>
            {savingAgent ? "切换中..." : "确认切换"}
          </button>
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => setShowAgentSwitch(false)} disabled={savingAgent}>
            取消
          </button>
        </form>
      )}

      {showModelSwitch && (
        <form className="workspace-switch-panel model-switch-panel" onSubmit={saveModel}>
          <div className="workspace-switch-copy">
            <strong>切换模型</strong>
            <span>只影响这个聊天后续的新消息，历史回复不会重跑。</span>
          </div>
          <div className="model-switch-field">
            <ModelPicker value={modelDraft} onChange={setModelDraft} options={models} loading={loadingModels} disabled={savingModel} defaultLabel={defaultModelLabel(defaultModel)} />
            <small>{models.length > 0 ? "可以打字搜索，也可以手动输入列表里没有的模型 ID。" : "这个 Agent 暂未提供模型列表，可以手动输入模型 ID。"}</small>
          </div>
          <button className="btn btn-primary btn-sm" type="submit" disabled={savingModel || loadingModels}>
            {savingModel ? "保存中..." : loadingModels ? "加载中..." : "确认切换"}
          </button>
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => setShowModelSwitch(false)} disabled={savingModel}>
            取消
          </button>
        </form>
      )}

      <div className="tabs">
        <div className="tab-strip">
          <button className={`tab-btn ${tab === "chat" ? "active" : ""}`} type="button" onClick={() => setTab("chat")}>
            对话
          </button>
          <button className={`tab-btn ${tab === "mcp" ? "active" : ""}`} type="button" onClick={() => setTab("mcp")}>
            MCP
            {!!chat?.mcpServerIds.length && <span className="badge">{chat.mcpServerIds.length}</span>}
          </button>
          <button className={`tab-btn ${tab === "tools" ? "active" : ""}`} type="button" onClick={() => setTab("tools")}>
            工具
            {!!chat?.toolIds.length && <span className="badge">{chat.toolIds.length}</span>}
          </button>
          <button className={`tab-btn ${tab === "skills" ? "active" : ""}`} type="button" onClick={() => setTab("skills")}>
            Skill
            {!!chat?.skillIds.length && <span className="badge">{chat.skillIds.length}</span>}
          </button>
          <button className={`tab-btn ${tab === "knowledge" ? "active" : ""}`} type="button" onClick={() => setTab("knowledge")}>
            知识库
            {!!chat?.knowledgeIds.length && <span className="badge">{chat.knowledgeIds.length}</span>}
          </button>
        </div>
      </div>

      {tab === "mcp" && chat && (
        <div className="tab-content">
          <McpTab
            scope="聊天"
            agentName={agentName}
            supportsMcp={Boolean(agent?.supportsMcp)}
            selectedIds={chat.mcpServerIds}
            onSave={saveMcpServers}
          />
        </div>
      )}
      {tab === "tools" && chat && (
        <div className="tab-content">
          <ToolsTab
            scope="聊天"
            selectedIds={chat.toolIds}
            onSave={async (ids) => {
              setChat(await api.setChatTools(chatId, ids));
              onChanged();
            }}
          />
        </div>
      )}
      {tab === "skills" && chat && (
        <div className="tab-content">
          <SkillsTab
            scope="聊天"
            selectedIds={chat.skillIds}
            onSave={async (ids) => {
              setChat(await api.setChatSkills(chatId, ids));
              onChanged();
            }}
          />
        </div>
      )}
      {tab === "knowledge" && chat && (
        <div className="tab-content">
          <ChatKnowledgeTab
            selectedIds={chat.knowledgeIds}
            onSave={async (ids) => {
              setChat(await api.setChatKnowledge(chatId, ids));
              onChanged();
            }}
          />
        </div>
      )}

      <div className="tab-content chat-tab-content chat-simple-tab-content" hidden={tab !== "chat"}>
        <div className="chat-tab-shell">
          <FindBar containerRef={scrollRef} version={messages} enabled={tab === "chat"} />
          <QuoteSelection containerRef={scrollRef} selector=".chat-message.agent" onQuote={quoteIntoComposer} />
          <div className="chat-message-stream" ref={scrollRef}>
            {messages.length === 0 && (
              <div className="main-area-empty chat-empty">
                <strong>这个聊天还没有消息</strong>
                <span>直接在下方输入，Agent 会按纯聊天模式回复。</span>
              </div>
            )}
            {messages.map((message) => (
              <div key={message.id} data-message-id={message.id} className={`chat-message ${message.role}`}>
                <div className="chat-message-meta">
                  {message.role === "user" ? (
                    <span>你</span>
                  ) : (
                    <span className="agent-speaker">
                      <AgentMark name={agentName} kind={agent?.kind ?? chat?.agentKind} />
                      {agentName}
                    </span>
                  )}
                  <span>{formatTime(message.createdAt)}</span>
                </div>
                <div className="chat-message-bubble">
                  {message.content && (message.role === "agent" ? <AgentText text={message.content} /> : <UserText text={message.content} />)}
                  {message.images.length > 0 && (
                    <div className="chat-attachments">
                      {message.images.map((image, index) => (
                        <a key={`${image}-${index}`} href={attachmentUrl(image)} target="_blank" rel="noreferrer" title={image}>
                          <img {...LOAD_NOW} src={attachmentUrl(image)} alt={basename(image)} />
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ))}
            {drafts.map((draft) => (
              <div key={draft.key} className="chat-message agent streaming">
                <div className="chat-message-meta">
                  <span className="agent-speaker">
                    <AgentMark name={agentName} kind={agent?.kind ?? chat?.agentKind} />
                    {agentName}
                  </span>
                  <span>正在写…</span>
                </div>
                <div className="chat-message-bubble">
                  <AgentText text={draft.text} />
                </div>
              </div>
            ))}
            {chatBusy && drafts.length === 0 && <div className="chat-thinking">Agent 正在回复...</div>}
          </div>

          <div className="chat-composer">
            {agent?.role && <RoleMemoryProposals roleId={agent.role.roleId} roleName={agent.name} refreshKey={messages.length} />}
            <AttachmentChips images={images} onChange={setImages} />
            {speechError && <div className="speech-status speech-error">{speechError}</div>}
            {error && <div className="form-error">{error}</div>}
            <div className="chat-input-row chat-composer-frame chat-direct-composer-frame">
              <textarea
                ref={composerRef}
                className="field chat-composer-textarea"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onPaste={handlePaste}
                onDrop={(event) => handleImageDrop(event, (files) => attachRef.current?.handleFiles(files))}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    send();
                  }
                }}
                placeholder="输入消息，继续聊天...（可直接粘贴截图）"
              />
              <div className="chat-composer-toolbar">
                <div className="chat-composer-tools">
                  <AttachmentButton
                    ref={attachRef}
                    className="composer-tool-button"
                    title="添加附件（也可以直接把截图粘贴进输入框）"
                    onChange={(uploaded) => setImages((current) => [...current, ...uploaded])}
                  >
                    <Paperclip size={15} strokeWidth={2} />
                    <span>添加附件</span>
                  </AttachmentButton>
                  <button className="btn btn-sm composer-tool-button" type="button" onClick={() => attachRef.current?.openPicker()} title="选择截图图片，或直接粘贴截图">
                    <Image size={15} strokeWidth={2} />
                    <span>截图</span>
                  </button>
                </div>
                <div className="chat-composer-actions">
                  <button
                    className={`btn btn-sm speech-button composer-icon-button ${listening ? "listening" : ""}`}
                    type="button"
                    onClick={toggleSpeechInput}
                    title={listening ? `停止语音输入，已听写 ${speechSeconds}s` : "语音输入，识别结果会填入输入框"}
                  >
                    <Mic size={16} strokeWidth={2.1} />
                  </button>
                  <button
                    className="btn btn-primary composer-send-button"
                    type="button"
                    onClick={() => void (chatBusy ? stopReply() : send())}
                    disabled={chatBusy ? stopping : !canSubmit}
                    title={chatBusy ? "停下这次回复，已经写出来的会留着" : undefined}
                  >
                    {chatBusy ? <Square size={12} fill="currentColor" strokeWidth={0} /> : <SendHorizontal size={15} strokeWidth={2.1} />}
                    <span>{stopping ? "停止中…" : chatBusy ? "停止" : "发送"}</span>
                  </button>
                  <button className="btn btn-primary composer-send-menu" type="button" onClick={send} disabled={chatBusy || !canSubmit} title="发送">
                    <ChevronDown size={14} strokeWidth={2.4} />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
