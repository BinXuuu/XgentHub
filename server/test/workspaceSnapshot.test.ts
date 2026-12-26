import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("workspace-snapshot");
// 跟真实布局一样：AgentHub 数据目录在工作区里面的 server/data 下。
const dataDirInWorkspace = path.join(env.root, "server", "data");
fs.mkdirSync(dataDirInWorkspace, { recursive: true });
process.env.DB_PATH = path.join(dataDirInWorkspace, "agenthub.sqlite");
const { db } = await import("../src/db/index.ts");
const snapshots = await import("../src/services/workspaceSnapshotService.ts");

after(() => {
  db.close();
  env.cleanup();
});

function write(root: string, file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content, "utf8");
}

function read(root: string, file: string): string | null {
  const full = path.join(root, file);
  return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
}

test("restoring a snapshot reverts modified, deleted and added files but leaves ignored dirs and .git alone", async () => {
  const ws = path.join(env.root, "ws");
  write(ws, "a.txt", "original a");
  write(ws, "sub/b.txt", "original b");
  write(ws, "node_modules/pkg/index.js", "dep v1");
  write(ws, ".git/HEAD", "ref: refs/heads/main\n");
  write(ws, ".gitignore", "secret.env\n");
  write(ws, "secret.env", "TOKEN=1");

  const before = await snapshots.createSnapshot({ workspaceId: "ws1", workspacePath: ws, taskId: "t1", messageId: "m1", kind: "before_run" });

  write(ws, "a.txt", "agent changed a");
  fs.rmSync(path.join(ws, "sub/b.txt"));
  write(ws, "c.txt", "agent added c");
  write(ws, "node_modules/pkg/index.js", "dep v2");
  write(ws, ".git/HEAD", "ref: refs/heads/other\n");
  write(ws, "secret.env", "TOKEN=2");

  const preview = await snapshots.previewRestore(before, ws);
  assert.deepEqual(preview, { restore: ["a.txt"], remove: ["c.txt"], recreate: ["sub/b.txt"] });

  const { safety } = await snapshots.restoreSnapshot(before, ws);
  assert.equal(read(ws, "a.txt"), "original a");
  assert.equal(read(ws, "sub/b.txt"), "original b");
  assert.equal(read(ws, "c.txt"), null);
  assert.equal(read(ws, "node_modules/pkg/index.js"), "dep v2");
  assert.equal(read(ws, ".git/HEAD"), "ref: refs/heads/other\n");
  assert.equal(read(ws, "secret.env"), "TOKEN=2");

  await snapshots.restoreSnapshot(safety, ws);
  assert.equal(read(ws, "a.txt"), "agent changed a");
  assert.equal(read(ws, "sub/b.txt"), null);
  assert.equal(read(ws, "c.txt"), "agent added c");

  assert.equal(snapshots.listTaskSnapshots("t1").filter((item) => item.kind === "before_restore").length, 2);
});

test("images that land in dist / build / out count as changes; bundles the project ignores, dependencies and older images do not", async () => {
  const ws = path.join(env.root, "ws-output");
  write(ws, "brand/dist/kept.png", "was here before");
  write(ws, "brand/dist/redo.png", "v1");
  write(ws, "drafts/moved.png", "finished later");
  write(ws, "site/.gitignore", "dist/\n");
  write(ws, "site/dist/hero.png", "old bundle");
  const before = await snapshots.createSnapshot({ workspaceId: "ws-output", workspacePath: ws, taskId: "t-output", messageId: "m1", kind: "before_run" });

  write(ws, "brand/dist/new.png", "drawn this round");
  write(ws, "brand/dist/redo.png", "v2");
  write(ws, "brand/dist/readme.txt", "not an image");
  // 复制来的只有创建时间是新的，挪过来的连创建时间都是旧的，都要认得出来
  fs.mkdirSync(path.join(ws, "brand/out"));
  fs.copyFileSync(path.join(ws, "brand/dist/kept.png"), path.join(ws, "brand/out/copied.PNG"));
  fs.renameSync(path.join(ws, "drafts/moved.png"), path.join(ws, "brand/dist/moved.png"));
  write(ws, "site/dist/hero-2.png", "new bundle");
  write(ws, "node_modules/pkg/dist/icon.png", "dependency");

  const changes = await snapshots.diffSinceSnapshot(before, ws);
  assert.deepEqual(changes.map((change) => [change.path, change.action]).sort(), [
    ["brand/dist/moved.png", "created"],
    ["brand/dist/new.png", "created"],
    ["brand/dist/redo.png", "modified"],
    ["brand/out/copied.PNG", "created"],
    ["drafts/moved.png", "deleted"],
  ]);
  // 撤回还是老规矩：不碰这几个文件夹
  assert.deepEqual(await snapshots.previewRestore(before, ws), { restore: [], remove: [], recreate: ["drafts/moved.png"] });
});

