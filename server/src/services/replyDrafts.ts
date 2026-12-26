import { bus } from "../eventBus.ts";

// 正在写、还没写完的回复。只放内存：边收边推给页面显示，不写数据库（不然每个字一条记录）。
// channel 是给谁看的（task:<id> / chat:<id>），key 区分同一个任务里并行的几段。

/** 推给页面的一条，页面那边的处理在 web/src/utils/replyDraft.ts */
export interface ReplyDraftPayload {
  reset?: boolean;
  key?: string;
  label?: string;
  offset?: number;
  delta?: string;
  done?: boolean;
}

/** 隔多久推一次：模型一个字一个字地吐，不用每个字都推 */
const FLUSH_MS = 80;

interface Draft {
  text: string;
  label?: string;
  /** 已经推给页面的字数 */
  sent: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const channels = new Map<string, Map<string, Draft>>();

function publish(channel: string, payload: ReplyDraftPayload): void {
  bus.emit(`draft:${channel}`, payload);
}

function flush(channel: string, key: string): void {
  const draft = channels.get(channel)?.get(key);
  if (!draft) return;
  draft.timer = null;
  if (draft.sent === draft.text.length && draft.sent > 0) return;
  publish(channel, { key, label: draft.label, offset: draft.sent, delta: draft.text.slice(draft.sent) });
  draft.sent = draft.text.length;
}

export const replyDrafts = {
  /** restart：这段文字是新的一次请求开头，之前显示的那段换掉 */
  push(channel: string, key: string, delta: string, options: { restart?: boolean; label?: string } = {}): void {
    if (!delta) return;
    let drafts = channels.get(channel);
    if (!drafts) channels.set(channel, (drafts = new Map()));
    let draft = drafts.get(key);
    if (!draft) drafts.set(key, (draft = { text: "", sent: 0, timer: null }));
    if (options.restart) {
      draft.text = "";
      draft.sent = 0;
    }
    draft.label = options.label;
    draft.text += delta;
    draft.timer ??= setTimeout(() => flush(channel, key), FLUSH_MS);
  },

  /** 丢掉这一段并通知页面；返回丢掉的文字（停止时用来保住已经写出来的部分） */
  take(channel: string, key: string): string {
    const drafts = channels.get(channel);
    const draft = drafts?.get(key);
    if (!drafts || !draft) return "";
    if (draft.timer) clearTimeout(draft.timer);
    drafts.delete(key);
    if (drafts.size === 0) channels.delete(channel);
    publish(channel, { key, done: true });
    return draft.text;
  },

  /** 页面刚连上时补给它的当前内容 */
  snapshot(channel: string): ReplyDraftPayload[] {
    return [
      { reset: true },
      ...[...(channels.get(channel) ?? [])].map(([key, draft]) => ({ key, label: draft.label, offset: 0, delta: draft.text })),
    ];
  },

  /** 订阅一个 channel，返回取消订阅 */
  subscribe(channel: string, listener: (payload: ReplyDraftPayload) => void): () => void {
    bus.on(`draft:${channel}`, listener);
    return () => bus.off(`draft:${channel}`, listener);
  },
};
