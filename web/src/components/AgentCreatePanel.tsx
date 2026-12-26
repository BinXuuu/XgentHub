import { useEffect, useState } from "react";
import type { AcpProbeResult, AgentDescriptor, CreateCustomAgentInput, MachineConfigDiscovery, MachineConfigDiscoveryItem } from "../api/types";
import { api } from "../api/client";

type CustomTemplate = CreateCustomAgentInput["template"];

type AccountKind = "codex" | "claude-code" | "codebuddy" | "deepseek-harness" | "ark-cli";

const ACCOUNT_KINDS: { value: AccountKind; label: string; desc: string }[] = [
  { value: "codex", label: "Codex 账号", desc: "再登录一个 ChatGPT 账号或 OpenAI API Key" },
  { value: "claude-code", label: "Claude Code 账号", desc: "再登录一个 Claude 订阅账号，或用 API Key / 中转站" },
  { value: "codebuddy", label: "WorkBuddy 账号", desc: "再登录一个 WorkBuddy 账号（CodeBuddy 命令行）" },
  { value: "deepseek-harness", label: "DeepSeek 账号", desc: "再登录一个 DeepSeek 账号（DeepSeek Harness）" },
  { value: "ark-cli", label: "火山方舟账号", desc: "再登录一个火山引擎账号（Ark CLI）" },
];

const CUSTOM_TEMPLATES: { value: CustomTemplate; label: string; desc: string }[] = [
  { value: "api", label: "API / 中转站", desc: "OpenAI 兼容接口：Base URL + API Key + 模型名" },
  {
    value: "acp",
    label: "ACP Agent（通用）",
    desc: "支持 ACP 协议的 Agent：Gemini CLI、Qwen Code、Kimi、Copilot、OpenCode 等，填启动命令就能用，审批、MCP、续聊都走 Xgent",
  },
  { value: "cli", label: "通用 CLI", desc: "任意本机命令，通过参数模板把任务交给它" },
  { value: "codex-cli", label: "Codex CLI（高级）", desc: "自己写 codex 命令参数模板；不是添加登录账号，加账号用最上面的「添加登录账号」" },
  { value: "openclaw-cli", label: "OpenClaw CLI", desc: "预填 openclaw agent 模板；内置 OpenClaw 已在左侧，这里用于创建自定义副本" },
  { value: "claude-code-cli", label: "Claude Code CLI（高级）", desc: "自己写 claude 命令参数模板；不是添加登录账号，加账号用最上面的「添加登录账号」" },
  { value: "antigravity-cli", label: "Antigravity CLI", desc: "预填 agy headless 模板，只需要选模型" },
];

const CLI_TEMPLATE_HINT =
  "占位符：{prompt}=含工作区说明的完整任务，{rawPrompt}=原始输入，{workspace}=工作区路径，{accessPaths}=允许空间列表，{addDirArgs}=自动展开为 --add-dir 参数，{model}=模型，{session}=会话 id。";
/**
 * 常见的 ACP Agent：启动命令取自 ACP 官方的 Agent 列表（cdn.agentclientprotocol.com/registry），npx 的不带版本号，用最新版。
 * Claude Code、Codex、Antigravity、Grok 已经内置，这里不重复。
 */
