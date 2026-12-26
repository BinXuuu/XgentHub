import test, { after } from "node:test";
import assert from "node:assert/strict";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

// 省 token 那一批改动的单元测试：纯对话 Agent 的对话记录、知识条目截短、规划时的 Skill 候选、聊天失败不进历史。

const env = setupIsolatedDb("token-saving");
const { db } = await import("../src/db/index.ts");
const { ApiConversationStore, apiSystemPrompt, ollamaCodec, openAiCodec, trimHistory } = await import("../src/adapters/apiConversation.ts");
const knowledgeService = await import("../src/services/knowledgeService.ts");
const { pickPlannerSkills } = await import("../src/services/multiAgentPlannerService.ts");
const { formatChatHistory } = await import("../src/services/chatService.ts");

after(async () => {
  const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
  await waitForSnapshotsIdle();
  db.close();
  env.cleanup();
});

function fakeCtx(overrides: Record<string, unknown> = {}): any {
  return {
    taskId: "t1",
    runtimeKey: "t1",
    workspacePrompt: null,
    workspaceKnowledge: [],
    ...overrides,
  };
}

const image = { type: "image_url" as const, image_url: { url: "data:image/png;base64,AAAA" } };

test("history is trimmed by count and chars, and always starts with a user message", () => {
  const history = Array.from({ length: 10 }, (_, i) => openAiCodec.make(i % 2 === 0 ? "user" : "assistant", `第${i}条`));
  const kept = trimHistory(history, openAiCodec, { maxMessages: 3, maxChars: 1000 });
  assert.equal(kept[0]!.role, "user");
  assert.ok(kept.length <= 3);
  assert.equal(kept.at(-1)!.content, "第9条");

  const long = [openAiCodec.make("user", "x".repeat(500)), openAiCodec.make("assistant", "y".repeat(500)), openAiCodec.make("user", "短")];
  assert.deepEqual(trimHistory(long, openAiCodec, { maxMessages: 10, maxChars: 600 }).map((m) => m.content), ["短"]);
});

test("an image rides along for the next couple of turns, then is replaced by a note", async () => {
  const store = new ApiConversationStore(openAiCodec);
  const ctx = fakeCtx();
  const first = await store.prepare(ctx, "系统", { role: "user", content: [{ type: "text", text: "看图" }, image] }, { fresh: true });
  assert.equal(first.messages.length, 2);
  assert.ok(JSON.stringify(first.messages).includes("base64,AAAA"));
  first.commit("看到了");

  // 紧接着追问：图还在，模型能接着看
  const second = await store.prepare(ctx, "系统", { role: "user", content: "再说说" }, { fresh: false });
  assert.ok(JSON.stringify(second.messages).includes("base64,AAAA"));
  second.commit("好的");
  const third = await store.prepare(ctx, "系统", { role: "user", content: "还有呢" }, { fresh: false });
  assert.ok(JSON.stringify(third.messages).includes("base64,AAAA"));
  third.commit("没了");

  // 再往后：不再重发 base64，换成一句说明
  const fourth = await store.prepare(ctx, "系统", { role: "user", content: "换个话题" }, { fresh: false });
  const sent = JSON.stringify(fourth.messages);
  assert.ok(!sent.includes("base64,AAAA"), "old image must not be re-sent forever");
  assert.match(sent, /之前这里附带过 1 张图片/);
  assert.deepEqual(fourth.messages.map((m) => m.role), ["system", "user", "assistant", "user", "assistant", "user", "assistant", "user"]);
});

test("a failed turn is not recorded, so the next turn has no dangling user message", async () => {
  const store = new ApiConversationStore(openAiCodec);
  const ctx = fakeCtx({ runtimeKey: "t-fail" });
  (await store.prepare(ctx, "系统", { role: "user", content: "第一句" }, { fresh: true })).commit("好");
  await store.prepare(ctx, "系统", { role: "user", content: "这一轮失败了" }, { fresh: false }); // 没有 commit
  const next = await store.prepare(ctx, "系统", { role: "user", content: "再来" }, { fresh: false });
  assert.deepEqual(next.messages.map((m) => m.content), ["系统", "第一句", "好", "再来"]);
});

