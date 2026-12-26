import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("chat-ask-images");
const { db } = await import("../src/db/index.ts");
const { CustomApiAdapter } = await import("../src/adapters/custom.ts");

// 聊天里的图片：只会对话的 Agent 读不了本地文件，图片要真的放进请求；模型不收图片时只发文字再问一次。
const bodies: any[] = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const json = JSON.parse(body);
    bodies.push(json);
    const content = json.messages.at(-1).content;
    const hasImage = Array.isArray(content) && content.some((part: any) => part.type === "image_url");
    if (json.model === "text-only" && hasImage) {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "this model cannot read images" } }));
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: hasImage ? "看到图片了" : "只有文字" } }] }));
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-img-"));
const png = path.join(dir, "shot.png");
fs.writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
after(() => {
  server.close();
  db.close();
  env.cleanup();
  fs.rmSync(dir, { recursive: true, force: true });
});

const adapter = new CustomApiAdapter({
  id: "custom:img",
  mode: "api",
  name: "图片测试",
  description: "",
  enabled: true,
  createdAt: "",
  updatedAt: "",
  api: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: "k", defaultModel: "vision", systemPrompt: "" },
} as any);

test("聊天带图片时，图片作为 image_url 放进请求", async () => {
  bodies.length = 0;
  assert.equal(await adapter.ask("看看这张图", { images: [png] }), "看到图片了");
  const content = bodies[0].messages[0].content;
  assert.equal(content[0].text, "看看这张图");
  assert.match(content[1].image_url.url, /^data:image\/png;base64,iVBOR/);
});

test("模型不收图片时只发文字再问一次，回答前说明", async () => {
  bodies.length = 0;
  const answer = await adapter.ask("看看这张图", { model: "text-only", images: [png] });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].messages[0].content, "看看这张图");
  assert.match(answer ?? "", /这个模型看不了图片[\s\S]*只有文字$/);
});

test("没有图片时和以前一样只发文字", async () => {
  bodies.length = 0;
  assert.equal(await adapter.ask("你好"), "只有文字");
  assert.equal(bodies[0].messages[0].content, "你好");
});
