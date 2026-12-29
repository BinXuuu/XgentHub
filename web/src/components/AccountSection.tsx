import { useEffect, useRef, useState } from "react";
import type { AgentDescriptor, BrowserLoginSession } from "../api/types";
import { api } from "../api/client";
import { copyText } from "../utils/clipboard";
import { accountLabel, authModeLabel, CLI_ACCOUNT_KINDS } from "../utils/agentAccount";
import { alertDialog, confirmDialog, errorDialog, promptDialog } from "../utils/dialog";

interface Props {
  agent: AgentDescriptor;
  onAgentsChanged: () => unknown;
  onAgentCreated: (agent: AgentDescriptor) => void;
  onLoginChanged: () => void;
}

const LOGIN_WAIT_MS = 3 * 60 * 1000;

const KIND_LABEL: Partial<Record<AgentDescriptor["kind"], string>> = {
  "grok-build": "Grok Build",
  "grok-bot": "Grok Bot",
  "doubao-cli": "豆包 CLI",
  codex: "Codex",
  "claude-code": "Claude Code",
  antigravity: "Antigravity",
  codebuddy: "WorkBuddy",
  "deepseek-harness": "DeepSeek",
  "ark-cli": "火山方舟",
};

/** 默认账号跟谁共用一份登录。 */
const SHARED_NOTE: Partial<Record<AgentDescriptor["kind"], string>> = {
  "grok-build": "和终端里的 grok 共用一份登录",
  "grok-bot": "和 Grok Bot 桌面版共用一份登录",
  "doubao-cli": "和终端里的 doubao 共用一份登录",
  codex: "和 Codex 桌面版、终端里的 codex 共用一份登录",
  "claude-code": "和终端里的 claude 共用一份登录",
  codebuddy: "和终端里的 codebuddy 共用一份登录",
  "deepseek-harness": "和 DeepSeek Harness 桌面版共用一份登录",
  "ark-cli": "和终端里的 arkcli 共用一份登录",
};

function signature(agent: AgentDescriptor): string {
  const account = agent.account;
  return account ? `${account.loggedIn}|${account.authMode}|${account.email}|${account.apiKeyHint}|${account.baseUrl}|${account.accessIssue?.code}|${account.accessIssue?.observedAt}` : "";
}

/**
 * 账号：显示这个 Agent 登录的是哪个账号，登录 / 退出 / 改名，以及再添加一个账号。
 * Codex、Claude Code 每个账号是一个独立的配置目录，登录、模型、额度、会话记录都分开；
 * Antigravity 的登录在系统凭据里，一台电脑只能有一个账号，这里只显示并提供打开 agy 去登录。
 */