const ACP_PRESETS: { id: string; label: string; command: string; args: string; env?: string; note?: string }[] = [
  { id: "gemini", label: "Gemini CLI", command: "npx", args: "-y @google/gemini-cli --acp" },
  { id: "qwen", label: "Qwen Code", command: "npx", args: "-y @qwen-code/qwen-code --acp" },
  { id: "kimi", label: "Kimi Code", command: "npx", args: "-y @moonshot-ai/kimi-code acp" },
  { id: "copilot", label: "GitHub Copilot CLI", command: "npx", args: "-y @github/copilot --acp" },
  { id: "qoder", label: "Qoder CLI", command: "npx", args: "-y @qoder-ai/qodercli --acp" },
  { id: "cline", label: "Cline", command: "npx", args: "-y cline --acp" },
  { id: "kilo", label: "Kilo Code", command: "npx", args: "-y @kilocode/cli acp" },
  { id: "auggie", label: "Augment（Auggie）", command: "npx", args: "-y @augmentcode/auggie --acp", env: "AUGMENT_DISABLE_AUTO_UPDATE=1" },
  { id: "minimax", label: "MiniMax Code", command: "npx", args: "-y @minimax-ai/code-acp acp" },
  { id: "glm", label: "GLM（glm-acp-agent）", command: "npx", args: "-y glm-acp-agent" },
  { id: "opencode", label: "OpenCode", command: "opencode", args: "acp", note: "要先自己装好 opencode 命令。" },
  { id: "goose", label: "Goose", command: "goose", args: "acp", note: "要先自己装好 goose 命令。" },
  { id: "cursor", label: "Cursor Agent", command: "cursor-agent", args: "acp", note: "要先装好 Cursor 的命令行工具 cursor-agent。" },
  { id: "vibe", label: "Mistral Vibe", command: "vibe-acp", args: "", note: "要先装好 Mistral Vibe（vibe-acp 命令）。" },
];
const ACP_NPX_NOTE = "用 npx 运行：第一次要先下载，握手会慢一些（可能一两分钟）。要登录的，先在终端里运行一次同样的命令（去掉 --acp / acp），按它的提示登录。";
const ACP_ARGS_HINT = "让它进入 ACP 模式的参数（常见的是 --acp 或 acp）。可以用 {workspace}（工作区路径）、{addDirArgs}（额外允许的目录，展开成 --add-dir 路径）。";

const CLI_STDIN_HINT = "可选。CLI 支持从 stdin 读取任务时填 {prompt}；参数模板里通常保留 - 作为 stdin 占位。";
const DISCOVERY_TEMPLATE_BY_AGENT: Partial<Record<string, CustomTemplate>> = {
  codex: "codex-cli",
  openclaw: "openclaw-cli",
  "claude-code": "claude-code-cli",
  antigravity: "antigravity-cli",
};

function defaultsForTemplate(template: CustomTemplate): CreateCustomAgentInput {
  if (template === "acp") {
    return { template, name: "ACP Agent", command: "", args: "", env: "", defaultModel: "", authMethod: "" };
  }
  if (template === "api") {
    return { template, name: "自定义 API", baseUrl: "https://api.example.com/v1", apiKey: "", defaultModel: "" };
  }
  if (template === "codex-cli") {
    return {
      template,
      name: "自定义 Codex",
      command: "codex",
      argsTemplate: "exec --sandbox workspace-write --skip-git-repo-check {addDirArgs} -C {workspace} -",
      stdinTemplate: "{prompt}",
      modelArgTemplate: "-m {model}",
      defaultModel: "",
    };
  }
  if (template === "openclaw-cli") {
    return {
      template,
      name: "自定义 OpenClaw",
      command: "openclaw",
      argsTemplate: "agent --session-key {session} --message {prompt} --json",
      modelArgTemplate: "--model {model}",
      defaultModel: "",
    };
  }
  if (template === "claude-code-cli") {
    return {
      template,
      name: "自定义 Claude Code",
      command: "claude",
      argsTemplate: "--print --output-format stream-json --verbose {addDirArgs}",
      stdinTemplate: "{prompt}",
      modelArgTemplate: "--model {model}",
      defaultModel: "",
    };
  }
  if (template === "antigravity-cli") {
    return {
      template,
      name: "自定义 Antigravity",
      command: "agy",
      argsTemplate: "--add-dir {workspace} {addDirArgs} --output-format json --print-timeout 15m -p {prompt}",
      modelArgTemplate: "--model {model}",
      defaultModel: "",
    };
  }
  return { template, name: "自定义 CLI", command: "", argsTemplate: "{prompt}", stdinTemplate: "", modelArgTemplate: "", defaultModel: "" };
}

interface Props {
  onBack: () => void;
  onCreated: (agent: AgentDescriptor) => void;
}

