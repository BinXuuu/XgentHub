import fs from "node:fs";
import path from "node:path";

function insideRelative(root: string, file: string): string | null {
  const rel = path.relative(root, file);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : null;
}

function realOrNull(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/**
 * Agent 报回来的文件路径换成相对工作区的写法；不在工作区里就原样返回。
 * 工作区或文件的写法经过链接、短文件名时（macOS 的 /var → /private/var、C:\PROGRA~1），
 * 字面上对不上，按真实路径再比一次。文件可能已经被删了，就按它所在文件夹的真实路径算。
 */
export function workspaceRelative(workspacePath: string, file: string): string {
  if (!file) return file;
  const absolute = path.resolve(workspacePath, file);
  const direct = insideRelative(path.resolve(workspacePath), absolute);
  if (direct) return direct;
  const root = realOrNull(workspacePath);
  if (!root) return file;
  let target = realOrNull(absolute);
  if (!target) {
    const dir = realOrNull(path.dirname(absolute));
    target = dir ? path.join(dir, path.basename(absolute)) : absolute;
  }
  return insideRelative(root, target) ?? file;
}