test("after a restart the conversation is rebuilt from the task's messages; a fresh run ignores it", async () => {
  const store = new ApiConversationStore(ollamaCodec);
  const ctx = fakeCtx({
    runtimeKey: "t-restart",
    previousMessages: () => [
      { role: "user", content: "帮我写个函数" },
      { role: "assistant", content: "写好了" },
    ],
  });
  const continued = await store.prepare(ctx, "系统", { role: "user", content: "接着做" }, { fresh: false });
  assert.deepEqual(continued.messages.map((m) => m.content), ["系统", "帮我写个函数", "写好了", "接着做"]);

  const fresh = await store.prepare(ctx, "系统", { role: "user", content: "新任务" }, { fresh: true });
  assert.deepEqual(fresh.messages.map((m) => m.content), ["系统", "新任务"]);
});

// ---- 自动总结较早的对话 ----
const SMALL = { maxMessages: 6, maxChars: 10_000 };
function talkCtx(runtimeKey: string, logs: string[] = [], previous: Array<{ role: "user" | "assistant"; content: string }> = []): any {
  return fakeCtx({ taskId: `task-${runtimeKey}`, runtimeKey, log: (m: string) => logs.push(m), previousMessages: () => previous });
}
/** 聊 n 轮（每轮一问一答）。 */
async function chat(store: any, ctx: any, rounds: number, summarize?: (p: string) => Promise<string | null>, from = 1) {
  for (let i = from; i < from + rounds; i += 1) {
    const turn = await store.prepare(ctx, "系统", { role: "user", content: `问题${i}` }, { fresh: i === 1, summarize });
    turn.commit(`回答${i}`);
  }
}

test("auto summary: once the history is too long, older turns become a summary in the system message and only recent turns are sent", async () => {
  const store = new ApiConversationStore(openAiCodec, SMALL);
  const logs: string[] = [];
  const ctx = talkCtx("sum-1", logs);
  const prompts: string[] = [];
  const summarize = async (prompt: string) => { prompts.push(prompt); return "- 用户在做问题 1~4 的事\n- 约定：回答要简短"; };
  await chat(store, ctx, 3, summarize); // 6 条，正好到上限，不总结
  assert.equal(prompts.length, 0);

  const turn = await store.prepare(ctx, "系统", { role: "user", content: "问题4" }, { fresh: false, summarize }); // 历史 6 条 + 提交后才 8 条
  turn.commit("回答4");
  assert.equal(prompts.length, 0, "6 messages is still within the limit");

  const over = await store.prepare(ctx, "系统", { role: "user", content: "问题5" }, { fresh: false, summarize });
  assert.equal(prompts.length, 1, "8 messages > 6: summarize once");
  assert.match(prompts[0]!, /【要压缩的对话】/);
  assert.match(prompts[0]!, /用户：问题1/);
  assert.match(over.notice, /已把较早的 \d+ 条消息总结成摘要/);
  const system = over.messages[0]!.content as string;
  assert.match(system, /^系统/);
  assert.match(system, /【较早对话的摘要】/);
  assert.match(system, /约定：回答要简短/);
  const sentTexts = over.messages.slice(1).map((m: any) => m.content);
  assert.ok(!sentTexts.includes("问题1"), "the summarized turns are not sent as raw messages any more");
  assert.equal(sentTexts.at(-1), "问题5");
  assert.equal(over.messages[1]!.role, "user");
  assert.ok(logs.some((line) => /总结成摘要/.test(line)));
  over.commit("回答5");

  // 下一轮：不用再总结，摘要还在
  const next = await store.prepare(ctx, "系统", { role: "user", content: "问题6" }, { fresh: false, summarize });
  assert.equal(prompts.length, 1, "not summarized again right away");
  assert.equal(next.notice, "");
  assert.match(next.messages[0]!.content as string, /约定：回答要简短/);
});

test("auto summary: a second summary merges the earlier one", async () => {
  const store = new ApiConversationStore(openAiCodec, SMALL);
  const ctx = talkCtx("sum-2");
  const prompts: string[] = [];
  let n = 0;
  const summarize = async (prompt: string) => { prompts.push(prompt); n += 1; return `摘要第${n}版`; };
  await chat(store, ctx, 12, summarize);
  assert.ok(prompts.length >= 2, `summarized ${prompts.length} times`);
  assert.match(prompts[1]!, /【之前的摘要】\n摘要第1版/);
  assert.ok(prompts.length <= 4, "keeps half of the limit each time, so it does not summarize every turn");
});

