import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// 任务页的 Git 操作：看状态、提交、推送、开 PR 的网页地址。
// 都在任务的文件夹里跑（工作区本身，或这个任务单独的分支目录）。只碰这个文件夹里的改动：
// 工作区是仓库里的一个子文件夹时，提交也只提交这个子文件夹里的。

export interface GitFileStatus {
  /** 相对仓库根目录、用 / 分隔。 */
  path: string;
  /** git status --porcelain 的两个字母（暂存区、工作区），比如 " M"、"??"、"A "。 */
  code: string;
}

export interface GitStatus {
  isRepo: boolean;
  /** 不是仓库时给个说明。 */
  reason?: string;
  root?: string;
  branch?: string | null;
  upstream?: string | null;
  ahead?: number;
  behind?: number;
  files?: GitFileStatus[];
  remoteUrl?: string | null;
  /** 能在网页上开 PR 时的地址（GitHub / GitLab / Gitee）。 */
  pullRequestUrl?: string | null;
  lastCommit?: { hash: string; subject: string } | null;
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;

export function runGit(cwd: string, args: string[], timeoutMs = DEFAULT_TIMEOUT_MS): Promise<GitResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn("git", args, {
      cwd,
      windowsHide: true,
      // 不让 git 在后台等键盘输入账号密码（会一直卡住）；Windows 上的 Git Credential Manager 弹窗照常能用。
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    });
    const finish = (result: GitResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: -1, stdout, stderr: `${stderr}\ngit ${args[0]} 超过 ${Math.round(timeoutMs / 1000)} 秒没有结束，已停止` });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
    child.on("error", (err) => finish({ code: -1, stdout, stderr: (err as NodeJS.ErrnoException).code === "ENOENT" ? "这台电脑上找不到 git，请先安装 Git" : err.message }));
    child.on("close", (code) => finish({ code: code ?? -1, stdout, stderr }));
  });
}

function gitError(action: string, result: GitResult): Error {
  const text = (result.stderr || result.stdout).trim();
  if (/Please tell me who you are|user\.email|user\.name/i.test(text)) {
    return new Error(`${action}失败：还没设置提交人。请在终端里运行：\ngit config --global user.name "你的名字"\ngit config --global user.email "你的邮箱"`);
  }
  if (/could not read Username|Authentication failed|Permission denied \(publickey\)|terminal prompts disabled|403/i.test(text)) {
    return new Error(`${action}失败：远程仓库要登录。请先在终端里推送一次（或用 GitHub Desktop / gh auth login 登录），之后这里就能推送了。\n\n${text.slice(0, 600)}`);
  }
  if (/rejected|non-fast-forward|fetch first/i.test(text)) {
    return new Error(`${action}失败：远程有你本地没有的新提交，需要先拉取合并（git pull）再推送。\n\n${text.slice(0, 600)}`);
  }
  return new Error(`${action}失败：${text.slice(0, 800) || `git 退出码 ${result.code}`}`);
}

/** 把 git 远程地址换成网页地址：git@github.com:a/b.git、https://github.com/a/b.git → https://github.com/a/b */
export function remoteWebUrl(remote: string): string | null {
  const value = remote.trim();
  if (!value) return null;
  let match = /^git@([^:]+):(.+?)(?:\.git)?\/?$/.exec(value);
  if (match) return `https://${match[1]}/${match[2]}`;
  match = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/.exec(value);
  if (match) return `https://${match[1]}/${match[2]}`;
  match = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(value);
  if (match) return `https://${match[1]}/${match[2]}`;
  return null;
}

/** 认识的托管网站给出「新建 PR」的网页地址；别的返回 null。 */
export function pullRequestWebUrl(remote: string, branch: string): string | null {
  const web = remoteWebUrl(remote);
  if (!web || !branch) return null;
  const host = new URL(web).hostname.toLowerCase();
  const encoded = encodeURIComponent(branch);
  if (host === "github.com" || host.endsWith(".github.com")) return `${web}/compare/${encoded}?expand=1`;
  if (host === "gitlab.com" || host.startsWith("gitlab.")) return `${web}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${encoded}`;
  if (host === "gitee.com") return `${web}/pulls/new?source=${encoded}`;
  return null;
}

