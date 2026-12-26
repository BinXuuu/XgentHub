import test from "node:test";
import assert from "node:assert/strict";
import { replyDrafts, type ReplyDraftPayload } from "../src/services/replyDrafts.ts";
import { applyReplyDraft, type ReplyDraft } from "../../web/src/utils/replyDraft.ts";

// 边写边显示：服务端攒一小会儿推一次，页面按 offset 拼起来；中途连上的页面先拿到当前全部内容。

const wait = () => new Promise((resolve) => setTimeout(resolve, 150));

test("pieces arrive in order, a restart replaces the text, and taking the draft removes the bubble", async () => {
  let page: ReplyDraft[] = [];
  const pushes: ReplyDraftPayload[] = [];
  const stop = replyDrafts.subscribe("task:t1", (payload) => {
    pushes.push(payload);
    page = applyReplyDraft(page, payload);
  });
  replyDrafts.push("task:t1", "r1", "先", { restart: true });
  replyDrafts.push("task:t1", "r1", "看一下");
  await wait();
  assert.equal(pushes.length, 1); // 两小段合成一次推送
  replyDrafts.push("task:t1", "r1", "目录");
  replyDrafts.push("task:t1", "r2", "另一个子任务", { label: "B" });
  await wait();
  assert.deepEqual(page.map((d) => d.text), ["先看一下目录", "另一个子任务"]);

  // 新打开的页面：先清空，再拿到现在的全部内容
  let late: ReplyDraft[] = [{ key: "old", text: "过期的" }];
  for (const payload of replyDrafts.snapshot("task:t1")) late = applyReplyDraft(late, payload);
  assert.deepEqual(late.map((d) => d.text), ["先看一下目录", "另一个子任务"]);

  replyDrafts.push("task:t1", "r1", "写好了", { restart: true });
  await wait();
  assert.equal(page[0]!.text, "写好了");
  assert.equal(replyDrafts.take("task:t1", "r1"), "写好了");
  assert.equal(replyDrafts.take("task:t1", "r1"), "");
  assert.deepEqual(page.map((d) => d.key), ["r2"]);
  replyDrafts.take("task:t1", "r2");
  assert.deepEqual(page, []);
  stop();
});
