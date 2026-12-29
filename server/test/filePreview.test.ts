import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("file-preview");
const { db } = await import("../src/db/index.ts");
const { createPreviewLink, createPreviewLinks, PREVIEW_BATCH_LIMIT, resolvePreviewRequest, previewSecurityHeaders, resetPreviewGrantsForTest } = await import(
  "../src/services/filePreviewService.ts"
);
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { isImagePath } = await import("../../web/src/utils/imageWall.ts");
const Fastify = (await import("fastify")).default;
const cookie = (await import("@fastify/cookie")).default;
const { registerAuthRoutes } = await import("../src/routes/auth.ts");
const { registerTaskRoutes } = await import("../src/routes/tasks.ts");
const { taskManager } = await import("../src/services/taskManager.ts");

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

test("a batch of preview links checks every file on its own and reports the ones it cannot show", () => {
  resetPreviewGrantsForTest();
  const batch = createPreviewLinks(ws, ["site/img/logo.png", "gone.png", path.join(ws, "app.ts"), ".env", "../outside.txt", "site/img/logo.png"]);
  // 重复的只算一次；requested 是原来的写法，path 是认出来的相对路径
  assert.deepEqual(
    batch.links.map((link) => [link.requested, link.path, link.kind]),
    [
      ["site/img/logo.png", "site/img/logo.png", "image"],
      [path.join(ws, "app.ts"), "app.ts", "text"],
    ]
  );
  assert.deepEqual(batch.missing.map((item) => item.path), ["gone.png", ".env", "../outside.txt"]);
  assert.match(batch.missing[0]!.reason, /文件不存在/);
  assert.match(batch.missing[1]!.reason, /隐藏文件/);
  assert.match(batch.missing[2]!.reason, /只能预览工作区里的文件/);
  // 和单个预览给的是同一个地址
  assert.equal(batch.links[0]!.url, createPreviewLink(ws, "site/img/logo.png").url);
  assert.deepEqual(createPreviewLinks(ws, []), { links: [], missing: [] });
});

test("the image wall and the server agree on which files are images", () => {
  const dir = path.join(ws, "kinds");
  fs.mkdirSync(dir);
  for (const ext of ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif", "PNG", "txt", "html", "mp4", "psd"]) {
    fs.writeFileSync(path.join(dir, `logo.${ext}`), "x");
    assert.equal(isImagePath(`kinds/logo.${ext}`), createPreviewLink(ws, `kinds/logo.${ext}`).kind === "image", ext);
  }
});

test("a workspace folder that no longer exists is named in the error", () => {
  const moved = path.join(env.root, "moved-away");
  assert.throws(() => createPreviewLink(moved, "logo.png"), /工作区文件夹找不到了：.*moved-away/);
  assert.throws(() => createPreviewLinks(moved, ["logo.png"]), /工作区文件夹找不到了：.*moved-away/);
});

test("the batch endpoint needs a login, a task and a sensible list, and its links open", async () => {
  resetPreviewGrantsForTest();
  const workspace = createWorkspace({ name: "预览工作区", path: ws, allowedAgentKinds: [] });
  const stamp = new Date().toISOString();
  db.prepare(
    `INSERT INTO tasks (
      id, agent_id, agent_kind, workspace_id, title, prompt, status, session_key,
      model, permission_mode, sub_agent_id, budget_limit_cny, created_at, updated_at
    ) VALUES ('preview-task', 'mock', 'mock', ?, '画图标', 'prompt', 'review', NULL, NULL, 'supervised', NULL, NULL, ?, ?)`
  ).run(workspace.id, stamp, stamp);
  const url = "/api/tasks/preview-task/preview-links";

  assert.equal((await app.inject({ method: "POST", url, payload: { paths: ["app.ts"] } })).statusCode, 401);
  const login = await app.inject({ method: "POST", url: "/api/login", payload: { token: "test-token" } });
  const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };
  assert.equal((await app.inject({ method: "POST", url: "/api/tasks/nope/preview-links", payload: { paths: ["app.ts"] }, headers })).statusCode, 404);
  for (const paths of [undefined, "app.ts", [1], Array.from({ length: PREVIEW_BATCH_LIMIT + 1 }, (_, index) => `logo-${index}.png`)]) {
    const bad = await app.inject({ method: "POST", url, payload: { paths }, headers });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /文件路径的列表/);
  }

  const res = await app.inject({ method: "POST", url, payload: { paths: ["site/img/logo.png", "gone.png"] }, headers });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(body.missing.map((item: { path: string }) => item.path), ["gone.png"]);
  // 网页会在地址后面加 ?v=修改时间，照样打得开
  const image = await app.inject({ method: "GET", url: `${body.links[0].url}?v=${Date.parse(body.links[0].modifiedAt)}` });
  assert.equal(image.statusCode, 200);
  assert.equal(image.headers["content-type"], "image/png");
});

