import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { openInDefaultBrowser } from "./browserLogin.ts";

export function openGrokBotLogin(): { opened: boolean; message: string } {
  const candidates = process.platform === "win32" ? [
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs", "Grok Bot", "Grok Bot.exe"),
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Grok Bot", "Grok Bot.exe"),
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Grok Bot", "Grok Bot.exe"),
  ] : [];
  const exe = candidates.find(candidate => fs.existsSync(candidate));
  if (exe || (process.platform === "darwin" && fs.existsSync("/Applications/Grok Bot.app"))) {
    const child = spawn(exe || "open", exe ? [] : ["-a", "Grok Bot"], { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
    return { opened: true, message: "已打开 Grok Bot。请在桌面版完成登录、创建一个 Bot，然后回到 Xgent 点刷新。" };
  }
  const opened = openInDefaultBrowser("https://grok.com/product/download");
  return { opened, message: "已打开官方下载页。请安装 Grok Bot 桌面版并登录、创建一个 Bot，然后回到 Xgent 点刷新。" };
}
