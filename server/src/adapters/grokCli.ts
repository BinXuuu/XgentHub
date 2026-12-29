import os from "node:os";
import path from "node:path";
import { config } from "../config.ts";
import fs from "node:fs";
import { cliAvailable, killProcessTree, spawnCli } from "./winSpawn.ts";
import type { AgentAccountInfo, ModelOption } from "../types.ts";

export type GrokKind = "grok-build" | "grok-bot";
export const grokBin = (kind: GrokKind) => kind === "grok-build" ? config.grokBuild.bin : config.grokBot.bin;

/** Use the CLI's public output; never load or decrypt desktop credentials in Xgent. */
export function runGrokCli(kind: GrokKind, args: string[], options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) { reject(new Error("已停止")); return; }
    let bin = grokBin(kind);
    // npm's PowerShell shim is unpacked by spawnCli into a direct Node invocation.
    // cmd.exe cannot preserve multiline prompts (or their trailing options).
    if (process.platform === "win32" && /\.cmd$/i.test(bin)) {
      const ps1 = bin.replace(/\.cmd$/i, ".ps1");
      if (fs.existsSync(ps1)) bin = ps1;
      else if (args.some(arg => /[\r\n]/.test(arg))) { reject(new Error("多行 Grok 任务请使用不带扩展名的 gbot 命令或 npm 生成的 gbot.ps1 路径")); return; }
    }
    const child = spawnCli(bin, args, { cwd: os.homedir() });
    let stdout = "", stderr = "", failure = "";
    const abort = () => { failure = "已停止"; killProcessTree(child); };
    const timer = setTimeout(() => { failure = "CLI 查询超时"; killProcessTree(child); }, options.timeoutMs ?? 30_000);
    options.signal?.addEventListener("abort", abort, { once: true });
    child.stdin?.on("error", () => {});
    child.stdin?.end();
    child.stdout?.on("data", chunk => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 2_000_000) { failure = "CLI 返回内容过大"; killProcessTree(child); }
    });
    child.stderr?.on("data", chunk => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); });
    const cleanup = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); };
    child.on("error", error => { cleanup(); reject(new Error(`无法启动 ${kind} CLI：${error.message}`)); });
    child.on("close", code => {
      cleanup();
      if (failure) { reject(new Error(failure)); return; }
      if (code === 0) { resolve(stdout.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").trim()); return; }
      if (kind === "grok-bot" && /requires an Ultra subscription|Premium self-serve team seat/i.test(stdout + stderr)) {
        reject(new Error("Grok Bot 当前账号套餐不支持访问：服务端要求 Ultra 订阅或 Premium 自助团队席位，暂时无法读取 Bot 和额度"));
        return;
      }
      // Do not surface backend response bodies or credentials in CLI errors.
      const auth = /not logged in|unauthenticated|sign.?in|credentials|session|auth|401|403/i.test(stderr + stdout);
      reject(new Error(auth ? `${kind} 尚未登录或登录已失效，请在账号区重新登录` : `${kind} CLI 执行失败（退出码 ${code}），请运行诊断检查桌面端、网络及 CLI 版本`));
    });
  });
}

export async function grokJson(kind: GrokKind, args: string[], options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<any> {
  const text = await runGrokCli(kind, args, options);
  try { return JSON.parse(text); } catch { throw new Error(`${kind} CLI 没有返回有效 JSON，请更新 CLI 后重试`); }
}

interface LoginState { bin: string; checkedAt: number; loggedIn: boolean; email: string | null; bots: ModelOption[]; issue: string | null; }
const states: Record<GrokKind, LoginState> = {
  "grok-build": { bin: "", checkedAt: 0, loggedIn: false, email: null, bots: [], issue: null },
  "grok-bot": { bin: "", checkedAt: 0, loggedIn: false, email: null, bots: [], issue: null },
};
const pending = new Map<GrokKind, Promise<void>>();

export function parseGrokBots(value: unknown): ModelOption[] {
  if (!Array.isArray(value)) throw new Error("Grok Bot 没有返回有效 Bot 列表");
  return value.flatMap(bot => bot && typeof bot.id === "string" && typeof bot.name === "string"
    ? [{ id: bot.id, label: bot.name, ...(typeof bot.title === "string" && bot.title ? { description: bot.title } : {}) }] : []);
}

export async function refreshGrokLogin(kind: GrokKind, force = false): Promise<void> {
  const state = states[kind];
  if (pending.has(kind)) return pending.get(kind);
  if (!force && state.bin === grokBin(kind) && Date.now() - state.checkedAt < 30_000) return;
  // 查完才换上新结果：查的这几秒里页面照旧显示上次的，不会先变成「未登录」
  const next: LoginState = { bin: grokBin(kind), checkedAt: 0, loggedIn: false, email: null, bots: [], issue: null };
  const job = (async () => {
    if (!cliAvailable(next.bin)) return;
    try {
      if (kind === "grok-build") {
        const info = await grokJson(kind, ["whoami", "--format", "json"]);
        next.loggedIn = info.isAuthenticated === true;
        const email = info.userInfo?.email ?? info.email ?? info.user?.email;
        next.email = next.loggedIn && typeof email === "string" ? email : null;
        if (!next.loggedIn) next.issue = "Grok Build CLI 尚未登录；桌面版登录需要另做一次 CLI 浏览器授权";
      } else {
        const info = await grokJson(kind, ["doctor", "--json"]);
        if (!info.gatewayAuthPresent && !info.grokBotAppSession?.usable) { next.issue = "未检测到 Grok Bot 桌面登录，请打开桌面版登录后刷新"; return; }
        next.bots = parseGrokBots(await grokJson(kind, ["bots", "list", "--gateway", "--json"]));
        next.loggedIn = true;
      }
    } catch (error) { next.issue = (error as Error).message; }
  })().finally(() => { states[kind] = { ...next, checkedAt: Date.now() }; pending.delete(kind); });
  pending.set(kind, job);
  return job;
}

export const ensureGrokLoginsChecked = () => Promise.all([refreshGrokLogin("grok-build"), refreshGrokLogin("grok-bot")]);
export const grokLoggedIn = (kind: GrokKind) => states[kind].bin === grokBin(kind) && states[kind].loggedIn;
export const grokBots = () => [...states["grok-bot"].bots];
export const grokLoginIssue = (kind: GrokKind) => states[kind].issue;

export function grokAccount(kind: GrokKind): AgentAccountInfo {
  const state = states[kind];
  if (cliAvailable(grokBin(kind))) void refreshGrokLogin(kind);
  return {
    id: kind, name: "默认账号", isDefault: true, supportsMultiple: false,
    home: kind === "grok-build" ? path.join(os.homedir(), ".grok")
      : process.platform === "win32" ? path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Grok Bot")
        : process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support", "Grok Bot")
          : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "Grok Bot"),
    loggedIn: grokLoggedIn(kind), checking: !state.checkedAt && cliAvailable(grokBin(kind)), authMode: grokLoggedIn(kind) ? "grok" : null,
    email: state.email, plan: null, apiKeyHint: null, baseUrl: null,
    statusMessage: state.issue,
  };
}
