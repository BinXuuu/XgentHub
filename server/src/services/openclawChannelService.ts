import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { config, selfNodeEnv } from "../config.ts";
import { resolveCliBinary, spawnCli, killProcessTree } from "../adapters/winSpawn.ts";

type QrKind = "wechat" | "whatsapp";
const channelId = (kind: QrKind) => kind === "wechat" ? "openclaw-weixin" : "whatsapp";
export interface ChannelLogin { kind: QrKind; state: "waiting" | "finished" | "failed" | "cancelled"; qrText: string | null; message: string }
const logins = new Map<QrKind, { child: ChildProcess; status: ChannelLogin; output: string; timer: ReturnType<typeof setTimeout> }>();
function cli(args: string[]) {
  const resolved = resolveCliBinary(config.openclaw.bin);
  if (!resolved) throw new Error("未找到 OpenClaw，请先在配置中心安装并配置 OpenClaw");
  const entry = /\.[cm]?js$/i.test(resolved) ? resolved : path.join(path.dirname(resolved), "node_modules", "openclaw", "openclaw.mjs");
  return fs.existsSync(entry)
    ? spawn(process.execPath, [entry, ...args], { windowsHide: true, env: selfNodeEnv(), stdio: ["pipe", "pipe", "pipe"] })
    : spawnCli(config.openclaw.bin, args, { windowsHide: true });
}
function run(args: string[], timeout = 25000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = cli(args); let output = ""; const timer = setTimeout(() => { killProcessTree(child); reject(new Error("OpenClaw 请求超时，请检查 Gateway 是否运行")); }, timeout);
    child.stdin?.end(); child.stdout?.on("data", chunk => { output = (output + chunk.toString()).slice(-250000); });
    child.on("error", () => { clearTimeout(timer); reject(new Error("无法启动 OpenClaw")); });
    child.on("close", code => { clearTimeout(timer); code === 0 ? resolve(output) : reject(new Error("OpenClaw 调用失败，请检查渠道插件、Gateway 和账号连接状态")); });
  });
}
export function extractTerminalQr(text: string): string | null {
  const clean = text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
  const blocks = clean.match(/(?:^[ \t]*[█▄▀ ▓▒░]{12,}[ \t]*\r?\n){8,}/gm);
  return blocks?.at(-1)?.trimEnd() ?? null;
}
export function getChannelLogin(kind: QrKind): ChannelLogin {
  return logins.get(kind)?.status ?? { kind, state: "cancelled", qrText: null, message: "点击扫码连接，使用本机 OpenClaw 的渠道登录流程" };
}
export function cancelChannelLogin(kind: QrKind): ChannelLogin {
  const session = logins.get(kind);
  if (session?.status.state === "waiting") { session.status = { kind, state: "cancelled", qrText: null, message: "已停止等待扫码，已保存的登录不受影响" }; clearTimeout(session.timer); killProcessTree(session.child); }
  return getChannelLogin(kind);
}
export function startChannelLogin(kind: QrKind, account?: string): ChannelLogin {
  if (logins.get(kind)?.status.state === "waiting") return getChannelLogin(kind);
  if (account && !/^[A-Za-z0-9._@-]{1,128}$/.test(account)) throw new Error("OpenClaw 账号 ID 格式不正确");
  // This invokes only the selected channel. No auto-install, logout or account replacement.
  const child = cli(["channels", "login", "--channel", channelId(kind), ...(account ? ["--account", account] : [])]);
  const status: ChannelLogin = { kind, state: "waiting", qrText: null, message: "正在向 OpenClaw 请求二维码…" };
  const session = { child, status, output: "", timer: setTimeout(() => {
    session.status = { kind, state: "failed", qrText: null, message: "扫码等待超时，请重试。若未出现二维码，请检查对应渠道插件和网络连接。" }; killProcessTree(child);
  }, 180000) };
  logins.set(kind, session); session.timer.unref(); child.stdin?.end();
  const receive = (chunk: Buffer) => {
    session.output = (session.output + chunk.toString()).slice(-80000);
    const qr = extractTerminalQr(session.output);
    if (qr) { session.status.qrText = qr; session.status.message = "请用手机扫描二维码，并在手机上确认；完成后刷新连接状态。"; }
  };
  child.stdout?.on("data", receive); child.stderr?.on("data", receive);
  child.on("error", () => { clearTimeout(session.timer); session.status = { kind, state: "failed", qrText: null, message: "无法启动 OpenClaw，请检查安装路径" }; });
  child.on("close", code => {
    clearTimeout(session.timer); if (session.status.state !== "waiting") return;
    session.status = { kind, state: code === 0 ? "finished" : "failed", qrText: null,
      message: code === 0 ? "OpenClaw 登录流程已完成，请刷新连接状态核对；扫码连接不等于已开启通知。" : /unknown channel|not supported|not installed|not available/i.test(session.output) ? "当前 OpenClaw 没有可用的渠道插件，请先在 OpenClaw 安装或启用该渠道。" : "扫码连接失败，请检查渠道插件、网络和 Gateway，再重新扫码。" };
  });
  return status;
}
export async function openclawChannelStatus() {
  const output = await run(["channels", "status", "--json"]);
  let value: any;
  // Plugins may print an informational prefix before the JSON document.
  for (let i = output.indexOf("{"); i >= 0; i = output.indexOf("{", i + 1)) { try { value = JSON.parse(output.slice(i)); break; } catch {} }
  if (!value) throw new Error("OpenClaw 没有返回可识别的渠道状态");
  return (["wechat", "whatsapp"] as const).map(kind => {
    const id = channelId(kind); const accounts = value.channelAccounts?.[id];
    const all: any[] = Array.isArray(accounts) ? accounts : accounts && typeof accounts === "object" ? Object.values(accounts) : [];
    if (!all.length && value.channels?.[id]) all.push(value.channels[id]);
    return { kind, accounts: all.map(a => ({ account: String(a.accountId ?? "default"), configured: a.configured === true, linked: typeof a.linked === "boolean" ? a.linked : null, connected: typeof a.connected === "boolean" ? a.connected : null, running: a.running === true })) };
  });
}
export async function sendOpenclawChannelMessage(kind: QrKind, values: Record<string, string>, text: string) {
  const args = ["message", "send", "--channel", channelId(kind), "--target", values.target, "--message", text, "--json"];
  if (values.account) args.push("--account", values.account);
  await run(args);
}
