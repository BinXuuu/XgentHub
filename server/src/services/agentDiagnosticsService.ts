import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config.ts";
import { getAdapter, toDescriptor } from "../adapters/registry.ts";
import { resolveCliBinary, spawnCli } from "../adapters/winSpawn.ts";
import { getCustomAgent } from "./customAgentService.ts";
import { codexEnvForHome, codexHomeForAgent } from "./codexAccountService.ts";
import { claudeEnvForAgent, claudeHomeForAgent, getClaudeAccount } from "./claudeAccountService.ts";
import { resolveDshLaunch } from "../adapters/deepseekHarness.ts";
import { fetchStrataModels } from "../adapters/strata.ts";
import { refreshGrokLogin, runGrokCli } from "../adapters/grokCli.ts";
import { probeAcpAgent, type AcpProbeResult } from "../adapters/customAcp.ts";
import { canInstallCli, type CliInstallTarget } from "./cliInstallService.ts";
import type {
  AgentAccountInfo,
  AgentDiagnosticCheck,
  AgentDiagnostics,
  AgentDiagnosticStatus,
  AgentDiagnosticSummary,
  AgentSetupAction,
  AgentSetupStep,
  ModelOption,
} from "../types.ts";

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function addCheck(checks: AgentDiagnosticCheck[], label: string, status: AgentDiagnosticStatus, detail: string) {
  checks.push({ label, status, detail });
}

function worse(a: AgentDiagnosticStatus, b: AgentDiagnosticStatus): AgentDiagnosticStatus {
  const rank = { ok: 0, warn: 1, error: 2 };
  return rank[b] > rank[a] ? b : a;
}

function finalStatus(checks: AgentDiagnosticCheck[]): AgentDiagnosticStatus {
  return checks.reduce((status, check) => worse(status, check.status), "ok" as AgentDiagnosticStatus);
}

function statusOf(checks: AgentDiagnosticCheck[], label: string, fallback: AgentDiagnosticStatus = "warn"): AgentDiagnosticStatus {
  return checks.find((check) => check.label === label)?.status ?? fallback;
}

/** Windows 上复制的 npm 命令用 npm.cmd：有的电脑 PowerShell 禁止运行脚本，敲 npm 会因为 npm.ps1 被拦而报错。 */
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

function command(label: string, value: string, description?: string): AgentSetupAction {
  return { kind: "copy_command", label, value, description };
}

function value(label: string, copiedValue: string, description?: string): AgentSetupAction {
  return { kind: "copy_value", label, value: copiedValue, description };
}

function field(label: string, fieldKey: string, description?: string): AgentSetupAction {
  return { kind: "config_field", label, fieldKey, description };
}

function url(label: string, target: string, description?: string): AgentSetupAction {
  return { kind: "open_url", label, url: target, description };
}

/** 「一键安装」按钮：这个系统上装不了的（比如非 Windows 上的 PowerShell 脚本）就不给按钮，只留复制命令。 */
function install(target: CliInstallTarget, label = "一键安装", description = "Xgent 在这台电脑上运行官方安装命令，装好后自动重新探测。"): AgentSetupAction[] {
  return canInstallCli(target) ? [{ kind: "install_cli", label, installTarget: target, description }] : [];
}

/**
 * Claude Code 的登录命令。用的是 Claude 桌面版自带的 claude.exe 时它不在 PATH 里，终端里敲 claude 找不到，
 * 所以给带完整路径的 PowerShell 写法。
 */
function claudeLoginCommand(accountHome: string | null = null): string {
  const bin = config.claudeCode.bin;
  const login = /[\\/]/.test(bin) ? `& "${bin}" auth login` : `${bin} auth login`;
  return accountHome ? `$env:CLAUDE_CONFIG_DIR="${accountHome}"; ${login}` : login;
}

function step(title: string, status: AgentDiagnosticStatus, description: string, actions: AgentSetupAction[] = []): AgentSetupStep {
  return { title, status, description, actions };
}

function summarizeOptions(options: ModelOption[]): AgentDiagnosticSummary {
  return {
    count: options.length,
    sample: options.slice(0, 8).map((item) => item.label || item.id),
  };
}

/** CLI 都还没装时，后面"登录 / 确认用量 / 保持最新"这些步骤不能显示成已完成。 */
function buildSetupSteps(
  agentId: string,
  checks: AgentDiagnosticCheck[],
  models?: AgentDiagnosticSummary,
  subAgents?: AgentDiagnosticSummary,
  cliMissing = false,
  accountHome: string | null = null
): AgentSetupStep[] {
  const steps = buildSetupStepsRaw(agentId, checks, models, subAgents, accountHome);
  if (!cliMissing) return steps;
  return steps.map((item, index) => (index > 0 && item.status === "ok" ? { ...item, status: "warn" as AgentDiagnosticStatus } : item));
}

/** 另外添加的 Codex 账号要带上自己的 CODEX_HOME 再跑 codex 命令（PowerShell 写法）；默认账号直接跑。 */
function codexCommand(args: string, codexHome: string | null): string {
  // 默认目录（~/.codex）不用带；应用版的默认账号有自己的目录（CODEX_HOME），复制出去的命令要带上，不然会登录到桌面版那份。
  const standard = path.join(os.homedir(), ".codex");
  if (!codexHome || path.resolve(codexHome).toLowerCase() === path.resolve(standard).toLowerCase()) return `codex ${args}`;
  return `$env:CODEX_HOME="${codexHome}"; codex ${args}`;
}

