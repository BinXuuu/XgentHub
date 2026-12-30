import type { ReplyDraft } from "../../utils/replyDraft";
import { useEffect, useMemo, useRef, useState } from "react";
import { AgentMark } from "../AgentMark";
import { FindBar } from "../FindBar";
import { scrollToMessage, takeMessageFocus } from "../../utils/messageFocus";
import type { ClipboardEvent, ReactNode } from "react";
import { ChevronDown, Image, ListChecks, Mic, Paperclip, Pause, SendHorizontal } from "lucide-react";
import type { QueuedMessage, TaskEvent, TaskMessage, TaskStatus, WorkspaceSnapshot } from "../../api/types";
import { api } from "../../api/client";
import { AttachmentButton, AttachmentChips, type AttachmentButtonHandle } from "../AttachmentBar";
import { handleImageDrop, handleImagePaste } from "../../utils/attachments";
import { clearDraft, onDraftChanged, readDraft, saveDraft, takeAppended } from "../../utils/composerDraft";
import { QueuePanel } from "./QueuePanel";
import { LiveActivity } from "./LiveActivity";
import { RoleMemoryProposals } from "../RoleMemoryProposals";
import { alertDialog, confirmDialog, errorDialog, promptDialog } from "../../utils/dialog";
import { AgentText } from "../AgentText";
import { PREVIEW_LINK_PREFIX, type MarkdownFilePreview } from "../Markdown";
import { ChatImage } from "../ChatImage";
import { QuoteSelection, appendQuote } from "../QuoteSelection";
import { UserText } from "../UserText";
import { handleLongTextPaste } from "../../utils/pastedText";
import { speechErrorMessage, speechUnavailableReason } from "../../utils/speechInput";

interface Props {
  taskId: string;
  /** 这个任务的 Agent：对话里它的回复用名字和颜色标出来，不是笼统的「Agent」。 */
  agent?: { name: string; kind: string } | null;
  messages: TaskMessage[];
  queue: QueuedMessage[];
  status: TaskStatus;
  onMessageSent?: () => void;
  onPause: () => Promise<void>;
  pausing: boolean;
  responseActions?: ReactNode;
  planMode: boolean;
  planModeSince: string | null;
  planEnforced: boolean;
  onSetPlanMode: (enabled: boolean) => Promise<void>;
  onApprovePlan: () => Promise<void>;
  role: { roleId: string; name: string } | null;
  /** 终端输出事件：运行时在对话里显示「正在做什么」 */
  liveEvents?: TaskEvent[];
  /** 正在写、还没写完的回复 */
  drafts?: ReplyDraft[];
  /** 这个任务改过的文件（相对工作区）：回复里用 `代码` 写到它们时可以点开预览 */
  changedFiles?: string[];
  onPreviewFile?: (path: string) => void;
}

