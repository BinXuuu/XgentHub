// 改了没保存就离开会丢内容的页面（角色、工作区）在这里登记，切到别处之前先问一句。
import { confirmDialog } from "./dialog";

const unsaved = new Map<object, string>();

/** 登记一处没保存的内容，返回取消登记的函数。what 是给用户看的，比如「角色「美工」」。 */
export function markUnsaved(what: string): () => void {
  const key = {};
  unsaved.set(key, what);
  return () => unsaved.delete(key);
}

/** 离开当前页面：没有未保存的内容就直接走，有就先问，选了离开才走。 */
export function leavePage(go: () => void): void {
  if (unsaved.size === 0) return go();
  void confirmDialog(`${[...unsaved.values()].join("、")}改过还没保存，现在离开，改的内容就没了。`, {
    title: "还没保存，要离开吗？",
    confirmText: "不保存，离开",
    cancelText: "留下来",
  }).then((ok) => {
    if (ok) go();
  });
}
