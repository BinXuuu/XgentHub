import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 一次性问答（规划、聊天）给 CLI Agent 用的工作目录：系统临时目录下一个空文件夹。
 * 原来是在 Xgent 服务自己的目录里跑，Agent 会读到 Xgent 自己的 AGENTS.md、顺手翻那里的文件，
 * 既浪费 token，又可能把那个目录当成工作区写进规划。空目录里什么都没有，它也就不会去翻。
 */
export function askWorkDir(): string {
  const dir = path.join(os.tmpdir(), "xgent-ask");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // 建不了就退回系统临时目录本身，仍然比 Xgent 的目录干净
    return os.tmpdir();
  }
  return dir;
}
