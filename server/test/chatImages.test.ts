import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("chat-images");
const { db } = await import("../src/db/index.ts");
const { config } = await import("../src/config.ts");
const { DoubaoAdapter } = await import("../src/adapters/doubao.ts");
const { OllamaAdapter } = await import("../src/adapters/ollama.ts");
const { TokenEzgoAdapter } = await import("../src/adapters/tokenezgo.ts");
const { CustomApiAdapter } = await import("../src/adapters/custom.ts");
const { readChatImages, dropOpenAiImages, openAiUserContent, IMAGES_DROPPED_NOTICE } = await import("../src/adapters/chatImages.ts");

after(() => {
  db.close();
  env.cleanup();
});

// 1x1 透明 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const imagePath = path.join(env.root, "shot.png");
fs.writeFileSync(imagePath, PNG);

type Mode = "accept" | "reject-images";

/** 假接口：OpenAI 兼容（SSE）和 Ollama（NDJSON）都认；reject-images 时带图片的请求回 400。 */
async function startFakeServer() {
  const bodies: any[] = [];
  let mode: Mode = "accept";
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      bodies.push(body);
      const hasImages = JSON.stringify(body).includes("image_url") || (body.messages ?? []).some((m: any) => m.images?.length);
      if (mode === "reject-images" && hasImages) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "this model does not support image input" } }));
        return;
      }
      const reply = hasImages ? "我看到了一张图" : "只收到文字";
      if (req.url?.endsWith("/api/chat")) {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.end(`${JSON.stringify({ message: { content: reply } })}\n${JSON.stringify({ done: true })}\n`);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to bind");
  return {
    url: `http://127.0.0.1:${address.port}`,
    bodies,
    setMode: (next: Mode) => (mode = next),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function fakeCtx(taskId: string) {
  const messages: string[] = [];
  const logs: string[] = [];
  const statuses: string[] = [];
  const ctx: any = {
    taskId,
    runtimeKey: taskId,
    model: "vision-model",
    workspacePath: env.root,
    permissionMode: "full",
    budgetLimitCny: null,
    log: (message: string) => logs.push(message),
    terminal: () => {},
    agentMessage: (content: string) => messages.push(content),
    setStatus: (status: string) => statuses.push(status),
    setSessionKey: () => {},
    reportUsage: () => {},
  };
  return { ctx, messages, logs, statuses };
}

test("readChatImages skips unknown formats and openAiUserContent builds data URLs", () => {
  const txt = path.join(env.root, "note.txt");
  fs.writeFileSync(txt, "hi");
  const logs: string[] = [];
  const images = readChatImages([imagePath, txt, path.join(env.root, "missing.png")], (m) => logs.push(m), "测试");
  assert.equal(images.length, 1);
  assert.ok(logs.some((m) => m.includes("note.txt")));
  assert.ok(logs.some((m) => m.includes("missing.png")));
  assert.equal(openAiUserContent("文字", []), "文字");
  const content = openAiUserContent("文字", images) as any[];
  assert.equal(content[0].text, "文字");
  assert.match(content[1].image_url.url, /^data:image\/png;base64,iVBOR/);
  const history: any[] = [{ role: "user", content }];
  assert.equal(dropOpenAiImages(history), 1);
  assert.match(history[0].content, /文字\n（这里原本附带了 1 张图片/);
});

test("OpenAI-compatible adapters send images as image_url parts", async () => {
  const fake = await startFakeServer();
  const saved = { doubao: { ...config.doubao }, tokenezgo: { ...config.tokenezgo } };
  try {
    Object.assign(config.doubao, { baseUrl: fake.url, apiKey: "k" });
    Object.assign(config.tokenezgo, { baseUrl: fake.url, apiKey: "k" });
    const custom = new CustomApiAdapter({ id: "custom-img", name: "看图 API", template: "api", api: { baseUrl: fake.url, apiKey: "k", defaultModel: "m" } } as any);
    for (const [label, adapter] of [
      ["doubao", new DoubaoAdapter()],
      ["tokenezgo", new TokenEzgoAdapter()],
      ["custom", custom],
    ] as const) {
      fake.bodies.length = 0;
      const { ctx, messages, statuses } = fakeCtx(`img-${label}`);
      await adapter.run(ctx, { text: "这张图里有什么", images: [imagePath] });
      const user = fake.bodies[0].messages.at(-1);
      assert.equal(user.content[0].text, "这张图里有什么", label);
      assert.match(user.content[1].image_url.url, /^data:image\/png;base64,/, label);
      assert.equal(messages.at(-1), "我看到了一张图", label);
      assert.equal(statuses.at(-1), "review", label);

      // 下一轮不带图：只发文字，但上一轮的图片还在对话里（模型能接着看）
      await adapter.continueTask(ctx, { text: "再说说", images: [] });
      const next = fake.bodies[1].messages;
      assert.equal(next.at(-1).content, "再说说", label);
      assert.ok(JSON.stringify(next).includes("image_url"), label);
    }
  } finally {
    Object.assign(config.doubao, saved.doubao);
    Object.assign(config.tokenezgo, saved.tokenezgo);
    await fake.close();
  }
});

test("when the model rejects images, adapters retry with text only and tell the user", async () => {
  const fake = await startFakeServer();
  const saved = { ...config.doubao };
  try {
    fake.setMode("reject-images");
    Object.assign(config.doubao, { baseUrl: fake.url, apiKey: "k" });
    const { ctx, messages, logs, statuses } = fakeCtx("img-reject");
    const adapter = new DoubaoAdapter();
    await adapter.run(ctx, { text: "看图", images: [imagePath] });
    assert.equal(fake.bodies.length, 2);
    assert.equal(typeof fake.bodies[1].messages.at(-1).content, "string");
    assert.equal(messages.at(-1), `${IMAGES_DROPPED_NOTICE}只收到文字`);
    assert.equal(statuses.at(-1), "review");
    assert.ok(logs.some((m) => m.includes("没收下图片")));

    // 之后的轮次不再带图片，也不再重试
    await adapter.continueTask(ctx, { text: "继续", images: [] });
    assert.equal(fake.bodies.length, 3);
    assert.equal(messages.at(-1), "只收到文字");
  } finally {
    Object.assign(config.doubao, saved);
    await fake.close();
  }
});

test("Ollama sends images in the native images field and falls back to text", async () => {
  const fake = await startFakeServer();
  const saved = { ...config.ollama };
  try {
    Object.assign(config.ollama, { baseUrl: fake.url });
    const adapter = new OllamaAdapter();
    const first = fakeCtx("ollama-img");
    await adapter.run(first.ctx, { text: "看图", images: [imagePath] });
    const user = fake.bodies[0].messages.at(-1);
    assert.equal(user.content, "看图");
    assert.deepEqual(user.images, [PNG.toString("base64")]);
    assert.equal(first.messages.at(-1), "我看到了一张图");

    fake.setMode("reject-images");
    const second = fakeCtx("ollama-reject");
    await adapter.run(second.ctx, { text: "看图", images: [imagePath] });
    const retried = fake.bodies.at(-1).messages.at(-1);
    assert.equal(retried.images, undefined);
    assert.match(retried.content, /看不了图片/);
    assert.equal(second.messages.at(-1), `${IMAGES_DROPPED_NOTICE}只收到文字`);
  } finally {
    Object.assign(config.ollama, saved);
    await fake.close();
  }
});
