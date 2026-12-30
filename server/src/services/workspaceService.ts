import fs from "node:fs";
import path from "node:path";
import { nanoid } from "nanoid";
import { db } from "../db/index.ts";
import { deleteWorkspaceSnapshots } from "./workspaceSnapshotService.ts";
import type { AgentKind, Workspace, WorkspacePrompt } from "../types.ts";

function parseJsonArray(value: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(value || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  } catch {
    return [];
  }
}

function normalizeAccessPaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of paths) {
    const value = raw.trim();
    if (!value) continue;
    const key = value.replace(/[\\/]+$/, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(value);
  }
  return normalized;
}

function rowToWorkspace(row: any): Workspace {
  return {
    id: row.id,
    hostId: row.host_id,
    name: row.name,
    path: row.path,
    // 本机工作区：目录还在不在（文件夹挪了位置时页面提示去改）。
    pathExists: row.host_id === "local" ? fs.existsSync(row.path) : true,
    accessPaths: normalizeAccessPaths([row.path, ...parseJsonArray(row.access_paths)]),
    allowedAgentKinds: parseJsonArray(row.allowed_agent_kinds) as AgentKind[],
    knowledgeGroupIds: parseJsonArray(row.knowledge_group_ids),
    mcpServerIds: parseJsonArray(row.mcp_server_ids),
    toolIds: parseJsonArray(row.tool_ids),
    skillIds: parseJsonArray(row.skill_ids),
    createdAt: row.created_at,
  };
}

export interface WorkspaceResourcesInput {
  knowledgeGroupIds?: string[];
  mcpServerIds?: string[];
  toolIds?: string[];
  skillIds?: string[];
}

/** 只改传了的那几类；没传的保持原样。改完对这个工作区所有任务的下一轮生效。 */
export function updateWorkspaceResources(workspaceId: string, input: WorkspaceResourcesInput): Workspace {
  const workspace = getWorkspace(workspaceId);
  if (!workspace) throw new Error(`未知 workspace: ${workspaceId}`);
  const pick = (next: string[] | undefined, current: string[]) => JSON.stringify([...new Set(next ?? current)]);
  db.prepare("UPDATE workspaces SET knowledge_group_ids = ?, mcp_server_ids = ?, tool_ids = ?, skill_ids = ? WHERE id = ?").run(
    pick(input.knowledgeGroupIds, workspace.knowledgeGroupIds),
    pick(input.mcpServerIds, workspace.mcpServerIds),
    pick(input.toolIds, workspace.toolIds),
    pick(input.skillIds, workspace.skillIds),
    workspaceId
  );
  return getWorkspace(workspaceId)!;
}

function rowToWorkspacePrompt(row: any): WorkspacePrompt {
  return {
    workspaceId: row.workspace_id,
    content: row.content,
    updatedAt: row.updated_at,
  };
}

export function listWorkspaces(): Workspace[] {
  const rows = db.prepare("SELECT * FROM workspaces ORDER BY created_at ASC, rowid ASC").all() as any[];
  return rows.map(rowToWorkspace);
}

export function getWorkspace(id: string): Workspace | undefined {
  const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as any;
  return row ? rowToWorkspace(row) : undefined;
}

