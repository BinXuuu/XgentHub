import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("strata");
const dataDir = path.join(env.root, "StrataData");
const desktopData = path.join(env.root, "Desktop", "data");
process.env.XGENT_STRATA_DATA_DIR = dataDir;
const { db } = await import("../src/db/index.ts");
const { config } = await import("../src/config.ts");
const { StrataAdapter, readStrataFiles, resolveStrata, resetStrataCache, fetchStrataModels } = await import("../src/adapters/strata.ts");

const ENGINE_KEY = "e".repeat(64);
const DESKTOP_KEY = "sk-strata-" + "d".repeat(64);
const MODEL = "qwen-test-model";

/**
 * 假 Strata。desktop=true 时像桌面版对外地址（/api/health 返回 ok+backend），
 * 否则像内部模型服务（/health 返回 service=strata）。/v1/* 只认自己的 Key。
 */
function startFake(kind: "desktop" | "engine", key: string) {
  const bodies: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.url === "/api/health") return kind === "desktop" ? json(200, { ok: true, backend: { kind: "strata" } }) : json(404, { error: "not found" });
      if (req.url === "/health") return kind === "engine" ? json(200, { status: "ok", model: MODEL, service: "strata" }) : json(200, {});
      if (req.headers.authorization !== `Bearer ${key}`) return json(401, { error: { message: "missing or wrong API key" } });
      if (req.url === "/v1/models") return json(200, { object: "list", data: [{ id: MODEL, owned_by: "strata", status: { value: "loaded" } }] });
      const body = JSON.parse(raw || "{}");
      bodies.push(body);
      if (!body.stream) return json(200, { choices: [{ message: { role: "assistant", content: "一次性回答" } }] });
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: object) => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
      res.write(": keep-alive\n\n");
      res.write(chunk({ role: "assistant", content: "" }));
      res.write(chunk({ reasoning_content: "先想一想" }));
      res.write(chunk({ content: "你好" }));
      res.write(chunk({ content: "！" }));
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise<{ port: number; url: string; bodies: any[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as any).port;
      resolve({ port, url: `http://127.0.0.1:${port}`, bodies, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

/** 按 Strata 的样子写文件：procs/<pid>.json（内部服务）、native-instances 配置、桌面版 state.json。 */
function writeStrataFiles(enginePort: number, desktopKey = DESKTOP_KEY) {
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dataDir, "procs"), { recursive: true });
  fs.mkdirSync(path.join(desktopData, "native-instances"), { recursive: true });
  const instance = path.join(desktopData, "native-instances", "abc.json");
  fs.writeFileSync(instance, JSON.stringify({ port: enginePort, host: "127.0.0.1", model_name: MODEL, api_key: ENGINE_KEY }));
  fs.writeFileSync(path.join(desktopData, "state.json"), JSON.stringify({ serving: { apiKey: desktopKey, pauseServing: false } }));
  fs.writeFileSync(path.join(dataDir, "procs", "1.json"), JSON.stringify({ pid: 1, role: "engine", cmd: ["strata.exe", "--serve"] }));
  fs.writeFileSync(
    path.join(dataDir, "procs", "2.json"),
    JSON.stringify({ pid: 2, role: "server", cmd: ["python", "-m", "serve.server", "--config", instance, "--host", "127.0.0.1", "--port", String(enginePort)] })
  );
  resetStrataCache();
}

function fakeCtx(taskId: string, model = "") {
  const messages: string[] = [];
  const statuses: string[] = [];
  let terminal = "";
  const ctx: any = {
    taskId,
    runtimeKey: taskId,
    model,
    workspacePath: env.root,
    permissionMode: "full",
    budgetLimitCny: null,
    log: () => {},
    terminal: (text: string) => (terminal += text),
    agentMessage: (content: string) => messages.push(content),
    setStatus: (status: string) => statuses.push(status),
    setSessionKey: () => {},
    reportUsage: () => {},
  };
  return { ctx, messages, statuses, terminal: () => terminal };
}

const desktop = await startFake("desktop", DESKTOP_KEY);
const engine = await startFake("engine", ENGINE_KEY);
const savedConfig = { ...config.strata };
after(async () => {
  await desktop.close();
  await engine.close();
  db.close();
  env.cleanup();
});

test("reads Strata's own files: the model server and the desktop app's API key", () => {
  writeStrataFiles(engine.port);
  assert.deepEqual(readStrataFiles(), {
    servers: [{ baseUrl: engine.url, apiKey: ENGINE_KEY, model: MODEL, desktopDataDir: desktopData }],
    desktopKey: DESKTOP_KEY,
    desktopModel: "",
  });
});

test("prefers the desktop app's public address, even when a wrong key is filled in the config", async () => {
  try {
    process.env.STRATA_PORT = String(desktop.port);
    config.strata.apiKey = "sk-wrong-key";
    writeStrataFiles(engine.port);
    assert.deepEqual(await resolveStrata(), { baseUrl: desktop.url, apiKey: DESKTOP_KEY, model: MODEL, source: "desktop" });
    const adapter = new StrataAdapter();
    assert.deepEqual(await adapter.listModels(), [{ id: MODEL, label: `${MODEL}（已加载）` }]);
    assert.equal(adapter.isConfigured(), true);
    assert.equal(adapter.defaultModel(), MODEL);
    assert.match(adapter.configHint(), new RegExp(`已自动找到本机 Strata：${desktop.url}/v1`));
  } finally {
    Object.assign(config.strata, savedConfig);
  }
});

test("falls back to the internal model server when the desktop address is not there", async () => {
  process.env.STRATA_PORT = "9"; // 没人在听
  writeStrataFiles(engine.port);
  assert.deepEqual(await resolveStrata(), { baseUrl: engine.url, apiKey: ENGINE_KEY, model: MODEL, source: "local" });
});

test("chat shows reasoning in the terminal and only the answer in the reply; follow-ups keep history", async () => {
  process.env.STRATA_PORT = String(desktop.port);
  writeStrataFiles(engine.port);
  const adapter = new StrataAdapter();
  const run = fakeCtx("strata-chat");
  await adapter.run(run.ctx, { text: "你好", images: [] });
  assert.deepEqual(run.statuses, ["running", "review"]);
  assert.deepEqual(run.messages, ["你好！"]);
  assert.match(run.terminal(), /【思考】\n先想一想/);
  assert.match(run.terminal(), /【回答】\n你好！/);
  assert.equal(desktop.bodies.at(-1).model, MODEL, "没选模型时用 Strata 正在加载的模型");

  await adapter.continueTask(run.ctx, { text: "再说一次", images: [] });
  assert.deepEqual(desktop.bodies.at(-1).messages.map((message: any) => message.role), ["system", "user", "assistant", "user"]);

  // 任务中途换了工作区：下一轮给模型的说明里是新路径
  run.ctx.workspacePath = "D:/another-workspace";
  await adapter.continueTask(run.ctx, { text: "换了文件夹", images: [] });
  const system = desktop.bodies.at(-1).messages[0];
  assert.equal(system.role, "system");
  assert.match(system.content, /当前工作区：D:\/another-workspace/);
  assert.match(system.content, /读不到工作区里的文件/);
  assert.equal(desktop.bodies.at(-1).messages.filter((message: any) => message.role === "system").length, 1);
  assert.equal(await adapter.ask("hi"), "一次性回答");
});

test("a rejected key and a missing Strata give plain explanations", async () => {
  try {
    process.env.STRATA_PORT = String(desktop.port);
    writeStrataFiles(1, "sk-stale-key"); // 内部服务的端口不对，桌面版的 Key 也过期了
    const stale = await fetchStrataModels();
    assert.equal(stale.instance?.keyRejected, true);
    assert.match(stale.error ?? "", /API Key 不对/);
    assert.deepEqual(stale.models.map((model) => model.id), [MODEL], "读不到列表时至少给出正在加载的模型");

    config.strata.baseUrl = "http://127.0.0.1:9/v1";
    resetStrataCache();
    const run = fakeCtx("strata-down", MODEL);
    await new StrataAdapter().run(run.ctx, { text: "hi", images: [] });
    assert.deepEqual(run.statuses, ["running", "failed"]);
    assert.match(run.messages[0]!, /连不上 Strata（http:\/\/127\.0\.0\.1:9）/);
  } finally {
    Object.assign(config.strata, savedConfig);
  }
});