test("auto summary: if summarizing fails, it falls back to trimming and tries again next turn", async () => {
  const store = new ApiConversationStore(openAiCodec, SMALL);
  const logs: string[] = [];
  const ctx = talkCtx("sum-3", logs);
  await chat(store, ctx, 5);
  let calls = 0;
  const failing = async () => { calls += 1; throw new Error("网络断了"); };
  const turn = await store.prepare(ctx, "系统", { role: "user", content: "问题6" }, { fresh: false, summarize: failing });
  assert.equal(calls, 1);
  assert.equal(turn.notice, "");
  assert.ok(turn.messages.length <= SMALL.maxMessages + 2, "still trimmed like before");
  assert.ok(!/【较早对话的摘要】/.test(turn.messages[0]!.content as string));
  assert.ok(logs.some((line) => /总结较早的对话失败（网络断了）/.test(line)));
  turn.commit("回答6");

  const prompts: string[] = [];
  const retry = await store.prepare(ctx, "系统", { role: "user", content: "问题7" }, { fresh: false, summarize: async (p) => { prompts.push(p); return "补上的摘要"; } });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /用户：问题1/, "the turns dropped while summarizing failed are still summarized");
  assert.match(retry.messages[0]!.content as string, /补上的摘要/);

  // 模型回了空内容也算失败
  const store2 = new ApiConversationStore(openAiCodec, SMALL);
  const ctx2 = talkCtx("sum-3b", logs);
  await chat(store2, ctx2, 5);
  const empty = await store2.prepare(ctx2, "系统", { role: "user", content: "问题6" }, { fresh: false, summarize: async () => "  " });
  assert.equal(empty.notice, "");
  assert.ok(logs.some((line) => /模型没有返回摘要/.test(line)));
});

test("auto summary: the summary survives a restart (saved in the database), and a fresh run starts over", async () => {
  const store = new ApiConversationStore(openAiCodec, SMALL, { name: "test-store" });
  const ctx = talkCtx("sum-4", [], [{ role: "user", content: "这是对话记录里的旧消息" }, { role: "assistant", content: "旧回答" }]);
  const summarize = async () => "存起来的摘要";
  await chat(store, ctx, 6, summarize);
  assert.equal(store.summaryOf("sum-4"), "存起来的摘要");

  store.dropMemoryForTests(); // 模拟服务重启
  let called = 0;
  const after = await store.prepare(ctx, "系统", { role: "user", content: "重启后继续" }, { fresh: false, summarize: async () => { called += 1; return "x"; } });
  assert.equal(called, 0, "no need to pay for summarizing again");
  assert.match(after.messages[0]!.content as string, /存起来的摘要/);
  const texts = after.messages.slice(1).map((m: any) => m.content);
  assert.ok(!texts.includes("这是对话记录里的旧消息"), "uses the saved conversation, not a rebuild from the task messages");
  assert.equal(texts.at(-2), "回答6");
  after.commit("好");

  // 另一个不叫这个名字的 store 看不到它（各 Agent 分开存）
  const other = new ApiConversationStore(openAiCodec, SMALL, { name: "other-store" });
  assert.equal(other.summaryOf("sum-4"), null);

  const fresh = await store.prepare(ctx, "系统", { role: "user", content: "新开一轮" }, { fresh: true });
  assert.deepEqual(fresh.messages.map((m: any) => m.content), ["系统", "新开一轮"]);
  store.dropMemoryForTests();
  assert.equal(store.summaryOf("sum-4"), null, "a fresh run removes the saved summary");
});

test("auto summary: the summary prompt clips very long messages and keeps the newest part", async () => {
  const { buildSummaryPrompt } = await import("../src/adapters/apiConversation.ts");
  const prompt = buildSummaryPrompt("旧摘要", [
    { role: "user", content: "", text: "最早" } as any,
    ...Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `${i}`.padEnd(3000, "字") })),
  ]);
  assert.match(prompt, /【之前的摘要】\n旧摘要/);
  assert.match(prompt, /…（后面省略）/);
  assert.match(prompt, /（更早的几条太长，已省略）/);
  assert.ok(!prompt.includes("用户：最早"));
  assert.ok(prompt.length < 45_000);
});

