import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("git-service");
const { db } = await import("../src/db/index.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { waitForSnapshotsIdle, listTaskSnapshots } = await import("../src/services/workspaceSnapshotService.ts");
const git = await import("../src/services/gitService.ts");
const Fastify = (await import("fastify")).default;
const cookie = (await import("@fastify/cookie")).default;
const { registerAuthRoutes } = await import("../src/routes/auth.ts");
const { registerTaskRoutes } = await import("../src/routes/tasks.ts");

const app = Fastify();
await app.register(cookie);
registerAuthRoutes(app);
registerTaskRoutes(app);
await app.ready();
const login = await app.inject({ method: "POST", url: "/api/login", payload: { token: "test-token" } });
const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };

after(async () => {
  await app.close();
  await waitForSnapshotsIdle();
  db.close();
  env.cleanup();
});

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function write(root: string, file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content, "utf8");
}

// 一个「远程」裸仓库 + 一个本地仓库（已经有一次提交）。
function makeRepo(name: string): { repo: string; remote: string } {
  const remote = path.join(env.root, `${name}-remote.git`);
  const repo = path.join(env.root, name);
  fs.mkdirSync(repo, { recursive: true });
  sh(env.root, "init", "--bare", "--quiet", remote);
  sh(repo, "init", "--quiet", "-b", "main");
  sh(repo, "config", "user.name", "Test User");
  sh(repo, "config", "user.email", "test@example.com");
  sh(repo, "config", "core.autocrlf", "false");
  write(repo, "README.md", "hello\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "--quiet", "-m", "first");
  sh(repo, "remote", "add", "origin", remote);
  return { repo, remote };
}

function newTask(dir: string, title: string) {
  const workspace = createWorkspace({ name: title, path: dir, allowedAgentKinds: [] });
  // 不带需求：任务建好但不开跑（状态「已停止」），可以直接操作 Git
  return taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, title, prompt: "", actor: "test" });
}

test("remote and pull request web addresses for GitHub, GitLab and Gitee", () => {
  assert.equal(git.remoteWebUrl("git@github.com:acme/site.git"), "https://github.com/acme/site");
  assert.equal(git.remoteWebUrl("https://user@github.com/acme/site.git"), "https://github.com/acme/site");
  assert.equal(git.remoteWebUrl("ssh://git@gitlab.example.com:2222/team/app.git"), "https://gitlab.example.com/team/app");
  assert.equal(git.pullRequestWebUrl("git@github.com:acme/site.git", "feature/x"), "https://github.com/acme/site/compare/feature%2Fx?expand=1");
  assert.equal(git.pullRequestWebUrl("https://gitlab.com/team/app.git", "fix"), "https://gitlab.com/team/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=fix");
  assert.equal(git.pullRequestWebUrl("https://gitee.com/team/app.git", "fix"), "https://gitee.com/team/app/pulls/new?source=fix");
  assert.equal(git.pullRequestWebUrl("https://git.internal.example/team/app.git", "fix"), null);
  assert.equal(git.pullRequestWebUrl("/some/local/path.git", "fix"), null);
});

test("porcelain status: branch, upstream, ahead/behind, renames and untracked files", () => {
  const parsed = git.parsePorcelain("## main...origin/main [ahead 2, behind 1]\0 M a.txt\0R  new.txt\0old.txt\0?? 中文 文件.md\0");
  assert.equal(parsed.branch, "main");
  assert.equal(parsed.upstream, "origin/main");
  assert.deepEqual([parsed.ahead, parsed.behind], [2, 1]);
  assert.deepEqual(parsed.files, [
    { code: " M", path: "a.txt" },
    { code: "R ", path: "new.txt" },
    { code: "??", path: "中文 文件.md" },
  ]);
  assert.equal(git.parsePorcelain("## No commits yet on main\0").branch, "main");
});

