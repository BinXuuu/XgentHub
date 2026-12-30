import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("auto-model");
const { db } = await import("../src/db/index.ts");
const { chooseModel, canChat, isSelfHosted } = await import("../src/services/autoModelService.ts");
const { chatService } = await import("../src/services/chatService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const { createCustomAgent } = await import("../src/services/customAgentService.ts");
const { createRole, roleAgentId } = await import("../src/services/roleService.ts");
const { getAdapter } = await import("../src/adapters/registry.ts");

let listed: string[] = [];
const asked: string[] = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: listed.map((id) => ({ id })) }));
    }
    const { model } = JSON.parse(body);
    asked.push(model);
    if (model === "broken") {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "no such model" } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: `我是 ${model}` } }] })}\n\ndata: [DONE]\n\n`);
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const localUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
// 本机地址不会自动挑模型，所以用一个假域名，请求再转到上面这个假服务
const baseUrl = "http://relay.test/v1";
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: any, init?: any) => realFetch(typeof input === "string" ? input.replace(baseUrl, localUrl) : input, init)) as typeof fetch;

after(async () => {
  await waitForSnapshotsIdle();
  server.close();
  db.close();
  env.cleanup();
});

let count = 0;
function setup(models: string[], defaultModel = "", url = baseUrl) {
  listed = models;
  asked.length = 0;
  const base = createCustomAgent({ template: "api", name: `接口 ${++count}`, baseUrl: url, apiKey: "k", defaultModel });
  const role = createRole({ name: `助理 ${count}`, baseAgentId: base.id, baseAgentKind: "custom-api" });
  return { base, roleId: roleAgentId(role.id) };
}

test("画图、语音、向量模型不会被当成聊天模型", () => {
  for (const id of ["gpt-image-2", "text-embedding-3-large", "bge-m3", "whisper-1", "tts-1-hd", "flux-pro", "doubao-seedream-4", "sora-2", "gpt-4o-realtime"]) assert.equal(canChat(id), false, id);
  for (const id of ["qwen4-35b-a3b", "gpt-6.3-astra", "claude-opus-5-6", "deepseek-chat", "llama3:8b", "qwen-vl-max", "gemini-3.8-flash-high"]) assert.equal(canChat(id), true, id);
});

test("先用最近用过、现在还在列表里的；没有就用第一个能聊天的", () => {
  const models = ["gpt-image-2", "a", "b"].map((id) => ({ id, label: id }));
  assert.equal(chooseModel(models, []), "a");
  assert.equal(chooseModel(models, ["下架了", "b"]), "b");
  assert.equal(chooseModel(models, ["gpt-image-2"]), "a");
  assert.equal(chooseModel([], ["b"]), "b");
  assert.equal(chooseModel([], []), null);
});

test("聊天没选模型、底座也没填默认模型：自动挑一个，不再报错", async () => {
  const { base, roleId } = setup(["text-embedding-3", "first", "second"]);
  const chat = chatService.createChat({ agentId: roleId, title: "默认" });
  assert.equal((await chatService.sendMessage(chat.id, "你好")).agentMessage.content, "我是 first");
  assert.equal(chatService.getChat(chat.id)?.model, null, "自动挑的不写进聊天，之后改底座的默认模型仍然生效");
  assert.equal(getAdapter(base.id)?.defaultModel?.(), "first");
  assert.equal(getAdapter(roleId)?.defaultModel?.(), "first");
});

test("以前选过能用的模型，之后默认就用它；报错的那个不算", async () => {
  const { base, roleId } = setup(["first", "second", "broken"]);
  const chosen = chatService.createChat({ agentId: roleId, title: "选过", model: "second" });
  await chatService.sendMessage(chosen.id, "你好");
  const failing = chatService.createChat({ agentId: base.id, title: "选错了", model: "broken" });
  assert.match((await chatService.sendMessage(failing.id, "你好")).agentMessage.content, /^调用失败/);
  const chat = chatService.createChat({ agentId: roleId, title: "默认" });
  assert.equal((await chatService.sendMessage(chat.id, "你好")).agentMessage.content, "我是 second");
});

test("填了默认模型的，还是用填的那个", async () => {
  const { roleId } = setup(["first", "mine"], "mine");
  const chat = chatService.createChat({ agentId: roleId, title: "默认" });
  await chatService.sendMessage(chat.id, "你好");
  assert.deepEqual(asked, ["mine"]);
});

test("列表拿不到、也没用过：说明原因和怎么办", async () => {
  const { roleId } = setup([]);
  const chat = chatService.createChat({ agentId: roleId, title: "默认" });
  const { agentMessage } = await chatService.sendMessage(chat.id, "你好");
  assert.match(agentMessage.content, /没有指定模型[\s\S]*没拿到模型列表[\s\S]*切换/);
  assert.equal(asked.length, 0);
});

test("自己电脑、局域网上的模型不自动挑：不能悄悄把大模型加载进显卡", async () => {
  for (const url of ["http://127.0.0.1:1234/v1", "http://localhost:11434/v1", "http://192.168.1.9:8000", "http://172.20.0.2/v1", "http://10.0.0.5/v1", "http://[::1]:8000/v1", "http://mypc:1234/v1", "http://box.local/v1"]) assert.equal(isSelfHosted(url), true, url);
  for (const url of ["https://api.example.com/v1", "http://relay.test/v1", "https://172.example.com", "http://8.8.8.8/v1", "https://fd.example.com"]) assert.equal(isSelfHosted(url), false, url);
  const { base, roleId } = setup(["big-local"], "", localUrl);
  const chat = chatService.createChat({ agentId: roleId, title: "默认" });
  assert.match((await chatService.sendMessage(chat.id, "你好")).agentMessage.content, /没有指定模型/);
  assert.equal(asked.length, 0);
  assert.equal(getAdapter(base.id)?.defaultModel?.(), null);
});

test("任务也一样自动挑", async () => {
  const { roleId } = setup(["gpt-image-2", "worker"]);
  const workspace = createWorkspace({ name: "自动模型", path: env.root, allowedAgentKinds: ["custom-api"] });
  const task = taskManager.createTask({ agentId: roleId, workspaceId: workspace.id, title: "默认", prompt: "做点事", permissionMode: "full", actor: "test" });
  await waitFor(() => (["review", "failed"].includes(taskManager.getTask(task.id)?.status ?? "") ? true : null), { timeoutMs: 15000, description: "task finishes" });
  assert.equal(taskManager.getTask(task.id)?.status, "review");
  assert.deepEqual(asked, ["worker"]);
});
