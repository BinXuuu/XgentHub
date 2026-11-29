import test from "node:test";
import assert from "node:assert/strict";
import { fromCodexUserInput, fromMcpElicitation, toCodexUserInputResponse } from "../src/adapters/userQuestions.ts";

test("Codex 提问：没有选项就只能自己填；密码类打码；回答换回 Codex 的格式（空的不发）", () => {
  const request = fromCodexUserInput({
    questions: [
      { id: "name", header: "名字", question: "项目叫什么？", isOther: false, isSecret: false, options: null },
      { id: "token", header: "令牌", question: "API 令牌？", isOther: false, isSecret: true, options: [] },
    ],
  });
  assert.equal(request.title, "Codex 想问你 2 个问题");
  assert.equal(request.questions[0]!.allowOther, true);
  assert.equal(request.questions[1]!.secret, true);
  assert.deepEqual(toCodexUserInputResponse({ name: ["demo"], token: [] }), { answers: { name: { answers: ["demo"] } } });
  assert.deepEqual(toCodexUserInputResponse(null), { answers: {} });
});

test("MCP 表单：oneOf 选项按标题显示、回传 const；多选数组；看不懂的格式返回 null", () => {
  const form = fromMcpElicitation({
    serverName: "s",
    mode: "form",
    message: "选一下",
    requestedSchema: {
      type: "object",
      properties: {
        size: { type: "string", oneOf: [{ const: "s", title: "小" }, { const: "l", title: "大" }] },
        tags: { type: "array", items: { anyOf: [{ const: "a", title: "甲" }, { const: "b", title: "乙" }] } },
        note: { type: "string", description: "备注" },
      },
    },
  })!;
  assert.deepEqual(form.questions.map((q) => [q.id, q.options.map((o) => o.label), Boolean(q.multiple)]), [
    ["size", ["小", "大"], false],
    ["tags", ["甲", "乙"], true],
    ["note", [], false],
  ]);
  assert.deepEqual(form.toContent({ size: ["大"], tags: ["甲", "乙"], note: [] }), { size: "l", tags: ["a", "b"] });
  assert.equal(fromMcpElicitation({ serverName: "s", mode: "form", message: "x", requestedSchema: {} }), null);
});

test("MCP 要你打开网页：问题里带上网址，只能「已完成」或跳过", () => {
  const form = fromMcpElicitation({ serverName: "github", mode: "url", message: "去授权", url: "https://example.com/auth", elicitationId: "e1" })!;
  assert.match(form.questions[0]!.question, /https:\/\/example\.com\/auth/);
  assert.deepEqual(form.questions[0]!.options.map((o) => o.label), ["已完成"]);
  assert.deepEqual(form.toContent({ done: ["已完成"] }), {});
});
