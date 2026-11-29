import test from "node:test";
import assert from "node:assert/strict";

// 网页端的工具函数（改动页逐行意见），不依赖浏览器的部分在这里测。
const { parseDiffLines, formatDiffComments, commentableLine } = await import("../../web/src/utils/diffComments.ts");

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,4 +10,5 @@ function x() {",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
  " return a;",
  "\\ No newline at end of file",
  "@@ -40,2 +41,2 @@",
  " keep();",
  "-old();",
  "+fresh();",
  "",
].join("\n");

test("parseDiffLines tracks old and new line numbers across hunks", () => {
  const lines = parseDiffLines(DIFF);
  const pick = (text: string) => lines.find((line) => line.text === text)!;
  assert.equal(pick("--- a/src/a.ts").kind, "meta");
  assert.equal(pick("@@ -10,4 +10,5 @@ function x() {").kind, "hunk");
  assert.deepEqual([pick(" const a = 1;").oldLine, pick(" const a = 1;").newLine], [10, 10]);
  assert.deepEqual([pick("-const b = 2;").kind, pick("-const b = 2;").oldLine, pick("-const b = 2;").newLine], ["del", 11, null]);
  assert.deepEqual([pick("+const b = 3;").kind, pick("+const b = 3;").newLine], ["add", 11]);
  assert.equal(pick("+const c = 4;").newLine, 12);
  assert.deepEqual([pick(" return a;").oldLine, pick(" return a;").newLine], [12, 13]);
  assert.equal(pick("\\ No newline at end of file").kind, "meta");
  assert.deepEqual([pick(" keep();").oldLine, pick(" keep();").newLine], [40, 41]);
  assert.equal(pick("-old();").oldLine, 41);
  assert.equal(pick("+fresh();").newLine, 42);
  // 末尾空行不算一行；meta / hunk 行不能写意见
  assert.equal(lines.at(-1)!.text, "+fresh();");
  assert.equal(commentableLine(pick("+fresh();")), true);
  assert.equal(commentableLine(pick("@@ -40,2 +41,2 @@")), false);
});

test("diffs without @@ headers still allow comments on +/- lines", () => {
  const lines = parseDiffLines("+new line\n-old line\nplain");
  assert.deepEqual(lines.map((line) => [line.kind, line.newLine, line.oldLine]), [
    ["add", null, null],
    ["del", null, null],
    ["meta", null, null],
  ]);
});

test("formatDiffComments groups by file, sorts by line and keeps code intact", () => {
  const base = { fileId: "f", lineIndex: 0, createdAt: "" };
  const message = formatDiffComments(
    [
      { ...base, id: "3", path: "src/b.ts", kind: "ctx", oldLine: 5, newLine: 6, code: " keep();", body: "这里加个注释" },
      { ...base, id: "2", path: "src/a.ts", kind: "del", oldLine: 11, newLine: null, code: "-const b = 2;", body: "这行别删" },
      { ...base, id: "1", path: "src/a.ts", kind: "add", oldLine: null, newLine: 12, code: "+const s = `x`;", body: "  变量名换成 count  " },
    ],
    "先别动测试"
  );
  assert.equal(
    message,
    [
      "请按下面对改动的逐行意见修改：",
      "",
      "### src/a.ts",
      "",
      "1. 原第 11 行（删掉的）：",
      "```",
      "-const b = 2;",
      "```",
      "意见：这行别删",
      "",
      "2. 第 12 行（新加的）：",
      "```",
      "+const s = `x`;",
      "```",
      "意见：变量名换成 count",
      "",
      "### src/b.ts",
      "",
      "3. 第 6 行：",
      "```",
      " keep();",
      "```",
      "意见：这里加个注释",
      "",
      "整体说明：先别动测试",
    ].join("\n")
  );
});

test("code containing triple backticks gets a longer fence", () => {
  const message = formatDiffComments([
    { id: "1", fileId: "f", lineIndex: 0, createdAt: "", path: "README.md", kind: "add", oldLine: null, newLine: 3, code: "+```js", body: "改成 ts" },
  ]);
  assert.match(message, /\n````\n\+```js\n````\n/);
});

test("without the header the message starts straight at the first file", () => {
  const message = formatDiffComments(
    [{ id: "1", fileId: "f", lineIndex: 0, createdAt: "", path: "a.js", kind: "add", oldLine: null, newLine: 1, code: "+x", body: "改" }],
    "",
    false
  );
  assert.equal(message, "### a.js\n\n1. 第 1 行（新加的）：\n```\n+x\n```\n意见：改");
});