/** 解析 git status --porcelain=v1 -z --branch 的输出。 */
export function parsePorcelain(output: string): { branch: string | null; upstream: string | null; ahead: number; behind: number; files: GitFileStatus[] } {
  const parts = output.split("\0");
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: GitFileStatus[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i]!;
    if (!entry) continue;
    if (entry.startsWith("## ")) {
      const head = entry.slice(3);
      const info = /\[(.+)\]$/.exec(head)?.[1] ?? "";
      ahead = Number(/ahead (\d+)/.exec(info)?.[1] ?? 0);
      behind = Number(/behind (\d+)/.exec(info)?.[1] ?? 0);
      const names = head.replace(/\s*\[.+\]$/, "");
      if (names.startsWith("No commits yet on ")) branch = names.slice("No commits yet on ".length);
      else if (names.startsWith("HEAD (no branch)")) branch = null;
      else {
        const [local, remote] = names.split("...");
        branch = local || null;
        upstream = remote || null;
      }
      continue;
    }
    const code = entry.slice(0, 2);
    files.push({ code, path: entry.slice(3) });
    // 改名 / 复制：后面跟着一段原来的路径，跳过
    if (code.includes("R") || code.includes("C")) i += 1;
  }
  return { branch, upstream, ahead, behind, files };
}

async function repoRoot(dir: string): Promise<string | null> {
  const result = await runGit(dir, ["rev-parse", "--show-toplevel"]);
  return result.code === 0 ? path.resolve(result.stdout.trim()) : null;
}

export async function getGitStatus(dir: string): Promise<GitStatus> {
  const root = await repoRoot(dir);
  if (!root) return { isRepo: false, reason: "这个文件夹还不是 Git 仓库" };
  const status = await runGit(dir, ["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all", "--", "."]);
  if (status.code !== 0) throw gitError("查看 Git 状态", status);
  const parsed = parsePorcelain(status.stdout);
  const remoteName = parsed.upstream?.split("/")[0] || "origin";
  const remote = await runGit(dir, ["remote", "get-url", remoteName]);
  const remoteUrl = remote.code === 0 ? remote.stdout.trim() : null;
  const last = await runGit(dir, ["log", "-1", "--format=%h%x00%s"]);
  const [hash, subject] = last.code === 0 ? last.stdout.trim().split("\0") : [];
  return {
    isRepo: true,
    root,
    branch: parsed.branch,
    upstream: parsed.upstream,
    ahead: parsed.ahead,
    behind: parsed.behind,
    files: parsed.files,
    remoteUrl,
    pullRequestUrl: remoteUrl && parsed.branch ? pullRequestWebUrl(remoteUrl, parsed.branch) : null,
    lastCommit: hash ? { hash, subject: subject ?? "" } : null,
  };
}

/** 提交这个文件夹里的全部改动（新文件、修改、删除）。没有改动时报错。 */
export async function commitAll(dir: string, message: string): Promise<{ hash: string; subject: string; fileCount: number }> {
  const text = message.trim();
  if (!text) throw new Error("提交说明不能为空");
  const before = await getGitStatus(dir);
  if (!before.isRepo) throw new Error(before.reason ?? "这个文件夹不是 Git 仓库");
  if (!before.files?.length) throw new Error("没有要提交的改动");
  const add = await runGit(dir, ["add", "-A", "--", "."]);
  if (add.code !== 0) throw gitError("暂存改动", add);
  const result = await commitWithMessage(dir, text);
  if (result.code !== 0) throw gitError("提交", result);
  const last = await runGit(dir, ["log", "-1", "--format=%h%x00%s"]);
  const [hash, subject] = last.stdout.trim().split("\0");
  return { hash: hash ?? "", subject: subject ?? text, fileCount: before.files.length };
}

function commitWithMessage(dir: string, message: string): Promise<GitResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    // 「-- .」：只提交这个文件夹里的，你在仓库别处暂存的东西不会被顺带提交。
    const child = spawn("git", ["commit", "-F", "-", "--", "."], { cwd: dir, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } });
    const timer = setTimeout(() => child.kill(), 60_000);
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    child.stdin.end(message, "utf8");
  });
}

/** 推送当前分支；还没有对应的远程分支时推到 origin 同名分支并关联上。 */
export async function pushCurrentBranch(dir: string): Promise<{ branch: string; upstream: string; output: string }> {
  const status = await getGitStatus(dir);
  if (!status.isRepo) throw new Error(status.reason ?? "这个文件夹不是 Git 仓库");
  if (!status.branch) throw new Error("现在不在任何分支上（detached HEAD），没法推送");
  if (!status.upstream && !status.remoteUrl) throw new Error("这个仓库还没有远程地址（origin），先在 GitHub 之类的网站建好仓库再 git remote add origin <地址>");
  const args = status.upstream ? ["push"] : ["push", "--set-upstream", "origin", status.branch];
  const result = await runGit(dir, args, 120_000);
  if (result.code !== 0) throw gitError("推送", result);
  return { branch: status.branch, upstream: status.upstream ?? `origin/${status.branch}`, output: (result.stderr || result.stdout).trim() };
}