test("the task page sees the status, commits everything in the folder and pushes a new branch", async () => {
  const { repo, remote } = makeRepo("site");
  const task = newTask(repo, "首页加上联系方式");
  write(repo, "index.html", "<p>联系我们</p>\n");
  write(repo, "README.md", "hello again\n");

  const status = await app.inject({ method: "GET", url: `/api/tasks/${task.id}/git`, headers });
  assert.equal(status.statusCode, 200);
  const body = status.json();
  assert.equal(body.isRepo, true);
  assert.equal(body.branch, "main");
  assert.deepEqual(body.files.map((f: { path: string }) => f.path).sort(), ["README.md", "index.html"]);
  assert.match(body.draftMessage, /^首页加上联系方式\n\n- 修改 README\.md\n- 新增 index\.html$/);

  const commit = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/git/commit`, headers, payload: { message: "首页加上联系方式\n\n顺便改了 README" } });
  assert.equal(commit.statusCode, 200, commit.body);
  assert.equal(commit.json().fileCount, 2);
  assert.equal(commit.json().status.files.length, 0);
  assert.equal(sh(repo, "log", "-1", "--format=%s%n%b").trim(), "首页加上联系方式\n顺便改了 README");
  assert.match(taskManager.listMessages(task.id).at(-1)!.content, /^已提交 [0-9a-f]+：首页加上联系方式（2 个文件）$/);

  const again = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/git/commit`, headers, payload: { message: "x" } });
  assert.equal(again.statusCode, 400);
  assert.match(again.json().error, /没有要提交的改动/);

  // 还没有远程分支：推到 origin 同名分支并关联
  const push = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/git/push`, headers });
  assert.equal(push.statusCode, 200, push.body);
  assert.equal(push.json().upstream, "origin/main");
  assert.equal(sh(remote, "log", "-1", "--format=%s", "main"), "首页加上联系方式");
  assert.equal(push.json().status.upstream, "origin/main");
  assert.equal(push.json().status.ahead, 0);
});

test("a workspace inside a bigger repo only commits its own folder", async () => {
  const { repo } = makeRepo("mono");
  const app1 = path.join(repo, "apps", "web");
  write(app1, "page.ts", "export {};\n");
  write(repo, "other/notes.txt", "staged elsewhere\n");
  sh(repo, "add", "other/notes.txt"); // 用户自己在仓库别处暂存了东西
  const task = newTask(app1, "web 页面");

  const status = (await app.inject({ method: "GET", url: `/api/tasks/${task.id}/git`, headers })).json();
  assert.deepEqual(status.files.map((f: { path: string }) => f.path), ["apps/web/page.ts"]);

  const commit = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/git/commit`, headers, payload: { message: "web 页面" } });
  assert.equal(commit.statusCode, 200, commit.body);
  assert.deepEqual(sh(repo, "show", "--name-only", "--format=", "HEAD").split(/\r?\n/), ["apps/web/page.ts"]);
  assert.equal(sh(repo, "diff", "--cached", "--name-only"), "other/notes.txt", "the user's own staged file stays staged");
});

test("not a repo, no remote, and an agent that is still working are all explained", async () => {
  const plain = path.join(env.root, "plain");
  fs.mkdirSync(plain, { recursive: true });
  const task = newTask(plain, "普通文件夹");
  const status = (await app.inject({ method: "GET", url: `/api/tasks/${task.id}/git`, headers })).json();
  assert.equal(status.isRepo, false);
  assert.match(status.reason, /还不是 Git 仓库/);

  const local = path.join(env.root, "local-only");
  fs.mkdirSync(local, { recursive: true });
  sh(local, "init", "--quiet", "-b", "main");
  const localTask = newTask(local, "本地仓库");
  const push = await app.inject({ method: "POST", url: `/api/tasks/${localTask.id}/git/push`, headers });
  assert.equal(push.statusCode, 400);
  assert.match(push.json().error, /还没有远程地址/);

  db.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(localTask.id);
  const busy = await app.inject({ method: "POST", url: `/api/tasks/${localTask.id}/git/commit`, headers, payload: { message: "x" } });
  assert.equal(busy.statusCode, 409);
  assert.match(busy.json().error, /Agent 还在干活/);

  const anonymous = await app.inject({ method: "GET", url: `/api/tasks/${task.id}/git` });
  assert.equal(anonymous.statusCode, 401);
});

test("draft commit messages list at most 20 files", () => {
  const files = Array.from({ length: 23 }, (_, i) => ({ code: " M", path: `f${i}.ts` }));
  const draft = git.draftCommitMessage("  修  bug  ", files);
  assert.match(draft, /^修 bug\n\n- 修改 f0\.ts/);
  assert.match(draft, /- 另外 3 个文件$/);
  assert.equal(git.draftCommitMessage("", []), "更新");
});

