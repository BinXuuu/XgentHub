// 「正在写的回复」：服务端边收边推的片段，拼成对话里那个还没写完的气泡。
// 只用来显示；写完后整段作为正式消息到达，片段随即丢掉。

export interface ReplyDraft {
  key: string;
  /** 并行子任务时标明是哪个子任务、哪个 Agent */
  label?: string;
  text: string;
}

export interface ReplyDraftPayload {
  /** 刚连上：先清掉手里的旧片段，接着会收到当前全部内容 */
  reset?: boolean;
  key?: string;
  label?: string;
  /** delta 从第几个字开始接：0 表示整段换掉 */
  offset?: number;
  delta?: string;
  /** 这一段已经变成正式消息（或作废） */
  done?: boolean;
}

export function applyReplyDraft(drafts: ReplyDraft[], payload: ReplyDraftPayload): ReplyDraft[] {
  if (payload.reset) return drafts.length ? [] : drafts;
  const { key } = payload;
  if (!key) return drafts;
  const index = drafts.findIndex((draft) => draft.key === key);
  if (payload.done) return index < 0 ? drafts : drafts.filter((draft) => draft.key !== key);
  const before = index < 0 ? "" : drafts[index]!.text.slice(0, payload.offset ?? 0);
  const next: ReplyDraft = { key, label: payload.label, text: before + (payload.delta ?? "") };
  return index < 0 ? [...drafts, next] : drafts.map((draft, i) => (i === index ? next : draft));
}
