import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("file-preview");
const { db } = await import("../src/db/index.ts");
const { createPreviewLink, resolvePreviewRequest, previewSecurityHeaders, resetPreviewGrantsForTest } = await import("../src/services/filePreviewService.ts");
const Fastify = (await import("fastify")).default;
const cookie = (await import("@fastify/cookie")).default;
const { registerAuthRoutes } = await import("../src/routes/auth.ts");
const { registerTaskRoutes } = await import("../src/routes/tasks.ts");

const app = Fastify();
await app.register(cookie);
registerAuthRoutes(app);
registerTaskRoutes(app);
await app.ready();

after(async () => {
  await app.close();
  db.close();
  env.cleanup();
});

// 工作区：一个小网站 + 文档 + 代码 + 隐藏文件；外面放一个不该被读到的文件。
const ws = path.join(env.root, "ws");
fs.mkdirSync(path.join(ws, "site", "img"), { recursive: true });
fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
fs.writeFileSync(path.join(ws, "site", "index.html"), '<link rel="stylesheet" href="style.css"><img src="img/logo.png">');
fs.writeFileSync(path.join(ws, "site", "style.css"), "body{color:red}");
fs.writeFileSync(path.join(ws, "site", "img", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
fs.writeFileSync(path.join(ws, "README.md"), "# 标题\n\n![logo](site/img/logo.png)");
fs.writeFileSync(path.join(ws, "app.ts"), "export const a = 1;\n");
fs.writeFileSync(path.join(ws, "data.bin"), Buffer.from([1, 2, 0, 3]));
fs.writeFileSync(path.join(ws, "100% 完成.txt"), "done");
fs.writeFileSync(path.join(ws, ".env"), "SECRET=1");
fs.writeFileSync(path.join(ws, ".git", "config"), "[core]");
const outside = path.join(env.root, "outside.txt");
fs.writeFileSync(outside, "secret");

test("preview links detect the file kind and only cover files inside the workspace", () => {
  resetPreviewGrantsForTest();
  assert.equal(createPreviewLink(ws, "site/index.html").kind, "html");
  assert.equal(createPreviewLink(ws, "site/img/logo.png").kind, "image");
  // 反斜杠只在 Windows 上是文件夹分隔符（Linux / macOS 上它是文件名里的普通字符）
  if (process.platform === "win32") assert.equal(createPreviewLink(ws, "site\\img\\logo.png").kind, "image");
  assert.equal(createPreviewLink(ws, "README.md").kind, "markdown");
  assert.equal(createPreviewLink(ws, "app.ts").kind, "text");
  assert.equal(createPreviewLink(ws, "data.bin").kind, "binary");
  // 绝对路径也行，只要在工作区里
  const absolute = createPreviewLink(ws, path.join(ws, "app.ts"));
  assert.equal(absolute.path, "app.ts");
  assert.match(absolute.url, /^\/api\/preview\/[A-Za-z0-9_-]+\/app\.ts$/);
  assert.equal(createPreviewLink(ws, "site/index.html").baseUrl, absolute.url.replace("app.ts", "site/"));

  assert.throws(() => createPreviewLink(ws, "../outside.txt"), /只能预览工作区里的文件/);
  assert.throws(() => createPreviewLink(ws, outside), /只能预览工作区里的文件/);
  assert.throws(() => createPreviewLink(ws, ".env"), /隐藏文件/);
  assert.throws(() => createPreviewLink(ws, ".git/config"), /隐藏文件/);
  assert.throws(() => createPreviewLink(ws, "missing.txt"), /文件不存在/);
  assert.throws(() => createPreviewLink(ws, "site"), /不是一个文件/);
});

test("a junction pointing outside the workspace cannot be used to escape it", () => {
  const link = path.join(ws, "escape");
  try {
    fs.symlinkSync(env.root, link, "junction");
  } catch {
    return; // 这台机器建不了链接就跳过
  }
  try {
    assert.throws(() => createPreviewLink(ws, "escape/outside.txt"), /只能预览工作区里的文件/);
  } finally {
    fs.rmSync(link, { recursive: true, force: true });
  }
});

test("a workspace opened through a link still previews absolute paths written through that link", () => {
  // 工作区路径经过链接、短文件名（C:\PROGRA~1）或 macOS 的 /var → /private/var 时，
  // Agent 回复里写的绝对路径和工作区的真实路径字面上对不上，也要认得出是工作区里的文件。
  const via = path.join(env.root, "ws-link");
  try {
    fs.symlinkSync(ws, via, "junction");
  } catch {
    return; // 这台机器建不了链接就跳过
  }
  try {
    resetPreviewGrantsForTest();
    assert.equal(createPreviewLink(via, path.join(via, "app.ts")).path, "app.ts");
    assert.equal(createPreviewLink(via, path.join(ws, "site", "index.html")).path, path.join("site", "index.html").replace(/\\/g, "/"));
    assert.throws(() => createPreviewLink(via, path.join(via, "..", "outside.txt")), /只能预览工作区里的文件/);
  } finally {
    fs.rmSync(via, { recursive: true, force: true });
  }
});

test("Xgent's own data folder is off limits even when the workspace contains it", () => {
  // env.root 就是这次测试的数据目录（数据库在里面）；把它整个当工作区
  assert.throws(() => createPreviewLink(env.root, "agenthub.sqlite"), /Xgent 自己的数据文件/);
});

test("the preview URL serves files without a login, keeps relative paths working and sandboxes HTML", async () => {
  resetPreviewGrantsForTest();
  const html = createPreviewLink(ws, "site/index.html");
  const page = await app.inject({ method: "GET", url: html.url });
  assert.equal(page.statusCode, 200);
  assert.match(String(page.headers["content-type"]), /text\/html/);
  assert.match(String(page.headers["content-security-policy"]), /^sandbox allow-scripts/);
  assert.doesNotMatch(String(page.headers["content-security-policy"]), /allow-same-origin/);
  assert.equal(page.headers["x-content-type-options"], "nosniff");

  // 网页里的相对路径按目录找
  const css = await app.inject({ method: "GET", url: html.baseUrl + "style.css" });
  assert.equal(css.statusCode, 200);
  assert.equal(css.body, "body{color:red}");
  assert.equal(css.headers["content-security-policy"], undefined);
  const img = await app.inject({ method: "GET", url: html.baseUrl + "img/logo.png" });
  assert.equal(img.headers["content-type"], "image/png");

  // 文件名里有 % 和空格、中文
  const odd = createPreviewLink(ws, "100% 完成.txt");
  const oddRes = await app.inject({ method: "GET", url: odd.url });
  assert.equal(oddRes.statusCode, 200);
  assert.equal(oddRes.body, "done");

  // 同一个 token 也跳不出工作区、读不到隐藏文件
  const token = html.url.split("/")[3];
  assert.equal((await app.inject({ method: "GET", url: `/api/preview/${token}/..%2Foutside.txt` })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: `/api/preview/${token}/../outside.txt` })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: `/api/preview/${token}/.env` })).statusCode, 404);

  // 错的 token
  assert.equal((await app.inject({ method: "GET", url: "/api/preview/not-a-token/app.ts" })).statusCode, 410);
  assert.equal(resolvePreviewRequest("nope", "app.ts"), null);
});

test("SVG gets the same sandbox; plain files do not", () => {
  assert.match(previewSecurityHeaders("image/svg+xml")["Content-Security-Policy"]!, /sandbox/);
  assert.equal(previewSecurityHeaders("image/png")["Content-Security-Policy"], undefined);
});

test("asking for a preview link needs a login and an existing task", async () => {
  const anonymous = await app.inject({ method: "POST", url: "/api/tasks/nope/preview-link", payload: { path: "app.ts" } });
  assert.equal(anonymous.statusCode, 401);
  const login = await app.inject({ method: "POST", url: "/api/login", payload: { token: "test-token" } });
  const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };
  const missing = await app.inject({ method: "POST", url: "/api/tasks/nope/preview-link", payload: { path: "app.ts" }, headers });
  assert.equal(missing.statusCode, 404);
});