test("changes of a round that settles late are counted only up to where the next round began", async () => {
  const ws = path.join(env.root, "ws-until");
  write(ws, "notes.txt", "before");
  const snapshot = (messageId: string) => snapshots.createSnapshot({ workspaceId: "ws-until", workspacePath: ws, taskId: "t-until", messageId, kind: "before_run" });
  const first = await snapshot("m1");
  write(ws, "logo.svg", "round one");
  write(ws, "brand/dist/first.png", "round one");
  // 上一轮的 Agent 拖到这时才退出：它的比对排在下一轮的快照后面，轮到它时下一轮已经动手了
  const second = snapshot("m2");
  void second.then(() => {
    write(ws, "logo.svg", "round two");
    write(ws, "brand/dist/second.png", "round two");
  });
  const listed = (changes: { path: string; action: string }[]) => changes.map((change) => [change.path, change.action]).sort();
  const roundOne = await snapshots.diffSinceSnapshot(first, ws);
  assert.deepEqual(listed(roundOne), [["brand/dist/first.png", "created"], ["logo.svg", "created"]]);
  assert.match(roundOne.find((change) => change.path === "logo.svg")?.diff ?? "", /\+round one/);
  assert.deepEqual(listed(await snapshots.diffSinceSnapshot(await second, ws)), [["brand/dist/second.png", "created"], ["logo.svg", "modified"]]);
});

test("AgentHub's own data dir is never captured when it lives inside the workspace", async () => {
  const ws = env.root;
  write(ws, "project.txt", "v1");
  write(ws, "server/data/mcp-servers.json", "[\"keep me\"]");
  const snap = await snapshots.createSnapshot({ workspaceId: "ws-root", workspacePath: ws, taskId: "t2", kind: "before_run" });

  write(ws, "project.txt", "v2");
  write(ws, "server/data/mcp-servers.json", "[\"newer config\"]");
  const preview = await snapshots.previewRestore(snap, ws);
  const touched = [...preview.restore, ...preview.remove, ...preview.recreate];
  assert.ok(touched.includes("project.txt"));
  assert.ok(touched.every((file) => !file.startsWith("server/data/")), `data dir leaked into snapshot: ${touched.join(", ")}`);

  await snapshots.restoreSnapshot(snap, ws);
  assert.equal(read(ws, "project.txt"), "v1");
  assert.equal(read(ws, "server/data/mcp-servers.json"), "[\"newer config\"]");
  assert.ok(fs.existsSync(path.join(dataDirInWorkspace, "checkpoints", "ws-root.git", "HEAD")));
});

test("the data dir is still left out when the workspace is opened through a link", async () => {
  // 工作区路径经过快捷链接（或短文件名、macOS 的 /var → /private/var），和数据目录字面上对不上
  const via = path.join(path.dirname(env.root), `${path.basename(env.root)}-link`);
  try {
    fs.symlinkSync(env.root, via, "junction");
  } catch {
    return; // 这台机器建不了链接就跳过
  }
  try {
    write(via, "linked.txt", "v1");
    write(via, "server/data/tools.json", "[\"keep me\"]");
    const snap = await snapshots.createSnapshot({ workspaceId: "ws-link", workspacePath: via, taskId: "t-link", kind: "before_run" });
    write(via, "linked.txt", "v2");
    write(via, "server/data/tools.json", "[\"newer config\"]");
    const preview = await snapshots.previewRestore(snap, via);
    const touched = [...preview.restore, ...preview.remove, ...preview.recreate];
    assert.ok(touched.includes("linked.txt"));
    assert.ok(touched.every((file) => !file.startsWith("server/data/")), `data dir leaked into snapshot: ${touched.join(", ")}`);
    await snapshots.restoreSnapshot(snap, via);
    assert.equal(read(via, "server/data/tools.json"), "[\"newer config\"]");
  } finally {
    fs.rmSync(via, { recursive: true, force: true });
  }
});