// ---- 任务单独的分支目录（git worktree）----
// 建任务时勾选「单独分支目录」：从工作区仓库当前的提交拉一个新分支 xgent/<任务号>，
// 检出到 Xgent 数据目录下的 worktrees/<任务号>，Agent 在那里干活，不碰你正在用的文件夹。

function gitSync(cwd: string, args: string[], timeoutMs = 60_000): GitResult {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } });
  if (result.error) {
    const missing = (result.error as NodeJS.ErrnoException).code === "ENOENT";
    return { code: -1, stdout: "", stderr: missing ? "这台电脑上找不到 git，请先安装 Git" : result.error.message };
  }
  return { code: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export interface TaskWorktree {
  /** 检出的整个仓库所在的文件夹（删除时用）。 */
  root: string;
  /** Agent 干活的文件夹：工作区是仓库里的子文件夹时，对应到新目录里的同一个子文件夹。 */
  workDir: string;
  branch: string;
  /** 工作区文件夹当时所在的分支；不在任何分支上时为 null。 */
  base: string | null;
}

export function worktreeBranchName(taskId: string): string {
  return `xgent/task-${taskId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "new"}`;
}

export function createTaskWorktree(workspacePath: string, taskId: string, worktreesRoot: string): TaskWorktree {
  const top = gitSync(workspacePath, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) throw new Error("工作区文件夹不是 Git 仓库，用不了「单独分支目录」（可以先在文件夹里 git init 并提交一次）");
  const head = gitSync(workspacePath, ["rev-parse", "--verify", "-q", "HEAD"]);
  if (head.code !== 0) throw new Error("这个仓库还没有任何提交，先提交一次才能开单独分支目录");
  const repoRoot = fs.realpathSync.native(path.resolve(top.stdout.trim()));
  const sub = path.relative(repoRoot, fs.realpathSync.native(path.resolve(workspacePath)));
  const root = path.join(worktreesRoot, taskId);
  if (fs.existsSync(root)) throw new Error(`单独分支目录已经存在：${root}`);
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const branch = worktreeBranchName(taskId);
  const current = gitSync(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const base = current.code === 0 && current.stdout.trim() !== "HEAD" ? current.stdout.trim() : null;
  const add = gitSync(repoRoot, ["worktree", "add", "-b", branch, root, "HEAD"], 120_000);
  if (add.code !== 0) throw gitError("创建单独分支目录", add);
  return { root, workDir: sub && !sub.startsWith("..") ? path.join(root, sub) : root, branch, base };
}

/** 删掉单独分支目录（分支保留）。里面还有没提交的改动时 git 会拒绝，这时目录原样留着，返回 false。 */
export function removeTaskWorktree(root: string): { removed: boolean; reason?: string } {
  if (!fs.existsSync(root)) return { removed: true };
  // 要在主仓库里跑：Windows 上 git 自己站在要删的目录里时删不掉（Permission denied）
  const common = gitSync(root, ["rev-parse", "--git-common-dir"]);
  if (common.code !== 0) return { removed: false, reason: (common.stderr || common.stdout).trim().slice(0, 300) };
  const mainRepo = path.dirname(path.resolve(root, common.stdout.trim()));
  const result = gitSync(mainRepo, ["worktree", "remove", root]);
  if (result.code === 0) return { removed: true };
  return { removed: false, reason: (result.stderr || result.stdout).trim().slice(0, 300) };
}

export interface LeftoverWorktree {
  /** 目录名（就是当初的任务号）。 */
  name: string;
  path: string;
  branch: string | null;
  /** 没提交的文件数；读不出来时为 null。 */
  changedFiles: number | null;
  modifiedAt: string;
}

/**
 * 留下来的单独分支目录：删任务时里面还有没提交的改动，目录就留着了。
 * activeRoots 是还有任务在用的目录，不算留下的。
 */
export function listLeftoverWorktrees(worktreesRoot: string, activeRoots: Set<string>): LeftoverWorktree[] {
  if (!fs.existsSync(worktreesRoot)) return [];
  const active = new Set([...activeRoots].map((item) => path.resolve(item).toLowerCase()));
  const result: LeftoverWorktree[] = [];
  for (const entry of fs.readdirSync(worktreesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(worktreesRoot, entry.name);
    if (active.has(path.resolve(dir).toLowerCase())) continue;
    const branch = gitSync(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const status = gitSync(dir, ["status", "--porcelain"]);
    result.push({
      name: entry.name,
      path: dir,
      branch: branch.code === 0 ? branch.stdout.trim() : null,
      changedFiles: status.code === 0 ? status.stdout.split(/\r?\n/).filter(Boolean).length : null,
      modifiedAt: fs.statSync(dir).mtime.toISOString(),
    });
  }
  return result.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

/** 删掉一个留下的单独分支目录（连同里面没提交的改动），分支本身保留。只认 worktreesRoot 下面一层的目录。 */
export function deleteLeftoverWorktree(worktreesRoot: string, name: string): void {
  if (!name || name !== path.basename(name) || name === "." || name === "..") throw new Error("目录名不对");
  const dir = path.join(worktreesRoot, name);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error("这个目录已经不在了");
  const common = gitSync(dir, ["rev-parse", "--git-common-dir"]);
  if (common.code === 0) {
    const mainRepo = path.dirname(path.resolve(dir, common.stdout.trim()));
    const removed = gitSync(mainRepo, ["worktree", "remove", "--force", dir]);
    if (removed.code === 0 && !fs.existsSync(dir)) return;
    fs.rmSync(dir, { recursive: true, force: true });
    gitSync(mainRepo, ["worktree", "prune"]);
    return;
  }
  // 原来的仓库已经不在了：直接删目录
  fs.rmSync(dir, { recursive: true, force: true });
}

/** 任务分支上有几个提交还没合并到 base。读不出来返回 null。 */
export async function commitsAheadOf(dir: string, base: string): Promise<number | null> {
  const result = await runGit(dir, ["rev-list", "--count", `${base}..HEAD`]);
  return result.code === 0 ? Number(result.stdout.trim()) || 0 : null;
}

/**
 * 「合并到主分支」：在工作区文件夹（base 分支检出的地方）里把任务分支合并进来。
 * 要求那个文件夹现在就在 base 分支上、没有没提交的改动；有冲突就放弃这次合并（git merge --abort），列出冲突的文件。
 */
export async function mergeBranchInto(mainDir: string, branch: string, base: string): Promise<{ hash: string; fastForward: boolean }> {
  const current = await runGit(mainDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (current.code !== 0) throw gitError("读取工作区分支", current);
  if (current.stdout.trim() !== base) throw new Error(`工作区文件夹现在在「${current.stdout.trim()}」分支上，不是「${base}」，先切回 ${base} 再合并`);
  const dirty = await runGit(mainDir, ["status", "--porcelain", "--untracked-files=no"]);
  if (dirty.code !== 0) throw gitError("查看工作区改动", dirty);
  if (dirty.stdout.trim()) throw new Error("工作区文件夹里有没提交的改动，合并会把它们搅在一起。先提交或收起这些改动再合并");
  const before = (await runGit(mainDir, ["rev-parse", "HEAD"])).stdout.trim();
  const merge = await runGit(mainDir, ["merge", "--no-edit", branch], 120_000);
  if (merge.code !== 0) {
    const conflicts = (await runGit(mainDir, ["diff", "--name-only", "--diff-filter=U"])).stdout.split(/\r?\n/).filter(Boolean);
    await runGit(mainDir, ["merge", "--abort"]);
    if (conflicts.length) {
      throw new Error(`有冲突，没有合并（工作区已恢复原样）。冲突的文件：\n${conflicts.map((file) => `- ${file}`).join("\n")}\n\n可以让 Agent 在任务里先把 ${base} 合并进它的分支并解决冲突，再来合并。`);
    }
    throw gitError("合并", merge);
  }
  const after = (await runGit(mainDir, ["log", "-1", "--format=%h%x00%P"])).stdout.trim().split("\0");
  const parents = (after[1] ?? "").split(" ").filter(Boolean);
  // 快进合并时新的 HEAD 只有一个父提交，而且不是原来的 HEAD 合并出来的新提交
  return { hash: after[0] ?? "", fastForward: parents.length <= 1 && before !== "" };
}

/** 草拟一条提交说明：任务标题 + 改了哪些文件。不调用模型，不花 token。 */
export function draftCommitMessage(title: string, files: GitFileStatus[]): string {
  const head = title.replace(/\s+/g, " ").trim().slice(0, 72) || "更新";
  if (!files.length) return head;
  const label = (code: string) => (code === "??" || code.includes("A") ? "新增" : code.includes("D") ? "删除" : code.includes("R") ? "改名" : "修改");
  const lines = files.slice(0, 20).map((file) => `- ${label(file.code)} ${file.path}`);
  if (files.length > 20) lines.push(`- 另外 ${files.length - 20} 个文件`);
  return `${head}\n\n${lines.join("\n")}`;
}