test("a task that moved to another workspace still shows the files it made before, each from the folder it was made in", async () => {
  resetPreviewGrantsForTest();
  const folder = (name: string, files: Record<string, string>) => {
    const dir = path.join(env.root, name);
    fs.mkdirSync(dir);
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
    return { dir, id: createWorkspace({ name, path: dir, allowedAgentKinds: [] }).id };
  };
  const before = folder("以前的", { "old.svg": "以前的", "same.svg": "以前的", "again.svg": "以前的", "talked.svg": "以前的" });
  const after = folder("现在的", { "same.svg": "别人的", "again.svg": "现在的", "carried.svg": "搬过来的" });
  const stamp = new Date(Date.now() - 60_000).toISOString();
  db.prepare(
    `INSERT INTO tasks (id, agent_id, agent_kind, workspace_id, title, prompt, status, permission_mode, created_at, updated_at)
     VALUES ('moved-task', 'mock', 'mock', ?, '画图标', 'prompt', 'review', 'full', ?, ?)`
  ).run(before.id, stamp, stamp);
  const changed = (file: string, at: string) =>
    db.prepare("INSERT INTO file_changes (id, task_id, path, action, created_at) VALUES (?, 'moved-task', ?, 'created', ?)").run(`${file}-${at}`, file, at);
  for (const file of ["old.svg", "same.svg", "again.svg", "carried.svg", "gone.svg"]) changed(file, stamp);
  taskManager.changeTaskWorkspace("moved-task", after.id, true, "test");
  changed("again.svg", new Date(Date.now() + 1000).toISOString());

  const login = await app.inject({ method: "POST", url: "/api/login", payload: { token: "test-token" } });
  const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };
  const ask = async () => {
    const res = await app.inject({ method: "POST", url: "/api/tasks/moved-task/preview-links", payload: { paths: ["old.svg", "same.svg", "again.svg", "carried.svg", "gone.svg"] }, headers });
    const seen: Record<string, unknown> = {};
    for (const link of res.json().links) seen[link.requested] = [(await app.inject({ method: "GET", url: link.url })).body, link.fullPath];
    return { seen, missing: res.json().missing };
  };
  const full = (file: string) => path.join(fs.realpathSync.native(before.dir), file);
  const first = await ask();
  assert.deepEqual(first.seen, {
    "old.svg": ["以前的", full("old.svg")],
    "same.svg": ["以前的", full("same.svg")], // 现在的工作区里有个同名的，但不是这个任务做的
    "again.svg": ["现在的", undefined], // 换过来以后又改过
    "carried.svg": ["搬过来的", undefined],
  });
  assert.deepEqual(first.missing, [{ path: "gone.svg", reason: "文件不存在，可能已经被删除或改名" }]);
  // 单个预览也一样；对话里提到、没有改动记录的也找得到
  for (const file of ["old.svg", "talked.svg"]) {
    const res = await app.inject({ method: "POST", url: "/api/tasks/moved-task/preview-link", payload: { path: file }, headers });
    assert.equal(res.json().fullPath, full(file));
  }

  // 以前的文件夹没了：现在工作区里的照样能看
  fs.renameSync(before.dir, `${before.dir}-挪走了`);
  const second = await ask();
  assert.deepEqual(Object.keys(second.seen), ["same.svg", "again.svg", "carried.svg"]);
  assert.match(second.missing[0].reason, /工作区文件夹找不到了：.*以前的/);
});