export function AgentCreatePanel({ onBack, onCreated }: Props) {
  const [template, setTemplate] = useState<CustomTemplate>("api");
  const [values, setValues] = useState<CreateCustomAgentInput>(() => defaultsForTemplate("api"));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [discovery, setDiscovery] = useState<MachineConfigDiscovery | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [accountKind, setAccountKind] = useState<AccountKind>("codex");
  const [accountName, setAccountName] = useState("");
  const [addingAccount, setAddingAccount] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [hiddenAgents, setHiddenAgents] = useState<AgentDescriptor[]>([]);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const selectedTemplate = CUSTOM_TEMPLATES.find((item) => item.value === template);
  const isApi = template === "api";
  const isAcp = template === "acp";

  function changeTemplate(next: CustomTemplate) {
    setTemplate(next);
    setValues(defaultsForTemplate(next));
    setError(null);
  }

  function setField<K extends keyof CreateCustomAgentInput>(key: K, value: CreateCustomAgentInput[K]) {
    setValues((prev) => ({ ...prev, [key]: value }));
  }

  useEffect(() => {
    api.listHiddenAgents().then(setHiddenAgents).catch(() => setHiddenAgents([]));
  }, []);

  async function restoreAgent(agentId: string) {
    setRestoringId(agentId);
    setRestoreError(null);
    try {
      onCreated(await api.restoreAgent(agentId));
    } catch (err) {
      setRestoreError((err as Error).message);
    } finally {
      setRestoringId(null);
    }
  }

  async function scanLocalAgents() {
    setDiscovering(true);
    setDiscoveryError(null);
    try {
      setDiscovery(await api.getMachineConfigDiscovery());
    } catch (err) {
      setDiscoveryError((err as Error).message);
    } finally {
      setDiscovering(false);
    }
  }

  function applyDiscoveryItem(item: MachineConfigDiscoveryItem) {
    const nextTemplate = item.agentId ? DISCOVERY_TEMPLATE_BY_AGENT[item.agentId] : undefined;
    if (!nextTemplate) return;
    const defaults = defaultsForTemplate(nextTemplate);
    setTemplate(nextTemplate);
    setValues({
      ...defaults,
      name: `自定义 ${item.label.replace(/\s*CLI$/, "")}`,
      command: item.discoveredValue || defaults.command,
    });
    setError(null);
  }

  async function submitAccount(e: React.FormEvent) {
    e.preventDefault();
    setAddingAccount(true);
    setAccountError(null);
    try {
      const created = await api.createAgentAccount({ kind: accountKind, name: accountName.trim() || undefined, copyConfig: true });
      onCreated(created);
    } catch (err) {
      setAccountError((err as Error).message);
    } finally {
      setAddingAccount(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const created = await api.createCustomAgent({ ...values, template });
      onCreated(created);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="detail-pane agent-create-pane">
      <div className="detail-header">
        <div className="title-row">
          <button className="btn btn-ghost btn-sm back-btn" onClick={onBack}>
            ← 返回
          </button>
          <h2>新增 Agent</h2>
          <span className="config-state warn">自定义接入</span>
        </div>
        <div className="meta-row">
          <span>选择一种接入方式，然后填写右侧配置。创建后会出现在左侧 Agent 列表里。</span>
        </div>
      </div>

      <div className="agent-config-content">
        <section className="config-section">
          <div className="config-section-head">
            <div>
              <h3>本机发现</h3>
              <p>扫描 PATH、常见安装目录和本地服务。内置 Agent 已经在左侧列表里；这里主要用于快速创建第二套自定义 CLI 接入。</p>
            </div>
            <div className="config-tools">
              <button className="btn btn-sm" type="button" onClick={scanLocalAgents} disabled={discovering}>
                {discovering ? "扫描中..." : "扫描本机"}
              </button>
            </div>
          </div>

          {discoveryError && <div className="login-error">{discoveryError}</div>}
          {!discovery && !discoveryError && <div className="sidebar-help">还没有扫描结果。点击“扫描本机”后，会列出 Codex、OpenClaw、Antigravity、Claude Code、Ark CLI、Ollama 等基础配置。</div>}
          {discovery && (
            <div className="machine-config-list compact">
              {discovery.items
                .filter((item) => item.agentId || item.id === "ollama-base-url")
                .map((item) => {
                  const canApply = item.agentId ? Boolean(DISCOVERY_TEMPLATE_BY_AGENT[item.agentId]) : false;
                  return (
                    <div className={`machine-config-row ${item.status}`} key={item.id}>
                      <div className="machine-config-main">
                        <span className={`check-dot ${item.status === "not_found" ? "error" : item.status === "manual" ? "warn" : "ok"}`} />
                        <strong>{item.label}</strong>
                        <span>{item.status === "not_found" ? "未发现" : item.status === "manual" ? "手动配置" : item.status === "configured" ? "已配置" : "可套用"}</span>
                      </div>
                      <div className="machine-config-values">
                        <div>
                          <span>当前</span>
                          <code>{item.currentValue || "(空)"}</code>
                        </div>
                        <div>
                          <span>发现</span>
                          <code>{item.discoveredValue || "(无)"}</code>
                        </div>
                      </div>
                      <p>{canApply ? "可用发现到的路径预填自定义 CLI 模板。" : item.note}</p>
                      {canApply && (
                        <div className="wizard-callout-actions">
                          <button className="btn btn-sm" type="button" onClick={() => applyDiscoveryItem(item)}>
                            套用模板
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
            </div>
          )}
        </section>

        <section className="config-section">
          <div className="config-section-head">
            <div>
              <h3>添加登录账号</h3>
              <p>
                想同时用多个 Codex / Claude Code / WorkBuddy / DeepSeek / 火山方舟账号，在这里加。每个账号有自己独立的登录、额度和会话记录，加好后在它的详情页登录。
              </p>
            </div>
          </div>
          <div className="agent-template-grid">
            {ACCOUNT_KINDS.map((item) => (
              <button
                className={`agent-template-card ${accountKind === item.value ? "selected" : ""}`}
                key={item.value}
                type="button"
                onClick={() => setAccountKind(item.value)}
              >
                <strong>{item.label}</strong>
                <span>{item.desc}</span>
              </button>
            ))}
          </div>
          <form className="account-create-row" onSubmit={submitAccount}>
            <input
              className="field"
              placeholder="账号名，比如：工作号（留空自动起名）"
              value={accountName}
              onChange={(e) => setAccountName(e.target.value)}
            />
            <button className="btn btn-primary" type="submit" disabled={addingAccount}>
              {addingAccount ? "添加中..." : `添加 ${ACCOUNT_KINDS.find((item) => item.value === accountKind)?.label}，去登录`}
            </button>
          </form>
          {accountError && <div className="login-error">{accountError}</div>}
        </section>

        {hiddenAgents.length > 0 && (
          <section className="config-section">
            <div className="config-section-head">
              <div>
                <h3>恢复内置 Agent</h3>
                <p>这些是你从左侧列表删掉的内置 Agent，配置都还在，点「恢复」就回到列表里。</p>
              </div>
            </div>
            <div className="agent-template-grid">
              {hiddenAgents.map((agent) => (
                <button
                  className="agent-template-card"
                  key={agent.id}
                  type="button"
                  disabled={restoringId !== null}
                  onClick={() => void restoreAgent(agent.id)}
                >
                  <strong>{restoringId === agent.id ? "恢复中..." : `恢复 ${agent.name}`}</strong>
                  <span>{agent.description}</span>
                </button>
              ))}
            </div>
            {restoreError && <div className="login-error">{restoreError}</div>}
          </section>
        )}

        <section className="config-section">
          <div className="config-section-head">
            <div>
              <h3>接入类型</h3>
              <p>API 适合中转站和模型服务；ACP 适合支持 ACP 协议的 Agent（Gemini CLI、Qwen Code、Kimi 等），审批、MCP、续聊都能用；CLI 适合其它本机命令。</p>
            </div>
          </div>

          <div className="agent-template-grid">
            {CUSTOM_TEMPLATES.map((item) => (
              <button
                className={`agent-template-card ${template === item.value ? "selected" : ""}`}
                key={item.value}
                type="button"
                onClick={() => changeTemplate(item.value)}
              >
                <strong>{item.label}</strong>
                <span>{item.desc}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="config-section">
          <div className="config-section-head">
            <div>
              <h3>{selectedTemplate?.label ?? "接入配置"}</h3>
              <p>{selectedTemplate?.desc}</p>
            </div>
          </div>

          <form className="config-form agent-create-form" onSubmit={submit}>
            <label className="config-field">
              <span className="config-label-row">
                <span>名称</span>
              </span>
              <input className="field" value={values.name ?? ""} onChange={(e) => setField("name", e.target.value)} />
            </label>

            {isApi ? (
              <>
                <label className="config-field">
                  <span className="config-label-row">
                    <span>Base URL</span>
                  </span>
                  <input
                    className="field"
                    placeholder="https://api.example.com/v1"
                    value={values.baseUrl ?? ""}
                    onChange={(e) => setField("baseUrl", e.target.value)}
                  />
                  <span className="config-field-help">API 模式默认调用 /chat/completions，刷新模型时调用 /models。</span>
                </label>
                <label className="config-field">
                  <span className="config-label-row">
                    <span>API Key</span>
                  </span>
                  <input
                    className="field"
                    type="password"
                    placeholder="sk-..."
                    value={values.apiKey ?? ""}
                    onChange={(e) => setField("apiKey", e.target.value)}
                  />
                </label>
                <label className="config-field">
                  <span className="config-label-row">
                    <span>默认模型</span>
                  </span>
                  <input
                    className="field"
                    placeholder="例如 gpt-4.1 / claude-sonnet-4-5"
                    value={values.defaultModel ?? ""}
                    onChange={(e) => setField("defaultModel", e.target.value)}
                  />
                </label>
              </>
            ) : isAcp ? (
              <AcpFields values={values} setField={setField} />
            ) : (
              <>
                <label className="config-field">
                  <span className="config-label-row">
                    <span>CLI 命令 / exe 路径</span>
                  </span>
                  <input
                    className="field"
                    placeholder="codex / openclaw / C:\\path\\tool.exe"
                    value={values.command ?? ""}
                    onChange={(e) => setField("command", e.target.value)}
                  />
                </label>
                <label className="config-field">
                  <span className="config-label-row">
                    <span>参数模板</span>
                  </span>
                  <textarea
                    className="field"
                    rows={4}
                    value={values.argsTemplate ?? ""}
                    onChange={(e) => setField("argsTemplate", e.target.value)}
                  />
                  <span className="config-field-help">{CLI_TEMPLATE_HINT}</span>
                </label>
                <label className="config-field">
                  <span className="config-label-row">
                    <span>标准输入模板</span>
                  </span>
                  <textarea
                    className="field"
                    rows={3}
                    value={values.stdinTemplate ?? ""}
                    onChange={(e) => setField("stdinTemplate", e.target.value)}
                  />
                  <span className="config-field-help">{CLI_STDIN_HINT}</span>
                </label>
                <label className="config-field">
                  <span className="config-label-row">
                    <span>默认模型</span>
                  </span>
                  <input
                    className="field"
                    placeholder="可留空，或填 CLI 支持的模型名"
                    value={values.defaultModel ?? ""}
                    onChange={(e) => setField("defaultModel", e.target.value)}
                  />
                </label>
                <label className="config-field">
                  <span className="config-label-row">
                    <span>模型参数模板</span>
                  </span>
                  <input
                    className="field"
                    placeholder="例如 -m {model} 或 --model {model}"
                    value={values.modelArgTemplate ?? ""}
                    onChange={(e) => setField("modelArgTemplate", e.target.value)}
                  />
                </label>
              </>
            )}

            {error && <div className="login-error">{error}</div>}
            <div className="config-actions">
              <button className="btn btn-primary" type="submit" disabled={saving || !values.name?.trim() || (isAcp && !values.command?.trim())}>
                {saving ? "创建中..." : "创建 Agent"}
              </button>
              <button className="btn btn-ghost" type="button" onClick={onBack}>
                取消
              </button>
            </div>
          </form>
        </section>
      </div>
    </div>
  );
}

type SetField = <K extends keyof CreateCustomAgentInput>(key: K, value: CreateCustomAgentInput[K]) => void;

function probeHandshakeText(probe: AcpProbeResult): string {
  if (probe.stage === "start" || probe.stage === "initialize") return probe.error ?? "握手失败";
  const who = [probe.agentName, probe.agentVersion].filter(Boolean).join(" ") || "它";
  return `${who} · 协议版本 ${probe.protocolVersion ?? "未报"} · 用时 ${Math.round(probe.elapsedMs / 100) / 10} 秒`;
}

function probeCapabilityText(probe: AcpProbeResult): string {
  const caps = probe.capabilities;
  if (!caps) return "";
  return [
    caps.loadSession || caps.resume ? "能接着之前的对话" : "接不上之前的对话（每轮把之前的对话带在提示词里）",
    caps.image ? "收图片" : "不收图片",
    caps.httpMcp ? "支持 HTTP 类型的 MCP" : "只支持本机命令类型的 MCP",
    probe.hasPlanMode ? (probe.planApprovalOwnUiOnly ? "有计划模式，但只能在它自己的界面里批准（Xgent 的计划模式只靠提示词）" : "有计划模式") : "没有计划模式",
  ].join("；");
}

/** ACP Agent 的配置：常见 Agent 一键填入，「试一下握手」看能不能用、有哪些模型。 */
function AcpFields({ values, setField }: { values: CreateCustomAgentInput; setField: SetField }) {
  const [presetId, setPresetId] = useState("");
  const [probe, setProbe] = useState<AcpProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const preset = ACP_PRESETS.find((item) => item.id === presetId);
  const usesNpx = /^npx(\.cmd)?$/i.test((values.command ?? "").trim());

  function applyPreset(id: string) {
    setPresetId(id);
    const next = ACP_PRESETS.find((item) => item.id === id);
    if (!next) return;
    setField("name", next.label);
    setField("command", next.command);
    setField("args", next.args);
    setField("env", next.env ?? "");
    setField("defaultModel", "");
    setField("authMethod", "");
    setProbe(null);
    setProbeError(null);
  }

  async function runProbe() {
    setProbing(true);
    setProbe(null);
    setProbeError(null);
    try {
      setProbe(
        await api.probeAcpAgent({
          command: values.command ?? "",
          args: values.args ?? "",
          env: values.env ?? "",
          authMethod: values.authMethod?.trim() || undefined,
        })
      );
    } catch (err) {
      setProbeError((err as Error).message);
    } finally {
      setProbing(false);
    }
  }

  const handshakeOk = probe ? probe.stage === "session" || probe.stage === "done" : false;
  const showAuth = Boolean(values.authMethod?.trim()) || Boolean(probe?.authRequired);

  return (
    <>
      <label className="config-field">
        <span className="config-label-row">
          <span>从常见 Agent 填入</span>
        </span>
        <select className="field" value={presetId} onChange={(e) => applyPreset(e.target.value)}>
          <option value="">自己填…</option>
          {ACP_PRESETS.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
        <span className="config-field-help">{[preset?.note, usesNpx ? ACP_NPX_NOTE : null].filter(Boolean).join(" ") || "选一个会自动填好下面的命令和参数；不在列表里的，照它的说明自己填。"}</span>
      </label>
      <label className="config-field">
        <span className="config-label-row">
          <span>启动命令</span>
        </span>
        <input className="field" placeholder="npx / gemini / C:\tools\agent.exe" value={values.command ?? ""} onChange={(e) => setField("command", e.target.value)} />
      </label>
      <label className="config-field">
        <span className="config-label-row">
          <span>启动参数</span>
        </span>
        <input className="field" placeholder="-y @google/gemini-cli --acp" value={values.args ?? ""} onChange={(e) => setField("args", e.target.value)} />
        <span className="config-field-help">{ACP_ARGS_HINT}</span>
      </label>
      <label className="config-field">
        <span className="config-label-row">
          <span>环境变量</span>
        </span>
        <textarea className="field" rows={3} placeholder={"可选，一行一个，比如\nGEMINI_API_KEY=xxx"} value={values.env ?? ""} onChange={(e) => setField("env", e.target.value)} />
      </label>
      <label className="config-field">
        <span className="config-label-row">
          <span>默认模型</span>
        </span>
        <input
          className="field"
          placeholder="可留空：用它自己的默认模型；试过握手后可以在下面点选"
          value={values.defaultModel ?? ""}
          onChange={(e) => setField("defaultModel", e.target.value)}
        />
      </label>
      {showAuth && (
        <label className="config-field">
          <span className="config-label-row">
            <span>登录方式</span>
          </span>
          <input className="field" placeholder="登录方式的 ID" value={values.authMethod ?? ""} onChange={(e) => setField("authMethod", e.target.value)} />
          <span className="config-field-help">一般空着：先在终端里登录好就行。用 API Key 登录的，把 Key 填进环境变量，这里填对应的登录方式（在下面点选）。</span>
        </label>
      )}

      <div className="acp-probe-bar">
        <button className="btn" type="button" onClick={runProbe} disabled={probing || !values.command?.trim()}>
          {probing ? "握手中…" : "试一下握手"}
        </button>
        <span className="config-field-help">
          {probing && usesNpx ? "第一次用 npx 要先下载，可能要一两分钟。" : "启动它、握手、开个空对话看看能不能用，不发提示词、不花额度。"}
        </span>
      </div>
      {probeError && <div className="login-error">{probeError}</div>}
      {probe && (
        <div className="diagnostic-checks acp-probe-result">
          <div className="diagnostic-check">
            <span className={`check-dot ${handshakeOk ? "ok" : "error"}`} />
            <span className="check-label">ACP 握手</span>
            <span className="check-detail">{probeHandshakeText(probe)}</span>
          </div>
          {handshakeOk && (
            <div className="diagnostic-check">
              <span className={`check-dot ${probe.ok ? "ok" : "error"}`} />
              <span className="check-label">登录 / 开对话</span>
              <span className="check-detail">{probe.ok ? "能直接开对话" : probe.error}</span>
            </div>
          )}
          {probe.ok && probe.capabilities && (
            <div className="diagnostic-check">
              <span className="check-dot ok" />
              <span className="check-label">能力</span>
              <span className="check-detail">{probeCapabilityText(probe)}</span>
            </div>
          )}
          {probe.models.length > 0 && (
            <div className="diagnostic-check">
              <span className="check-dot ok" />
              <span className="check-label">模型（点选默认）</span>
              <span className="check-detail acp-probe-chips">
                {probe.models.map((model) => (
                  <button
                    type="button"
                    className={`model-chip ${values.defaultModel === model.id ? "selected" : ""}`}
                    key={model.id}
                    title={model.id}
                    onClick={() => setField("defaultModel", values.defaultModel === model.id ? "" : model.id)}
                  >
                    {model.label}
                    {model.id === probe.currentModel ? "（它的默认）" : ""}
                  </button>
                ))}
              </span>
            </div>
          )}
          {probe.authRequired && probe.authMethods.length > 0 && (
            <div className="diagnostic-check">
              <span className="check-dot warn" />
              <span className="check-label">登录方式</span>
              <span className="check-detail acp-probe-chips">
                {probe.authMethods.map((method) => (
                  <button
                    type="button"
                    className={`model-chip ${values.authMethod === method.id ? "selected" : ""}`}
                    key={method.id}
                    title={method.description ?? method.id}
                    onClick={() => setField("authMethod", values.authMethod === method.id ? "" : method.id)}
                  >
                    {method.name}
                  </button>
                ))}
              </span>
            </div>
          )}
        </div>
      )}
      {probe && !probe.ok && probe.stderr && <pre className="acp-probe-stderr">{probe.stderr}</pre>}
    </>
  );
}
