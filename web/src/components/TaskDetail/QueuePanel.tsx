import { useRef, useState } from "react";
import { Pencil, Send, X } from "lucide-react";
import type { QueuedMessage, TaskStatus } from "../../api/types";
import { api } from "../../api/client";
import { errorDialog } from "../../utils/dialog";

interface Props {
  taskId: string;
  items: QueuedMessage[];
  status: TaskStatus;
  /** Agent 能不能在干活时插话（目前只有 Codex，包括以 Codex 为底座的角色） */
  canSteer: boolean;
}

/**
 * 排队中的后续指令：拖拽调整顺序、改文字、删除、马上发。
 * 当前任务做完一条，会自动从这里取下一条继续；Agent 正在干活时「马上发」就是插话（不打断它）。
 */
export function QueuePanel({ taskId, items, status, canSteer }: Props) {
  const [dragId, setDragId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const skipBlurRef = useRef(false);

  if (items.length === 0) return null;
  const working = status === "running" || status === "needs_approval";

  async function remove(id: string) {
    try {
      await api.removeQueueItem(taskId, id);
    } catch (err) {
      void errorDialog(err);
    }
  }

  async function onDrop(targetId: string) {
    if (!dragId || dragId === targetId) return;
    const ids = items.map((i) => i.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(targetId);
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    setDragId(null);
    try {
      await api.reorderQueue(taskId, ids);
    } catch (err) {
      void errorDialog(err);
    }
  }

  function beginEdit(item: QueuedMessage) {
    setEditingId(item.id);
    setDraft(item.content);
    setNotice(null);
  }

  async function saveEdit(item: QueuedMessage) {
    const text = draft.trim();
    setEditingId(null);
    if (text === item.content) return;
    try {
      await api.updateQueueItem(taskId, item.id, text);
    } catch (err) {
      void errorDialog(err, "没改成");
    }
  }

  async function sendNow(item: QueuedMessage) {
    setBusyId(item.id);
    setNotice(null);
    try {
      const result = await api.sendQueuedNow(taskId, item.id);
      setNotice(result.mode === "steered" ? "已插话，Agent 会在这一轮里看到" : null);
      if (result.mode === "steered") window.setTimeout(() => setNotice(null), 4000);
    } catch (err) {
      void errorDialog(err, working ? "没插进去" : "没发出去");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="queue-panel">
      <h4>
        排队中（{items.length}）· 拖拽调整顺序
        {working && !canSteer && <span className="queue-hint">这一轮做完后按顺序发出</span>}
      </h4>
      {notice && (
        <div className="queue-notice" role="status">
          {notice}
        </div>
      )}
      {items.map((item, i) => (
        <div
          key={item.id}
          className={`queue-item ${dragId === item.id ? "dragging" : ""} ${editingId === item.id ? "editing" : ""}`}
          draggable={editingId !== item.id}
          onDragStart={() => setDragId(item.id)}
          onDragOver={(e) => e.preventDefault()}
          onDrop={() => onDrop(item.id)}
          onDragEnd={() => setDragId(null)}
        >
          <span className="drag-handle" aria-hidden="true">
            ⠿
          </span>
          <span className="queue-index">{i + 1}</span>
          {editingId === item.id ? (
            <textarea
              className="queue-edit"
              autoFocus
              rows={Math.min(6, Math.max(2, draft.split("\n").length))}
              value={draft}
              aria-label="改这条排队消息"
              onChange={(event) => setDraft(event.target.value)}
              onBlur={() => {
                if (skipBlurRef.current) {
                  skipBlurRef.current = false;
                  return;
                }
                void saveEdit(item);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void saveEdit(item);
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  skipBlurRef.current = true;
                  setEditingId(null);
                }
              }}
            />
          ) : (
            <span className="content" title={item.content} onDoubleClick={() => beginEdit(item)}>
              {item.content}
              {item.images.length > 0 ? ` (📎${item.images.length})` : ""}
            </span>
          )}
          {editingId !== item.id && (
            <>
              <button className="queue-action" type="button" onClick={() => beginEdit(item)} title="改文字（也可以双击）" aria-label="改文字">
                <Pencil size={13} />
              </button>
              {(!working || canSteer) && (
                <button
                  className="queue-action queue-send"
                  type="button"
                  disabled={busyId === item.id}
                  onClick={() => void sendNow(item)}
                  title={working ? "插话：把这条塞进 Agent 正在做的这一轮，不打断它" : "不用等，马上发出"}
                >
                  <Send size={13} />
                  {working ? "插话" : "马上发"}
                </button>
              )}
              <button className="remove" type="button" onClick={() => remove(item.id)} title="删除" aria-label="删除">
                <X size={14} />
              </button>
            </>
          )}
        </div>
      ))}
    </div>
  );
}