const IMAGE_LINK_RE = /\[[^\]]*]\(([^)]*\.(?:png|jpe?g|gif|webp|bmp)(?:[?#][^)]*)?)\)/gi;
// 盘符前面不能紧挨着字母数字：不然 http://… 里的「p://」会被当成 P: 盘的路径
const RAW_IMAGE_PATH_RE = /(file:\/\/\/[^\s)]+?\.(?:png|jpe?g|gif|webp|bmp)(?:[?#][^\s)]*)?|(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s)]+?\.(?:png|jpe?g|gif|webp|bmp))/gi;
// Xgent 自己显示图片的地址（用户把对话里的图片地址粘进消息）：取出 path 里的本机路径
const OWN_IMAGE_URL_RE = /\/api\/(?:tasks|chats)\/[^/\s]+\/image\?(?:[^\s#]*&)?path=([^\s&#]+?\.(?:png|jpe?g|gif|webp|bmp))(?![A-Za-z0-9])/gi;

function normalizeImagePath(raw: string): string | null {
  const value = raw.trim().replace(/^["']|["']$/g, "");
  if (!value) return null;
  try {
    if (value.startsWith("file:///")) {
      const url = new URL(value);
      const decoded = decodeURIComponent(url.pathname);
      return decoded.replace(/^\/([A-Za-z]:)/, "$1");
    }
  } catch {
    return null;
  }
  if (/^[A-Za-z]:[\\/]/.test(value)) return value;
  // Markdown 里常见的 /C:/Users/... 写法。
  if (/^\/[A-Za-z]:[\\/]/.test(value)) return value.slice(1);
  return null;
}

function extractReturnedImagePaths(content: string): string[] {
  const found = new Set<string>();
  for (const match of content.matchAll(IMAGE_LINK_RE)) {
    const normalized = normalizeImagePath(match[1] ?? "");
    if (normalized) found.add(normalized);
  }
  for (const match of content.matchAll(RAW_IMAGE_PATH_RE)) {
    const normalized = normalizeImagePath(match[1] ?? "");
    if (normalized) found.add(normalized);
  }
  for (const match of content.matchAll(OWN_IMAGE_URL_RE)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(match[1]!.replace(/\+/g, " "));
    } catch {
      continue;
    }
    const normalized = normalizeImagePath(decoded);
    if (normalized) found.add(normalized);
  }
  return Array.from(found);
}

/** 消息里的图片（上传的附件、Agent 回复里提到的本机图片）都从任务的图片接口取，服务端只放行这个任务消息里出现过的路径。 */
function imageUrl(taskId: string, path: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/image?path=${encodeURIComponent(path)}`;
}

const IMAGE_FILE_RE = /\.(?:png|jpe?g|gif|webp|bmp)(?:[?#].*)?$/i;
const INLINE_IMAGE_RE = /!\[[^\]]*]\(([^)\s]+)[^)]*\)/g;

/** 去掉 Agent 常写在文件链接后面的行号（a.ts:12、a.ts:12:3、a.ts#L12）。 */
function stripLineSuffix(value: string): string {
  return value.replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/(?::\d+){1,2}$/, "");
}

function normalizeRelative(value: string): string {
  return stripLineSuffix(value.trim()).replace(/\\/g, "/").replace(/^\.\//, "");
}

/** 行内代码对上了这个任务改过的哪个文件（完全一样，或者只写了文件名 / 后半截且只对上一个）。 */
export function matchChangedFile(text: string, changed: string[]): string | null {
  const value = normalizeRelative(text);
  if (!value || /\s/.test(value) || !/\.[A-Za-z0-9]{1,8}$/.test(value)) return null;
  const lower = value.toLowerCase();
  const normalized = changed.map((path) => ({ path, key: path.replace(/\\/g, "/").toLowerCase() }));
  const exact = normalized.find((item) => item.key === lower || item.key.endsWith(`:/${lower}`) || lower.endsWith(`/${item.key}`));
  if (exact) return exact.path;
  const tail = normalized.filter((item) => item.key.endsWith(`/${lower}`));
  return tail.length === 1 ? tail[0]!.path : null;
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? "图片";
}

export function ChatTab({ taskId, agent = null, messages, queue, status, onMessageSent, onPause, pausing, responseActions, planMode, planModeSince, planEnforced, onSetPlanMode, onApprovePlan, role, liveEvents = [], drafts = [], changedFiles = [], onPreviewFile }: Props) {
  const busy = status === "running" || status === "needs_approval";
  // 这一轮从最后一条消息之后开始（排队消息接着跑时，LiveActivity 会按终端里的启动行重新算）
  const lastMessageAt = messages.length ? Date.parse(messages[messages.length - 1]!.createdAt) : NaN;
  const runSince = Number.isFinite(lastMessageAt) ? lastMessageAt : 0;
  const [planBusy, setPlanBusy] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const hasAgentReply = Boolean(planModeSince) && messages.some((message) => message.role === "agent" && message.createdAt > planModeSince!);
  // 回复正文里指向本机图片的 ![]() 和链接，换成任务的图片接口；
  // 别的文件：本机路径和相对路径的链接点了在 Xgent 里预览（服务端只放行这个任务工作区里的文件）。
  const resolveLocalImage = (url: string) => {
    // Markdown 会把 C:\a\b 里的反斜杠编码成 %5C，先解回来再认路径（file:/// 地址由 normalizeImagePath 自己解码）。
    let plain = url;
    if (!/^file:/i.test(url)) {
      try {
        plain = decodeURIComponent(url);
      } catch {
        // 保持原样
      }
    }
    const local = normalizeImagePath(plain);
    if (local && IMAGE_FILE_RE.test(local)) return imageUrl(taskId, local);
    if (!onPreviewFile) return null;
    if (local) return `${PREVIEW_LINK_PREFIX}${encodeURIComponent(stripLineSuffix(local))}`;
    const relative = plain.trim();
    if (!relative || /^[a-z][a-z0-9+.-]*:/i.test(relative) || relative.startsWith("/") || relative.startsWith("#") || IMAGE_FILE_RE.test(relative)) return null;
    return `${PREVIEW_LINK_PREFIX}${encodeURIComponent(normalizeRelative(relative))}`;
  };
  const changedKey = changedFiles.join("|");
  const filePreview = useMemo<MarkdownFilePreview | undefined>(
    () => (onPreviewFile ? { open: onPreviewFile, matchCode: (text) => matchChangedFile(text, changedFiles) } : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onPreviewFile, changedKey]
  );

  const [snapshots, setSnapshots] = useState<WorkspaceSnapshot[]>([]);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const snapshotByMessage = new Map(snapshots.filter((item) => item.messageId).map((item) => [item.messageId!, item]));

  useEffect(() => {
    api
      .listTaskSnapshots(taskId)
      .then(setSnapshots)
      .catch(() => setSnapshots([]));
  }, [taskId, messages.length]);

  async function restoreFrom(snapshot: WorkspaceSnapshot) {
    setRestoringId(snapshot.id);
    try {
      const preview = await api.previewSnapshotRestore(taskId, snapshot.id);
      const total = preview.restore.length + preview.remove.length + preview.recreate.length;
      if (total === 0) {
        void alertDialog("工作区文件和那时一样，没有需要撤回的改动。", { title: "不需要撤回" });
        return;
      }
      const sample = (label: string, files: string[]) =>
        files.length ? `${label} ${files.length} 个：${files.slice(0, 6).join("、")}${files.length > 6 ? " 等" : ""}` : null;
      const intro =
        snapshot.kind === "before_restore"
          ? "把工作区文件恢复到上一次撤回之前的状态？"
          : "把工作区文件回退到这条消息发出之前？这一轮以及之后各轮 Agent 改的文件都会撤销，对话记录保留。";
      const detail = [sample("还原", preview.restore), sample("删除新增的", preview.remove), sample("恢复被删的", preview.recreate)]
        .filter(Boolean)
        .join("\n");
      if (!(await confirmDialog(`${detail}\n\n撤回前的状态会自动保存，之后还能恢复。`, { title: intro, confirmText: "撤回" }))) return;
      await api.restoreSnapshot(taskId, snapshot.id);
      setSnapshots(await api.listTaskSnapshots(taskId));
      onMessageSent?.();
    } catch (err) {
      void errorDialog(err);
    } finally {
      setRestoringId(null);
    }
  }

  async function rememberMessage(content: string) {
    if (!role) return;
    const text = await promptDialog("以后每一轮都会带给它，可以先精简一下。", { title: `存为「${role.name}」的长期记忆`, defaultValue: content.slice(0, 500), confirmText: "保存" });
    if (!text?.trim()) return;
    try {
      await api.addRoleMemory(role.roleId, { content: text.trim(), source: "message", taskId });
      void alertDialog(`已存为「${role.name}」的记忆。`, { tone: "success", title: "已保存" });
    } catch (err) {
      void errorDialog(err);
    }
  }

  async function runPlanAction(action: () => Promise<void>) {
    setPlanBusy(true);
    setPlanError(null);
    try {
      await action();
    } catch (err) {
      setPlanError((err as Error).message);
    } finally {
      setPlanBusy(false);
    }
  }
  const [text, setText] = useState(() => readDraft(taskId).text);
  const [images, setImages] = useState<string[]>(() => readDraft(taskId).images);
  const [sending, setSending] = useState(false);
  const [listening, setListening] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [speechSeconds, setSpeechSeconds] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const attachRef = useRef<AttachmentButtonHandle>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const focusComposerEnd = () => {
    window.setTimeout(() => {
      const box = composerRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
      box.scrollTop = box.scrollHeight;
    }, 0);
  };
  // 选中 Agent 回复里的一段点「引用」：加到输入框里，光标放到最后接着写
  const quoteIntoComposer = (quoted: string) => {
    setText((current) => appendQuote(current, quoted));
    focusComposerEnd();
  };
  // 没发出去的内容随时存着：切到「文件」挑图再回来还在
  useEffect(() => saveDraft(taskId, { text, images }), [taskId, text, images]);
  // 「文件」页选好的图片带进来：换成新内容，光标放到最后接着写
  useEffect(() => {
    if (takeAppended(taskId)) focusComposerEnd();
    return onDraftChanged(taskId, () => {
      const draft = readDraft(taskId);
      setText(draft.text);
      setImages(draft.images);
      if (takeAppended(taskId)) focusComposerEnd();
    });
  }, [taskId]);
  const speechRef = useRef<any>(null);
  const speechBaseRef = useRef("");
  const speechFinalRef = useRef("");
  const canSubmit = text.trim().length > 0 || images.length > 0;
  const showPause = busy && !canSubmit;

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (handleLongTextPaste(e, (inserted, start, end) => setText((current) => current.slice(0, start) + inserted + current.slice(end)))) return;
    handleImagePaste(e, (files) => attachRef.current?.handleFiles(files));
  }

  // 从搜索结果跳到某条消息后，记下当时的消息条数；条数没变之前不再自动滚到底，免得刚跳过去又被拉回去。
  const focusedAtLengthRef = useRef<number | null>(null);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (focusedAtLengthRef.current === messages.length) return;
    focusedAtLengthRef.current = null;
    list.scrollTop = list.scrollHeight;
  }, [messages.length, status]);

  // 回复一段段长出来时跟着往下滚；你往上翻着看别处就不动
  useEffect(() => {
    const list = listRef.current;
    if (list && drafts.length && list.scrollHeight - list.scrollTop - list.clientHeight < 200) list.scrollTop = list.scrollHeight;
  }, [drafts]);

  // 从搜索结果点进来时，跳到命中的那条消息（放在滚到底部之后执行）。
  useEffect(() => {
    const target = takeMessageFocus(taskId, messages.map((m) => m.id));
    if (!target) return;
    focusedAtLengthRef.current = messages.length;
    scrollToMessage(listRef.current, target);
  }, [taskId, messages.length]);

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
    speechBaseRef.current = text.trim();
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
      setText(next);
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

  async function send() {
    if (!canSubmit || sending) return;
    setSending(true);
    try {
      await api.sendMessage(taskId, text.trim(), images);
      clearDraft(taskId);
      onMessageSent?.();
    } catch (err) {
      void errorDialog(err);
    } finally {
      setSending(false);
    }
  }

  // 点 Agent 回复下面的选项：直接当作你的回复发出去。
  async function replyWith(answer: string) {
    if (sending || busy) return;
    setSending(true);
    try {
      await api.sendMessage(taskId, answer, []);
      onMessageSent?.();
    } catch (err) {
      void errorDialog(err);
    } finally {
      setSending(false);
    }
  }

  async function addToQueue() {
    if (!canSubmit || sending) return;
    setSending(true);
    try {
      await api.enqueueMessage(taskId, text.trim(), images);
      clearDraft(taskId);
      onMessageSent?.();
    } catch (err) {
      void errorDialog(err);
    } finally {
      setSending(false);
    }
  }

  const lastAgentIndex = messages.findLastIndex(message => message.role === "agent");

  return (
    <div className="chat-tab-shell">
      <FindBar containerRef={listRef} version={messages} />
      <QuoteSelection containerRef={listRef} selector=".chat-bubble.agent" onQuote={quoteIntoComposer} />
      <div className="chat-list" ref={listRef}>
        {messages.length === 0 && <div className="empty-state">暂无对话</div>}
        {messages.map((m, index) => {
          // 只有最后一条 Agent 回复里的问题能点（后面你已经回过话的，就只是历史记录）。
          const answerable = m.role === "agent" && index === messages.length - 1 && !busy;
          // 回复里用 ![]() 直接显示的图片不再在下面重复列一遍。
          const inline = new Set([...m.content.matchAll(INLINE_IMAGE_RE)].map((match) => normalizeImagePath(match[1] ?? "")));
          const renderedImages = Array.from(new Set([...m.images, ...extractReturnedImagePaths(m.content).filter((img) => !inline.has(img))]));
          const snapshot = snapshotByMessage.get(m.id);
          return (
            <div key={m.id} data-message-id={m.id} className={`chat-bubble ${m.role}`}>
              <div className="role-label">
                {m.role === "agent" ? (
                  <span className="agent-speaker">
                    <AgentMark name={role?.name ?? agent?.name ?? "Agent"} kind={agent?.kind} />
                    {role?.name ?? agent?.name ?? "Agent"}
                  </span>
                ) : (
                  <span>{m.role === "user" ? "你" : "系统"}</span>
                )}
                {role && m.role !== "system" && m.content && (
                  <button className="chat-undo-button" type="button" title={`存为「${role.name}」的长期记忆`} onClick={() => void rememberMessage(m.content)}>
                    记住这条
                  </button>
                )}
                {snapshot && (
                  <button
                    className="chat-undo-button"
                    type="button"
                    disabled={busy || restoringId !== null}
                    title={busy ? "等这一轮结束再撤回" : snapshot.kind === "before_restore" ? "把文件恢复到这次撤回之前" : "把工作区文件回退到这条消息发出之前"}
                    onClick={() => void restoreFrom(snapshot)}
                  >
                    {restoringId === snapshot.id ? "处理中..." : snapshot.kind === "before_restore" ? "恢复撤回前的文件" : "撤回这一轮"}
                  </button>
                )}
              </div>
              {m.content && (m.role === "agent" ? <AgentText text={m.content} resolveLocal={resolveLocalImage} filePreview={filePreview} /> : <UserText text={m.content} />)}
              {m.role === "agent" && m.questions?.some((q) => q.options?.length) && (
                <div className="chat-quick-replies">
                  {m.questions
                    .filter((q) => q.options?.length)
                    .map((q, qi) => (
                      <div className="chat-quick-reply-group" key={qi}>
                        {(m.questions?.length ?? 0) > 1 && <span className="chat-quick-reply-title">{q.title}</span>}
                        <div className="chat-quick-reply-options">
                          {q.options!.map((option) => (
                            <button
                              key={option}
                              type="button"
                              className="btn btn-sm"
                              disabled={!answerable || sending}
                              title={answerable ? `回复「${option}」` : "这个问题已经过去了，要改主意直接发消息"}
                              onClick={() => void replyWith((m.questions?.length ?? 0) > 1 ? `${q.title}：${option}` : option)}
                            >
                              {option}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  {answerable && <span className="chat-quick-reply-hint">点一个直接回复，或者在下面自己写</span>}
                </div>
              )}
              {renderedImages.length > 0 && (
                <div className="chat-attachments">
                  {renderedImages.map((img, index) => (
                    <ChatImage key={`${img}-${index}`} src={imageUrl(taskId, img)} alt={basename(img)} title={img} link />
                  ))}
                </div>
              )}
              {index === lastAgentIndex && responseActions}
            </div>
          );
        })}
        {lastAgentIndex < 0 && responseActions && <div className="chat-response-fallback">{responseActions}</div>}
        {drafts.map((draft) => (
          <div key={draft.key} className="chat-bubble agent streaming">
            <div className="role-label">
              <span className="agent-speaker">
                <AgentMark name={role?.name ?? agent?.name ?? "Agent"} kind={agent?.kind} />
                {draft.label ?? role?.name ?? agent?.name ?? "Agent"}
              </span>
              <span>正在写…</span>
            </div>
            <AgentText text={draft.text} resolveLocal={resolveLocalImage} filePreview={filePreview} />
          </div>
        ))}
        {status === "running" && <LiveActivity events={liveEvents} since={runSince} hideOutput={drafts.length > 0} />}
      </div>

      <QueuePanel taskId={taskId} items={queue} status={status} canSteer={agent?.kind === "codex"} />

      {role && <RoleMemoryProposals roleId={role.roleId} roleName={role.name} refreshKey={messages.length} />}

      {planMode && (
        <div className="plan-mode-bar">
          <div className="plan-mode-copy">
            <strong>计划模式已开启</strong>
            <span>
              Agent 只调研、出方案，不改文件。看完方案满意就点"批准并执行"；想调整就直接回复修改意见。
              {!planEnforced && " 当前 Agent 没有原生只读机制，只能靠指令约束，不能完全保证不改文件。"}
            </span>
          </div>
          <button
            className="btn btn-primary btn-sm"
            type="button"
            disabled={busy || planBusy || !hasAgentReply}
            title={!hasAgentReply ? "Agent 还没给出方案" : busy ? "等这一轮结束再批准" : "退出计划模式，并让 Agent 按方案开始执行"}
            onClick={() => void runPlanAction(onApprovePlan)}
          >
            批准并执行
          </button>
        </div>
      )}
      {planError && <div className="form-error">{planError}</div>}

      <AttachmentChips images={images} onChange={setImages} />
      {speechError && <div className="speech-status speech-error">{speechError}</div>}
      <div className="chat-input-row chat-composer-frame">
        <textarea
          ref={composerRef}
          className="field chat-composer-textarea"
          placeholder={busy ? "任务正在运行，输入的内容会加入队列，等这一轮做完自动继续" : "输入消息，继续与 Agent 对话...（可直接粘贴截图）"}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={handlePaste}
          onDrop={(event) => handleImageDrop(event, (files) => attachRef.current?.handleFiles(files))}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (busy) addToQueue();
              else send();
            }
          }}
        />
        <div className="chat-composer-toolbar">
          <div className="chat-composer-tools">
            <AttachmentButton
              ref={attachRef}
              className="composer-tool-button"
              title="添加附件（也可以直接把截图粘贴进输入框）"
              onChange={(uploaded) => setImages((prev) => [...prev, ...uploaded])}
            >
              <Paperclip size={15} strokeWidth={2} />
              <span>添加附件</span>
            </AttachmentButton>
            <button className="btn btn-sm composer-tool-button" type="button" onClick={() => attachRef.current?.openPicker()} title="选择截图图片，或直接粘贴截图">
              <Image size={15} strokeWidth={2} />
              <span>截图</span>
            </button>
            <button
              className={`btn btn-sm composer-tool-button plan-mode-toggle ${planMode ? "active" : ""}`}
              type="button"
              disabled={planBusy}
              aria-pressed={planMode}
              title={planMode ? "关闭计划模式（之后的消息 Agent 会直接动手）" : "开启计划模式：Agent 先出方案、不改文件，批准后再执行"}
              onClick={() => void runPlanAction(() => onSetPlanMode(!planMode))}
            >
              <ListChecks size={15} strokeWidth={2} />
              <span>计划模式</span>
            </button>
          </div>
          <div className="chat-composer-actions">
            <button
              className={`btn btn-sm speech-button composer-icon-button ${listening ? "listening" : ""}`}
              onClick={toggleSpeechInput}
              type="button"
              title={listening ? `停止语音输入，已听写 ${speechSeconds}s` : "语音输入，识别结果会填入输入框"}
            >
              <Mic size={16} strokeWidth={2.1} />
            </button>
            <button
              className="btn btn-primary composer-send-button"
              onClick={showPause ? () => void onPause() : busy ? addToQueue : send}
              disabled={sending || pausing || (!showPause && !canSubmit)}
              title={showPause ? "暂停当前运行，保留对话和任务进度" : busy ? "任务运行中，这条消息会加入队列" : undefined}
            >
              {showPause ? <Pause size={15} strokeWidth={2.1} /> : <SendHorizontal size={15} strokeWidth={2.1} />}
              <span>{pausing ? "暂停中…" : showPause ? "暂停" : "发送"}</span>
            </button>
            <button className="btn btn-primary composer-send-menu" onClick={addToQueue} disabled={sending || pausing || !canSubmit} title="加入队列">
              <ChevronDown size={14} strokeWidth={2.4} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
