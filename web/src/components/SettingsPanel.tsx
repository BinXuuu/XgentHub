import { useEffect, useState } from "react";
import type { NavView } from "./NavRail";
import { BarChart3, Bell, ChevronRight, Database, Download, FolderGit2, Library, History, LogOut, Monitor, Moon, RefreshCw, Settings2, Smartphone, Sun, Zap, HardDrive, type LucideIcon } from "lucide-react";
import { api, UNAUTHORIZED_EVENT } from "../api/client";
import type { DataBackupList, LeftoverWorktree, MaintenanceSettings, NotificationPreferences, StorageReport, UpdateInfo } from "../api/types";
import { copyText } from "../utils/clipboard";
import { useThemePreference } from "../hooks/useTheme";
import { alertDialog, confirmDialog, errorDialog } from "../utils/dialog";
import { rememberNotificationPreferences } from "../utils/notificationPreferences";
import { isDesktopApp, notificationsSupported, useNotificationSetting } from "../utils/systemNotifications";
import type { ThemePreference } from "../utils/theme";
import { UpdateCenter } from "./UpdateCenter";
import { NotificationPanel, useUnreadNotifications } from "./NotificationCenter";
import { PhoneAccess } from "./PhoneAccess";
import { NotificationChannels } from "./NotificationChannels";

interface Props {
  /** 打开配置中心（环境自检、迁移、开机启动这些一次性的安装设置）。 */
  onOpenSetup: () => void;
  /** 消息记录里点一条：打开对应任务。 */
  onOpenTask?: (taskId: string) => void;
  /** 手机上底部导航只放常用的几页，「资源」「用量」从设置里进。 */
  onNavigate?: (view: NavView) => void;
}

const THEME_OPTIONS: { value: ThemePreference; label: string; icon: LucideIcon }[] = [
  { value: "light", label: "亮色", icon: Sun },
  { value: "dark", label: "暗色", icon: Moon },
  { value: "system", label: "跟随系统", icon: Monitor },
];

const NOTIFY_OPTIONS: { key: keyof NotificationPreferences; label: string; hint: string }[] = [
  { key: "attention", label: "需要你处理", hint: "Agent 等你批准命令、任务转人工复核" },
  { key: "done", label: "任务完成", hint: "任务做完或进入复核" },
  { key: "failed", label: "任务失败", hint: "任务出错停下" },
  { key: "progress", label: "其它进度", hint: "任务被停止、子任务派发、转交、自动重试" },
];

