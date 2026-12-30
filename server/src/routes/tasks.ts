import { replyDrafts } from "../services/replyDrafts.ts";
import { textField } from "./validation.ts";
import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { requireAuth } from "../auth.ts";
import { taskManager } from "../services/taskManager.ts";
import { getMentionedImage } from "../services/attachmentService.ts";
import { planSubtasks } from "../services/subtaskPlannerService.ts";
import { planMultiAgentTask } from "../services/multiAgentPlannerService.ts";
import { bus } from "../eventBus.ts";
import { startSSE } from "./sseHelper.ts";
import { searchMessages } from "../services/messageSearchService.ts";
import { createPreviewLink, createPreviewLinks, PREVIEW_BATCH_LIMIT, previewSecurityHeaders, resolvePreviewRequest } from "../services/filePreviewService.ts";
import { getWorkspace } from "../services/workspaceService.ts";
import { commitAll, commitsAheadOf, draftCommitMessage, getGitStatus, getWorkingDiff, mergeBranchInto, pushCurrentBranch } from "../services/gitService.ts";
import { recordAudit } from "../services/auditService.ts";
import type { ApprovalDecision, MultiAgentPlan, PermissionMode, TaskFailoverPolicy } from "../types.ts";

interface CreateTaskBody {
  agentId: string;
  workspaceId: string;
  title?: string;
  prompt?: string;
  images?: string[];
  model?: string;
  permissionMode?: PermissionMode;
  subAgentId?: string;
  budgetLimitCny?: number | null;
  autoPlanSubtasks?: boolean;
  multiAgentPlan?: MultiAgentPlan;
  autoAdvancePlan?: boolean;
  splitAgentPool?: string[];
  failoverPolicy?: TaskFailoverPolicy;
  planMode?: boolean;
  useWorktree?: boolean;
  /** 接上一个旧对话（GET /api/agents/:id/conversations 里的 id）。 */
  importConversationId?: string;
}

interface PlanSubtasksBody {
  prompt: string;
}

interface PlanMultiAgentBody {
  prompt: string;
  workspaceId?: string | null;
  plannerAgentId: string;
}

interface SendMessageBody {
  message: string;
  images?: string[];
}

interface ChangeWorkspaceBody {
  workspaceId: string;
  confirmed?: boolean;
}

interface RenameTaskBody {
  title?: string;
}

interface AutoAdvancePlanBody {
  enabled: boolean;
}

interface TaskModelBody {
  model?: string | null;
}

interface DecideApprovalBody {
  decision: ApprovalDecision;
  note?: string;
  /** 回答 Agent 的提问时：问题 id → 答案列表。 */
  answers?: Record<string, string[]>;
}

interface EnqueueBody {
  content: string;
  images?: string[];
}

interface RecoveryBody {
  note?: string;
}

interface AgentHandoffBody {
  agentId: string;
  prompt: string;
  subtaskId?: string | null;
  model?: string | null;
  images?: string[];
}

interface DispatchNextSubtaskBody {
  agentId?: string | null;
  prompt?: string | null;
  model?: string | null;
  images?: string[];
}

interface ReviewBody {
  note?: string;
}

interface ReorderQueueBody {
  orderedIds: string[];
}

