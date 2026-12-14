import fs from "node:fs";
import path from "node:path";
import { config } from "../config.ts";
import { db } from "../db/index.ts";
import { defaultDataBackupDir } from "./dataBackupService.ts";
import { pruneSnapshots, SNAPSHOT_KEEP_DAYS } from "./workspaceSnapshotService.ts";

// 「设置 → 存储」：Xgent 自己的数据占了多少地方，能清的给一个按钮。
// 只动 Xgent 数据目录里的东西，从不碰工作区里的文件。

export type StorageKey = "database" | "snapshots" | "attachments" | "backups" | "worktrees";

export interface StorageItem {
  key: StorageKey;
  bytes: number;
  files: number;
  /** 文件太多没数完，bytes 是下限 */
  partial: boolean;
}

export interface StorageReport {
  dataDir: string;
  items: StorageItem[];
  totalBytes: number;
  /** 没被任何对话用到、放了一天以上的附件：清理会删掉的那部分 */
  unusedAttachments: { files: number; bytes: number };
  snapshotKeepDays: number;
}

const MAX_WALK_ENTRIES = 200_000;

/** 统计一个文件夹的大小。不跟进链接（单独分支目录里可能有链到别处的 node_modules）。 */
export function folderSize(dir: string, budget = { left: MAX_WALK_ENTRIES }): { bytes: number; files: number; partial: boolean } {
  let bytes = 0;
  let files = 0;
  let partial = false;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (budget.left-- <= 0) {
        partial = true;
        return { bytes, files, partial };
      }
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          bytes += fs.statSync(full).size;
          files += 1;
        } catch {
          // 刚好被删掉
        }
      }
    }
  }
  return { bytes, files, partial };
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function databaseFile(): string {
  return config.dbPath;
}

const attachmentsRoot = () => path.join(config.dataDir, "attachments");

const normalize = (value: string) => path.resolve(value).toLowerCase();

/** 所有对话、排队消息、Agent 请求里还引用着的附件路径。 */
function referencedAttachmentPaths(): Set<string> {
  const used = new Set<string>();
  for (const table of ["task_messages", "chat_messages", "message_queue", "agent_requests"]) {
    let rows: { images: string }[] = [];
    try {
      rows = db.prepare(`SELECT images FROM ${table} WHERE images IS NOT NULL AND images != '[]'`).all() as { images: string }[];
    } catch {
      continue; // 老数据库没有这张表
    }
    for (const row of rows) {
      try {
        const list = JSON.parse(row.images);
        if (Array.isArray(list)) for (const item of list) if (typeof item === "string") used.add(normalize(item));
      } catch {
        // 坏数据跳过
      }
    }
  }
  return used;
}

/** 消息正文里提到了这个文件（Agent 回复里贴的图片地址、你粘贴的路径）也算还在用。 */
function mentionedInMessages(file: string): boolean {
  const name = path.basename(file);
  for (const table of ["task_messages", "chat_messages"]) {
    try {
      if (db.prepare(`SELECT 1 FROM ${table} WHERE instr(content, ?) > 0 LIMIT 1`).get(name)) return true;
    } catch {
      // 没有这张表
    }
  }
  return false;
}

/** 没被任何地方用到、而且放了一天以上的附件（刚上传还没发出去的图片不算）。 */
export function findUnusedAttachments(now = Date.now()): { file: string; bytes: number }[] {
  const root = attachmentsRoot();
  if (!fs.existsSync(root)) return [];
  const used = referencedAttachmentPaths();
  const result: { file: string; bytes: number }[] = [];
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = fs.statSync(full);
      if (now - stat.mtimeMs < 24 * 60 * 60 * 1000) continue;
      if (used.has(normalize(full)) || mentionedInMessages(full)) continue;
      result.push({ file: full, bytes: stat.size });
    }
  }
  return result;
}

export function getStorageReport(): StorageReport {
  const budget = { left: MAX_WALK_ENTRIES };
  const dbFile = databaseFile();
  const dbBytes = fileSize(dbFile) + fileSize(`${dbFile}-wal`) + fileSize(`${dbFile}-shm`);
  const item = (key: StorageKey, dir: string): StorageItem => ({ key, ...folderSize(dir, budget) });
  const items: StorageItem[] = [
    { key: "database", bytes: dbBytes, files: 1, partial: false },
    item("snapshots", path.join(config.dataDir, "checkpoints")),
    item("attachments", attachmentsRoot()),
    item("backups", defaultDataBackupDir()),
    item("worktrees", path.join(config.dataDir, "worktrees")),
  ];
  const unused = findUnusedAttachments();
  return {
    dataDir: path.resolve(config.dataDir),
    items,
    totalBytes: items.reduce((sum, entry) => sum + entry.bytes, 0),
    unusedAttachments: { files: unused.length, bytes: unused.reduce((sum, entry) => sum + entry.bytes, 0) },
    snapshotKeepDays: SNAPSHOT_KEEP_DAYS,
  };
}

export type CleanupTarget = "snapshots" | "attachments" | "database";

/** 清理之后说一句大白话：删了什么、腾出多少地方。 */
export async function cleanupStorage(target: CleanupTarget, options: { snapshotKeepDays?: number } = {}): Promise<{ message: string; freedBytes: number }> {
  if (target === "snapshots") {
    const dir = path.join(config.dataDir, "checkpoints");
    const before = folderSize(dir).bytes;
    const keepDays = Math.max(1, Math.min(365, Math.round(options.snapshotKeepDays ?? 7)));
    const { removed } = await pruneSnapshots(Date.now(), keepDays);
    const freed = Math.max(0, before - folderSize(dir).bytes);
    return { message: removed ? `删掉了 ${removed} 个 ${keepDays} 天前的撤回快照` : `没有 ${keepDays} 天前的撤回快照，已顺带整理了快照仓库`, freedBytes: freed };
  }
  if (target === "attachments") {
    let freed = 0;
    let count = 0;
    for (const { file, bytes } of findUnusedAttachments()) {
      try {
        fs.rmSync(file, { force: true });
        freed += bytes;
        count += 1;
      } catch {
        // 被占用就跳过
      }
    }
    return { message: count ? `删掉了 ${count} 个没被用到的附件` : "没有可以删的附件", freedBytes: freed };
  }
  const dbFile = databaseFile();
  const size = () => fileSize(dbFile) + fileSize(`${dbFile}-wal`);
  const before = size();
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.exec("VACUUM");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const freed = Math.max(0, before - size());
  return { message: "数据库整理好了", freedBytes: freed };
}
