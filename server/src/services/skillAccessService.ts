import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { config, runningOnElectron } from "../config.ts";
import type { McpServerSpec } from "../adapters/types.ts";
import { SKILL_GRANTS_ENV, SKILL_READER_NAME, type SkillReadGrant } from "../mcp/skillFiles.ts";
import { getResourceLibraryItemsByIds } from "./resourceLibraryService.ts";

export function buildSkillReadAccess(skillIds: string[]): { server: McpServerSpec | null; prompt: string | null; warnings: string[]; accessId: string | null; close(): void } {
  const grants: SkillReadGrant[] = [];
  const warnings: string[] = [];
  for (const item of getResourceLibraryItemsByIds("skill", [...new Set(skillIds)])) {
    if (!item.sourcePath) continue;
    try {
      const root = fs.realpathSync.native(path.dirname(path.resolve(item.sourcePath)));
      const entry = fs.realpathSync.native(item.sourcePath);
      const relative = path.relative(root, entry);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !fs.statSync(entry).isFile()) throw new Error("入口文件不在该 Skill 目录内");
      grants.push({ id: item.id, name: item.title, root, entry: relative });
    } catch (error) {
      warnings.push(`Skill「${item.title}」未能开启只读访问：${(error as Error).message}`);
    }
  }
  if (!grants.length) return { server: null, prompt: null, warnings, accessId: null, close() {} };
  const accessId = randomBytes(32).toString("hex");
  const directory = path.join(config.dataDir, "skill-read-access");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const manifest = path.join(directory, `${accessId}.json`);
  fs.writeFileSync(manifest, JSON.stringify({ ownerPid: process.pid, expiresAt: Date.now() + 24 * 60 * 60 * 1000, grants }), { mode: 0o600, flag: "wx" });
  return {
    accessId,
    close() { fs.rmSync(manifest, { force: true }); },
    server: {
      name: SKILL_READER_NAME, transport: "stdio", command: process.execPath,
      args: ["--experimental-strip-types", fileURLToPath(new URL("../mcp/skillFilesServer.ts", import.meta.url))],
      env: { [SKILL_GRANTS_ENV]: directory, ...(runningOnElectron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
    },
    prompt: `本轮勾选的文件型 Skill 已自动开放专用只读访问，可位于工作区之外。本轮每次 Skill 工具调用必须带 access_id=${accessId}（旧授权不可复用）。先调用 xgent_list_skills 获取 skill_id，再用 xgent_read_skill_file 读取 SKILL.md，并按需用 xgent_list_skill_files/xgent_read_skill_file 读取同目录的参考资料或脚本正文。不要因为普通文件工具访问不到这些路径就要求扩大可写目录。这个通道不支持写入、删除或执行脚本，其它工具的权限保持原样。`,
    warnings,
  };
}
