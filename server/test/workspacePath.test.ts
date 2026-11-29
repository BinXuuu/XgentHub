import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { workspaceRelative } from "../src/adapters/workspacePath.ts";

// Agent 报回的文件路径换成相对工作区的写法（任务页「改动」列表里显示的就是它）。
const root = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-ws-path-"));
const ws = path.join(root, "ws");
fs.mkdirSync(path.join(ws, "src"), { recursive: true });
fs.writeFileSync(path.join(ws, "src", "a.txt"), "a");

test("paths inside the workspace become relative; outside ones stay as they were", () => {
  assert.equal(workspaceRelative(ws, path.join(ws, "src", "a.txt")), path.join("src", "a.txt"));
  assert.equal(workspaceRelative(ws, path.join("src", "a.txt")), path.join("src", "a.txt"), "already relative");
  const outside = path.join(root, "other.txt");
  assert.equal(workspaceRelative(ws, outside), outside);
  assert.equal(workspaceRelative(ws, ""), "");
  // 工作区不存在（只是一段文字）也照样按字面算
  const fake = path.resolve(path.sep, "no-such-dir", "site");
  assert.equal(workspaceRelative(fake, path.join(fake, "b.txt")), "b.txt");
});

test("a workspace opened through a link still matches the real paths the agent reports", () => {
  // macOS 的临时目录 /var/... 实际是 /private/var/...：Codex 报回的是真实路径
  const via = path.join(root, "ws-link");
  try {
    fs.symlinkSync(ws, via, "junction");
  } catch {
    return; // 这台机器建不了链接就跳过
  }
  try {
    assert.equal(workspaceRelative(via, path.join(fs.realpathSync.native(ws), "src", "a.txt")), path.join("src", "a.txt"));
    // 反过来：工作区是真实路径，Agent 写的是经过链接的路径
    assert.equal(workspaceRelative(ws, path.join(via, "src", "a.txt")), path.join("src", "a.txt"));
    // 文件已经被删了（「删除」类改动）也能认出来
    assert.equal(workspaceRelative(via, path.join(fs.realpathSync.native(ws), "src", "gone.txt")), path.join("src", "gone.txt"));
    // 经过链接跳到工作区外面的照样不算
    assert.equal(workspaceRelative(via, path.join(root, "other.txt")), path.join(root, "other.txt"));
  } finally {
    fs.rmSync(via, { recursive: true, force: true });
  }
});

after(() => fs.rmSync(root, { recursive: true, force: true }));