function formatTime(value: string): string {
  return new Date(value).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** 备份目录名里带着原因：startup / daily / manual …，翻成大白话。 */
function backupReason(name: string): string {
  if (name.includes("-before-restore")) return "恢复前自动备份";
  if (name.includes("-manual")) return "手动备份";
  if (name.includes("-startup")) return "启动时自动备份";
  if (name.includes("-daily")) return "每天自动备份";
  return "备份";
}

function SettingsSection({ icon: Icon, title, desc, children }: { icon: LucideIcon; title: string; desc: string; children: React.ReactNode }) {
  return (
    <section className="resource-panel settings-section">
      <div className="settings-section-head">
        <Icon size={18} aria-hidden="true" />
        <div>
          <h3>{title}</h3>
          <span>{desc}</span>
        </div>
      </div>
      {children}
    </section>
  );
}

/** Agent 干活时不让电脑睡眠、服务重启后自动接着做。存在服务端，所有设备共用。 */
function RunSection() {
  const [settings, setSettings] = useState<MaintenanceSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = () =>
      api
        .getMaintenanceSettings()
        .then((value) => {
          setSettings(value);
          setError(null);
        })
        .catch((err) => setError((err as Error).message));
    void load();
    const timer = window.setInterval(load, 15_000);
    return () => window.clearInterval(timer);
  }, []);

  async function toggle(key: "keepAwake" | "resumeAfterRestart", value: boolean) {
    setSaving(true);
    try {
      setSettings(await api.updateMaintenanceSettings({ [key]: value }));
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const status = settings?.keepAwakeStatus;
  const awakeHint = !settings
    ? ""
    : status?.error
      ? `没能阻止睡眠：${status.error}`
      : status?.active
        ? `现在有 ${status.busyTasks} 个任务在跑，正在阻止电脑睡眠。`
        : "现在没有任务在跑，电脑可以正常睡眠。";

  return (
    <SettingsSection icon={Zap} title="运行" desc="让 Agent 不被电脑睡眠、服务重启打断。所有设备共用这份设置。">
      {error && <div className="settings-error">{error}</div>}
      <div className="settings-row">
        <div>
          <strong>Agent 干活时不让电脑睡眠</strong>
          <span>有任务在跑或等你审批时，电脑不会自动睡眠，屏幕照常可以关。合上笔记本盖子、手动点睡眠照样会睡。{awakeHint && <em className="settings-inline-status">{awakeHint}</em>}</span>
        </div>
        <label className="settings-switch">
          <input
            type="checkbox"
            aria-label="Agent 干活时不让电脑睡眠"
            checked={settings?.keepAwake ?? true}
            disabled={!settings || saving}
            onChange={(event) => void toggle("keepAwake", event.target.checked)}
          />
          <i />
        </label>
      </div>
      <div className="settings-row">
        <div>
          <strong>服务重启后自动接着做</strong>
          <span>更新、崩溃或电脑重启后，Xgent 再打开时，给做到一半被打断的任务（24 小时内的）发一句「接着做」，Agent 会先看工作区现状再继续。会花 token，所以默认关。</span>
        </div>
        <label className="settings-switch">
          <input
            type="checkbox"
            aria-label="服务重启后自动接着做"
            checked={settings?.resumeAfterRestart ?? false}
            disabled={!settings || saving}
            onChange={(event) => void toggle("resumeAfterRestart", event.target.checked)}
          />
          <i />
        </label>
      </div>
    </SettingsSection>
  );
}

const STORAGE_LABELS: Record<StorageReport["items"][number]["key"], { label: string; hint: string }> = {
  database: { label: "数据库", hint: "任务、聊天、过程记录都在这里。删掉的东西空出来的地方要整理一下才会还给硬盘" },
  snapshots: { label: "撤回快照", hint: "每一轮开始前给工作区拍的快照，用来撤回 Agent 的改动" },
  attachments: { label: "图片附件", hint: "发给 Agent 的图片" },
  backups: { label: "数据备份", hint: "每天自动备份，只留最近 14 份" },
  worktrees: { label: "单独分支目录", hint: "任务各自的分支文件夹，删任务时一起删" },
};

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** Xgent 自己的数据占了多少地方，能清的给按钮。打开设置时才去数，文件多时要一两秒。 */
function StorageSection() {
  const [report, setReport] = useState<StorageReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    api
      .getStorageReport()
      .then(setReport)
      .catch((err) => setError((err as Error).message));
  }, []);

  async function cleanup(target: "snapshots" | "attachments" | "database") {
    const confirmText: Record<typeof target, [string, string]> = {
      snapshots: ["清理撤回快照？", "7 天前的撤回快照会删掉，那些轮次就不能再撤回了。最近 7 天的都留着。"],
      attachments: [
        "删掉没用到的附件？",
        `${report?.unusedAttachments.files ?? 0} 个图片已经没有任何对话在用了（比如任务删掉了），会删掉。刚上传还没发出去的不会动。`,
      ],
      database: ["整理数据库？", "把删掉的东西空出来的地方还给硬盘。数据不会少，可能要几秒，这期间 Xgent 会卡一下。"],
    };
    const [title, body] = confirmText[target];
    if (!(await confirmDialog(body, { title, confirmText: target === "database" ? "整理" : "删除", danger: target !== "database" }))) return;
    setBusy(target);
    setResult(null);
    try {
      const response = await api.cleanupStorage(target, target === "snapshots" ? 7 : undefined);
      setReport(response.report);
      setResult(`${response.message}${response.freedBytes > 0 ? `，腾出 ${formatBytes(response.freedBytes)}` : ""}。`);
    } catch (err) {
      void errorDialog(err, "没清理成功");
    } finally {
      setBusy(null);
    }
  }

  const actions: Partial<Record<StorageReport["items"][number]["key"], { target: "snapshots" | "attachments" | "database"; label: string; disabled?: boolean }>> = {
    database: { target: "database", label: "整理" },
    snapshots: { target: "snapshots", label: "只留 7 天" },
    attachments: { target: "attachments", label: report?.unusedAttachments.files ? `删掉没用到的 ${report.unusedAttachments.files} 个` : "没有可删的", disabled: !report?.unusedAttachments.files },
  };

  return (
    <SettingsSection icon={HardDrive} title="存储" desc={report ? `Xgent 自己的数据一共 ${formatBytes(report.totalBytes)}，放在 ${report.dataDir}。只清理这里面的东西，不碰工作区文件。` : "Xgent 自己的数据占了多少地方。"}>
      {error && <div className="settings-error">{error}</div>}
      {!report && !error && <div className="settings-muted">正在统计…</div>}
      {result && (
        <div className="settings-ok" role="status">
          {result}
        </div>
      )}
      {report && (
        <ul className="settings-storage-list">
          {report.items.map((item) => {
            const meta = STORAGE_LABELS[item.key];
            const action = actions[item.key];
            return (
              <li key={item.key}>
                <div>
                  <strong>
                    {meta.label}
                    <span className="settings-storage-size">
                      {item.partial ? "超过 " : ""}
                      {formatBytes(item.bytes)}
                    </span>
                  </strong>
                  <span>{meta.hint}</span>
                </div>
                {action && (
                  <button className="btn btn-sm" type="button" disabled={Boolean(busy) || action.disabled} onClick={() => void cleanup(action.target)}>
                    {busy === action.target ? "正在清理…" : action.label}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </SettingsSection>
  );
}

/** 删任务时因为有没提交的改动而留下来的单独分支目录：只有有的时候才显示。 */
function LeftoverWorktreesSection() {
  const [items, setItems] = useState<LeftoverWorktree[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const load = () => api.listLeftoverWorktrees().then(setItems).catch(() => setItems([]));
  useEffect(() => {
    void load();
  }, []);

  async function remove(item: LeftoverWorktree) {
    const changes = item.changedFiles ? `里面还有 ${item.changedFiles} 个没提交的改动，会一起删掉，删了找不回来。` : "";
    const branch = item.branch ? `分支 ${item.branch} 会保留，提交过的内容都还在。` : "";
    if (!(await confirmDialog(`${changes}${branch}`, { title: "删除这个留下的目录？", confirmText: "删除", danger: true }))) return;
    setBusy(item.name);
    try {
      await api.deleteLeftoverWorktree(item.name);
      await load();
    } catch (err) {
      void errorDialog(err, "没有删掉");
    } finally {
      setBusy(null);
    }
  }

  if (!items.length) return null;
  return (
    <SettingsSection
      icon={FolderGit2}
      title="留下的单独分支目录"
      desc="删任务时，单独分支目录里还有没提交的改动，目录就先留着没删。需要的话按路径去拿改动，不要了就删掉。"
    >
      <ul className="settings-worktree-list">
        {items.map((item) => (
          <li key={item.name}>
            <div className="settings-worktree-info">
              <strong>{item.branch ?? "（读不出分支）"}</strong>
              <span>
                {item.changedFiles == null ? "读不出改动" : item.changedFiles ? `${item.changedFiles} 个没提交的改动` : "没有没提交的改动"} · {new Date(item.modifiedAt).toLocaleString()}
              </span>
              <code>{item.path}</code>
            </div>
            <div className="settings-actions">
              <button
                className="btn btn-sm"
                type="button"
                onClick={() => {
                  void copyText(item.path).then((ok) => setCopied(ok ? item.name : null));
                }}
              >
                {copied === item.name ? "已复制" : "复制路径"}
              </button>
              <button className="btn btn-sm btn-danger" type="button" disabled={busy === item.name} onClick={() => void remove(item)}>
                {busy === item.name ? "正在删…" : "删除"}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </SettingsSection>
  );
}

/** 「设置」页：外观、消息通知、版本与更新、数据备份、登录，放在一处。 */
export function SettingsPanel({ onOpenSetup, onOpenTask, onNavigate }: Props) {
  const [category, setCategory] = useState("general");
  const [unreadMessages] = useUnreadNotifications();
  const [showMessages, setShowMessages] = useState(false);
  const app = isDesktopApp();
  const { preference, setPreference } = useThemePreference();
  const browserNotify = useNotificationSetting();

  const [prefs, setPrefs] = useState<NotificationPreferences | null>(null);
  const [prefsError, setPrefsError] = useState<string | null>(null);
  const [savingPrefs, setSavingPrefs] = useState(false);

  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [showUpdate, setShowUpdate] = useState(false);

  const [backups, setBackups] = useState<DataBackupList | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const [requiresToken, setRequiresToken] = useState(false);

  async function checkUpdate(force = false) {
    setChecking(true);
    try {
      setUpdate(await api.getUpdateInfo(force));
    } catch {
      // 查不到就先显示「—」
    } finally {
      setChecking(false);
    }
  }

  async function loadBackups() {
    try {
      setBackups(await api.listDataBackups());
      setBackupError(null);
    } catch (err) {
      setBackupError((err as Error).message);
    }
  }

  useEffect(() => {
    if (category !== "notifications") return;
    api
      .getNotificationPreferences()
      .then((value) => {
        setPrefs(value);
        rememberNotificationPreferences(value);
      })
      .catch((err) => setPrefsError((err as Error).message));
  }, [category]);

  useEffect(() => {
    if (category === "updates") void checkUpdate();
    if (category === "storage") void loadBackups();
    if (category !== "access") return;
    api
      .getSession()
      .then((session) => setRequiresToken(session.requiresToken))
      .catch(() => undefined);
  }, [category]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2400);
    return () => window.clearTimeout(timer);
  }, [notice]);

  async function togglePref(key: keyof NotificationPreferences, on: boolean) {
    if (!prefs) return;
    setPrefs({ ...prefs, [key]: on });
    setSavingPrefs(true);
    try {
      const saved = await api.updateNotificationPreferences({ [key]: on });
      setPrefs(saved);
      rememberNotificationPreferences(saved);
      setPrefsError(null);
    } catch (err) {
      setPrefs(prefs);
      setPrefsError(`没保存上：${(err as Error).message}`);
    } finally {
      setSavingPrefs(false);
    }
  }

  async function backupNow() {
    setBackingUp(true);
    try {
      const backup = await api.createDataBackup();
      setNotice(`已备份（${formatSize(backup.sizeBytes)}）`);
      await loadBackups();
    } catch (err) {
      void errorDialog(err, "备份没有成功");
    } finally {
      setBackingUp(false);
    }
  }

  const [restoring, setRestoring] = useState<string | null>(null);

  async function restore(name: string, createdAt: string) {
    const when = formatTime(createdAt);
    const ok = await confirmDialog(
      `任务、聊天、知识库、底座、Agent 和 MCP 配置都会变回 ${when} 的样子，这之后新建或改动的会没有（工作区里的文件不受影响）。恢复前会先自动备份一次现在的数据，恢复错了可以再恢复回来。`,
      { title: `恢复到 ${when}？`, confirmText: "恢复", danger: true }
    );
    if (!ok) return;
    setRestoring(name);
    try {
      const result = await api.restoreDataBackup(name);
      await alertDialog(
        `已恢复到 ${when}。现在的数据先存成了「${formatTime(result.safety.createdAt)} 恢复前自动备份」，想撤销就恢复那一份。自定义底座之类的配置要重启一次 Xgent 才完全生效。页面马上刷新。`,
        { title: "恢复好了", tone: "success" }
      );
      window.location.reload();
    } catch (err) {
      void errorDialog(err, "恢复没有成功");
      await loadBackups();
    } finally {
      setRestoring(null);
    }
  }

  async function openBackupFolder() {
    try {
      const result = await api.openSystemPath({ kind: "backups" });
      if (!result.ok) throw new Error(result.stderr || result.stdout || "打不开备份文件夹");
    } catch (err) {
      void errorDialog(err, "打不开备份文件夹");
    }
  }

  async function logout() {
    if (!(await confirmDialog("退出后要重新输入访问令牌才能进来。正在跑的任务不受影响。", { title: "退出登录？", confirmText: "退出登录" }))) return;
    try {
      await api.logout();
    } finally {
      window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    }
  }

  const browserHint = app
    ? "应用版的通知由应用自己弹，总开关在应用的「设置 → 常规」里（标题栏齿轮或托盘菜单）。下面选的类别对应用版也生效。"
    : !notificationsSupported()
      ? "这个地址弹不了系统通知：浏览器只在 https 或 localhost 下允许。用局域网 IP 打开时，页面里的提示和提示音照常有。"
      : browserNotify.permission === "denied"
        ? "浏览器拦截了这个网站的通知：点地址栏左边的图标，把「通知」改成允许，再回来刷新。"
        : browserNotify.enabled && browserNotify.permission === "default"
          ? "还差一步：点一下开关，浏览器问的时候选「允许」。"
          : "只管这个浏览器弹不弹；页面在前台时不弹。";

  const installer = update?.mode === "installer";
  const hasUpdate = Boolean(update?.available && update.mode !== "dev");
  const latestBackup = backups?.backups[0];

  return (
    <div className="resource-center settings-page">
      <header className="resource-hero">
        <div>
          <div className="dashboard-kicker">设置</div>
          <h1>Xgent Hub 设置</h1>
          <p>
            外观、通知、版本和数据备份。底座、Agent、工作区这些在各自的页面里配置；新电脑的初始化在「配置中心」。
            {app && " 应用本身的设置（开机自启、关窗口时、界面大小、手机访问）在窗口右上角的齿轮里（Ctrl+,）。"}
          </p>
        </div>
        <button className="btn" type="button" onClick={onOpenSetup}>
          <Settings2 size={14} />
          打开配置中心
        </button>
      </header>

      {notice && (
        <div className="settings-notice" role="status">
          {notice}
        </div>
      )}

      {/* 窗口宽时分左右两栏，窄时上下排成一栏 */}
      {onNavigate && (
        <nav className="settings-more" aria-label="更多页面">
          {[
            { view: "knowledge" as NavView, icon: Library, label: "资源", desc: "知识库、Skill、工具、MCP、推荐" },
            { view: "usage" as NavView, icon: BarChart3, label: "用量", desc: "各 Agent、各模型用了多少 token" },
          ].map((item) => (
            <button key={item.view} type="button" className="settings-more-item" onClick={() => onNavigate(item.view)}>
              <item.icon size={18} aria-hidden="true" />
              <span>
                <strong>{item.label}</strong>
                <small>{item.desc}</small>
              </span>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          ))}
        </nav>
      )}
      <div className="settings-layout">
      <nav className="settings-category-nav" aria-label="设置分类">
        {[
          { id: "general", label: "通用与外观", icon: Sun, hint: "主题与显示" },
          { id: "notifications", label: "消息通知", icon: Bell, hint: "提醒方式与渠道连接" },
          { id: "runtime", label: "运行设置", icon: Zap, hint: "防止睡眠与任务恢复" },
          { id: "storage", label: "存储与备份", icon: Database, hint: "空间管理与数据恢复" },
          { id: "access", label: "访问与安全", icon: Smartphone, hint: "手机访问与登录" },
          { id: "updates", label: "版本与更新", icon: RefreshCw, hint: "当前版本与升级" },
        ].map(item => <button key={item.id} type="button" className={category === item.id ? "active" : ""} aria-current={category === item.id ? "page" : undefined} onClick={() => setCategory(item.id)}><item.icon size={17} /><span><strong>{item.label}</strong><small>{item.hint}</small></span></button>)}
      </nav>
      <div className="settings-category-content" key={category}>
      {category === "general" && <>
      <SettingsSection icon={Sun} title="外观" desc="选「跟随系统」时，Windows 或手机切到深色模式，这里也跟着变。只记在这个浏览器（或应用）里。">
        <div className="settings-choice" role="radiogroup" aria-label="主题">
          {THEME_OPTIONS.map((option) => {
            const Icon = option.icon;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={preference === option.value}
                className={preference === option.value ? "on" : ""}
                onClick={() => setPreference(option.value)}
              >
                <Icon size={15} aria-hidden="true" />
                {option.label}
              </button>
            );
          })}
        </div>
      </SettingsSection>

      </>}
      {category === "notifications" && <>
      <SettingsSection icon={Bell} title="消息通知" desc="后台有事时在屏幕右下角弹系统通知。页面里的提示、提示音和待审批红点不受这里影响。">
        <div className="settings-row">
          <div>
            <strong>
              消息记录
              {unreadMessages > 0 && <span className="settings-badge">{unreadMessages} 条未读</span>}
            </strong>
            <span>弹过的通知都记在这里（电脑上也可以点左下角的铃铛），点一条打开对应的任务。</span>
          </div>
          <button className="btn btn-sm" type="button" data-notification-toggle onClick={() => setShowMessages((value) => !value)}>
            <History size={13} />
            查看消息记录
          </button>
        </div>
        {showMessages && <NotificationPanel onClose={() => setShowMessages(false)} onOpenTask={onOpenTask} />}
        <div className="settings-row">
          <div>
            <strong>{app ? "弹通知的总开关" : "在这个浏览器弹通知"}</strong>
            <span>{browserHint}</span>
          </div>
          {!app && (
            <label className="settings-switch">
              <input
                type="checkbox"
                aria-label="在这个浏览器弹通知"
                checked={browserNotify.enabled && notificationsSupported() && browserNotify.permission !== "denied"}
                disabled={!notificationsSupported() || browserNotify.permission === "denied"}
                onChange={(event) => void browserNotify.setEnabled(event.target.checked)}
              />
              <i />
            </label>
          )}
        </div>
        <div className="settings-subtitle">哪些事要通知（所有设备和应用版共用这份设置）</div>
        {prefsError && <div className="settings-error">{prefsError}</div>}
        <div className="settings-checks">
          {NOTIFY_OPTIONS.map((option) => (
            <label key={option.key} className="settings-check">
              <input
                type="checkbox"
                checked={prefs?.[option.key] ?? true}
                disabled={!prefs || savingPrefs}
                onChange={(event) => void togglePref(option.key, event.target.checked)}
              />
              <span>
                <strong>{option.label}</strong>
                <small>{option.hint}</small>
              </span>
            </label>
          ))}
        </div>
      </SettingsSection>

      <NotificationChannels />
      </>}

      {category === "runtime" && <RunSection />}

      {category === "updates" && <>
      <SettingsSection icon={RefreshCw} title="版本与更新" desc={`更新源：github.com/${update?.repo ?? "…"}。打开页面时会自动检查，之后每 6 小时查一次。`}>
        <div className="settings-row">
          <div>
            <strong>
              当前 v{update?.currentVersion ?? "…"}
              {hasUpdate && <span className="settings-badge">有新版本 v{update?.latestVersion}</span>}
            </strong>
            <span>
              {checking
                ? "正在检查…"
                : update?.error
                  ? update.error
                  : hasUpdate
                    ? installer
                      ? update?.downloadUrl
                        ? "下载新的安装包，双击覆盖安装就行，数据和设置都会保留。"
                        : "到官网下载新的安装包，双击覆盖安装就行，数据和设置都会保留。"
                      : "点「查看更新」看更新内容，一键更新。"
                    : update?.mode === "dev"
                      ? update.modeReason
                      : update?.latestVersion
                        ? "已经是最新版本。"
                        : ""}
            </span>
          </div>
          <div className="settings-actions">
            <button className="btn btn-sm" type="button" disabled={checking} onClick={() => void checkUpdate(true)}>
              <RefreshCw size={13} className={checking ? "spin" : ""} />
              检查更新
            </button>
            {installer && hasUpdate && update?.downloadUrl ? (
              <a className="btn btn-primary btn-sm" href={update.downloadUrl} target="_blank" rel="noreferrer">
                <Download size={13} />
                下载新版
              </a>
            ) : (
              <button className={`btn btn-sm ${hasUpdate ? "btn-primary" : ""}`} type="button" onClick={() => setShowUpdate(true)}>
                {hasUpdate ? "查看更新" : "版本详情"}
              </button>
            )}
          </div>
        </div>
      </SettingsSection>

      </>}
      {category === "storage" && <>
      <StorageSection />
      <LeftoverWorktreesSection />
      <SettingsSection
        icon={Database}
        title="数据备份"
        desc={`任务、聊天、知识库、底座、Agent 和 MCP 配置每天自动备份一次（启动时也备份），保留最近 ${backups?.keep ?? 14} 份，只存在这台电脑上。图片附件不备份。`}
      >
        <div className="settings-row">
          <div>
            <strong>{latestBackup ? `最近一次：${formatTime(latestBackup.createdAt)}（${backupReason(latestBackup.name)}）` : backups ? "还没有备份" : "读取中…"}</strong>
            <span className="settings-path">{backups?.dir ?? ""}</span>
          </div>
          <div className="settings-actions">
            <button className="btn btn-sm" type="button" disabled={backingUp} onClick={() => void backupNow()}>
              {backingUp ? "备份中…" : "马上备份"}
            </button>
            <button className="btn btn-sm" type="button" onClick={() => void openBackupFolder()}>
              打开备份文件夹
            </button>
          </div>
        </div>
        {backupError && <div className="settings-error">读取备份列表失败：{backupError}</div>}
        {backups && backups.backups.length > 0 && (
          <ul className="settings-backup-list">
            {backups.backups.slice(0, 6).map((item) => (
              <li key={item.name}>
                <span>{formatTime(item.createdAt)}</span>
                <span>{backupReason(item.name)}</span>
                <span>{formatSize(item.sizeBytes)}</span>
                <button
                  className="btn btn-ghost btn-sm"
                  type="button"
                  disabled={restoring !== null}
                  onClick={() => void restore(item.name, item.createdAt)}
                  title="把数据恢复到这个时间"
                >
                  {restoring === item.name ? "恢复中…" : "恢复"}
                </button>
              </li>
            ))}
          </ul>
        )}
      </SettingsSection>

      </>}
      {category === "access" && <>
      {app && <SettingsSection icon={Smartphone} title="访问与安全" desc="应用的访问设置在窗口右上角齿轮（Ctrl+,）中管理。"><p className="settings-muted">可以在那里设置浏览器与手机访问、访问令牌和窗口行为。</p></SettingsSection>}
      {/* 桌面版在自己的设置窗口里管「浏览器和手机访问」 */}
      {!app && (
        <SettingsSection icon={Smartphone} title="手机访问" desc="同一个 Wi-Fi 里的手机扫码就能打开 Xgent，不用在手机上输访问令牌。">
          <PhoneAccess />
        </SettingsSection>
      )}

      {requiresToken && !app && (
        <SettingsSection icon={LogOut} title="登录" desc="在别人的电脑或手机上用完，记得退出。">
          <div className="settings-row">
            <div>
              <strong>退出这个浏览器的登录</strong>
              <span>只退出当前这个浏览器，别的设备不受影响。</span>
            </div>
            <button className="btn btn-sm" type="button" onClick={() => void logout()}>
              <LogOut size={13} />
              退出登录
            </button>
          </div>
        </SettingsSection>
      )}

      </>}
      </div>
      </div>

      {showUpdate && <UpdateCenter info={update} checking={checking} onCheck={() => void checkUpdate(true)} onClose={() => setShowUpdate(false)} />}
    </div>
  );
}
