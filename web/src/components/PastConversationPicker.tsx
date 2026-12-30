import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { PastConversation } from "../api/types";

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
}

/** 新建任务里选一个以前在 Claude Code / Codex 里聊过的对话。换 Agent 或工作区时父组件用 key 重建。 */
export default function PastConversationPicker({ agentId, workspaceId, value, onChange }: {
  agentId: string;
  workspaceId: string;
  value: string;
  onChange: (conversationId: string) => void;
}) {
  const [items, setItems] = useState<PastConversation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let stale = false;
    setItems(null);
    setError(null);
    api.listPastConversations(agentId, workspaceId).then(
      (list) => { if (!stale) setItems(list); },
      (err: Error) => { if (!stale) setError(err.message); }
    );
    return () => { stale = true; };
  }, [agentId, workspaceId, attempt]);

  if (error) {
    return (
      <div className="config-field-help">
        读取失败：{error}{" "}
        <button className="link-button" type="button" onClick={() => setAttempt((count) => count + 1)}>再试一次</button>
      </div>
    );
  }
  if (!items) return <div className="config-field-help" aria-live="polite">正在读取这个文件夹里的对话…</div>;
  if (!items.length) {
    return <div className="config-field-help">这个账号在这个文件夹里还没有对话。工作区要选当时干活的那个文件夹（或它的上一层）。</div>;
  }
  return (
    <select className="field" aria-label="要接上的对话" value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">请选一个对话（新的在前）</option>
      {items.map((item) => (
        <option key={item.id} value={item.id}>
          {formatTime(item.updatedAt)} · {item.from} · {item.title}
        </option>
      ))}
    </select>
  );
}
