// 任务、聊天输入框里还没发出去的内容（聊天的 id 前面带 chat:）。切到「文件」「流程」再回来还在，不用重写；只留在这个页面里，刷新或关掉就没了。
// 「文件」页选好图片点「带进输入框」也是往这里加。

export interface ComposerDraft {
  text: string;
  images: string[];
}

const drafts = new Map<string, ComposerDraft>();
const listeners = new Map<string, Set<() => void>>();
/** 刚从别处加了内容、输入框还没把光标放到最后的任务 */
const appended = new Set<string>();

export function readDraft(taskId: string): ComposerDraft {
  return drafts.get(taskId) ?? { text: "", images: [] };
}

export function saveDraft(taskId: string, draft: ComposerDraft): void {
  if (draft.text || draft.images.length) drafts.set(taskId, draft);
  else drafts.delete(taskId);
}

/** 从别处往输入框里加一段：接在已经写的内容后面，中间空一行。 */
export function appendToDraft(taskId: string, block: string): void {
  if (!block) return;
  const current = readDraft(taskId);
  saveDraft(taskId, { ...current, text: current.text.trim() ? `${current.text.trimEnd()}\n\n${block}` : block });
  appended.add(taskId);
  notify(taskId);
}

/** 没发成功，放回输入框。 */
export function restoreDraft(taskId: string, draft: ComposerDraft): void {
  saveDraft(taskId, draft);
  notify(taskId);
}

/** 发出去之后清空。发送途中切走又切回来时，新打开的输入框也会跟着清，不会把发过的又显示出来。 */
export function clearDraft(taskId: string): void {
  drafts.delete(taskId);
  appended.delete(taskId);
  notify(taskId);
}

function notify(taskId: string): void {
  for (const listener of [...(listeners.get(taskId) ?? [])]) listener();
}

/** 是不是刚从别处加了内容（要把光标放到最后）；问过一次就清掉。 */
export function takeAppended(taskId: string): boolean {
  return appended.delete(taskId);
}

/** 输入框以外的地方改了草稿（加了一段、清空了）时通知。 */
export function onDraftChanged(taskId: string, listener: () => void): () => void {
  const set = listeners.get(taskId) ?? new Set();
  set.add(listener);
  listeners.set(taskId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(taskId);
  };
}