// ---- 单独分支目录（git worktree）----
const waitIdle = (taskId: string) =>
  waitFor(() => (["review", "done", "stopped", "failed"].includes(taskManager.getTask(taskId)?.status ?? "") ? true : null), { timeoutMs: 15_000, description: "task to finish its turn" });

test("a task in its own branch folder works there, commits on its own branch and leaves the workspace alone", async () => {
  const { repo } = makeRepo("wt");
  const workspace = createWorkspace({ name: "wt", path: repo, allowedAgentKinds: [] });
  const task = taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, title: "改首页", prompt: "finish without approval gates", permissionMode: "full", useWorktree: true, actor: "test" });
  assert.ok(task.worktreePath && fs.existsSync(task.worktreePath));
  assert.match(task.worktreeBranch!, /^xgent\/task-/);
  assert.equal(taskManager.getTaskWorkDir(task.id), task.worktreePath);
  assert.equal(sh(task.worktreePath!, "rev-parse", "--abbrev-ref", "HEAD"), task.worktreeBranch);
  await waitIdle(task.id);

  // Agent 拿到的工作目录是单独分支目录（假 Agent 会把目录打印到终端输出里）
  const terminal = taskManager.listEvents(task.id).filter((e) => e.type === "terminal").map((e) => JSON.stringify(e.payload)).join("\n");
  assert.ok(terminal.includes(JSON.stringify(task.worktreePath).slice(1, -1)), terminal);
  // 这一轮前的快照拍的是单独分支目录
  assert.ok(listTaskSnapshots(task.id).length >= 1);

  write(task.worktreePath!, "index.html", "<h1>new</h1>\n");
  assert.equal(fs.existsSync(path.join(repo, "index.html")), false, "the workspace folder itself is untouched");
  const status = (await app.inject({ method: "GET", url: `/api/tasks/${task.id}/git`, headers })).json();
  assert.equal(status.branch, task.worktreeBranch);
  assert.deepEqual(status.files.map((f: { path: string }) => f.path), ["index.html"]);
  const commit = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/git/commit`, headers, payload: { message: "新首页" } });
  assert.equal(commit.statusCode, 200, commit.body);
  assert.equal(sh(repo, "log", "-1", "--format=%s", task.worktreeBranch!), "新首页");
  assert.equal(sh(repo, "log", "-1", "--format=%s", "main"), "first", "main is unchanged");

  // 撤回回到这一轮之前：单独分支目录里新加的文件没了，工作区本身不受影响
  write(task.worktreePath!, "scratch.txt", "x\n");
  const snapshot = listTaskSnapshots(task.id)[0]!;
  const preview = await taskManager.previewSnapshotRestore(task.id, snapshot.id);
  assert.ok(preview.remove.includes("scratch.txt"), JSON.stringify(preview));
  await taskManager.restoreSnapshot(task.id, snapshot.id, "test");
  assert.equal(fs.existsSync(path.join(task.worktreePath!, "scratch.txt")), false);
  assert.equal(fs.existsSync(path.join(repo, "README.md")), true);

  // 不能换工作区
  const other = createWorkspace({ name: "other", path: path.join(env.root, "plain"), allowedAgentKinds: [] });
  assert.throws(() => taskManager.changeTaskWorkspace(task.id, other.id, true, "test"), /单独的分支目录/);

  // 删除任务：目录删掉（里面没有没提交的改动），分支保留。撤回把已提交的 index.html 也退掉了，先还原成提交的样子
  await waitForSnapshotsIdle();
  sh(task.worktreePath!, "checkout", "--", ".");
  const root = task.worktreePath!;
  taskManager.deleteTask(task.id, "test");
  assert.equal(fs.existsSync(root), false);
  assert.equal(sh(repo, "branch", "--list", task.worktreeBranch!).replace("*", "").trim(), task.worktreeBranch);
});

test("deleting a task keeps its branch folder when it still has uncommitted changes", async () => {
  const { repo } = makeRepo("wt-dirty");
  const workspace = createWorkspace({ name: "wt-dirty", path: repo, allowedAgentKinds: [] });
  const task = taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, title: "没提交", prompt: "", useWorktree: true, actor: "test" });
  write(task.worktreePath!, "draft.txt", "not committed\n");
  taskManager.deleteTask(task.id, "test");
  assert.equal(fs.readFileSync(path.join(task.worktreePath!, "draft.txt"), "utf8"), "not committed\n");

  // 设置页里能看到这个留下的目录，确认后可以删掉（分支保留）
  const listed = (await app.inject({ method: "GET", url: "/api/worktrees/leftover", headers })).json();
  const leftover = listed.find((item: { name: string }) => item.name === task.id);
  assert.ok(leftover, JSON.stringify(listed));
  assert.equal(leftover.branch, task.worktreeBranch);
  assert.equal(leftover.changedFiles, 1);
  assert.ok([400, 404].includes((await app.inject({ method: "DELETE", url: "/api/worktrees/leftover/..", headers })).statusCode), "dot-dot is refused");
  assert.throws(() => taskManager.deleteLeftoverWorktree("..", "test"), /找不到这个留下的目录/);
  assert.equal((await app.inject({ method: "DELETE", url: "/api/worktrees/leftover/nope", headers })).statusCode, 400);
  const removed = await app.inject({ method: "DELETE", url: `/api/worktrees/leftover/${task.id}`, headers });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.equal(fs.existsSync(task.worktreePath!), false);
  assert.equal(sh(repo, "branch", "--list", task.worktreeBranch!).trim(), task.worktreeBranch);
  assert.equal(sh(repo, "worktree", "list").split(/\r?\n/).length, 1, "git no longer lists the folder");
  const after = (await app.inject({ method: "GET", url: "/api/worktrees/leftover", headers })).json();
  assert.equal(after.some((item: { name: string }) => item.name === task.id), false);
});

test("folders of tasks that still exist are not listed as leftovers", () => {
  const { repo } = makeRepo("wt-live");
  const workspace = createWorkspace({ name: "wt-live", path: repo, allowedAgentKinds: [] });
  const task = taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, title: "还在用", prompt: "", useWorktree: true, actor: "test" });
  assert.equal(taskManager.listLeftoverWorktrees().some((item) => item.name === task.id), false);
  assert.throws(() => taskManager.deleteLeftoverWorktree(task.id, "test"), /找不到这个留下的目录/);
  assert.ok(fs.existsSync(task.worktreePath!));
});

test("a workspace that is a sub folder of the repo maps to the same sub folder in the branch folder", () => {
  const { repo } = makeRepo("wt-mono");
  const sub = path.join(repo, "apps", "web");
  write(sub, "page.ts", "export {};\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "--quiet", "-m", "web");
  const workspace = createWorkspace({ name: "wt-mono", path: sub, allowedAgentKinds: [] });
  const task = taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, title: "子目录", prompt: "", useWorktree: true, actor: "test" });
  assert.equal(path.basename(task.worktreePath!), "web");
  assert.ok(fs.existsSync(path.join(task.worktreePath!, "page.ts")));
});

test("a branch folder needs a git repo with at least one commit", () => {
  const plainWs = createWorkspace({ name: "plain2", path: path.join(env.root, "plain"), allowedAgentKinds: [] });
  assert.throws(() => taskManager.createTask({ agentId: "mock", workspaceId: plainWs.id, title: "x", prompt: "", useWorktree: true, actor: "test" }), /不是 Git 仓库/);
  const empty = path.join(env.root, "empty-repo");
  fs.mkdirSync(empty, { recursive: true });
  sh(empty, "init", "--quiet", "-b", "main");
  const emptyWs = createWorkspace({ name: "empty", path: empty, allowedAgentKinds: [] });
  assert.throws(() => taskManager.createTask({ agentId: "mock", workspaceId: emptyWs.id, title: "x", prompt: "", useWorktree: true, actor: "test" }), /还没有任何提交/);
});

// ---- 合并到主分支 ----
function worktreeTask(name: string) {
  const { repo } = makeRepo(name);
  const workspace = createWorkspace({ name, path: repo, allowedAgentKinds: [] });
  const task = taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, title: `合并 ${name}`, prompt: "", useWorktree: true, actor: "test" });
  return { repo, task, wt: task.worktreePath! };
}
const merge = (taskId: string) => app.inject({ method: "POST", url: `/api/tasks/${taskId}/git/merge`, headers });
const gitInfo = async (taskId: string) => (await app.inject({ method: "GET", url: `/api/tasks/${taskId}/git`, headers })).json();

test("merging a task branch back: fast-forward, then a real merge after main moved on", async () => {
  const { repo, task, wt } = worktreeTask("merge-ok");
  assert.equal(task.worktreeBase, "main");
  assert.deepEqual((await gitInfo(task.id)).merge, { base: "main", ahead: 0 });

  write(wt, "about.html", "<p>about</p>\n");
  sh(wt, "add", "-A");
  sh(wt, "commit", "--quiet", "-m", "关于页");
  assert.deepEqual((await gitInfo(task.id)).merge, { base: "main", ahead: 1 });
  const first = await merge(task.id);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().fastForward, true);
  assert.equal(sh(repo, "log", "-1", "--format=%s", "main"), "关于页");
  assert.ok(fs.existsSync(path.join(repo, "about.html")), "the workspace folder now has the merged file");
  assert.equal((await gitInfo(task.id)).merge.ahead, 0);
  assert.match(taskManager.listMessages(task.id).at(-1)!.content, /^已把分支 xgent\/task-.+ 合并到 main（[0-9a-f]+，快进）$/);

  // main 上又有了别的提交：合并会生成一个合并提交
  write(repo, "README.md", "hello from main\n");
  sh(repo, "commit", "--quiet", "-am", "main 改了 README");
  write(wt, "contact.html", "<p>contact</p>\n");
  sh(wt, "add", "-A");
  sh(wt, "commit", "--quiet", "-m", "联系页");
  const second = await merge(task.id);
  assert.equal(second.statusCode, 200, second.body);
  assert.equal(second.json().fastForward, false);
  assert.equal(sh(repo, "log", "-1", "--format=%P", "main").split(" ").length, 2, "a merge commit has two parents");
  assert.ok(fs.existsSync(path.join(repo, "contact.html")));
  assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "hello from main\n");
});

test("a conflicting merge is called off and leaves the workspace exactly as it was", async () => {
  const { repo, task, wt } = worktreeTask("merge-conflict");
  write(wt, "README.md", "from the task\n");
  sh(wt, "commit", "--quiet", "-am", "任务改 README");
  write(repo, "README.md", "from main\n");
  sh(repo, "commit", "--quiet", "-am", "main 改 README");
  const head = sh(repo, "rev-parse", "HEAD");

  const result = await merge(task.id);
  assert.equal(result.statusCode, 400);
  assert.match(result.json().error, /有冲突，没有合并/);
  assert.match(result.json().error, /- README\.md/);
  assert.equal(sh(repo, "rev-parse", "HEAD"), head);
  assert.equal(sh(repo, "status", "--porcelain"), "", "no half-merged files left behind");
  assert.equal(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")), false);
  assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "from main\n");
});

test("merging is refused when either folder has uncommitted changes or the workspace switched branch", async () => {
  const { repo, task, wt } = worktreeTask("merge-refuse");
  write(wt, "new.txt", "x\n");
  sh(wt, "add", "-A");
  sh(wt, "commit", "--quiet", "-m", "x");

  write(wt, "draft.txt", "not committed\n");
  assert.match((await merge(task.id)).json().error, /任务分支里还有 1 个没提交的改动/);
  fs.rmSync(path.join(wt, "draft.txt"));

  write(repo, "README.md", "editing on main\n");
  assert.match((await merge(task.id)).json().error, /工作区文件夹里有没提交的改动/);
  sh(repo, "checkout", "--", "README.md");

  sh(repo, "checkout", "--quiet", "-b", "other");
  assert.match((await merge(task.id)).json().error, /现在在「other」分支上，不是「main」/);
  sh(repo, "checkout", "--quiet", "main");
  assert.equal((await merge(task.id)).statusCode, 200);

  // 普通任务（不在单独分支目录里）不能合并
  const plainRepo = makeRepo("merge-plain").repo;
  const plain = newTask(plainRepo, "普通任务");
  assert.match((await merge(plain.id)).json().error, /只有在单独分支目录里干活的任务才能合并/);
});

test("Diff 页：没提交的改动（含新文件、中文文件名）；跟主分支比包括已提交和没提交的", async () => {
  const { repo } = makeRepo("diff-views");
  write(repo, "src/a.txt", "one\ntwo\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "--quiet", "-m", "base");
  sh(repo, "checkout", "--quiet", "-b", "feature");
  write(repo, "src/a.txt", "one\nTWO\n");
  sh(repo, "commit", "--quiet", "-am", "change a");
  write(repo, "README.md", "hello\nmore\n"); // 没提交的修改
  write(repo, "说明.md", "中文内容\n第二行\n"); // 没 add 的新文件
  fs.rmSync(path.join(repo, "src", "a.txt"));
  write(repo, "src/a.txt", "one\nTWO\nthree\n");
  const task = newTask(repo, "diff-views");

  const uncommitted = (await app.inject({ method: "GET", url: `/api/tasks/${task.id}/git/diff?mode=uncommitted`, headers })).json();
  assert.equal(uncommitted.against, "HEAD");
  assert.deepEqual(uncommitted.files.map((f: any) => [f.path, f.action]), [["README.md", "modified"], ["src/a.txt", "modified"], ["说明.md", "created"]]);
  const readme = uncommitted.files.find((f: any) => f.path === "README.md");
  assert.match(readme.diff, /^\+more$/m);
  const newFile = uncommitted.files.find((f: any) => f.path === "说明.md");
  assert.match(newFile.diff, /^\+中文内容$/m);
  assert.match(newFile.diff, /^@@ -0,0 \+1,2 @@$/m);
  const a = uncommitted.files.find((f: any) => f.path === "src/a.txt");
  assert.doesNotMatch(a.diff, /^-two$/m, "the committed change is not in uncommitted");

  const base = (await app.inject({ method: "GET", url: `/api/tasks/${task.id}/git/diff?mode=base`, headers })).json();
  assert.equal(base.against, "main");
  const aBase = base.files.find((f: any) => f.path === "src/a.txt");
  assert.match(aBase.diff, /^-two$/m, "committed change on the branch shows up");
  assert.match(aBase.diff, /^\+three$/m, "uncommitted change too");
  assert.ok(base.files.some((f: any) => f.path === "说明.md"));

  // 在主分支上、没有远程：没有可以比的
  sh(repo, "stash", "--include-untracked", "--quiet");
  sh(repo, "checkout", "--quiet", "main");
  const none = await app.inject({ method: "GET", url: `/api/tasks/${task.id}/git/diff?mode=base`, headers });
  assert.equal(none.statusCode, 400);
  assert.match(none.json().error, /找不到主分支/);
});

test("Diff 页：工作区是仓库的子文件夹时只看这个子文件夹，路径相对它；不是仓库说清楚", async () => {
  const { repo } = makeRepo("diff-sub");
  write(repo, "pkg/x.txt", "x\n");
  write(repo, "other/y.txt", "y\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "--quiet", "-m", "two folders");
  write(repo, "pkg/x.txt", "x2\n");
  write(repo, "other/y.txt", "y2\n");
  write(repo, "pkg/new.txt", "n\n");
  const task = newTask(path.join(repo, "pkg"), "diff-sub");
  const res = (await app.inject({ method: "GET", url: `/api/tasks/${task.id}/git/diff?mode=uncommitted`, headers })).json();
  assert.deepEqual(res.files.map((f: any) => f.path), ["new.txt", "x.txt"]);

  const plain = path.join(env.root, "diff-plain");
  fs.mkdirSync(plain, { recursive: true });
  const plainTask = newTask(plain, "diff-plain");
  const notRepo = await app.inject({ method: "GET", url: `/api/tasks/${plainTask.id}/git/diff`, headers });
  assert.equal(notRepo.statusCode, 400);
  assert.match(notRepo.json().error, /不是 Git 仓库/);
});

test("按文件拆 diff：二进制文件、删除的文件", () => {
  const files = git.splitUnifiedDiff(
    ["diff --git a/img.png b/img.png", "index 1..2 100644", "Binary files a/img.png and b/img.png differ", "diff --git a/gone.txt b/gone.txt", "deleted file mode 100644", "--- a/gone.txt", "+++ /dev/null", "@@ -1 +0,0 @@", "-bye", ""].join("\n")
  );
  assert.deepEqual(files.map((f) => [f.path, f.action]), [["img.png", "modified"], ["gone.txt", "deleted"]]);
});
