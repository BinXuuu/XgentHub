import test from "node:test";
import assert from "node:assert/strict";

// 网页端任务输入框的草稿，不依赖浏览器的部分在这里测。
const { appendToDraft, clearDraft, onDraftChanged, readDraft, saveDraft, takeAppended } = await import("../../web/src/utils/composerDraft.ts");

test("unsent text and attachments are kept per task until cleared", () => {
  saveDraft("a", { text: "写到一半", images: ["shot.png"] });
  saveDraft("b", { text: "另一个任务", images: [] });
  assert.deepEqual(readDraft("a"), { text: "写到一半", images: ["shot.png"] });
  clearDraft("a");
  assert.deepEqual(readDraft("a"), { text: "", images: [] });
  assert.equal(readDraft("b").text, "另一个任务");
  // 自己删空了也不留着
  saveDraft("b", { text: "", images: [] });
  assert.equal(readDraft("b").text, "");
});

test("bringing something in goes after what is already typed and asks for the cursor once", () => {
  appendToDraft("c", "选中的图片：a.png\n");
  assert.equal(readDraft("c").text, "选中的图片：a.png\n");
  assert.equal(takeAppended("c"), true);
  assert.equal(takeAppended("c"), false);

  saveDraft("c", { text: "先看这个  \n", images: ["shot.png"] });
  appendToDraft("c", "选中的图片：b.png\n");
  assert.deepEqual(readDraft("c"), { text: "先看这个\n\n选中的图片：b.png\n", images: ["shot.png"] });

  clearDraft("c");
  assert.equal(takeAppended("c"), false);
  appendToDraft("c", "");
  assert.equal(readDraft("c").text, "");
  assert.equal(takeAppended("c"), false);
});

test("an open message box hears about outside changes to its own task only", () => {
  const seen: string[] = [];
  const stop = onDraftChanged("d", () => seen.push(readDraft("d").text));
  appendToDraft("d", "一");
  appendToDraft("other", "二");
  // 输入框自己存草稿时不用通知自己
  saveDraft("d", { text: "三", images: [] });
  clearDraft("d");
  stop();
  appendToDraft("d", "四");
  assert.deepEqual(seen, ["一", ""]);
});
