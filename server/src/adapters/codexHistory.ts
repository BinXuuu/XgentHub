// Codex 的旧对话，给「接上旧对话」用：列表和内容都走 `codex app-server` 自带的接口，不解析它的文件。
// 这里只读；接着聊时用 thread/fork 复制一份，原对话不动。
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.ts";
import { codexEnvForHome } from "../services/codexAccountService.ts";
import { capMessages, cleanUserText, conversationTitle, IMPORT_MESSAGE_LIMIT, isInsideFolder } from "./conversationText.ts";
import { StdioRpc } from "./jsonRpcStdio.ts";
import type { ConversationSource, PastConversation, PastMessage } from "./types.ts";
import { killProcessTree, spawnCli } from "./winSpawn.ts";

const REQUEST_MS = 30_000;
const LIST_LIMIT = 50;
/** 只列用户自己聊的那几类；exec 是脚本跑的，子 Agent 的对话不单独接。 */
const SOURCE_KINDS = ["cli", "vscode", "appServer"];

/** 这个对话的记录还在吗（<账号目录>/sessions/年/月/日/rollout-…-<编号>.jsonl，旧的压成 .zst）。 */
export function codexHasSession(home: string, threadId: string): boolean {
  if (!threadId || path.basename(threadId) !== threadId) return false;
  try {
    return fs
      .readdirSync(path.join(home, "sessions"), { recursive: true, encoding: "utf8" })
      .some((file) => file.endsWith(`-${threadId}.jsonl`) || file.endsWith(`-${threadId}.jsonl.zst`));
  } catch {
    return false;
  }
}

/** 起一个临时的 app-server 做完就关（不开对话、不调模型）。 */
async function withAppServer<T>(home: string, run: (rpc: StdioRpc) => Promise<T>): Promise<T> {
  const child = spawnCli(config.codex.bin, ["app-server"], { preferCmdShim: true, env: codexEnvForHome(home) });
  const rpc = new StdioRpc(child, "读取 Codex 旧对话");
  let exited = false;
  child.stderr?.resume();
  child.on("error", (error) => rpc.fail(error.message));
  child.on("close", () => {
    exited = true;
    rpc.fail("Codex app-server 提前退出了（版本太老可能没有这个功能，可以 npm i -g @openai/codex 升级）");
  });
  try {
    await rpc.request("initialize", { clientInfo: { name: "xgent_history", version: "1" }, capabilities: { experimentalApi: true } }, REQUEST_MS);
    rpc.notify("initialized");
    return await run(rpc);
  } finally {
    rpc.fail("读取结束");
    child.stdin?.end();
    setTimeout(() => {
      if (!exited) killProcessTree(child);
    }, 1500).unref();
  }
}

/** 从哪个客户端开的。Xgent 自己的任务（originator 以 xgent 开头）返回 null，不用再接一次。 */
function clientName(originator: string): string | null {
  if (originator.startsWith("xgent")) return null;
  if (originator === "Codex Desktop" || originator === "codex_work_desktop") return "桌面版";
  if (originator === "codex_vscode") return "VS Code";
  if (originator.startsWith("codex_cli") || originator.startsWith("codex-tui") || originator.startsWith("codex_tui")) return "终端";
  return "其他";
}

function describe(thread: any, from: string): PastConversation {
  return {
    id: thread.id,
    title: conversationTitle(thread.name || cleanUserText(thread.preview ?? "") || "（没有文字）"),
    updatedAt: new Date((thread.updatedAt ?? thread.createdAt ?? 0) * 1000).toISOString(),
    from,
    folder: thread.cwd,
  };
}

/** 能接的对话：用户自己开的、在这个文件夹下、记录文件还在（列表里常有文件已经删掉的）。 */
function usable(thread: any, folder: string): string | null {
  const from = clientName(String(thread.originator ?? ""));
  if (!from || thread.ephemeral || !thread.preview || !isInsideFolder(String(thread.cwd ?? ""), folder)) return null;
  // 旧版 Xgent 跑任务时报的客户端名和桌面版一样，靠它塞进提示词的这句话认出来
  if (String(thread.preview).includes("已为本次任务指定本机工作区")) return null;
  // Codex 会把旧的记录文件压成 .zst，列表里报的还是原来的名字
  if (thread.path && !fs.existsSync(thread.path) && !fs.existsSync(`${thread.path}.zst`)) return null;
  return from;
}

function turnMessages(turn: any): PastMessage[] {
  const at = turn.startedAt ? new Date(turn.startedAt * 1000).toISOString() : "";
  const messages: PastMessage[] = [];
  const replies: any[] = [];
  for (const item of turn.items ?? []) {
    if (item.type === "userMessage") {
      const parts: any[] = item.content ?? [];
      const text = cleanUserText(parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n"));
      if (text) messages.push({ role: "user", content: text, createdAt: at });
      else if (parts.some((part) => part.type === "image" || part.type === "localImage")) messages.push({ role: "user", content: "（图片）", createdAt: at });
    } else if (item.type === "agentMessage" && item.text?.trim()) {
      replies.push(item);
    }
  }
  const reply = replies.filter((item) => item.phase === "final_answer").at(-1) ?? replies.at(-1);
  if (reply) messages.push({ role: "agent", content: reply.text.trim(), createdAt: at });
  return messages;
}

/** home：账号目录（CODEX_HOME），每次现取。 */
export function codexConversations(home: () => string): ConversationSource {
  return {
    list(folder) {
      return withAppServer(home(), async (rpc) => {
        const result: PastConversation[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < 20 && result.length < LIST_LIMIT; page += 1) {
          const response: any = await rpc.request("thread/list", { limit: 100, cursor, sortKey: "updated_at", sourceKinds: SOURCE_KINDS }, REQUEST_MS);
          for (const thread of response.data ?? []) {
            const from = usable(thread, folder);
            if (from) result.push(describe(thread, from));
          }
          cursor = response.nextCursor ?? null;
          if (!cursor) break;
        }
        return result.slice(0, LIST_LIMIT);
      });
    },
    read(folder, id) {
      return withAppServer(home(), async (rpc) => {
        const { thread } = await rpc.request("thread/read", { threadId: id, includeTurns: false }, REQUEST_MS);
        const from = thread && usable(thread, folder);
        if (!from) throw new Error("这个文件夹下找不到这个 Codex 对话");
        // 只取最近几轮的摘要（用户的话 + 最后回复）：有的对话上百 MB，整个读要好几秒
        const turns: any = await rpc.request("thread/turns/list", { threadId: id, limit: IMPORT_MESSAGE_LIMIT / 2, sortDirection: "desc" }, REQUEST_MS);
        const messages = [...(turns.data ?? [])].reverse().flatMap(turnMessages);
        return { ...describe(thread, from), ...capMessages(messages, Boolean(turns.nextCursor)) };
      });
    },
  };
}

/** 复制一份旧对话，返回新对话的 ID（`codex exec` 那条退路没法边接边复制，先复制好再接）。 */
export function forkCodexThread(home: string, threadId: string, cwd: string): Promise<string> {
  return withAppServer(home, async (rpc) => {
    const response = await rpc.request("thread/fork", { threadId, cwd, excludeTurns: true }, REQUEST_MS);
    const id = String(response?.thread?.id ?? "");
    if (!id) throw new Error("Codex 没有返回复制出来的对话 ID");
    return id;
  });
}
