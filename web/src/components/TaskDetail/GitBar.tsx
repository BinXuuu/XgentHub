import { useCallback, useEffect, useState } from "react";
import { ExternalLink, GitBranch, GitCommitHorizontal, GitMerge, RefreshCw, Upload } from "lucide-react";
import { api } from "../../api/client";
import type { TaskGitStatus, TaskStatus } from "../../api/types";
import { confirmDialog, errorDialog } from "../../utils/dialog";

/**
 * 改动页上方的 Git 栏：当前分支、有几个文件没提交，
 * 「提交」（说明按任务标题和改动文件草拟好，可以改）、「推送」、「开 PR」（打开网站的新建 PR 页面）。
 * 只管这个任务的文件夹；Agent 在干活时不让提交和推送。
 */
export function GitBar({ taskId, status, refreshKey }: { taskId: string; status: TaskStatus; refreshKey: number }) {
  const [git, setGit] = useState<TaskGitStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<"commit" | "push" | "merge" | "load" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setBusy((current) => current ?? "load");
    try {
      setGit(await api.getTaskGit(taskId));
      setLoadError(null);
    } catch (err) {
      setLoadError((err as Error).message);
    } finally {
      setBusy((current) => (current === "load" ? null : current));
    }
  }, [taskId]);

  useEffect(() => {
    setComposing(false);
    setNotice(null);
    setGit(null);
  }, [taskId]);

  // 任务状态变了（这一轮做完）或改动列表变了：重新看一次
  useEffect(() => {
    void load();
  }, [load, status, refreshKey]);

  const agentBusy = status === "running" || status === "needs_approval";

  async function commit() {
    setBusy("commit");
    try {
      const result = await api.commitTaskGit(taskId, message);
      setGit({ ...result.status, draftMessage: "" });
      setComposing(false);
      setNotice(`已提交 ${result.hash}（${result.fileCount} 个文件）`);
    } catch (err) {
      void errorDialog(err, "没有提交成功");
    } finally {
      setBusy(null);
    }
  }

  async function push() {
    setBusy("push");
    try {
      const result = await api.pushTaskGit(taskId);
      setGit(result.status);
      setNotice(`已推送到 ${result.upstream}`);
    } catch (err) {
      void errorDialog(err, "没有推送成功");
    } finally {
      setBusy(null);
    }
  }

  async function mergeBack() {
    const info = git?.merge;
    if (!info) return;
    const ok = await confirmDialog(
      `会在你的工作区文件夹里把这个任务分支的 ${info.ahead ?? ""} 个提交合并进「${info.base}」，工作区里的文件会跟着变。有冲突的话不会合并，工作区保持原样。`,
      { title: `合并到 ${info.base}？`, confirmText: "合并" }
    );
    if (!ok) return;
    setBusy("merge");
    try {
      const result = await api.mergeTaskGit(taskId);
      setNotice(`已合并到 ${result.base}（${result.hash}${result.fastForward ? "，快进" : ""}）`);
      await load();
    } catch (err) {
      void errorDialog(err, "没有合并");
    } finally {
      setBusy(null);
    }
  }

  if (loadError) return <div className="git-bar git-bar-muted">Git 状态读不出来：{loadError}</div>;
  if (!git) return null;
  if (!git.isRepo) return <div className="git-bar git-bar-muted">{git.reason ?? "这个文件夹不是 Git 仓库"}，提交和推送用不了。</div>;

  const changed = git.files?.length ?? 0;
  const ahead = git.ahead ?? 0;
  const behind = git.behind ?? 0;
  const canPush = Boolean(git.branch) && (ahead > 0 || !git.upstream);
  // 在主分支上开 PR 没意义；推上去之后再给链接
  const showPullRequest = Boolean(git.pullRequestUrl && git.upstream && git.branch && !["main", "master"].includes(git.branch));

  return (
    <div className="git-bar">
      <div className="git-bar-row">
        <span className="git-branch" title={git.root}>
          <GitBranch size={14} aria-hidden="true" />
          {git.branch ?? "（不在分支上）"}
          {git.upstream && <span className="git-upstream">→ {git.upstream}</span>}
        </span>
        <span className="git-counts">
          {changed > 0 ? <strong>{changed} 个文件没提交</strong> : <span>没有没提交的改动</span>}
          {ahead > 0 && <span>· {ahead} 个提交还没推送</span>}
          {behind > 0 && <span>· 远程多 {behind} 个提交</span>}
        </span>
        <span className="git-actions">
          <button className="btn btn-ghost btn-sm" type="button" title="重新读取 Git 状态" aria-label="重新读取 Git 状态" disabled={busy !== null} onClick={() => void load()}>
            <RefreshCw size={13} aria-hidden="true" />
          </button>
          <button
            className="btn btn-sm"
            type="button"
            disabled={changed === 0 || agentBusy || busy !== null}
            title={agentBusy ? "Agent 还在干活，这一轮结束再提交" : undefined}
            onClick={() => {
              setMessage(git.draftMessage ?? "");
              setComposing(true);
              setNotice(null);
            }}
          >
            <GitCommitHorizontal size={14} aria-hidden="true" />
            提交
          </button>
          <button
            className="btn btn-sm"
            type="button"
            disabled={!canPush || agentBusy || busy !== null}
            title={agentBusy ? "Agent 还在干活，这一轮结束再推送" : !git.upstream ? `推到 origin/${git.branch ?? ""}` : undefined}
            onClick={() => void push()}
          >
            <Upload size={14} aria-hidden="true" />
            {busy === "push" ? "正在推送…" : "推送"}
          </button>
          {git.merge && (
            <button
              className="btn btn-sm"
              type="button"
              disabled={!git.merge.ahead || changed > 0 || agentBusy || busy !== null}
              title={
                agentBusy
                  ? "Agent 还在干活，这一轮结束再合并"
                  : changed > 0
                    ? "先提交，再合并"
                    : !git.merge.ahead
                      ? `没有要合并到 ${git.merge.base} 的提交`
                      : `把 ${git.merge.ahead} 个提交合并到 ${git.merge.base}`
              }
              onClick={() => void mergeBack()}
            >
              <GitMerge size={14} aria-hidden="true" />
              {busy === "merge" ? "正在合并…" : `合并到 ${git.merge.base}`}
              {Boolean(git.merge.ahead) && <span className="git-merge-count">{git.merge.ahead}</span>}
            </button>
          )}
          {showPullRequest && (
            <a className="btn btn-sm" href={git.pullRequestUrl!} target="_blank" rel="noreferrer">
              <ExternalLink size={14} aria-hidden="true" />
              开 PR
            </a>
          )}
        </span>
      </div>
      {git.branch?.startsWith("xgent/task-") && <div className="git-bar-note">这个任务在单独的分支目录里干活：{git.root}</div>}
      {agentBusy && changed > 0 && <div className="git-bar-note">Agent 还在干活，这一轮结束后可以提交。</div>}
      {notice && !composing && <div className="git-bar-note git-bar-ok">{notice}</div>}
      {composing && (
        <div className="git-commit-box">
          <textarea
            className="field"
            rows={Math.min(10, Math.max(3, message.split("\n").length + 1))}
            value={message}
            autoFocus
            placeholder="这次改了什么"
            onChange={(event) => setMessage(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setComposing(false);
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && message.trim()) void commit();
            }}
          />
          <div className="git-commit-actions">
            <span>会提交这个文件夹里的全部 {changed} 个改动（包括新文件和删除）。Ctrl+Enter 提交</span>
            <button className="btn btn-ghost btn-sm" type="button" disabled={busy === "commit"} onClick={() => setComposing(false)}>
              取消
            </button>
            <button className="btn btn-primary btn-sm" type="button" disabled={!message.trim() || busy === "commit"} onClick={() => void commit()}>
              {busy === "commit" ? "正在提交…" : "提交"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
