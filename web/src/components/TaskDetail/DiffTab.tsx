import { useEffect, useMemo, useRef, useState } from "react";
import { MessageSquarePlus, Pencil, Trash2 } from "lucide-react";
import type { FileChange, TaskStatus } from "../../api/types";
import { confirmDialog, errorDialog } from "../../utils/dialog";
import {
  commentableLine,
  formatDiffComments,
  loadDiffComments,
  loadDiffSummary,
  parseDiffLines,
  saveDiffComments,
  saveDiffSummary,
  type DiffComment,
  type DiffLineInfo,
} from "../../utils/diffComments";
import { GitBar } from "./GitBar";

const ACTION_LABEL: Record<FileChange["action"], string> = {
  created: "新建",
  modified: "修改",
  deleted: "删除",
};

const KIND_CLASS: Record<DiffLineInfo["kind"], string> = {
  add: "diff-add",
  del: "diff-del",
  hunk: "diff-hunk",
  ctx: "diff-ctx",
  meta: "diff-ctx",
};

function newId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function CommentEditor({ initial, onSave, onCancel }: { initial: string; onSave: (body: string) => void; onCancel: () => void }) {
  const [body, setBody] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  const save = () => {
    if (body.trim()) onSave(body.trim());
  };
  return (
    <div className="diff-comment-editor">
      <textarea
        ref={ref}
        className="field"
        rows={3}
        value={body}
        placeholder="这一行哪里要改？比如：变量名换成 count；这里要处理空值"
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") onCancel();
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) save();
        }}
      />
      <div className="diff-comment-actions">
        <span className="diff-comment-hint">Ctrl+Enter 保存</span>
        <button className="btn btn-sm" type="button" onClick={onCancel}>
          取消
        </button>
        <button className="btn btn-primary btn-sm" type="button" disabled={!body.trim()} onClick={save}>
          保存意见
        </button>
      </div>
    </div>
  );
}