export function AccountSection({ agent, onAgentsChanged, onAgentCreated, onLoginChanged }: Props) {
  const account = agent.account!;
  const kind = agent.kind;
  const kindLabel = KIND_LABEL[kind] ?? agent.name;
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [waitingSince, setWaitingSince] = useState<number | null>(null);
  const loginSignature = useRef(signature(agent));
  const [login, setLogin] = useState<BrowserLoginSession | null>(null);
  const [loginCode, setLoginCode] = useState("");
  const [loginPollError, setLoginPollError] = useState<string | null>(null);
  const loginActive = Boolean(login && !["succeeded", "failed", "cancelled"].includes(login.status));

  // 「网址 + 浏览器」式登录：每 1.5 秒看一次进度；登录好了刷新账号状态。
  useEffect(() => {
    if (!login || !loginActive) return;
    let active = true;
    let polling = false;
    const timer = window.setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const next = await api.getAgentLogin(login.id);
        if (!active) return;
        setLoginPollError(null);
        setLogin(current => current?.id === login.id ? next : current);
        if (next.status === "succeeded") {
          setWaitingSince(null);
          setMessage("登录成功");
          await onAgentsChanged();
        }
      } catch (err) {
        if (!active) return;
        if ((err as { status?: number }).status === 404) {
          // The server may have restarted after the CLI saved its credentials.
          // A lost progress record says nothing about the actual account login.
          setLogin(current => current?.id === login.id ? null : current);
          setWaitingSince(null);
          setMessage("登录进度记录已失效，已重新查询账号状态；请以上方状态为准。");
          await Promise.resolve().then(() => onAgentsChanged()).catch(() => {});
        } else {
          setLoginPollError("暂时无法连接平台，正在重试查询登录进度；这不表示账号未登录。");
        }
      } finally {
        polling = false;
      }
    }, 1500);
    return () => { active = false; window.clearInterval(timer); };
  }, [login?.id, loginActive, onAgentsChanged]);

  async function submitCode() {
    if (!login || !loginCode.trim()) return;
    try {
      setLogin(await api.submitAgentLoginCode(login.id, loginCode.trim()));
      setLoginCode("");
    } catch (err) {
      void errorDialog(err);
    }
  }

  async function cancelLogin() {
    if (!login) return;
    try {
      await api.cancelAgentLogin(login.id);
    } catch {
      // 已经结束了也没关系
    }
    setLogin(null);
    setLoginPollError(null);
    setWaitingSince(null);
  }

  // 点了浏览器登录后，每 3 秒刷新一次列表，直到登录状态变了（或者等满 3 分钟）。
  useEffect(() => {
    if (waitingSince === null) return;
    const timer = window.setInterval(() => {
      if (Date.now() - waitingSince > LOGIN_WAIT_MS) {
        setWaitingSince(null);
        setMessage("还没检测到登录完成。登录好之后点「刷新」。");
        return;
      }
      void Promise.resolve().then(() => onAgentsChanged()).catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
  }, [waitingSince, onAgentsChanged]);

  useEffect(() => {
    const next = signature(agent);
    if (next === loginSignature.current) return;
    loginSignature.current = next;
    if (login && agent.account?.loggedIn && login.status !== "cancelled") {
      setLogin(current => current ? { ...current, status: "succeeded", error: null, qrImage: null, finishedAt: new Date().toISOString() } : current);
      setLoginPollError(null);
      setMessage(`登录成功：${accountLabel(agent.account)}`);
    }
    if (waitingSince !== null) {
      setWaitingSince(null);
      setMessage(agent.account?.loggedIn ? `登录成功：${accountLabel(agent.account)}` : "登录状态已更新");
    }
    onLoginChanged();
  }, [agent, waitingSince, onLoginChanged, login?.id]);

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label);
    setMessage(null);
    try {
      await action();
    } catch (err) {
      void errorDialog(err);
    } finally {
      setBusy(null);
    }
  }

  // 应用版的 Codex / Claude Code 默认账号用自己的登录文件夹（不是 ~/.codex、~/.claude），不和桌面版共用。
  const homeName = account.home.split(/[\\/]/).filter(Boolean).pop() ?? "";
  // 后台会说明登录来自哪里（server 的 services/loginSource.ts）；旧后台没有这一项时按目录名判断。
  const source = account.loginSource ?? null;
  const ownLogin = source
    ? account.isDefault && !source.shared
    : account.isDefault && (kind === "codex" || kind === "claude-code") && !homeName.startsWith(".");
  const sharedNote = ownLogin
    ? ""
    : source?.shared && source.sharedWith
      ? `和这台电脑上的${source.sharedWith}共用同一个账号`
      : (SHARED_NOTE[kind] ?? "");
  const cliAccount = CLI_ACCOUNT_KINDS.includes(kind);
  const grok = kind === "grok-build" || kind === "grok-bot";

  async function loginWithBrowser() {
    if (account.loggedIn && account.authMode !== "apikey" && kind !== "antigravity" && kind !== "grok-bot") {
      const note = account.isDefault && sharedNote && account.supportsMultiple
        ? `默认账号${sharedNote}，换账号后它们也会跟着换。只想多用一个账号的话，建议用「添加另一个 ${kindLabel} 账号」。`
        : "登录新的账号会替换这个账号当前的登录。";
      if (!(await confirmDialog(note, { title: "换一个账号登录？", confirmText: "继续登录" }))) return;
    }
    await run("browser", async () => {
      setLogin(null);
      setLoginPollError(null);
      setLoginCode("");
      const res = await api.agentAccountLogin(agent.id, { method: "browser" });
      setWaitingSince(Date.now());
      if (res.loginId) {
        // Xgent 自己在跑登录命令：下面显示进度、浏览器链接、验证码输入框，不用再等黑窗口。
        setLoginCode("");
        setLogin(await api.getAgentLogin(res.loginId));
        return;
      }
      if (res.opened === false) {
        // Linux / Docker 上没法弹窗：把要运行的命令（最后一行）复制好，弹窗里给出完整说明。
        const command = res.message.split("\n").pop() ?? "";
        const copied = command ? await copyText(command) : false;
        await alertDialog(`${res.message}${copied ? "\n\n（命令已复制到剪贴板）" : ""}`, { title: "在终端里运行登录命令" });
        setMessage("等你在终端里登录完成，这里会自动刷新。");
      } else {
        setMessage(`${res.message}完成后这里会自动刷新。`);
      }
      setWaitingSince(Date.now());
    });
  }

  async function loginWithApiKey() {
    if (kind === "codex") {
      const key = await promptDialog("Key 只保存在这个账号自己的目录里（Codex 的 auth.json），Xgent 不另外保存。", {
        title: `用 OpenAI API Key 登录「${agent.name}」`,
        confirmText: "登录",
        secret: true,
      });
      if (!key?.trim()) return;
      await run("apikey", async () => {
        await api.agentAccountLogin(agent.id, { method: "apikey", apiKey: key.trim() });
        await onAgentsChanged();
        setMessage("已用 API Key 登录");
      });
      return;
    }
    const baseUrl = await promptDialog(
      "用官方 Anthropic API 的话留空；用中转站就填它给的地址（比如 https://example.com）。下一步再填 Key。",
      { title: "中转站地址（可留空）", defaultValue: account.baseUrl ?? "", confirmText: "下一步", singleLine: true, placeholder: "https://…（用官方 API 就留空）" }
    );
    if (baseUrl === null) return;
    const key = await promptDialog(
      baseUrl.trim()
        ? "中转站给的 Key。Xgent 启动 Claude Code 时会用 ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN 带上。"
        : "Anthropic Console 里的 API Key。Xgent 启动 Claude Code 时会用 ANTHROPIC_API_KEY 带上。",
      { title: `给「${agent.name}」填 Key`, confirmText: "保存", secret: true }
    );
    if (!key?.trim()) return;
    await run("apikey", async () => {
      const res = await api.agentAccountLogin(agent.id, { method: "apikey", apiKey: key.trim(), baseUrl: baseUrl.trim() });
      await onAgentsChanged();
      setMessage(res.message);
    });
  }

  async function clearApiKey() {
    if (!(await confirmDialog("之后这个账号改回用 Claude 订阅登录。", { title: "清除 API Key / 中转站？", confirmText: "清除" }))) return;
    await run("clear", async () => {
      await api.clearAgentApiKey(agent.id);
      await onAgentsChanged();
      setMessage("已清除，改回订阅登录");
    });
  }

  async function logout() {
    const note = account.isDefault && sharedNote ? `默认账号${sharedNote}，退出后它们也需要重新登录。` : "退出后这个账号的任务会失败，直到重新登录。";
    if (!(await confirmDialog(note, { title: `退出「${accountLabel(account)}」？`, danger: true, confirmText: "退出登录" }))) return;
    await run("logout", async () => {
      await api.agentAccountLogout(agent.id);
      await onAgentsChanged();
      setMessage("已退出登录");
    });
  }

  async function rename() {
    const name = await promptDialog("只改在 Xgent 里显示的名字，登录不受影响。", { title: "改名", defaultValue: account.name, confirmText: "保存", singleLine: true });
    if (!name?.trim() || name.trim() === account.name) return;
    await run("rename", async () => {
      await api.renameAgentAccount(agent.id, name.trim());
      await onAgentsChanged();
    });
  }

  async function editNote() {
    const note = await promptDialog("只在 Xgent 里显示：左边栏括号里会显示它。清空就恢复显示邮箱 / 账号名。", {
      title: "备注",
      defaultValue: account.note ?? "",
      confirmText: "保存",
      singleLine: true,
    });
    if (note === null || note === undefined || note.trim() === (account.note ?? "")) return;
    await run("note", async () => {
      await api.setAgentAccountNote(agent.id, note.trim());
      await onAgentsChanged();
    });
  }

  async function addAccount() {
    if (kind !== "codex" && kind !== "claude-code" && !cliAccount) return;
    const copied = kind === "codex" ? "config.toml：MCP、默认模型等" : "settings.json：权限、hooks 等";
    const name = await promptDialog(
      cliAccount
        ? `给新账号起个名字，只用来在 Xgent 里区分，留空会自动起名。添加后再在它的详情页登录。
新账号有自己独立的登录目录，跟默认账号互不影响。`
        : `给新账号起个名字，只用来在 Xgent 里区分，留空会自动起名。添加后再在它的详情页登录。
新账号有自己独立的登录、额度和会话记录，会先复制默认账号的 ${kindLabel} 设置（${copied}），不复制登录。`,
      { title: `添加 ${kindLabel} 账号`, defaultValue: "", confirmText: "添加", singleLine: true, placeholder: "账号名，比如：工作号" }
    );
    if (name === null) return;
    await run("add", async () => {
      const created = await api.createAgentAccount({ kind: kind as "codex" | "claude-code" | "codebuddy" | "deepseek-harness" | "ark-cli", name: name.trim() || undefined, copyConfig: true });
      onAgentCreated(created);
    });
  }

  async function copyHome() {
    const ok = await copyText(account.home);
    setMessage(ok ? "已复制账号目录" : `复制失败：${account.home}`);
  }

  const description = grok
    ? kind === "grok-bot"
      ? "与 Grok Bot 桌面版共用账号。请先在桌面版登录并创建 Bot，然后回到这里刷新；任务在云电脑执行，本机工作区不会自动同步。"
      : "与终端里的 grok 共用账号。在这里登录或退出，终端也会随之变化。"
    : kind === "doubao-cli"
    ? "和终端里的 doubao 命令共用登录，一台电脑只能登录一个账号。在这里登录或退出，终端里也会跟着变。"
    : !account.supportsMultiple
    ? `Antigravity 的登录保存在系统凭据里，${sharedNote ? `${sharedNote}，` : ""}一台电脑只能登录一个账号。要换账号，点下面的按钮打开 agy，在里面退出后重新登录。`
    : account.isDefault
      ? ownLogin
        ? `默认账号：Xgent 自己的登录，和这台电脑上的 ${kindLabel} 桌面版、终端里的命令行互不影响。`
        : `默认账号：${sharedNote}。这里显示的登录是从它们那里读到的，不是 Xgent 替你登录的；在这里换账号或退出，它们也会跟着变。`
      : "这个账号有自己独立的登录、额度和会话记录，跟默认账号互不影响。";
  const statusKnown = grok || kind === "doubao-cli" || account.supportsMultiple || account.loggedIn;
  // 没装 CLI 时后台不读默认账号的登录（见 server 的 registry.ts describeAccount），这里提示先装 CLI。
  const needsCli = account.isDefault && !agent.configured;

  return (
    <section className="config-section codex-account-section">
      <div className="config-section-head">
        <div>
          <h3>{kindLabel} 账号</h3>
          <p>{description}</p>
        </div>
        <div className="config-tools">
          <button className="btn btn-ghost btn-sm" onClick={() => void onAgentsChanged()} disabled={Boolean(busy)}>
            刷新
          </button>
        </div>
      </div>

      {needsCli && (
        <p className="config-field-help">这台电脑还没装 {kindLabel} CLI。按下面的说明装好后，再在这里登录账号。</p>
      )}
      {!needsCli && account.statusMessage && !account.accessIssue && <p className="config-field-help">{account.statusMessage}</p>}
      {!needsCli && kind === "antigravity" && (
        <div className="config-field-help" role={account.accessIssue ? "alert" : undefined}>
          {account.accessIssue ? <>
            <strong>{account.accessIssue.code === "VALIDATION_REQUIRED" ? "已登录，但需要 Google 账号验证" : "最近连接检查失败"}</strong>
            <p>{account.accessIssue.message}</p>
            <p>最近记录：{new Date(account.accessIssue.observedAt).toLocaleString("zh-CN")}。完成网页验证后请重新检查，旧日志不会自动证明当前已通过。</p>
          </> : <p>这里的“已登录”仅代表发现登录账号。检查连接会发送一次简短确认请求，核实当前默认模型是否可调用。</p>}
          <div className="config-tools">
            {account.accessIssue?.verificationUrl && <a className="btn btn-primary btn-sm" href={account.accessIssue.verificationUrl} target="_blank" rel="noopener noreferrer">打开验证页面</a>}
            <button className="btn btn-sm" type="button" disabled={Boolean(busy)} onClick={() => void run("connection", async () => {
              const result = await api.checkAgentConnection(agent.id);
              setMessage(result.message);
              await onAgentsChanged();
              onLoginChanged();
            })}>{busy === "connection" ? "正在检查…" : "检查连接"}</button>
          </div>
        </div>
      )}
      <div className="codex-account-grid">
        <span>状态</span>
        <strong>
          <span className={`config-state ${account.checking ? "" : account.loggedIn && !account.accessIssue ? "ok" : "warn"}`}>
            {needsCli ? "未登录（还没装 CLI）" : account.checking ? "正在核对…" : account.accessIssue ? account.accessIssue.code === "VALIDATION_REQUIRED" ? "已登录 · 需账号验证" : "已登录 · 连接异常" : account.loggedIn ? "已登录" : account.statusMessage ? "需处理" : statusKnown ? "未登录" : "读不到"}
          </span>
          {waitingSince !== null && <span className="meta codex-account-waiting">等待登录…</span>}
        </strong>
        <span>账号</span>
        <strong>{account.loggedIn ? accountLabel(account) : "—"}</strong>
        <span>登录方式</span>
        <strong>{account.checking ? "—" : authModeLabel(account)}</strong>
        {account.baseUrl && (
          <>
            <span>中转站</span>
            <strong>{account.baseUrl}</strong>
          </>
        )}
        {account.plan && (
          <>
            <span>套餐</span>
            <strong>{account.plan}</strong>
          </>
        )}
        {account.supportsMultiple && (
          <>
            <span>名字</span>
            <strong>
              {account.name}
              {!account.isDefault && (
                <button className="btn btn-ghost btn-sm" onClick={() => void rename()} disabled={Boolean(busy)}>
                  改名
                </button>
              )}
            </strong>
          </>
        )}
        <span>备注</span>
        <strong>
          {account.note || <em className="meta">未填写，左边栏显示{account.isDefault ? "邮箱" : "名字"}</em>}
          <button className="btn btn-ghost btn-sm" onClick={() => void editNote()} disabled={Boolean(busy)}>
            {account.note ? "修改" : "添加"}
          </button>
        </strong>
        {source && (
          <>
            <span>登录来自</span>
            <strong>
              {source.shared ? "和这台电脑上的其它软件共用" : account.isDefault ? "Xgent 自己的登录" : "这个账号自己的登录"}
              <span className="meta codex-account-path" title={source.location}>
                读取自 {source.location}
              </span>
            </strong>
          </>
        )}
        <span>账号目录</span>
        <strong className="codex-account-home">
          <span className="codex-account-path" title={account.home}>
            {account.home}
          </span>
          <button className="btn btn-ghost btn-sm" onClick={() => void copyHome()}>
            复制
          </button>
        </strong>
      </div>

      <div className="config-actions">
        {kind === "antigravity" ? (
          <button className="btn btn-primary btn-sm" onClick={() => void loginWithBrowser()} disabled={Boolean(busy)}>
            {busy === "browser" ? "正在打开…" : account.loggedIn ? "打开 agy 换账号" : "打开 agy 登录"}
          </button>
        ) : (
          <>
            {(kind !== "doubao-cli" || !account.loggedIn) && <button className="btn btn-primary btn-sm" onClick={() => void loginWithBrowser()} disabled={Boolean(busy) || account.checking}>
              {busy === "browser"
                ? "正在打开…"
                : account.loggedIn && account.authMode !== "apikey"
                  ? "换个账号登录"
                  : kind === "grok-bot"
                    ? "打开 Grok Bot 登录"
                    : kind === "grok-build"
                      ? "登录 Grok 账号"
                  : kind === "doubao-cli"
                    ? "扫码登录豆包"
                    : kind === "codex"
                    ? "登录 ChatGPT 账号"
                    : cliAccount
                      ? `登录 ${kindLabel} 账号`
                      : "登录 Claude 账号"}
            </button>}
            {!cliAccount && !grok && kind !== "doubao-cli" && (
              <button className="btn btn-sm" onClick={() => void loginWithApiKey()} disabled={Boolean(busy)}>
                {busy === "apikey" ? "保存中…" : kind === "codex" ? "用 API Key 登录" : "用 API Key / 中转站"}
              </button>
            )}
            {kind === "claude-code" && account.authMode === "apikey" && (
              <button className="btn btn-sm" onClick={() => void clearApiKey()} disabled={Boolean(busy)}>
                {busy === "clear" ? "清除中…" : "清除 API Key"}
              </button>
            )}
            {account.loggedIn && kind !== "grok-bot" && !cliAccount && (kind === "codex" || account.authMode !== "apikey") && (
              <button className="btn btn-sm" onClick={() => void logout()} disabled={Boolean(busy)}>
                {busy === "logout" ? "退出中…" : "退出登录"}
              </button>
            )}
            {account.supportsMultiple && <button className="btn btn-sm" onClick={() => void addAccount()} disabled={Boolean(busy)}>
              {busy === "add" ? "添加中…" : `+ 添加另一个 ${kindLabel} 账号`}
            </button>}
          </>
        )}
        {message && <span className="save-state">{message}</span>}
      </div>
      {login && (
        <div className={`browser-login ${login.status}`}>
          <div className="browser-login-head">
            <strong>
              {login.status === "starting"
                ? "正在准备登录…"
                : login.status === "verifying"
                  ? "正在验证…"
                  : login.status === "succeeded"
                    ? "登录成功"
                    : login.status === "cancelled"
                      ? "已取消登录"
                      : login.status === "failed"
                        ? account.loggedIn ? "当前账号已登录，这次新的登录未完成" : "这次登录未完成"
                        : "请在浏览器里登录"}
            </strong>
            {loginActive ? (
              <button className="btn btn-ghost btn-sm" type="button" onClick={() => void cancelLogin()}>
                取消
              </button>
            ) : (
              <button className="btn btn-ghost btn-sm" type="button" onClick={() => setLogin(null)}>
                收起
              </button>
            )}
          </div>
          {loginActive && login.qrImage && <div style={{ textAlign: "center", padding: 12 }}>
            <img src={login.qrImage} alt="豆包登录二维码" style={{ width: 220, maxWidth: "100%", background: "white", padding: 8, borderRadius: 8 }} />
            <p>请用豆包手机 App 扫码，并在手机上确认登录。</p>
          </div>}
          {loginActive && login.url && (
            <p>
              {login.openedBrowser ? "已经在浏览器里打开登录页。" : "浏览器会自动打开登录页。"}
              浏览器没打开？
              <a href={login.url} target="_blank" rel="noreferrer">
                点这里打开
              </a>
            </p>
          )}
          {loginActive && login.acceptsCode && (
            <div className="browser-login-code">
              <span>在浏览器里确认登录后，网页上会显示一串验证码（Authentication Code），复制下来粘贴到这里：</span>
              <div>
                <input
                  value={loginCode}
                  onChange={(e) => setLoginCode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void submitCode();
                  }}
                  placeholder="粘贴验证码"
                  autoComplete="off"
                  spellCheck={false}
                />
                <button className="btn btn-primary btn-sm" type="button" onClick={() => void submitCode()} disabled={!loginCode.trim() || login.status === "verifying"}>
                  确定
                </button>
              </div>
            </div>
          )}
          {loginActive && !login.acceptsCode && login.url && <p className="meta">在浏览器里登录完成后，这里会自动变成「登录成功」。</p>}
          {login.status === "failed" && login.error && <p className="browser-login-error">{login.error}</p>}
          {loginActive && loginPollError && <p className="meta">{loginPollError}</p>}
        </div>
      )}
      <p className="config-field-help">{kind === "doubao-cli" ? "使用豆包手机 App 扫码确认登录；切换账号前请先退出当前账号。" : "登录窗口和浏览器会在运行 Xgent 的这台电脑上打开，账号密码只在浏览器里输入。"}</p>
    </section>
  );
}