export function registerTaskRoutes(app: FastifyInstance) {
  app.get("/api/tasks", { preHandler: requireAuth }, async () => taskManager.listTasks());

  // 在所有任务的消息正文里查关键词，返回命中的任务和命中的那一小段话。
  app.get<{ Querystring: { q?: string } }>("/api/tasks/search", { preHandler: requireAuth }, async (req) =>
    searchMessages("tasks", typeof req.query.q === "string" ? req.query.q : ""),
  );

  app.post<{ Body: PlanSubtasksBody }>("/api/tasks/plan-subtasks", { preHandler: requireAuth }, async (req, reply) => {
    const prompt = textField(req.body?.prompt, "prompt");
    if (!prompt) {
      reply.code(400);
      return { error: "prompt 为必填项" };
    }
    try {
      return planSubtasks(prompt);
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.post<{ Body: PlanMultiAgentBody }>("/api/tasks/plan-multi-agent", { preHandler: requireAuth }, async (req, reply) => {
    const prompt = textField(req.body?.prompt, "prompt");
    const plannerAgentId = textField(req.body?.plannerAgentId, "plannerAgentId");
    if (!prompt || !plannerAgentId) {
      reply.code(400);
      return { error: "prompt / plannerAgentId 均为必填项" };
    }
    try {
      return await planMultiAgentTask({ prompt, workspaceId: req.body?.workspaceId ?? null, plannerAgentId });
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.post<{ Body: CreateTaskBody }>("/api/tasks", { preHandler: requireAuth }, async (req, reply) => {
    const {
      agentId,
      workspaceId,
      title,
      prompt,
      images,
      model,
      permissionMode,
      subAgentId,
      budgetLimitCny,
      autoPlanSubtasks,
      multiAgentPlan,
      autoAdvancePlan,
      splitAgentPool,
      failoverPolicy,
      planMode,
      useWorktree,
      importConversationId,
    } = req.body ?? ({} as CreateTaskBody);
    // 名称可以不填：taskManager.createTask 会用需求开头或工作区名字
    if (!agentId || !workspaceId) {
      reply.code(400);
      return { error: "agentId / workspaceId 均为必填项" };
    }
    try {
      const imported = importConversationId ? await taskManager.readPastConversation(agentId, workspaceId, String(importConversationId)) : null;
      const task = taskManager.createTask({
        imported,
        agentId,
        workspaceId,
        title: title?.trim() ?? "",
        prompt: prompt?.trim() ?? "",
        images,
        model,
        permissionMode,
        subAgentId,
        budgetLimitCny,
        autoPlanSubtasks,
        multiAgentPlan,
        autoAdvancePlan,
        failoverPolicy,
        splitAgentPool: Array.isArray(splitAgentPool) ? splitAgentPool.filter((item) => typeof item === "string") : undefined,
        planMode: Boolean(planMode),
        useWorktree: useWorktree === true,
        actor: "admin",
      });
      reply.code(201);
      return task;
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.get<{ Params: { id: string }; Querystring: { workspaceId?: string } }>("/api/agents/:id/conversations", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return await taskManager.listPastConversations(req.params.id, String(req.query.workspaceId ?? ""));
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id", { preHandler: requireAuth }, async (req, reply) => {
    const task = taskManager.getTask(req.params.id);
    if (!task) {
      reply.code(404);
      return { error: "not found" };
    }
    return task;
  });

  app.put<{ Params: { id: string }; Body: RenameTaskBody }>("/api/tasks/:id", { preHandler: requireAuth }, async (req, reply) => {
    const title = textField(req.body?.title, "title");
    if (!title) {
      reply.code(400);
      return { error: "title 为必填项" };
    }
    try {
      return taskManager.renameTask(req.params.id, title, "admin");
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.put<{ Params: { id: string }; Body: RenameTaskBody }>("/api/tasks/:id/title", { preHandler: requireAuth }, async (req, reply) => {
    const title = textField(req.body?.title, "title");
    if (!title) {
      reply.code(400);
      return { error: "title 为必填项" };
    }
    try {
      return taskManager.renameTask(req.params.id, title, "admin");
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  // 置顶 / 归档：{ pinned?: boolean, archived?: boolean }
  app.put<{ Params: { id: string }; Body: { pinned?: unknown; archived?: unknown } }>("/api/tasks/:id/flags", { preHandler: requireAuth }, async (req, reply) => {
    const flags: { pinned?: boolean; archived?: boolean } = {};
    if (typeof req.body?.pinned === "boolean") flags.pinned = req.body.pinned;
    if (typeof req.body?.archived === "boolean") flags.archived = req.body.archived;
    try {
      return taskManager.setTaskFlags(req.params.id, flags, "admin");
    } catch (err) {
      reply.code(/未知任务/.test((err as Error).message) ? 404 : 400);
      return { error: (err as Error).message };
    }
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/messages", { preHandler: requireAuth }, async (req) =>
    taskManager.listMessages(req.params.id)
  );

  app.put<{ Params: { id: string }; Body: ChangeWorkspaceBody }>("/api/tasks/:id/workspace", { preHandler: requireAuth }, async (req, reply) => {
    const workspaceId = textField(req.body?.workspaceId, "workspaceId");
    if (!workspaceId) {
      reply.code(400);
      return { error: "workspaceId 为必填项" };
    }
    try {
      return taskManager.changeTaskWorkspace(req.params.id, workspaceId, Boolean(req.body?.confirmed), "admin");
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/resources", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return taskManager.getTaskResources(req.params.id);
    } catch (err) {
      reply.code(404);
      return { error: (err as Error).message };
    }
  });

  app.put<{ Params: { id: string }; Body: { enabled?: boolean } }>("/api/tasks/:id/plan-mode", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return taskManager.setTaskPlanMode(req.params.id, Boolean(req.body?.enabled), "admin");
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/plan/approve", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return taskManager.approvePlan(req.params.id, "admin");
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/snapshots", { preHandler: requireAuth }, async (req) => {
    return taskManager.listSnapshots(req.params.id);
  });

  app.get<{ Params: { id: string; snapshotId: string } }>(
    "/api/tasks/:id/snapshots/:snapshotId/preview",
    { preHandler: requireAuth },
    async (req, reply) => {
      try {
        return await taskManager.previewSnapshotRestore(req.params.id, req.params.snapshotId);
      } catch (err) {
        reply.code(400);
        return { error: (err as Error).message };
      }
    }
  );

  app.post<{ Params: { id: string; snapshotId: string } }>(
    "/api/tasks/:id/snapshots/:snapshotId/restore",
    { preHandler: requireAuth },
    async (req, reply) => {
      try {
        return await taskManager.restoreSnapshot(req.params.id, req.params.snapshotId, "admin");
      } catch (err) {
        reply.code(400);
        return { error: (err as Error).message };
      }
    }
  );

  app.put<{ Params: { id: string }; Body: TaskModelBody }>(
    "/api/tasks/:id/model",
    { preHandler: requireAuth },
    async (req, reply) => {
      try {
        return taskManager.setTaskModel(req.params.id, req.body?.model ?? null, "admin");
      } catch (err) {
        reply.code(400);
        return { error: (err as Error).message };
      }
    }
  );

  app.put<{ Params: { id: string }; Body: AutoAdvancePlanBody }>(
    "/api/tasks/:id/auto-advance-plan",
    { preHandler: requireAuth },
    async (req, reply) => {
      try {
        return taskManager.setAutoAdvancePlan(req.params.id, Boolean(req.body?.enabled), "admin");
      } catch (err) {
        reply.code(400);
        return { error: (err as Error).message };
      }
    }
  );

  app.get<{ Params: { id: string } }>("/api/tasks/:id/events", { preHandler: requireAuth }, async (req) =>
    taskManager.listEvents(req.params.id)
  );

  app.get<{ Params: { id: string } }>("/api/tasks/:id/domain-events", { preHandler: requireAuth }, async (req) =>
    taskManager.listDomainEvents(req.params.id)
  );

  app.get<{ Params: { id: string } }>("/api/tasks/:id/flow", { preHandler: requireAuth }, async (req, reply) => {
    const snapshot = taskManager.getFlowSnapshot(req.params.id);
    if (!snapshot) {
      reply.code(404);
      return { error: "not found" };
    }
    return snapshot;
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/subtasks/runnable", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return taskManager.listRunnableSubtasks(req.params.id);
    } catch (err) {
      reply.code(404);
      return { error: (err as Error).message };
    }
  });

  app.post<{ Params: { id: string }; Body: DispatchNextSubtaskBody }>(
    "/api/tasks/:id/subtasks/dispatch-next",
    { preHandler: requireAuth },
    async (req, reply) => {
      try {
        return taskManager.dispatchNextSubtask(
          req.params.id,
          {
            agentId: req.body?.agentId ?? null,
            prompt: req.body?.prompt ?? null,
            model: req.body?.model ?? null,
            images: req.body?.images ?? [],
          },
          "admin"
        );
      } catch (err) {
        reply.code(400);
        return { error: (err as Error).message };
      }
    }
  );

  // 消息里的图片：上传的附件，以及 Agent 回复里提到的本机图片（只限这个任务消息里出现过的路径）。
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/tasks/:id/image", { preHandler: requireAuth }, async (req, reply) => {
    const task = taskManager.getTask(req.params.id);
    if (!task || !req.query.path) {
      reply.code(404);
      return { error: "not found" };
    }
    try {
      const texts = taskManager.listMessages(task.id).flatMap((message) => [message.content, ...message.images]);
      const image = getMentionedImage(req.query.path, texts);
      return reply.type(image.contentType).header("X-Content-Type-Options", "nosniff").send(fs.createReadStream(image.path));
    } catch (err) {
      reply.code(404);
      return { error: (err as Error).message };
    }
  });

  // 产出文件预览：先登录换一个临时地址（只能读这个任务的工作区里的文件，换过工作区的包括以前的），页面再按地址加载。
  app.post<{ Params: { id: string }; Body: { path?: string } }>("/api/tasks/:id/preview-link", { preHandler: requireAuth }, async (req, reply) => {
    const task = taskManager.getTask(req.params.id);
    const workspace = task ? getWorkspace(task.workspaceId) : null;
    if (!task || !workspace) {
      reply.code(404);
      return { error: "找不到这个任务的工作区" };
    }
    try {
      return createPreviewLink(taskManager.getTaskFolders(task.id), String(req.body?.path ?? ""));
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  // 「文件」页的图片墙：一次要一批图片的临时地址，不用一张张请求。
  app.post<{ Params: { id: string }; Body: { paths?: unknown } }>("/api/tasks/:id/preview-links", { preHandler: requireAuth }, async (req, reply) => {
    const task = taskManager.getTask(req.params.id);
    const workspace = task ? getWorkspace(task.workspaceId) : null;
    if (!task || !workspace) {
      reply.code(404);
      return { error: "找不到这个任务的工作区" };
    }
    const paths = req.body?.paths;
    if (!Array.isArray(paths) || paths.some((item) => typeof item !== "string") || paths.length > PREVIEW_BATCH_LIMIT) {
      reply.code(400);
      return { error: `paths 要是文件路径的列表，一次最多 ${PREVIEW_BATCH_LIMIT} 个` };
    }
    try {
      return createPreviewLinks(taskManager.getTaskFolders(task.id), paths as string[]);
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  // Git：看任务文件夹的状态、提交、推送。提交说明默认用任务标题 + 改了哪些文件草拟（不调用模型）。
  app.get<{ Params: { id: string } }>("/api/tasks/:id/git", { preHandler: requireAuth }, async (req, reply) => {
    const task = taskManager.getTask(req.params.id);
    if (!task) {
      reply.code(404);
      return { error: "任务不存在" };
    }
    try {
      const workDir = taskManager.getTaskWorkDir(task.id);
      const status = await getGitStatus(workDir);
      // 单独分支目录的任务：还有几个提交没合并回原来的分支
      const merge = task.worktreePath && task.worktreeBase && status.isRepo ? { base: task.worktreeBase, ahead: await commitsAheadOf(workDir, task.worktreeBase) } : null;
      return { ...status, draftMessage: status.isRepo ? draftCommitMessage(task.title, status.files ?? []) : "", merge };
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  // Diff 页另外两种看法：mode=uncommitted 这个文件夹里全部没提交的改动；mode=base 跟主分支比（从分出来到现在，含没提交的）
  app.get<{ Params: { id: string }; Querystring: { mode?: string } }>("/api/tasks/:id/git/diff", { preHandler: requireAuth }, async (req, reply) => {
    const task = taskManager.getTask(req.params.id);
    if (!task) {
      reply.code(404);
      return { error: "任务不存在" };
    }
    const mode = req.query.mode === "base" ? "base" : "uncommitted";
    try {
      return await getWorkingDiff(taskManager.getTaskWorkDir(task.id), mode, task.worktreeBase);
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  const gitBusy = (taskId: string): string | null => {
    const status = taskManager.getTask(taskId)?.status;
    return status === "running" || status === "needs_approval" ? "Agent 还在干活，等这一轮结束再操作 Git" : null;
  };

  app.post<{ Params: { id: string }; Body: { message?: string } }>("/api/tasks/:id/git/commit", { preHandler: requireAuth }, async (req, reply) => {
    const task = taskManager.getTask(req.params.id);
    if (!task) {
      reply.code(404);
      return { error: "任务不存在" };
    }
    const busy = gitBusy(task.id);
    if (busy) {
      reply.code(409);
      return { error: busy };
    }
    try {
      const result = await commitAll(taskManager.getTaskWorkDir(task.id), String(req.body?.message ?? ""));
      recordAudit({ actor: "user", agentId: task.agentId, taskId: task.id, action: "git.commit", detail: result });
      taskManager.addSystemNote(task.id, `已提交 ${result.hash}：${result.subject}（${result.fileCount} 个文件）`);
      return { ...result, status: await getGitStatus(taskManager.getTaskWorkDir(task.id)) };
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/git/push", { preHandler: requireAuth }, async (req, reply) => {
    const task = taskManager.getTask(req.params.id);
    if (!task) {
      reply.code(404);
      return { error: "任务不存在" };
    }
    const busy = gitBusy(task.id);
    if (busy) {
      reply.code(409);
      return { error: busy };
    }
    try {
      const result = await pushCurrentBranch(taskManager.getTaskWorkDir(task.id));
      recordAudit({ actor: "user", agentId: task.agentId, taskId: task.id, action: "git.push", detail: { branch: result.branch, upstream: result.upstream } });
      taskManager.addSystemNote(task.id, `已推送分支 ${result.branch} → ${result.upstream}`);
      return { ...result, status: await getGitStatus(taskManager.getTaskWorkDir(task.id)) };
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  // 单独分支目录的任务：把任务分支合并回原来的分支（在工作区文件夹里合并；有冲突就放弃，不留半截）
  app.post<{ Params: { id: string } }>("/api/tasks/:id/git/merge", { preHandler: requireAuth }, async (req, reply) => {
    const task = taskManager.getTask(req.params.id);
    const workspace = task ? getWorkspace(task.workspaceId) : null;
    if (!task || !workspace) {
      reply.code(404);
      return { error: "任务不存在" };
    }
    if (!task.worktreePath || !task.worktreeBranch || !task.worktreeBase) {
      reply.code(400);
      return { error: "只有在单独分支目录里干活的任务才能合并" };
    }
    const busy = gitBusy(task.id);
    if (busy) {
      reply.code(409);
      return { error: busy };
    }
    try {
      const pending = await getGitStatus(task.worktreePath);
      if (pending.files?.length) throw new Error(`任务分支里还有 ${pending.files.length} 个没提交的改动，先提交再合并`);
      const result = await mergeBranchInto(workspace.path, task.worktreeBranch, task.worktreeBase);
      recordAudit({ actor: "user", agentId: task.agentId, taskId: task.id, action: "git.merge", detail: { branch: task.worktreeBranch, base: task.worktreeBase, ...result } });
      taskManager.addSystemNote(task.id, `已把分支 ${task.worktreeBranch} 合并到 ${task.worktreeBase}（${result.hash}${result.fastForward ? "，快进" : ""}）`);
      return { ...result, base: task.worktreeBase };
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  // 删任务时因为有没提交的改动而留下的单独分支目录（设置页里列出来，可以删掉）。
  app.get("/api/worktrees/leftover", { preHandler: requireAuth }, async () => taskManager.listLeftoverWorktrees());
  app.delete<{ Params: { name: string } }>("/api/worktrees/leftover/:name", { preHandler: requireAuth }, async (req, reply) => {
    try {
      taskManager.deleteLeftoverWorktree(req.params.name, "user");
      return { ok: true };
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  // 不走登录：地址里的 token 就是凭证（沙箱 iframe 里的网页拿不到 Cookie）。
  app.get<{ Params: { token: string; "*": string } }>("/api/preview/:token/*", async (req, reply) => {
    let target: ReturnType<typeof resolvePreviewRequest>;
    try {
      // 自己从原始地址里取路径再逐段解码（文件名里有 % 之类的字符时不会被解码两次）。
      const rawPath = (req.raw.url ?? "").split("?")[0]!.split("/").slice(4);
      target = resolvePreviewRequest(req.params.token, rawPath.map((part) => decodeURIComponent(part)).join("/"));
    } catch (err) {
      reply.code(404).type("text/plain; charset=utf-8");
      return (err as Error).message;
    }
    if (!target) {
      reply.code(410).type("text/plain; charset=utf-8");
      return "预览地址已过期，请回到 Xgent 重新点「预览」";
    }
    reply.headers(previewSecurityHeaders(target.contentType)).type(target.contentType);
    return reply.send(fs.createReadStream(target.file));
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/files", { preHandler: requireAuth }, async (req) =>
    taskManager.getFiles(req.params.id)
  );

  app.get<{ Params: { id: string } }>("/api/tasks/:id/diff", { preHandler: requireAuth }, async (req) => {
    return { diff: taskManager.getDiff(req.params.id) };
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/approvals", { preHandler: requireAuth }, async (req) =>
    taskManager.listApprovals(req.params.id)
  );

  app.get<{ Params: { id: string } }>("/api/tasks/:id/recovery", { preHandler: requireAuth }, async (req) =>
    taskManager.listRecoveryActions(req.params.id)
  );

  app.get<{ Params: { id: string } }>("/api/tasks/:id/reviews", { preHandler: requireAuth }, async (req) =>
    taskManager.listReviewDecisions(req.params.id)
  );

  app.post<{ Params: { id: string }; Body: SendMessageBody }>(
    "/api/tasks/:id/messages",
    { preHandler: requireAuth },
    async (req, reply) => {
      const message = textField(req.body?.message, "message");
      const images = req.body?.images ?? [];
      if (!message && images.length === 0) {
        reply.code(400);
        return { error: "message 或图片不能为空" };
      }
      try {
        taskManager.sendMessage(req.params.id, message ?? "", images, "admin");
        return { ok: true };
      } catch (err) {
        reply.code(400);
        return { error: (err as Error).message };
      }
    }
  );

  // ---- 任务内消息队列：排队 / 拖拽重排 / 删除，任务自然完成后自动派发下一条 ----
  app.get<{ Params: { id: string } }>("/api/tasks/:id/queue", { preHandler: requireAuth }, async (req) =>
    taskManager.listQueue(req.params.id)
  );

  app.post<{ Params: { id: string }; Body: EnqueueBody }>(
    "/api/tasks/:id/queue",
    { preHandler: requireAuth },
    async (req, reply) => {
      const content = textField(req.body?.content, "content");
      const images = req.body?.images ?? [];
      if (!content && images.length === 0) {
        reply.code(400);
        return { error: "content 或图片不能为空" };
      }
      try {
        const item = taskManager.enqueueMessage(req.params.id, content ?? "", images, "admin");
        reply.code(201);
        return item;
      } catch (err) {
        reply.code(400);
        return { error: (err as Error).message };
      }
    }
  );

  app.delete<{ Params: { id: string; itemId: string } }>(
    "/api/tasks/:id/queue/:itemId",
    { preHandler: requireAuth },
    async (req) => {
      taskManager.removeQueueItem(req.params.id, req.params.itemId, "admin");
      return { ok: true };
    }
  );

  // 改排队中一条消息的文字
  app.put<{ Params: { id: string; itemId: string }; Body: { content?: unknown } }>(
    "/api/tasks/:id/queue/:itemId",
    { preHandler: requireAuth },
    async (req, reply) => {
      try {
        return taskManager.updateQueueItem(req.params.id, req.params.itemId, typeof req.body?.content === "string" ? req.body.content : "", "admin");
      } catch (err) {
        reply.code(400);
        return { error: (err as Error).message };
      }
    }
  );

  // 排队中的一条马上发：Agent 空着就直接发，在干活就插话（支持的话）
  app.post<{ Params: { id: string; itemId: string } }>(
    "/api/tasks/:id/queue/:itemId/send-now",
    { preHandler: requireAuth },
    async (req, reply) => {
      try {
        return await taskManager.sendQueuedNow(req.params.id, req.params.itemId, "admin");
      } catch (err) {
        reply.code(400);
        return { error: (err as Error).message };
      }
    }
  );

  app.put<{ Params: { id: string }; Body: ReorderQueueBody }>(
    "/api/tasks/:id/queue/reorder",
    { preHandler: requireAuth },
    async (req, reply) => {
      const orderedIds = req.body?.orderedIds;
      if (!Array.isArray(orderedIds)) {
        reply.code(400);
        return { error: "orderedIds 必须是数组" };
      }
      return taskManager.reorderQueue(req.params.id, orderedIds, "admin");
    }
  );

  app.post<{ Params: { id: string } }>("/api/tasks/:id/stop", { preHandler: requireAuth }, async (req, reply) => {
    try {
      await taskManager.stopTask(req.params.id, "admin");
      return { ok: true };
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.post<{ Params: { id: string }; Body: RecoveryBody }>("/api/tasks/:id/retry", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return taskManager.retryTask(req.params.id, req.body?.note, "admin");
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.put<{ Params: { id: string }; Body: TaskFailoverPolicy }>("/api/tasks/:id/failover-policy", { preHandler: requireAuth }, async (req, reply) => {
    try { return taskManager.setFailoverPolicy(req.params.id, req.body, "admin"); }
    catch (error) { return reply.code(400).send({ error: (error as Error).message }); }
  });

  app.post<{ Params: { id: string; subtaskId: string }; Body: { note?: string | null; agentId?: string | null; model?: string | null } }>(
    "/api/tasks/:id/subtasks/:subtaskId/redo",
    { preHandler: requireAuth },
    async (req, reply) => {
      try {
        return taskManager.redoSubtask(req.params.id, req.params.subtaskId, { note: req.body?.note ?? null, agentId: req.body?.agentId ?? null, model: req.body?.model }, "admin");
      } catch (err) {
        reply.code(400);
        return { error: (err as Error).message };
      }
    }
  );

  app.post<{ Params: { id: string }; Body: RecoveryBody }>("/api/tasks/:id/handoff", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return taskManager.handoffToHuman(req.params.id, req.body?.note, "admin");
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.post<{ Params: { id: string }; Body: AgentHandoffBody }>(
    "/api/tasks/:id/agent-handoff",
    { preHandler: requireAuth },
    async (req, reply) => {
      const agentId = textField(req.body?.agentId, "agentId");
      // 说明可以不写（taskManager 会带上之前的对话并用默认说法）
      const prompt = textField(req.body?.prompt, "prompt") ?? "";
      if (!agentId) {
        reply.code(400);
        return { error: "agentId 为必填项" };
      }
      try {
        taskManager.dispatchAgentHandoff(
          req.params.id,
          {
            agentId,
            prompt,
            subtaskId: req.body?.subtaskId ?? null,
            model: req.body?.model ?? null,
            images: req.body?.images ?? [],
          },
          "admin"
        );
        return { ok: true };
      } catch (err) {
        reply.code(400);
        return { error: (err as Error).message };
      }
    }
  );

  app.post<{ Params: { id: string }; Body: ReviewBody }>("/api/tasks/:id/review/approve", { preHandler: requireAuth }, async (req, reply) => {
    try {
      return taskManager.approveTaskReview(req.params.id, req.body?.note, "admin");
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  app.post<{ Params: { id: string }; Body: ReviewBody }>(
    "/api/tasks/:id/review/request-changes",
    { preHandler: requireAuth },
    async (req, reply) => {
      try {
        return taskManager.requestTaskChanges(req.params.id, req.body?.note, "admin");
      } catch (err) {
        reply.code(400);
        return { error: (err as Error).message };
      }
    }
  );

  app.delete<{ Params: { id: string } }>("/api/tasks/:id", { preHandler: requireAuth }, async (req, reply) => {
    try {
      taskManager.deleteTask(req.params.id, "admin");
      return { ok: true };
    } catch (err) {
      reply.code(400);
      return { error: (err as Error).message };
    }
  });

  // 单个任务的实时事件流：Chat / Events / Terminal / Files / Diff / Approvals 各 tab 共用一条流，
  // 前端按 event.type 分发渲染。
  app.get<{ Params: { id: string } }>("/api/tasks/:id/stream", { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params;
    const { send, onClose } = startSSE(req, reply);
    const listener = (event: unknown) => send("task_event", event);
    bus.on(`task:${id}`, listener);
    onClose(() => bus.off(`task:${id}`, listener));
    // 正在写的回复走同一条连接（浏览器对一个地址的连接数有限，不另开）
    const sendDraft = (payload: unknown) => send("task_event", { type: "reply_draft", payload });
    for (const payload of replyDrafts.snapshot(`task:${id}`)) sendDraft(payload);
    onClose(replyDrafts.subscribe(`task:${id}`, sendDraft));
  });

  app.post<{ Params: { approvalId: string }; Body: DecideApprovalBody & { taskId: string } }>(
    "/api/approvals/:approvalId/decide",
    { preHandler: requireAuth },
    async (req, reply) => {
      const { approvalId } = req.params;
      const { taskId, decision, note, answers } = req.body ?? ({} as DecideApprovalBody & { taskId: string });
      if (!taskId || !decision) {
        reply.code(400);
        return { error: "taskId / decision 为必填项" };
      }
      try {
        const approval = taskManager.approveAction(taskId, approvalId, decision, note, "admin", answers);
        return approval;
      } catch (err) {
        reply.code(400);
        return { error: (err as Error).message };
      }
    }
  );

  app.get("/api/approvals", { preHandler: requireAuth }, async () => taskManager.listApprovals());

  app.get("/api/approval-rules", { preHandler: requireAuth }, async () => taskManager.listAlwaysAllowRules());

  app.delete<{ Params: { id: string } }>("/api/approval-rules/:id", { preHandler: requireAuth }, async (req, reply) => {
    try {
      taskManager.deleteAlwaysAllowRule(req.params.id, "admin");
      return { ok: true };
    } catch (err) {
      reply.code(404);
      return { error: (err as Error).message };
    }
  });

  // 首页看板的全局实时流：任务状态变化 + 新审批
  app.get("/api/dashboard/stream", { preHandler: requireAuth }, async (req, reply) => {
    const { send, onClose } = startSSE(req, reply);
    const listener = (payload: unknown) => send("dashboard_event", payload);
    bus.on("dashboard", listener);
    onClose(() => bus.off("dashboard", listener));
  });
}