test("the system message carries the workspace context (role, skills) and knowledge", () => {
  const prompt = apiSystemPrompt("你是测试模型。", {
    workspacePrompt: "【你的角色】你是「美工」。",
    workspaceKnowledge: [{ id: "k1", groupId: "g", title: "配色", content: "主色 #123456", tags: [], createdAt: "", updatedAt: "" } as any],
  });
  assert.match(prompt, /你是测试模型/);
  assert.match(prompt, /【你的角色】你是「美工」/);
  assert.match(prompt, /配色\n主色 #123456/);
  assert.doesNotMatch(prompt, /工作区根目录/);
});

test("relevant knowledge entries from big groups are clipped; small groups stay whole", () => {
  const big = knowledgeService.createKnowledgeGroup({ name: "大手册" });
  const longContent = `部署步骤 ${"很长的说明。".repeat(2000)}`;
  knowledgeService.createKnowledgeEntry(big.id, { title: "部署流程", content: longContent, tags: ["部署"] });
  const picked = knowledgeService.selectTurnKnowledge([big.id], "帮我部署");
  assert.equal(picked.length, 1);
  assert.ok(picked[0]!.content.length < longContent.length);
  assert.ok(picked[0]!.content.length <= knowledgeService.RELEVANT_ENTRY_MAX_CHARS + 200);
  assert.match(picked[0]!.content, /只放了开头/);
  knowledgeService.deleteKnowledgeGroup(big.id);
});

test("the planner sees at most 20 skills: workspace-selected first, then keyword matches", () => {
  const skills = Array.from({ length: 50 }, (_, i) => ({
    id: `s${i}`,
    kind: "skill",
    title: i === 42 ? "海报设计" : `无关技能${i}`,
    content: "",
    tags: [],
    updatedAt: "",
  })) as any[];
  const picked = pickPlannerSkills("帮我做一张海报", skills, { skillIds: ["s7"] } as any);
  assert.equal(picked.length, 20);
  assert.ok(picked.some((skill) => skill.id === "s7"), "workspace-selected skill kept");
  assert.ok(picked.some((skill) => skill.id === "s42"), "keyword match kept");
  assert.equal(pickPlannerSkills("x", skills.slice(0, 5)).length, 5, "small libraries are passed through");
});

test("chat failure notes are not fed back as the agent's words", () => {
  const history = formatChatHistory([
    { role: "user", content: "你好", images: [] },
    { role: "agent", content: "调用失败：连不上", images: [] },
    { role: "user", content: "再试一次", images: [] },
  ]);
  assert.ok(history);
  assert.doesNotMatch(history!, /调用失败/);
  assert.match(history!, /用户：你好[\s\S]*用户：再试一次/);
});

test("a resumable agent gets the workspace context once; later turns in the same session get a short note", async () => {
  const { createWorkspace, updateWorkspacePrompt } = await import("../src/services/workspaceService.ts");
  const { taskManager } = await import("../src/services/taskManager.ts");
  const { getAdapter } = await import("../src/adapters/registry.ts");
  const { waitFor } = await import("./helpers/testEnv.ts");
  const mock = getAdapter("mock") as any;
  const seen: Array<string | null> = [];
  const finish = (ctx: any) => {
    seen.push(ctx.workspacePrompt);
    ctx.setSessionKey("mock-session-1");
    ctx.agentMessage("好");
    ctx.setStatus("review");
  };
  const original = { run: mock.run, continueTask: mock.continueTask };
  mock.run = async (ctx: any) => finish(ctx);
  mock.continueTask = async (ctx: any) => finish(ctx);
  try {
    const workspace = createWorkspace({ name: "Context Once", path: env.root, allowedAgentKinds: ["mock"] });
    updateWorkspacePrompt(workspace.id, "所有文案都用简体中文，品牌色 #FF6600。");
    const task = taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, title: "背景只发一次", prompt: "第一轮", permissionMode: "full", actor: "test" });
    const idle = () => waitFor(() => (["review", "done"].includes(taskManager.getTask(task.id)?.status ?? "") ? true : null), { description: "turn done" });
    await idle();
    for (const text of ["第二轮", "第三轮"]) {
      taskManager.sendMessage(task.id, text, [], "test");
      await waitFor(() => (seen.length >= (text === "第二轮" ? 2 : 3) ? true : null), { description: text });
      await idle();
    }
    assert.match(seen[0] ?? "", /品牌色 #FF6600/, "first turn carries the full context");
    assert.doesNotMatch(seen[1] ?? "", /品牌色/, "second turn in the same session does not repeat it");
    assert.match(seen[1] ?? "", /没有变化/);

    // 背景改了：下一轮完整重发
    updateWorkspacePrompt(workspace.id, "所有文案都用繁体中文。");
    taskManager.sendMessage(task.id, "第四轮", [], "test");
    await waitFor(() => (seen.length >= 4 ? true : null), { description: "fourth turn" });
    assert.match(seen[3] ?? "", /繁体中文/);
    await idle();
  } finally {
    mock.run = original.run;
    mock.continueTask = original.continueTask;
  }
});
