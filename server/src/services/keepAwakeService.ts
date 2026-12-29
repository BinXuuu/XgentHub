import { spawn, type ChildProcess } from "node:child_process";
import { db } from "../db/index.ts";
import { getMaintenanceSettings } from "./maintenanceSettings.ts";
import { PENDING_AUTO_RETRY_SQL } from "./taskFailoverService.ts";

// Agent 干活时不让电脑自动睡眠：有任务在跑（或等审批）就起一个小进程向系统申请「别睡」，没有了就关掉。
// 放在服务端做，不管是应用版、本地桌面壳还是自己启动的服务都管用。
// - Windows：PowerShell 调 SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)，屏幕照常可以关；
// - macOS：caffeinate -i，跟着 Xgent 服务的进程走；
// - Linux：systemd-inhibit（没有就算了）。
// 小进程退出时系统自动撤销这个申请。它自己每 15 秒看一眼 Xgent 服务还在不在，
// 服务被强行结束（任务管理器、崩溃）时也会跟着退出，不会让电脑一直不睡。合上笔记本盖子、手动点睡眠照样会睡。

type Spawner = (command: string, args: string[]) => ChildProcess;

function windowsScript(pid: number): string {
  return [
    "$sig = '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'",
    "$k = Add-Type -MemberDefinition $sig -Name XgentAwake -Namespace XgentAwake -PassThru",
    // 0x80000001 = ES_CONTINUOUS | ES_SYSTEM_REQUIRED；Xgent 服务没了就退出
    `while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { [void]$k::SetThreadExecutionState([uint32]2147483649); Start-Sleep -Seconds 15 }`,
  ].join("; ");
}

export function inhibitorCommand(platform: NodeJS.Platform = process.platform, pid = process.pid): { command: string; args: string[] } | null {
  if (platform === "win32") return { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", windowsScript(pid)] };
  if (platform === "darwin") return { command: "caffeinate", args: ["-i", "-w", String(pid)] };
  if (platform === "linux") {
    return {
      command: "systemd-inhibit",
      args: ["--what=idle:sleep", "--who=Xgent Hub", "--why=Agent 正在干活", "--mode=block", "sh", "-c", `while kill -0 ${pid} 2>/dev/null; do sleep 15; done`],
    };
  }
  return null;
}

/** 正在干活的任务数：运行中、等审批、等着自动重试。 */
export function busyTaskCount(): number {
  return (db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE status IN ('running', 'needs_approval') OR id IN (SELECT task_id FROM subtasks WHERE ${PENDING_AUTO_RETRY_SQL})`).get() as { c: number }).c;
}

export class KeepAwake {
  private child: ChildProcess | null = null;
  private since: string | null = null;
  private lastError: string | null = null;
  private timer: NodeJS.Timeout | null = null;

  private readonly spawner: Spawner;

  constructor(spawner: Spawner = (command, args) => spawn(command, args, { stdio: "ignore", windowsHide: true })) {
    this.spawner = spawner;
  }

  /** 按现在有没有任务在跑、开关开没开，决定要不要阻止睡眠。 */
  sync(busy = busyTaskCount(), enabled = getMaintenanceSettings().keepAwake): void {
    if (enabled && busy > 0) this.start();
    else this.stop();
  }

  start(): void {
    if (this.child) return;
    const cmd = inhibitorCommand();
    if (!cmd) {
      this.lastError = "这个系统不支持";
      return;
    }
    try {
      const child = this.spawner(cmd.command, cmd.args);
      child.on("error", (err) => {
        this.lastError = (err as NodeJS.ErrnoException).code === "ENOENT" ? `找不到 ${cmd.command}` : err.message;
        if (this.child === child) {
          this.child = null;
          this.since = null;
        }
      });
      child.on("exit", () => {
        if (this.child === child) {
          this.child = null;
          this.since = null;
        }
      });
      this.child = child;
      this.since = new Date().toISOString();
      this.lastError = null;
    } catch (err) {
      this.lastError = (err as Error).message;
    }
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    this.since = null;
    if (child && child.exitCode === null) child.kill();
  }

  status(): { active: boolean; since: string | null; error: string | null } {
    return { active: Boolean(this.child), since: this.since, error: this.lastError };
  }

  /** 服务启动后开始盯：每 15 秒看一次。 */
  watch(intervalMs = 15_000): void {
    if (this.timer) return;
    const tick = () => {
      try {
        this.sync();
      } catch {
        // 数据库关了（服务正在退出）之类：下次再看
      }
    };
    tick();
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
    process.once("exit", () => this.stop());
  }

  unwatch(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stop();
  }
}

export const keepAwake = new KeepAwake();
