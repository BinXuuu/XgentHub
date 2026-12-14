import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("pasted-text");
const { db } = await import("../src/db/index.ts");
const { saveAttachment } = await import("../src/services/attachmentService.ts");
const { expandPastedText } = await import("../src/services/pastedText.ts");

after(() => {
  db.close();
  env.cleanup();
});

test("粘贴的长文本：发给 Agent 时把标记换回全文；附件目录外、找不到的不读", () => {
  const log = Array.from({ length: 1200 }, (_, i) => `第 ${i + 1} 行 错误日志`).join("\n");
  const file = saveAttachment("粘贴的文本.txt", Buffer.from(log, "utf8").toString("base64"));
  const message = `帮我看看这段日志\n[粘贴的长文本 1200 行：${file}]\n重点看最后几行`;
  const expanded = expandPastedText(message);
  assert.match(expanded, /^帮我看看这段日志\n----- 下面是粘贴的长文本（1200 行）-----\n第 1 行 错误日志\n/);
  assert.match(expanded, /第 1200 行 错误日志\n----- 粘贴的长文本结束 -----\n重点看最后几行$/);

  assert.equal(expandPastedText("普通消息"), "普通消息");
  const outside = path.join(env.root, "outside.txt");
  fs.writeFileSync(outside, "secret");
  assert.match(expandPastedText(`[粘贴的长文本：${outside}]`), /找不到了/, "outside the attachments folder is never read");
  assert.doesNotMatch(expandPastedText(`[粘贴的长文本：${outside}]`), /secret/);
  assert.match(expandPastedText(`[粘贴的长文本 3 行：${file}.missing]`), /找不到了/);
  // 不在单独一行的不算标记
  assert.equal(expandPastedText(`看 [粘贴的长文本：${file}] 这个`), `看 [粘贴的长文本：${file}] 这个`);
});

test("特别长的粘贴：能读文件的 Agent 只拿开头结尾和路径；读不了文件的截到上限", async () => {
  const { FILE_AGENT_INLINE_MAX_CHARS, MAX_EXPANDED_CHARS, PREVIEW_EDGE_CHARS } = await import("../src/services/pastedText.ts");
  const line = "2026-12-12 12:00:00 ERROR something went wrong in module X\n";
  const huge = line.repeat(Math.ceil((MAX_EXPANDED_CHARS + 20_000) / line.length)) + "最后一行 FATAL";
  const file = saveAttachment("粘贴的文本.txt", Buffer.from(huge, "utf8").toString("base64"));
  const marker = `[粘贴的长文本：${file}]`;

  const forCli = expandPastedText(marker, { canReadFiles: true });
  assert.ok(forCli.length < PREVIEW_EDGE_CHARS * 2 + 1000, `file agents get a preview, got ${forCli.length}`);
  assert.ok(forCli.includes(file), "the full file path is given");
  assert.match(forCli, /最后一行 FATAL/);
  assert.match(forCli, /中间省略约/);

  const forChat = expandPastedText(marker);
  assert.ok(forChat.length <= MAX_EXPANDED_CHARS + 500);
  assert.match(forChat, /只放了前 80000 个字/);

  // 不太长的：能读文件的 Agent 也照样整段放回去
  const medium = "x".repeat(FILE_AGENT_INLINE_MAX_CHARS - 100);
  const mediumFile = saveAttachment("粘贴的文本.txt", Buffer.from(medium, "utf8").toString("base64"));
  assert.ok(expandPastedText(`[粘贴的长文本：${mediumFile}]`, { canReadFiles: true }).includes(medium));
});