function buildSetupStepsRaw(
  agentId: string,
  checks: AgentDiagnosticCheck[],
  models?: AgentDiagnosticSummary,
  subAgents?: AgentDiagnosticSummary,
  accountHome: string | null = null
): AgentSetupStep[] {
  const readyAction = command("创建任务前刷新探测", "npm run service:status", "确认 Xgent Hub 和本地服务在线。");
  const modelCount = models?.count ?? 0;
  const subAgentCount = subAgents?.count ?? 0;

  switch (agentId) {
    case "grok-build":
      return [
        step("安装 Grok Build CLI", statusOf(checks, "Grok Build CLI"), "使用 Grok 官方 CLI，在本机工作区执行任务。", [
          ...install("grok-build"),
          command("复制安装命令", process.platform === "win32" ? "irm https://x.ai/cli/unified/install.ps1 | iex" : "curl -fsSL https://x.ai/cli/unified/install.sh | bash"),
          field("定位 CLI 路径", "GROK_BUILD_BIN"),
        ]),
        step("登录 Grok", statusOf(checks, "Grok 账号"), "点击上方账号区的登录按钮，在浏览器完成登录；与终端里的 grok 共用登录。", [command("复制登录命令", "grok login --oauth")]),
        step("选择模型和等待时间", modelCount ? "ok" : "warn", "登录后刷新模型列表；留空时使用 CLI 默认模型。", [field("默认模型", "GROK_BUILD_MODEL"), field("任务超时", "GROK_BUILD_TIMEOUT")]),
      ];
    case "grok-bot":
      return [
        step("安装社区 gbot CLI", statusOf(checks, "Grok Bot 社区 CLI"), "通过社区 grok-bot-cli 接入，版本变化可能影响兼容性。", [
          ...install("grok-bot", "安装社区 CLI", "安装社区 grok-bot-cli 0.12.5，需要 Node.js 22.19 或更高版本。"),
          command("复制安装命令", `${NPM} install -g grok-bot-cli@0.12.5`),
          url("社区项目", "https://github.com/ScriptedAlchemy/grok-bot-cli"), field("CLI 路径", "GROK_BOT_BIN"),
        ]),
        step("在 Grok Bot 桌面版登录", statusOf(checks, "Grok 账号"), "先安装官方桌面版并登录，再回到 Xgent 刷新。登录凭据由社区 CLI 读取，Xgent 不解密或保存凭据。", [url("下载 Grok Bot", "https://grok.com/product/download")]),
        step("创建并选择 Bot", subAgentCount ? "ok" : "warn", "在桌面版创建 Bot，任务里可选择使用哪个 Bot。同一个 Bot 同时处理一个平台任务；工作区和附件不会自动同步到云端。", [field("默认 Bot", "GROK_BOT_ID")]),
      ];
    case "codex":
      return [
        step(
          "安装 Codex CLI",
          statusOf(checks, "Codex CLI"),
          "Xgent Hub 通过本机 codex exec 驱动 Codex。换电脑时需要先安装 CLI。",
          [
            ...install("codex"),
            command("复制安装命令", `${NPM} install -g @openai/codex`),
            url("打开 Codex 说明", "https://github.com/openai/codex"),
            field("定位 CLI 路径", "CODEX_BIN"),
          ]
        ),
        step("登录 Codex", statusOf(checks, "登录状态"), "Codex CLI 需要本机登录态。也可以用上面「Codex 账号」里的「登录」按钮。", [
          command("复制登录命令", codexCommand("login", accountHome)),
          command("复制状态命令", codexCommand("login status", accountHome)),
        ]),
        step("设置权限边界", statusOf(checks, "沙箱"), "建议日常保持 workspace-write；完全访问只给可信任务。", [
          field("定位沙箱模式", "CODEX_SANDBOX_MODE"),
          field("定位超时设置", "CODEX_TIMEOUT"),
        ]),
        step(
          "保持 Codex CLI 最新",
          statusOf(checks, "版本", "ok"),
          "电脑上有两个 Codex：桌面版（有窗口，会自动更新）和命令行版（npm 装的，不会自动更新）。Xgent Hub 在后台用的是命令行版。" +
            "命令行版旧了，OpenAI 只给它提供旧模型，这里能选的模型就会比桌面版少。用下面的命令把命令行版更新到最新，再点「重新探测」。",
          [
            ...install("codex", "一键升级", "Xgent 在这台电脑上把命令行版 Codex 更新到最新，装好后自动重新探测。"),
            command("复制升级命令", `${NPM} install -g @openai/codex@latest`, "把 npm 装的命令行版 Codex 更新到最新版本。"),
            command("复制查看版本命令", "codex --version"),
          ]
        ),
      ];
    case "openclaw":
      return [
        step("安装 OpenClaw CLI", statusOf(checks, "OpenClaw CLI"), "Xgent Hub 通过 openclaw CLI 连接本机 Gateway。", [
          ...install("openclaw"),
          command("复制安装命令", `${NPM} install -g openclaw`),
          url("打开 OpenClaw 文档", "https://docs.openclaw.ai"),
          field("定位 CLI 路径", "OPENCLAW_BIN"),
        ]),
        step("启动 Gateway", statusOf(checks, "Gateway"), "OpenClaw 需要 Gateway 常驻，模型和 Agent 都从 Gateway 侧读取。", [
          command("复制启动命令", "openclaw gateway run"),
          command("复制状态命令", "openclaw gateway status"),
        ]),
        step("选择模型和子 Agent", modelCount > 0 ? "ok" : "warn", `当前检测到 ${modelCount} 个模型、${subAgentCount} 个子 Agent。`, [
          field("定位默认 Agent ID", "OPENCLAW_AGENT_ID"),
          field("定位超时设置", "OPENCLAW_TIMEOUT"),
        ]),
      ];
    case "claude-code":
      return [
        step(
          "安装 Claude Code CLI",
          statusOf(checks, "Claude Code CLI"),
          "需要本机的 claude 命令。装了 Claude 桌面版的话会自动找到它自带的那一份，不用另装；没装的话用下面的命令安装（在 PowerShell 里运行）。",
          [
            ...install("claude-code", "一键安装", "Xgent 在这台电脑上用 npm 安装 Claude Code（npm install -g @anthropic-ai/claude-code），装好后自动重新探测。"),
            command("复制安装命令", "irm https://claude.ai/install.ps1 | iex", "Claude Code 官方安装脚本（PowerShell）。也可以用 npm install -g @anthropic-ai/claude-code。"),
            url("打开安装说明", "https://code.claude.com/docs/en/setup"),
            field("定位 CLI 路径", "CLAUDE_CODE_BIN"),
          ]
        ),
        step(
          "登录 Claude Code",
          statusOf(checks, "登录状态"),
          "登录过期后 Claude Code 的任务和聊天都会失败。复制下面的命令到 PowerShell 运行，会打开浏览器让你登录 Claude 账号，登录完回来点「重新探测」。",
          [
            command("复制登录命令", claudeLoginCommand(accountHome), "用 Claude 订阅账号登录；用 API 计费的话在命令末尾加 --console。"),
            command("复制查看登录状态命令", claudeLoginCommand(accountHome).replace(/auth login$/, "auth status")),
          ]
        ),
        step("确认 headless 参数", statusOf(checks, "Headless 参数"), "stream-json 输出依赖 --print --output-format stream-json --verbose。", [
          value("复制推荐参数", "--print --output-format stream-json --verbose"),
          field("定位 CLI 参数", "CLAUDE_CODE_ARGS"),
        ]),
        step("确认用量/登录", statusOf(checks, "用量/登录", "ok"), "如果用量查不到，通常是 CLI 登录态或订阅状态问题。", [
          command("复制用量命令", "claude -p /usage --output-format json"),
        ]),
      ];
    case "codebuddy":
      return [
        step(
          "安装 CodeBuddy CLI",
          statusOf(checks, "CodeBuddy CLI"),
          "WorkBuddy 桌面版自带的命令行是精简版，没法单独登录，需要另装腾讯官方的 CodeBuddy Code（在 PowerShell 里运行下面的命令）。",
          [
            ...install("codebuddy"),
            command("复制安装命令", `${NPM} install -g @tencent-ai/codebuddy-code`, "腾讯 CodeBuddy Code 官方 npm 包。"),
            url("打开 CodeBuddy Code 文档", "https://www.codebuddy.ai/docs/cli"),
            field("定位 CLI 路径", "CODEBUDDY_BIN"),
          ]
        ),
        step(
          "用 WorkBuddy 账号登录",
          statusOf(checks, "登录"),
          "在 PowerShell 运行 codebuddy，第一次会问是否信任当前文件夹，选 1；进去后输入 /login，用跟 WorkBuddy 同一个账号登录。登录完回来点「重新探测」。",
          [command("复制启动命令", "codebuddy")]
        ),
        step("选择模型", modelCount > 0 ? "ok" : "warn", `当前检测到 ${modelCount} 个模型（来自 codebuddy --help）。`, [
          field("定位默认模型", "CODEBUDDY_MODEL"),
        ]),
      ];
    case "deepseek-harness":
      return [
        step(
          "安装 DeepSeek Harness",
          statusOf(checks, "DeepSeek Harness"),
          "Xgent 直接用 DeepSeek Harness 桌面版自带的 dsh。装在别处的话填桌面版目录；没装桌面版、装的是 npm 版的话，在 DSH_BIN 填 dsh。",
          [
            url("打开 DeepSeek Harness 项目", "https://github.com/deepseek-ai/deepseek-harness"),
            field("定位桌面版目录", "DSH_DESKTOP_DIR"),
            field("定位 dsh 命令", "DSH_BIN"),
          ]
        ),
        step(
          "登录 DeepSeek 账号",
          statusOf(checks, "账号方式"),
          "默认用桌面版登录的 DeepSeek 账号：打开 DeepSeek Harness 桌面版登录一次就行。想改用 API Key，把账号方式改成 api-key，并在 .env 配 DEEPSEEK_API_KEY。",
          [field("定位账号方式", "DSH_PROVIDER")]
        ),
        step("选择模型", "ok", "账号方式能用 deepseek-flash 和 deepseek-v4-pro。", [field("定位默认模型", "DSH_MODEL")]),
      ];
    case "antigravity":
      return [
        step(
          "安装 Antigravity CLI",
          statusOf(checks, "Antigravity CLI"),
          "Xgent Hub 通过 agy 命令（Antigravity CLI）调用 Antigravity。用下面的命令安装（在 PowerShell 里运行），装完运行一次 agy 登录。",
          [
            ...install("antigravity"),
            command("复制安装命令", "irm https://antigravity.google/cli/install.ps1 | iex", "Antigravity CLI 官方安装脚本（PowerShell）。"),
            url("打开下载页", "https://antigravity.google/download"),
            field("定位 agy 路径", "ANTIGRAVITY_BIN"),
            command("复制模型命令", "agy models"),
          ]
        ),
        step("登录并选择模型", statusOf(checks, "账号访问验证", modelCount > 0 ? "ok" : "warn"), `当前检测到 ${modelCount} 个模型。模型列表和登录信息不能证明已通过 Google 账号验证；请在账号区查看访问状态并检查连接。`, [
          command("复制登录/打开命令", "agy"),
          field("定位默认模型", "ANTIGRAVITY_MODEL"),
          field("定位推理强度", "ANTIGRAVITY_EFFORT"),
        ]),
        step("确认额度", statusOf(checks, "用量/登录", "ok"), "额度信息来自 agy 的 /usage 和 /credits。", [
          command("复制额度命令", "agy -p /usage"),
        ]),
      ];
    case "ark-cli":
      return [
        step("安装 Ark CLI", statusOf(checks, "Ark CLI"), "Xgent Hub 通过 arkcli +chat 调用火山方舟。", [
          ...install("ark-cli"),
          command("复制安装命令", `${NPM} install -g @volcengine/ark-cli@latest`),
          field("定位 CLI 路径", "ARK_CLI_BIN"),
        ]),
        step("登录或配置 API Key", statusOf(checks, "登录状态"), "可以用 arkcli auth login，也可以在 Xgent Hub 中填 API Key。", [
          command("复制登录命令", "arkcli auth login"),
          field("定位 API Key", "ARK_CLI_API_KEY"),
          field("定位 Profile", "ARK_CLI_PROFILE"),
        ]),
        step("配置模型 / Endpoint", modelCount > 0 || config.arkCli.defaultModel ? "ok" : "warn", "Platform profile 通常需要 ep-* 推理接入点；没有 Endpoint 时先保留手动文本框。", [
          field("定位模型/Endpoint", "ARK_CLI_MODEL"),
          command("复制资源列表命令", "arkcli resources list --modality text --format json"),
        ]),
      ];
    case "ollama":
      return [
        step("安装并启动 Ollama", statusOf(checks, "Ollama API"), "Ollama 用来在本机跑开源模型，Xgent Hub 直连它的本地接口。没装的话先下载安装，装好后一般会自动在后台运行。", [
          url("下载 Ollama", "https://ollama.com/download"),
          command("复制启动命令", "ollama serve"),
          field("定位 Base URL", "OLLAMA_BASE_URL"),
        ]),
        step("拉取并选择模型", modelCount > 0 ? "ok" : "warn", `当前检测到 ${modelCount} 个本地模型。`, [
          command("复制示例拉取命令", "ollama pull qwen3:8b"),
          command("复制模型列表命令", "ollama list"),
          field("定位默认模型", "OLLAMA_MODEL"),
        ]),
      ];
    case "strata":
      return [
        step("打开 Strata 并加载模型", statusOf(checks, "Strata 服务"), "Strata 在本机跑开源大模型。打开 Strata 桌面版选一个模型加载好（或在终端运行 strata launch），Xgent Hub 会自动找到它的地址和 Key，不用手填。", [
          url("Strata 主页", "https://github.com/Niko1221/Strata"),
          command("复制终端启动命令", "strata launch"),
          field("手动指定地址（一般不用）", "STRATA_BASE_URL"),
        ]),
        step("选择模型", modelCount > 0 ? "ok" : "warn", `当前读到 ${modelCount} 个模型；留空就用 Strata 正在加载的那个。`, [field("定位默认模型", "STRATA_MODEL")]),
      ];
    case "tokenezgo":
      return [
        step("获取 API Key", statusOf(checks, "API Key"), "TokenEZGO 是 Xgent Hub 预置的推荐 OpenAI 兼容 API 中转站，先充值再获取 API Key。", [
          url("打开充值页面", "https://tokenezgo.com", "打开 TokenEZGO 获取余额和 API Key。"),
          field("定位 Base URL", "TOKENEZGO_BASE_URL"),
          field("定位 API Key", "TOKENEZGO_API_KEY"),
          field("定位默认模型", "TOKENEZGO_MODEL"),
        ]),
        step("刷新模型", modelCount > 0 ? "ok" : "warn", `当前检测到 ${modelCount} 个模型；如果网关不暴露 /models，可以手动填默认模型。`, [
          value("复制默认 Base URL", "https://tokenezgo.com/v1"),
        ]),
      ];
    case "doubao":
      return [
        step("填写火山方舟 API", statusOf(checks, "API Key"), "到火山方舟控制台创建 API Key 后填到这里。API 模式只负责模型对话，不会改本地文件。", [
          url("打开火山方舟控制台", "https://console.volcengine.com/ark"),
          field("定位 Base URL", "DOUBAO_BASE_URL"),
          field("定位 API Key", "DOUBAO_API_KEY"),
          field("定位模型/Endpoint", "DOUBAO_MODEL"),
        ]),
        step("选择模型 / Endpoint", modelCount > 0 || config.doubao.defaultModel ? "ok" : "warn", `当前检测到 ${modelCount} 个模型；也可以手动填写火山方舟模型或接入点 ID。`, [
          value("复制默认 Base URL", "https://ark.cn-beijing.volces.com/api/v3"),
        ]),
      ];
    case "hermes":
      return [
        step(
          "接入本机 OpenAI 兼容服务",
          statusOf(checks, "Hermes API"),
          "Hermes 这一项用来接本机任意 OpenAI 兼容的模型服务（比如用 vLLM、LM Studio、llama.cpp 跑起来的 Hermes 等模型），默认地址 http://127.0.0.1:8000。没有这类服务可以不用管它。",
          [
          field("定位 Base URL", "HERMES_BASE_URL"),
          field("定位 API Key", "HERMES_API_KEY"),
          field("定位默认模型", "HERMES_MODEL"),
          ]
        ),
      ];
    case "mock":
      return [
        step("直接测试 UI", "ok", "Mock Agent 不依赖外部服务，可用于验证任务、审批、文件和 Diff 流程。", [readyAction]),
      ];
    default: {
      const custom = getCustomAgent(agentId);
      if (custom?.mode === "api") {
        return [
          step("填写 API 参数", statusOf(checks, "API Key"), "自定义 API 使用 OpenAI 兼容 /chat/completions。", [
            field("定位 Base URL", "CUSTOM_API_BASE_URL"),
            field("定位 API Key", "CUSTOM_API_KEY"),
            field("定位默认模型", "CUSTOM_API_MODEL"),
          ]),
          step("验证模型列表", modelCount > 0 ? "ok" : "warn", `当前检测到 ${modelCount} 个模型；如果网关不支持 /models，可以手动填默认模型。`, []),
        ];
      }
      if (custom?.mode === "acp") {
        return [
          step("填写启动命令", statusOf(checks, "启动命令"), "填上让它进入 ACP 模式的命令，比如 npx -y @google/gemini-cli --acp。", [
            field("定位启动命令", "CUSTOM_ACP_COMMAND"),
            field("定位启动参数", "CUSTOM_ACP_ARGS"),
            field("定位环境变量", "CUSTOM_ACP_ENV"),
          ]),
          step(
            "握手和登录",
            worse(statusOf(checks, "ACP 握手"), statusOf(checks, "登录")),
            "Xgent 启动它、握手、开一个空对话看看能不能用，不发提示词、不花额度。要登录的，先在终端里直接运行它登录好。",
            [field("定位登录方式", "CUSTOM_ACP_AUTH_METHOD")]
          ),
          step("选模型", modelCount > 0 ? "ok" : "warn", modelCount > 0 ? `它提供了 ${modelCount} 个模型，可以在任务里选。` : "它没有报可选的模型，就用它自己的默认模型。", [
            field("定位默认模型", "CUSTOM_ACP_MODEL"),
          ]),
        ];
      }
      return [
        step("填写 CLI 参数", statusOf(checks, "CLI 命令"), "自定义 CLI 通过命令和参数模板把任务交给本机工具。", [
          field("定位 CLI 命令", "CUSTOM_CLI_COMMAND"),
          field("定位参数模板", "CUSTOM_CLI_ARGS_TEMPLATE"),
          field("定位模型参数", "CUSTOM_CLI_MODEL_ARG_TEMPLATE"),
        ]),
      ];
    }
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** "codex-cli 0.162.0-alpha.17.2" → "0.162.0-alpha.17.2" */
function parseCodexVersion(text: string): string | null {
  return text.match(/(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/)?.[1] ?? null;
}

/** 只比主版本号部分（0.162.0-alpha 和 0.162.0 算同一档），a 比 b 旧返回负数。 */
function compareVersionCore(a: string, b: string): number {
  const pa = a.split(/[-+]/)[0].split(".").map(Number);
  const pb = b.split(/[-+]/)[0].split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

let npmLatestCache: { version: string | null; at: number } | null = null;

/** npm 上 @openai/codex 的最新版本，12 小时问一次；没网就算了。 */
async function latestCodexOnNpm(): Promise<string | null> {
  if (npmLatestCache && Date.now() - npmLatestCache.at < 12 * 60 * 60 * 1000) return npmLatestCache.version;
  let version: string | null = null;
  try {
    const res = await fetch("https://registry.npmjs.org/@openai/codex/latest", { signal: AbortSignal.timeout(6_000) });
    if (res.ok) version = ((await res.json()) as { version?: string }).version ?? null;
  } catch {
    version = null;
  }
  npmLatestCache = { version, at: Date.now() };
  return version;
}

/** Codex 桌面版自带的命令行（%LOCALAPPDATA%\OpenAI\Codex\bin\<哈希>\codex.exe），取最新那个的版本。 */
async function desktopCodexVersion(): Promise<string | null> {
  if (process.platform !== "win32") return null;
  const binRoot = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "OpenAI", "Codex", "bin");
  let newest: string | null = null;
  try {
    for (const dir of fs.readdirSync(binRoot)) {
      const exe = path.join(binRoot, dir, "codex.exe");
      if (!fs.existsSync(exe)) continue;
      const result = await runCli(exe, ["--version"], 10_000);
      const version = parseCodexVersion(`${result.stdout}\n${result.stderr}`);
      if (version && (!newest || compareVersionCore(version, newest) > 0)) newest = version;
    }
  } catch {
    return null;
  }
  return newest;
}

function runCli(bin: string, args: string[], timeoutMs = 15_000, opts: { preferCmdShim?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: CliResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawnCli(bin, args, { cwd: process.cwd(), preferCmdShim: opts.preferCmdShim, env: opts.env });
    } catch (err) {
      finish({ code: null, stdout: "", stderr: "", error: err as Error });
      return;
    }
    child.stdin?.end();

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr?.on("data", (d) => (stderr += d.toString("utf8")));

    const timer = setTimeout(() => {
      child.kill();
      finish({ code: null, stdout, stderr: `${stderr}\n命令超时。`.trim() });
    }, timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      finish({ code: null, stdout, stderr, error });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({ code, stdout, stderr });
    });
  });
}

