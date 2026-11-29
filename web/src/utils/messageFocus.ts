// 从搜索结果点开任务 / 聊天时，记下要跳到哪条消息；详情页加载出这条消息后滚过去并闪一下。

let pending: { ownerId: string; messageId: string } | null = null;

export function requestMessageFocus(ownerId: string, messageId: string) {
  pending = { ownerId, messageId };
}

/** 消息列表里有要跳的那条时，返回它的 ID 并清掉记录；没有就返回 null，等下次消息更新再试。 */
export function takeMessageFocus(ownerId: string, messageIds: string[]): string | null {
  if (!pending || pending.ownerId !== ownerId) return null;
  if (!messageIds.includes(pending.messageId)) return null;
  const id = pending.messageId;
  pending = null;
  return id;
}

/** 把容器里那条消息滚到中间并加一个短暂的高亮。 */
export function scrollToMessage(container: HTMLElement | null, messageId: string) {
  if (!container) return;
  const el = container.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
  if (!el) return;
  el.scrollIntoView({ block: "center" });
  el.classList.add("search-focus");
  window.setTimeout(() => el.classList.remove("search-focus"), 2400);
}