export function createWorkspace(input: { name: string; path: string; allowedAgentKinds: AgentKind[]; accessPaths?: string[]; hostId?: string }): Workspace {
  const id = nanoid();
  const createdAt = new Date().toISOString();
  const accessPaths = normalizeAccessPaths(input.accessPaths ?? []);
  db.prepare(
    "INSERT INTO workspaces (id, host_id, name, path, access_paths, allowed_agent_kinds, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run(id, input.hostId ?? "local", input.name, input.path, JSON.stringify(accessPaths), JSON.stringify(input.allowedAgentKinds ?? []), createdAt);
  return getWorkspace(id)!;
}

/** 只改显示的名字：文件夹、会话和任务都不受影响。 */
export function renameWorkspace(workspaceId: string, name: string): Workspace {
  if (!getWorkspace(workspaceId)) throw new Error(`未知 workspace: ${workspaceId}`);
  const value = name.trim();
  if (!value) throw new WorkspaceInputError("请填写工作区名字");
  db.prepare("UPDATE workspaces SET name = ? WHERE id = ?").run(value, workspaceId);
  return getWorkspace(workspaceId)!;
}

export function updateWorkspaceAccessPaths(workspaceId: string, paths: string[]): Workspace {
  const workspace = getWorkspace(workspaceId);
  if (!workspace) throw new Error(`未知 workspace: ${workspaceId}`);
  const normalized = normalizeAccessPaths(paths);
  db.prepare("UPDATE workspaces SET access_paths = ? WHERE id = ?").run(JSON.stringify(normalized), workspaceId);
  resetWorkspaceTaskSessions(workspaceId);
  return getWorkspace(workspaceId)!;
}

/**
 * 修改主工作区目录（文件夹挪了位置、换了盘符之后用）。本机工作区要求新目录存在。
 * 允许访问空间里原来的主目录换成新目录；任务的 CLI 会话清掉，下一轮在新目录里重新开始。
 */
export function updateWorkspacePath(workspaceId: string, newPath: string): Workspace {
  const workspace = getWorkspace(workspaceId);
  if (!workspace) throw new Error(`未知 workspace: ${workspaceId}`);
  const value = workspace.hostId === "local" ? existingFolder(newPath) : cleanFolderPath(newPath);
  const sameAsOld = (item: string) => item.replace(/[\\/]+$/, "").toLowerCase() === workspace.path.replace(/[\\/]+$/, "").toLowerCase();
  const accessPaths = normalizeAccessPaths([value, ...workspace.accessPaths.filter((item) => !sameAsOld(item))]);
  db.prepare("UPDATE workspaces SET path = ?, access_paths = ? WHERE id = ?").run(value, JSON.stringify(accessPaths), workspaceId);
  resetWorkspaceTaskSessions(workspaceId);
  return getWorkspace(workspaceId)!;
}

/** 用户填的内容不对（返回 400），区别于工作区不存在（404）。 */
export class WorkspaceInputError extends Error {}

/** 去掉「复制文件地址」带的引号和末尾的斜杠；盘符根目录（D:\）的斜杠要留着。 */
function cleanFolderPath(input: string): string {
  const value = input.trim().replace(/^"(.*)"$/, "$1").trim();
  if (!value) throw new WorkspaceInputError("请填写工作区目录");
  return /^[A-Za-z]:[\\/]+$/.test(value) ? `${value.slice(0, 2)}\\` : value.replace(/(.)[\\/]+$/, "$1");
}

/** 用户填的本机文件夹：必须是完整路径，而且真的在。返回整理过的路径。 */
export function existingFolder(input: string): string {
  const value = cleanFolderPath(input);
  if (!path.isAbsolute(value)) throw new WorkspaceInputError(`请填写完整路径，要从盘符或根目录写起：${value}`);
  const stat = fs.statSync(value, { throwIfNoEntry: false });
  if (!stat) throw new WorkspaceInputError(`找不到这个目录：${value}`);
  if (!stat.isDirectory()) throw new WorkspaceInputError(`这不是文件夹：${value}`);
  return value;
}

function resetWorkspaceTaskSessions(workspaceId: string): void {
  db.prepare(
    `UPDATE tasks
     SET session_key = NULL, updated_at = ?
     WHERE workspace_id = ?
       AND status NOT IN ('running', 'needs_approval')`
  ).run(new Date().toISOString(), workspaceId);
  // 别的 Agent 留着备用的会话也一起作废：它们是在改动前的目录设置下开的
  db.prepare("UPDATE tasks SET agent_sessions = NULL WHERE workspace_id = ?").run(workspaceId);
}

export function getWorkspacePrompt(workspaceId: string): WorkspacePrompt {
  const workspace = getWorkspace(workspaceId);
  if (!workspace) throw new Error(`未知 workspace: ${workspaceId}`);
  const row = db.prepare("SELECT * FROM workspace_prompts WHERE workspace_id = ?").get(workspaceId) as any;
  if (row) return rowToWorkspacePrompt(row);
  return { workspaceId, content: "", updatedAt: workspace.createdAt };
}

export function updateWorkspacePrompt(workspaceId: string, content: string): WorkspacePrompt {
  if (!getWorkspace(workspaceId)) throw new Error(`未知 workspace: ${workspaceId}`);
  const trimmed = content.trim();
  const updatedAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO workspace_prompts (workspace_id, content, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET
       content = excluded.content,
       updated_at = excluded.updated_at`
  ).run(workspaceId, trimmed, updatedAt);
  return rowToWorkspacePrompt(db.prepare("SELECT * FROM workspace_prompts WHERE workspace_id = ?").get(workspaceId));
}

/** 删除 workspace 时级联清理其下的任务及任务相关数据，避免外键约束报错。 */
export function deleteWorkspace(id: string): void {
  const taskIds = (db.prepare("SELECT id FROM tasks WHERE workspace_id = ?").all(id) as { id: string }[]).map((r) => r.id);
  for (const taskId of taskIds) {
    db.prepare("DELETE FROM task_messages WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM api_conversation_summaries WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM task_events WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM file_changes WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM approvals WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM notifications WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM task_recovery_actions WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM task_review_decisions WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM audit_log WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM message_queue WHERE task_id = ?").run(taskId);
  }
  deleteWorkspaceSnapshots(id);
  db.prepare("DELETE FROM tasks WHERE workspace_id = ?").run(id);
  db.prepare("DELETE FROM always_allow_rules WHERE workspace_id = ?").run(id);
  db.prepare("DELETE FROM memory_entries WHERE workspace_id = ?").run(id);
  db.prepare("DELETE FROM butler_intents WHERE workspace_id = ?").run(id);
  db.prepare("DELETE FROM workspace_prompts WHERE workspace_id = ?").run(id);
  db.prepare("DELETE FROM workspace_knowledge_entries WHERE workspace_id = ?").run(id);
  db.prepare("DELETE FROM workspaces WHERE id = ?").run(id);
}

export function listHosts() {
  return db.prepare("SELECT * FROM hosts ORDER BY created_at ASC, rowid ASC").all() as { id: string; name: string; kind: string; created_at: string }[];
}