function CommentView({ comment, onEdit, onDelete }: { comment: DiffComment; onEdit: () => void; onDelete: () => void }) {
  return (
    <div className="diff-comment">
      <div className="diff-comment-body">{comment.body}</div>
      <div className="diff-comment-tools">
        <button className="btn btn-ghost btn-sm" type="button" onClick={onEdit} title="改这条意见" aria-label="改这条意见">
          <Pencil size={13} aria-hidden="true" />
        </button>
        <button className="btn btn-ghost btn-sm" type="button" onClick={onDelete} title="删掉这条意见" aria-label="删掉这条意见">
          <Trash2 size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function DiffBlock({
  file,
  comments,
  editing,
  onStartEdit,
  onCancelEdit,
  onSave,
  onDelete,
}: {
  file: FileChange;
  comments: DiffComment[];
  editing: { fileId: string; lineIndex: number; commentId: string | null } | null;
  onStartEdit: (lineIndex: number, commentId: string | null) => void;
  onCancelEdit: () => void;
  onSave: (line: DiffLineInfo, lineIndex: number, body: string, commentId: string | null) => void;
  onDelete: (commentId: string) => void;
}) {
  const lines = useMemo(() => parseDiffLines(file.diff ?? ""), [file.diff]);
  const byLine = useMemo(() => {
    const map = new Map<number, DiffComment[]>();
    for (const comment of comments) map.set(comment.lineIndex, [...(map.get(comment.lineIndex) ?? []), comment]);
    return map;
  }, [comments]);
  if (!file.diff) return null;
  return (
    <div className="diff-block">
      <div className="diff-file-header">
        {file.path} <span className={`action-tag action-${file.action}`} style={{ marginLeft: 8 }}>{ACTION_LABEL[file.action]}</span>
        {comments.length > 0 && <span className="diff-file-count">{comments.length} 条意见</span>}
      </div>
      <div className="diff-lines">
        {lines.map((line, index) => {
          const lineComments = byLine.get(index) ?? [];
          const editingHere = editing?.fileId === file.id && editing.lineIndex === index;
          const canComment = commentableLine(line);
          return (
            <div key={index}>
              <div className={`diff-line diff-line-row ${KIND_CLASS[line.kind]}${lineComments.length ? " has-comment" : ""}`}>
                <span className="diff-ln" aria-hidden="true">
                  {line.oldLine ?? ""}
                </span>
                <span className="diff-ln" aria-hidden="true">
                  {line.newLine ?? ""}
                </span>
                <span className="diff-code">{line.text || " "}</span>
                {canComment && (
                  <button
                    className="diff-comment-add"
                    type="button"
                    onClick={() => onStartEdit(index, null)}
                    title="对这一行写意见"
                    aria-label={`对第 ${line.newLine ?? line.oldLine ?? index + 1} 行写意见`}
                  >
                    <MessageSquarePlus size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
              {lineComments.map((comment) =>
                editingHere && editing?.commentId === comment.id ? (
                  <CommentEditor key={comment.id} initial={comment.body} onCancel={onCancelEdit} onSave={(body) => onSave(line, index, body, comment.id)} />
                ) : (
                  <CommentView key={comment.id} comment={comment} onEdit={() => onStartEdit(index, comment.id)} onDelete={() => onDelete(comment.id)} />
                )
              )}
              {editingHere && editing?.commentId === null && <CommentEditor initial="" onCancel={onCancelEdit} onSave={(body) => onSave(line, index, body, null)} />}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * 改动页：在任意一行点「写意见」，写完的意见先存成草稿（刷新不丢），
 * 最后「发给 Agent」整理成一条消息（带文件、行号、那一行代码）。待复核的任务按「要求修改」发。
 */
export function DiffTab({
  taskId,
  files,
  status,
  onSend,
}: {
  taskId: string;
  files: FileChange[];
  status: TaskStatus;
  onSend: (message: string) => Promise<void>;
}) {
  const withDiff = files.filter((f) => f.diff);
  const [comments, setComments] = useState<DiffComment[]>(() => loadDiffComments(taskId));
  const [editing, setEditing] = useState<{ fileId: string; lineIndex: number; commentId: string | null } | null>(null);
  const [summary, setSummaryState] = useState(() => loadDiffSummary(taskId));
  const [sending, setSending] = useState(false);
  const setSummary = (value: string) => {
    setSummaryState(value);
    saveDiffSummary(taskId, value);
  };

  useEffect(() => {
    setComments(loadDiffComments(taskId));
    setEditing(null);
    setSummaryState(loadDiffSummary(taskId));
  }, [taskId]);

  // 对不上任何一条 diff 的意见（改动记录被清掉了）不显示也不发。
  const fileIds = new Set(withDiff.map((file) => file.id));
  const live = comments.filter((comment) => fileIds.has(comment.fileId));

  function update(next: DiffComment[]) {
    setComments(next);
    saveDiffComments(taskId, next);
  }

  function save(file: FileChange, line: DiffLineInfo, lineIndex: number, body: string, commentId: string | null) {
    if (commentId) {
      update(comments.map((comment) => (comment.id === commentId ? { ...comment, body } : comment)));
    } else {
      update([
        ...comments,
        {
          id: newId(),
          fileId: file.id,
          path: file.path,
          lineIndex,
          kind: line.kind,
          oldLine: line.oldLine,
          newLine: line.newLine,
          code: line.text,
          body,
          createdAt: new Date().toISOString(),
        },
      ]);
    }
    setEditing(null);
  }

  async function clearAll() {
    if (!(await confirmDialog(`${live.length} 条意见都会删掉，还没发出去。`, { title: "清空意见？", confirmText: "清空", danger: true }))) return;
    update(comments.filter((comment) => !fileIds.has(comment.fileId)));
    setSummary("");
  }

  async function send() {
    if (!live.length) return;
    setSending(true);
    try {
      await onSend(formatDiffComments(live, summary, status !== "review"));
      update(comments.filter((comment) => !fileIds.has(comment.fileId)));
      setSummary("");
      setEditing(null);
    } catch (err) {
      void errorDialog(err, "意见没发出去");
    } finally {
      setSending(false);
    }
  }

  const busy = status === "running" || status === "needs_approval";
  const sendLabel = status === "review" ? "要求按意见修改" : busy ? "排队发给 Agent" : "发给 Agent";
  const sendHint =
    status === "review"
      ? "会记成一次「要求修改」，Agent 按这些意见接着改"
      : busy
        ? "Agent 正在干活，这一轮做完会自动发过去"
        : "作为一条消息发给 Agent";

  return (
    <div className="diff-tab">
      <GitBar taskId={taskId} status={status} refreshKey={files.length} />
      {withDiff.length === 0 ? (
        <div className="empty-state">暂无 diff</div>
      ) : (
        <div className="diff-tab-hint">点每行右边的小图标写意见（电脑上把鼠标移到那一行才会出现），写完一起发给 Agent。</div>
      )}
      {withDiff.map((f) => (
        <DiffBlock
          key={f.id}
          file={f}
          comments={live.filter((comment) => comment.fileId === f.id)}
          editing={editing}
          onStartEdit={(lineIndex, commentId) => setEditing({ fileId: f.id, lineIndex, commentId })}
          onCancelEdit={() => setEditing(null)}
          onSave={(line, lineIndex, body, commentId) => save(f, line, lineIndex, body, commentId)}
          onDelete={(commentId) => update(comments.filter((comment) => comment.id !== commentId))}
        />
      ))}
      {/* 正在写意见时先收起来，免得盖住输入框（手机上尤其明显） */}
      {live.length > 0 && !editing && (
        <div className="diff-review-bar">
          <div className="diff-review-head">
            <strong>{live.length} 条意见</strong>
            <span>{sendHint}</span>
          </div>
          <textarea className="field" rows={2} value={summary} placeholder="整体说明（可不填）：比如先别动测试文件" onChange={(event) => setSummary(event.target.value)} />
          <div className="diff-review-actions">
            <button className="btn btn-ghost btn-sm" type="button" disabled={sending} onClick={() => void clearAll()}>
              清空
            </button>
            <button className="btn btn-primary btn-sm" type="button" disabled={sending} onClick={() => void send()}>
              {sending ? "正在发…" : sendLabel}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