async function fetchJson(url: string, headers?: Record<string, string>, timeoutMs = 10_000): Promise<{ ok: boolean; status?: number; data?: any; text?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    const text = await res.text().catch(() => "");
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // plain text health response
    }
    return { ok: res.ok, status: res.status, data, text };
  } catch (err) {
    return { ok: false, text: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

function checkCli(checks: AgentDiagnosticCheck[], label: string, bin: string, opts: { preferCmdShim?: boolean } = {}): string | null {
  const resolved = resolveCliBinary(bin, opts);
  if (resolved) addCheck(checks, label, "ok", resolved);
  else addCheck(checks, label, "error", `找不到 ${bin}`);
  return resolved;
}

function authHeaders(apiKey: string): Record<string, string> {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

function parseArkAuth(stdout: string): string {
  try {
    const parsed = JSON.parse(stdout);
    if (parsed?.logged_in) {
      const profile = parsed.active_profile?.name ? `，profile=${parsed.active_profile.name}` : "";
      const kind = parsed.active_profile?.type ? `，类型=${parsed.active_profile.type}` : "";
      const remaining = parsed.volc_sso?.remaining ? `，SSO 剩余 ${parsed.volc_sso.remaining}` : "";
      return `已登录（${parsed.auth_method ?? "arkcli"}${profile}${kind}${remaining}）`;
    }
    return "arkcli 未登录";
  } catch {
    return stripAnsi(stdout).trim().slice(0, 300) || "无法解析登录状态";
  }
}

async function collectModels(checks: AgentDiagnosticCheck[], agentId: string): Promise<AgentDiagnosticSummary | undefined> {
  const adapter = getAdapter(agentId);
  if (!adapter?.listModels) return undefined;
  const models = await withTimeout(adapter.listModels(), 35_000, [] as ModelOption[]);
  if (models.length > 0) {
    addCheck(checks, "模型列表", "ok", `检测到 ${models.length} 个模型`);
  } else {
    addCheck(checks, "模型列表", "warn", "没有检测到可选模型；如果该 Agent 支持手动模型名，可在配置里填写默认模型。");
  }
  return summarizeOptions(models);
}

async function collectSubAgents(checks: AgentDiagnosticCheck[], agentId: string): Promise<AgentDiagnosticSummary | undefined> {
  const adapter = getAdapter(agentId);
  if (!adapter?.listSubAgents) return undefined;
  const subAgents = await withTimeout(adapter.listSubAgents(), 25_000, [] as ModelOption[]);
  if (subAgents.length > 0) addCheck(checks, "子 Agent", "ok", `检测到 ${subAgents.length} 个子 Agent`);
  else addCheck(checks, "子 Agent", "ok", "没有检测到子 Agent，默认路由仍可使用。");
  return summarizeOptions(subAgents);
}

async function collectUsage(checks: AgentDiagnosticCheck[], agentId: string): Promise<string | null | undefined> {
  const adapter = getAdapter(agentId);
  if (!adapter?.getUsageSummary) return undefined;
  // 能加多个账号的（Codex、Claude Code）登录状态读得准；Antigravity 的登录在系统凭据里，读不到不代表没登录。
  const account = adapter.account?.();
  if (account?.supportsMultiple && !account.loggedIn) {
    addCheck(checks, "用量/登录", "warn", "这个账号还没登录，查不到额度。");
    return undefined;
  }
  const usage = await withTimeout(adapter.getUsageSummary(), 35_000, null);
  if (usage) addCheck(checks, "用量/登录", "ok", usage.split("\n")[0] ?? "已返回用量信息");
  else addCheck(checks, "用量/登录", "warn", "未返回用量信息；可能是不支持查询、未登录或服务暂不可用。");
  return usage;
}

/** 返回 true 表示这个 Agent 依赖的 CLI 在本机找不到。 */
async function diagnoseBuiltin(
  agentId: string,
  checks: AgentDiagnosticCheck[],
  nextSteps: string[],
  accountHome: string | null = null,
  account: AgentAccountInfo | null = null,
  claudeEnv: NodeJS.ProcessEnv | undefined = undefined
): Promise<boolean> {
  switch (agentId) {
    case "grok-build":
    case "grok-bot": {
      const build = agentId === "grok-build";
      if (!checkCli(checks, build ? "Grok Build CLI" : "Grok Bot 社区 CLI", build ? config.grokBuild.bin : config.grokBot.bin, { preferCmdShim: true })) {
        nextSteps.push(build ? "安装官方 Grok Build CLI，再在账号区登录。" : "安装社区 grok-bot-cli，并在官方 Grok Bot 桌面版登录。");
        return true;
      }
      const version = await runGrokCli(agentId, ["--version"]).catch(() => "无法读取版本");
      addCheck(checks, "CLI 版本", version === "无法读取版本" ? "warn" : "ok", version);
      addCheck(checks, "Grok 账号", account?.loggedIn ? "ok" : "warn", account?.loggedIn ? "已核验登录" : account?.statusMessage || (build ? "请在账号区登录 Grok" : "请先在 Grok Bot 桌面版登录，然后回来刷新"));
      if (!account?.loggedIn) nextSteps.push(account?.statusMessage || (build ? "在上方账号区点击「登录 Grok 账号」。" : "在 Grok Bot 桌面版登录并创建 Bot，然后刷新本页。"));
      if (!build) addCheck(checks, "执行位置", "ok", "云端 Bot；本机工作区不会自动同步。停止按钮只结束本地等待，云端任务请在 Grok Bot 中停止。");
      break;
    }
    case "doubao-cli": {
      if (!checkCli(checks, "豆包 CLI", config.doubaoCli.bin)) {
        nextSteps.push("安装 @bytedance/doubao-cli 后，在账号区扫码登录。");
        return true;
      }
      if (!account?.loggedIn) { addCheck(checks, "豆包账号", "warn", "请在账号区扫码登录"); nextSteps.push("使用豆包手机 App 扫码确认登录，然后刷新模型列表。"); }
      break;
    }
    case "codex": {
      if (!checkCli(checks, "Codex CLI", config.codex.bin, { preferCmdShim: true })) {
        nextSteps.push("安装：npm install -g @openai/codex，然后运行 codex login。");
        return true;
      }
      const codexEnv = accountHome ? codexEnvForHome(accountHome) : undefined;
      if (codexEnv) addCheck(checks, "账号目录", "ok", accountHome!);
      const status = await runCli(config.codex.bin, ["login", "status"], 15_000, { preferCmdShim: true, env: codexEnv });
      // 账号目录不在默认位置时 codex 会多打一行"不建 PATH 别名"的 WARNING，跟登录状态无关。
      const text = stripAnsi(`${status.stdout}\n${status.stderr}`)
        .split(/\r?\n/)
        .filter((line) => line.trim() && !line.startsWith("WARNING:"))
        .join("\n")
        .trim();
      if (status.code === 0 && /logged in/i.test(text) && !/not logged in/i.test(text)) {
        const who = account?.email ? `${account.email}${account.plan ? `（${account.plan}）` : ""}` : null;
        addCheck(checks, "登录状态", "ok", who ? `${text}：${who}` : text);
      } else {
        addCheck(checks, "登录状态", "warn", text || "无法确认 Codex 登录状态");
        nextSteps.push("点上面「Codex 账号」里的「登录」，或在终端运行登录命令，完成后再刷新诊断。");
      }
      addCheck(checks, "沙箱", config.codex.sandboxMode === "danger-full-access" ? "warn" : "ok", config.codex.sandboxMode);

      // 版本：Xgent Hub 用的是命令行版 Codex（npm 装的），它不会跟着桌面版自动更新。版本旧时 OpenAI 只给它旧模型，
      // 这里的模型列表就会比桌面版少（两者还共用 ~/.codex/models_cache.json，谁最后跑谁的列表生效）。
      const versionResult = await runCli(config.codex.bin, ["--version"], 15_000, { preferCmdShim: true, env: codexEnv });
      const cliVersion = parseCodexVersion(`${versionResult.stdout}\n${versionResult.stderr}`);
      const [npmLatest, desktopVersion] = await Promise.all([latestCodexOnNpm(), desktopCodexVersion()]);
      const newer = [npmLatest, desktopVersion].filter((v): v is string => Boolean(v)).sort((a, b) => compareVersionCore(b, a))[0] ?? null;
      const reference = [npmLatest ? `npm 最新 ${npmLatest}` : null, desktopVersion ? `桌面版自带 ${desktopVersion}` : null].filter(Boolean).join("，");
      if (!cliVersion) {
        addCheck(checks, "版本", "warn", "读不到命令行版 Codex 的版本号");
      } else if (newer && compareVersionCore(cliVersion, newer) < 0) {
        addCheck(
          checks,
          "版本",
          "warn",
          `命令行版 Codex 是 ${cliVersion}，比较旧（${reference}）。版本旧时 OpenAI 只给它提供旧模型，所以这里的模型会比桌面版少。用下面「保持 Codex CLI 最新」里的命令升级。`
        );
        nextSteps.push("升级命令行版 Codex：npm install -g @openai/codex@latest，升级后点「重新探测」。");
      } else {
        addCheck(checks, "版本", "ok", `${cliVersion}（已是最新${reference ? `；${reference}` : ""}）`);
      }
      break;
    }
    case "openclaw": {
      if (!checkCli(checks, "OpenClaw CLI", config.openclaw.bin)) {
        nextSteps.push("安装 OpenClaw CLI：npm install -g openclaw，并确认 openclaw 在 PATH 中。");
        return true;
      }
      const gateway = await runCli(config.openclaw.bin, ["gateway", "status"], 25_000);
      const output = stripAnsi(`${gateway.stdout}\n${gateway.stderr}`).trim();
      if (gateway.code === 0 && /Connectivity probe:\s*ok|Runtime:\s*running/i.test(output)) {
        const line = output.split(/\r?\n/).find((l) => /Runtime:|Connectivity probe:|Dashboard:/i.test(l));
        addCheck(checks, "Gateway", "ok", line ?? "Gateway 正常");
      } else {
        addCheck(checks, "Gateway", "warn", output.slice(0, 500) || "无法确认 Gateway 状态");
        nextSteps.push("运行 openclaw gateway run 或确认 OpenClaw Gateway 服务已启动。");
      }
      break;
    }
    case "claude-code": {
      if (!checkCli(checks, "Claude Code CLI", config.claudeCode.bin)) {
        nextSteps.push("安装 Claude Code：在 PowerShell 运行 irm https://claude.ai/install.ps1 | iex，或在配置里填写 CLAUDE_CODE_BIN 的完整路径。");
        return true;
      }
      if (config.claudeCode.bin !== config.claudeCode.configuredBin) {
        addCheck(checks, "版本", "ok", `配置的是 ${config.claudeCode.configuredBin}，已自动改用最新版本 ${config.claudeCode.bin}`);
      }
      // 登录状态要单独查：查用量的 `claude -p /usage` 不登录也能返回本地统计，光看它会把"登录过期"误判成正常。
      if (accountHome) addCheck(checks, "账号目录", "ok", accountHome);
      if (account?.authMode === "apikey") addCheck(checks, "API Key", "ok", account.baseUrl ? `走中转站 ${account.baseUrl}（Key ···${account.apiKeyHint}）` : `官方 API（Key ···${account.apiKeyHint}）`);
      const auth = await runCli(config.claudeCode.bin, ["auth", "status", "--json"], 20_000, { env: claudeEnv });
      let loggedIn: boolean | null = null;
      let authMethod = "";
      let who = "";
      try {
        const parsed = JSON.parse(stripAnsi(auth.stdout).trim());
        loggedIn = Boolean(parsed?.loggedIn);
        authMethod = String(parsed?.authMethod ?? "");
        who = [parsed?.email, parsed?.subscriptionType].filter((part) => typeof part === "string" && part).join("，");
      } catch {
        loggedIn = null;
      }
      if (loggedIn) {
        addCheck(checks, "登录状态", "ok", `已登录（${[authMethod, who].filter(Boolean).join("：") || "未知方式"}）`);
      } else if (loggedIn === false) {
        addCheck(checks, "登录状态", "error", "没有登录，或者登录已过期。Claude Code 的任务和聊天现在都会失败。");
        nextSteps.push(`重新登录 Claude Code：点上面「账号」里的「登录 Claude 账号」，或在 PowerShell 运行 ${claudeLoginCommand(accountHome)}，在打开的浏览器里登录，完成后点「重新探测」。`);
      } else {
        addCheck(checks, "登录状态", "warn", stripAnsi(`${auth.stdout}\n${auth.stderr}`).trim().slice(0, 300) || "无法确认 Claude Code 登录状态");
      }
      addCheck(checks, "Headless 参数", "ok", config.claudeCode.args.join(" "));
      break;
    }
    case "codebuddy": {
      if (!checkCli(checks, "CodeBuddy CLI", config.codebuddy.bin, { preferCmdShim: true })) {
        nextSteps.push("安装 CodeBuddy Code：在 PowerShell 运行 npm i -g @tencent-ai/codebuddy-code，或在配置里填写 CODEBUDDY_BIN 的完整路径。");
        return true;
      }
      // 登录信息加密存放，没法不花额度地提前确认；没登录的话第一次跑任务就会提示怎么登录。
      addCheck(checks, "登录", "ok", "用 WorkBuddy 账号在终端运行 codebuddy 后 /login 一次即可；没登录时任务会直接提示。");
      if (config.codebuddy.defaultModel) addCheck(checks, "默认模型", "ok", config.codebuddy.defaultModel);
      addCheck(checks, "Headless 参数", "ok", config.codebuddy.args.join(" "));
      break;
    }
    case "deepseek-harness": {
      const launch = resolveDshLaunch();
      if (!launch) {
        addCheck(checks, "DeepSeek Harness", "error", config.deepseekHarness.bin ? `找不到 ${config.deepseekHarness.bin}` : `桌面版不在 ${config.deepseekHarness.desktopDir}`);
        nextSteps.push("安装 DeepSeek Harness 桌面版并登录 DeepSeek 账号，或在配置里填写桌面版目录 / dsh 命令。");
        return true;
      }
      addCheck(checks, "DeepSeek Harness", "ok", launch.viaShim ? launch.command : `桌面版自带的 dsh（${launch.command}）`);
      addCheck(
        checks,
        "账号方式",
        config.deepseekHarness.provider === "api-key" && !process.env.DEEPSEEK_API_KEY ? "warn" : "ok",
        config.deepseekHarness.provider === "api-key"
          ? process.env.DEEPSEEK_API_KEY ? "API Key（DEEPSEEK_API_KEY）" : "API Key 模式，但没配 DEEPSEEK_API_KEY"
          : "桌面版登录的 DeepSeek 账号；没登录时任务会直接提示"
      );
      addCheck(checks, "默认模型", "ok", config.deepseekHarness.defaultModel || "deepseek-flash");
      break;
    }
    case "antigravity": {
      if (!checkCli(checks, "Antigravity CLI", config.antigravity.bin)) {
        nextSteps.push("安装 Antigravity CLI：在 PowerShell 运行 irm https://antigravity.google/cli/install.ps1 | iex，或在配置里填写 agy.exe 的完整路径。");
        return true;
      }
      if (account?.email) addCheck(checks, "当前账号", "ok", `${account.email}（Antigravity 一台电脑只能登录一个账号）`);
      if (account?.accessIssue) {
        addCheck(checks, "账号访问验证", "warn", account.accessIssue.message);
        nextSteps.push("在上方账号区打开 Google 验证页面，完成后点击检查连接；已登录不代表验证已通过。");
      }
      if (config.antigravity.defaultModel) addCheck(checks, "默认模型", "ok", config.antigravity.defaultModel);
      break;
    }
    case "ark-cli": {
      if (!checkCli(checks, "Ark CLI", config.arkCli.bin)) {
        nextSteps.push("安装：npm install -g @volcengine/ark-cli@latest，然后运行 arkcli auth login。");
        return true;
      }
      const auth = await runCli(config.arkCli.bin, ["auth", "status", "--format", "json"], 20_000);
      const authText = `${auth.stdout}\n${auth.stderr}`;
      const parsedAuth = parseArkAuth(auth.stdout);
      if (/已登录/.test(parsedAuth) || config.arkCli.apiKey) addCheck(checks, "登录状态", "ok", parsedAuth);
      else {
        addCheck(checks, "登录状态", "warn", stripAnsi(authText).trim().slice(0, 500) || "arkcli 未登录");
        nextSteps.push("运行 arkcli auth login，或在配置中填写 ARK_CLI_API_KEY。");
      }
      if (config.arkCli.defaultModel) addCheck(checks, "默认模型/Endpoint", "ok", config.arkCli.defaultModel);
      else nextSteps.push("如果当前是 platform profile，需要在 ARK_CLI_MODEL 或新建任务模型框里填 ep-* Endpoint ID。");
      break;
    }
    case "ollama": {
      const url = `${config.ollama.baseUrl.replace(/\/$/, "")}/api/tags`;
      const tags = await fetchJson(url, undefined, 8_000);
      if (tags.ok) addCheck(checks, "Ollama API", "ok", url);
      else {
        addCheck(checks, "Ollama API", "error", tags.text || `HTTP ${tags.status}`);
        nextSteps.push("启动 Ollama：ollama serve，或在 Windows 上用 xgent.bat start 让 Xgent Hub 一起带起 Ollama。");
      }
      break;
    }
    case "strata": {
      const result = await fetchStrataModels();
      if (!result.instance) {
        addCheck(checks, "Strata 服务", "error", result.error ?? "没找到正在运行的 Strata");
        nextSteps.push("打开 Strata 桌面版并加载一个模型，或在终端运行 strata launch。");
      } else {
        const how = { config: "配置里填的地址", desktop: "自动找到，Strata「API 服务」页上的地址", local: "自动找到，Strata 内部的模型服务", probe: "试端口找到" }[result.instance.source];
        addCheck(checks, "Strata 服务", result.error ? "error" : "ok", `${result.instance.baseUrl}/v1（${how}）${result.error ? `：${result.error}` : ""}`);
        const keyFromConfig = Boolean(config.strata.apiKey) && result.instance.apiKey === config.strata.apiKey.trim();
        if (result.instance.keyRejected) addCheck(checks, "API Key", "error", config.strata.apiKey ? "配置里填的和自动读到的 Key 都不对；本机用的话把配置里的 API Key 清空" : "自动读到的 Key 不对；请在 Strata「API 服务」页确认密钥");
        else addCheck(checks, "API Key", result.instance.apiKey ? "ok" : "warn", result.instance.apiKey ? (keyFromConfig ? "用配置里填的" : "已自动读取") : "Strata 没开 Key");
        if (result.models.length) addCheck(checks, "模型", "ok", result.models.map((model) => model.id).join("、"));
      }
      break;
    }
    case "tokenezgo": {
      if (!config.tokenezgo.apiKey) {
        addCheck(checks, "API Key", "error", "TOKENEZGO_API_KEY 未设置");
        nextSteps.push("打开 https://tokenezgo.com 充值并获取 API Key，然后在推荐 API 中转站配置页填写。");
      } else addCheck(checks, "API Key", "ok", "已设置");
      addCheck(checks, "Base URL", config.tokenezgo.baseUrl ? "ok" : "error", config.tokenezgo.baseUrl || "未设置");
      break;
    }
    case "doubao": {
      if (!config.doubao.apiKey) {
        addCheck(checks, "API Key", "error", "DOUBAO_API_KEY 未设置");
        nextSteps.push("在 Doubao 配置页填写火山方舟 API Key，或暂时保留手动模型/Endpoint 文本框。");
      } else addCheck(checks, "API Key", "ok", "已设置");
      addCheck(checks, "Base URL", config.doubao.baseUrl ? "ok" : "error", config.doubao.baseUrl || "未设置");
      break;
    }
    case "hermes": {
      const url = `${config.hermes.baseUrl.replace(/\/$/, "")}/v1/models`;
      const models = await fetchJson(url, config.hermes.apiKey ? authHeaders(config.hermes.apiKey) : undefined, 8_000);
      if (models.ok) addCheck(checks, "Hermes API", "ok", url);
      else {
        addCheck(checks, "Hermes API", "warn", models.text || `HTTP ${models.status}`);
        nextSteps.push("确认 Hermes OpenAI 兼容服务已启动，或检查 HERMES_BASE_URL。");
      }
      break;
    }
    case "mock": {
      addCheck(checks, "本地模拟", "ok", "无需外部服务，适合测试 UI/审批/Diff 流程。");
      break;
    }
  }
  return false;
}

/** 等 ACP 探测最多这么久：第一次用 npx 要先下载，等不到就先返回，探测在后台接着跑完，再点「重新探测」看结果。 */
const ACP_PROBE_WAIT_MS = 40_000;

/** 把一次 ACP 探测的结果写成诊断项。 */
export function describeAcpProbe(probe: AcpProbeResult, checks: AgentDiagnosticCheck[], nextSteps: string[]): void {
  const tail = probe.stderr ? `。它的输出：${probe.stderr.slice(-600)}` : "";
  if (probe.stage === "start" || probe.stage === "initialize") {
    addCheck(checks, "ACP 握手", "error", `${probe.error ?? "握手失败"}${tail}`);
    nextSteps.push("检查启动命令和参数：要让它进入 ACP 模式（常见的是加 --acp 或 acp），可以先在终端里运行同样的命令看看会不会报错。");
    return;
  }
  const who = [probe.agentName, probe.agentVersion].filter(Boolean).join(" ") || "它";
  addCheck(checks, "ACP 握手", "ok", `${who}，协议版本 ${probe.protocolVersion ?? "未报"}，用时 ${Math.round(probe.elapsedMs / 100) / 10} 秒`);
  if (probe.stage === "session") {
    addCheck(checks, "登录", "error", `${probe.error ?? "新建对话失败"}${probe.authRequired ? "" : tail}`);
    nextSteps.push(
      probe.authRequired
        ? "先在终端里直接运行它（不带 ACP 参数）按提示登录；用 API Key 的，把 Key 填进环境变量，「登录方式」填对应的 ID。"
        : "握手成功但开不了对话：看看上面的报错，或者先在终端里直接运行它试试。"
    );
    return;
  }
  addCheck(checks, "登录", "ok", probe.authMethods.length ? "能直接开对话（已经登录，或者不用登录）" : "不需要登录");
  const caps = probe.capabilities;
  if (caps) {
    const resume = caps.loadSession || caps.resume ? "能接着之前的对话" : "接不上之前的对话（每轮把之前的对话带在提示词里）";
    addCheck(
      checks,
      "能力",
      "ok",
      [
        resume,
        caps.image ? "收图片" : "不收图片（只在提示词里写路径）",
        caps.httpMcp ? "支持 HTTP 类型的 MCP" : "只支持本机命令类型的 MCP",
        probe.hasPlanMode
          ? probe.planApprovalOwnUiOnly
            ? "有计划模式，但只能在它自己的界面里批准（Xgent 的计划模式只靠提示词约束）"
            : "有计划模式"
          : "没有计划模式（计划模式只靠提示词约束）",
      ].join("；")
    );
  }
}

async function diagnoseCustom(agentId: string, checks: AgentDiagnosticCheck[], nextSteps: string[], refresh = false): Promise<{ skipQueries: boolean } | void> {
  const custom = getCustomAgent(agentId);
  if (!custom) return;

  if (custom.mode === "acp") {
    const spec = custom.acp;
    if (!spec?.command) {
      addCheck(checks, "启动命令", "error", "未设置");
      nextSteps.push("在配置页填写启动命令和参数。");
      return { skipQueries: true };
    }
    if (!checkCli(checks, "启动命令", spec.command)) {
      nextSteps.push(`先装好 ${spec.command}，或者在配置页填程序的完整路径。`);
      return { skipQueries: true };
    }
    const probe = await withTimeout(probeAcpAgent(spec, { refresh }), ACP_PROBE_WAIT_MS, null);
    if (!probe) {
      addCheck(checks, "ACP 握手", "warn", "还在启动它（第一次用 npx 要先下载，可能要一两分钟），过一会点「重新探测」看结果");
      return { skipQueries: true };
    }
    describeAcpProbe(probe, checks, nextSteps);
    return { skipQueries: !probe.ok };
  }

  if (custom.mode === "api") {
    const baseUrl = custom.api?.baseUrl ?? "";
    const apiKey = custom.api?.apiKey ?? "";
    addCheck(checks, "Base URL", baseUrl ? "ok" : "error", baseUrl || "未设置");
    addCheck(checks, "API Key", apiKey ? "ok" : "error", apiKey ? "已设置" : "未设置");
    if (!baseUrl || !apiKey) nextSteps.push("在配置页补齐 Base URL 和 API Key。");
    return;
  }

  const command = custom.cli?.command ?? "";
  if (!command) {
    addCheck(checks, "CLI 命令", "error", "未设置");
    nextSteps.push("在配置页填写 CLI 命令和参数模板。");
    return;
  }
  checkCli(checks, "CLI 命令", command);
  addCheck(checks, "参数模板", custom.cli?.argsTemplate ? "ok" : "error", custom.cli?.argsTemplate || "未设置");
}

function statusText(status: AgentDiagnosticStatus): string {
  if (status === "ok") return "可用";
  if (status === "warn") return "需要注意";
  return "不可用";
}

export async function diagnoseAgent(agentId: string, opts: { refresh?: boolean } = {}): Promise<AgentDiagnostics> {
  const adapter = getAdapter(agentId);
  if (!adapter) throw new Error(`未知 agent: ${agentId}`);

  if (agentId === "grok-build" || agentId === "grok-bot") await refreshGrokLogin(agentId, true);
  const descriptor = toDescriptor(adapter);
  const checks: AgentDiagnosticCheck[] = [];
  const nextSteps: string[] = [];

  // CLI 类 Agent 没装 CLI 时 configured=false，但配置本身没错，标成"需配置"，真正的错误由下面的 CLI 检查给出。
  // 另外添加的 Codex 账号跟内置 Codex 走同一套检查，只是换成自己的账号目录。
  // 另外添加的 Claude Code 账号同理；accountHome 是要额外带上的账号目录（默认 Claude 账号不用带）。
  const codexHome = codexHomeForAgent(agentId);
  const isClaude = Boolean(claudeHomeForAgent(agentId));
  const builtinKey = codexHome ? "codex" : isClaude ? "claude-code" : agentId;
  // 默认 Claude 账号一般不用带目录；指定了 CLAUDE_CONFIG_DIR（应用版用自己的登录文件夹）时复制出去的命令要带上。
  const accountHome = codexHome ?? getClaudeAccount(agentId)?.home ?? (isClaude && process.env.CLAUDE_CONFIG_DIR ? process.env.CLAUDE_CONFIG_DIR : null);
  const cliKinds = new Set(["codex", "claude-code", "codebuddy", "deepseek-harness", "antigravity", "ark-cli", "doubao-cli", "openclaw", "grok-build", "grok-bot"]);
  addCheck(
    checks,
    "Agent 配置",
    descriptor.configured ? "ok" : cliKinds.has(builtinKey) ? "warn" : "error",
    descriptor.configHint || "无额外配置"
  );
  const cliMissing = await diagnoseBuiltin(builtinKey, checks, nextSteps, accountHome, descriptor.account, isClaude ? claudeEnvForAgent(agentId) : undefined);
  const customState = await diagnoseCustom(agentId, checks, nextSteps, opts.refresh === true);

  // CLI 都找不到时，模型列表、用量这些查询要么查不到、要么返回写死的默认值，显示出来只会是假的"正常"。
  // ACP Agent 握手没成功（或者还在启动）时也一样，模型列表要等它能开对话才读得到。
  const [models, subAgents, usage] = cliMissing || customState?.skipQueries
    ? [undefined, undefined, undefined]
    : await Promise.all([
        collectModels(checks, agentId),
        collectSubAgents(checks, agentId),
        // 没配置好（比如中转站没填 Key）时用量查询只会返回一句固定说明，不能算"正常"。
        descriptor.configured ? collectUsage(checks, agentId) : Promise.resolve(undefined),
      ]);
  const setupSteps = buildSetupSteps(builtinKey, checks, models, subAgents, cliMissing, accountHome);

  if (!nextSteps.length) nextSteps.push("当前没有必须处理的问题，可以直接创建任务测试。");

  const status = finalStatus(checks);
  return {
    agentId,
    status,
    summary: `${descriptor.name}：${statusText(status)}`,
    updatedAt: new Date().toISOString(),
    checks,
    nextSteps,
    setupSteps,
    models,
    subAgents,
    usage,
  };
}
