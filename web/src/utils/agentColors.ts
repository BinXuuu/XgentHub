// 每种 Agent 一个固定颜色：工作台的额度卡片、任务列表、对话里谁在说话都用它，一眼分得清是哪个 Agent。
export const AGENT_KIND_COLORS: Record<string, string> = {
  "grok-build": "#475569",
  "grok-bot": "#64748b",
  mock: "#6b7280",
  openclaw: "#f59e0b",
  codex: "#4f8cff",
  "claude-code": "#a78bfa",
  codebuddy: "#6366f1",
  "deepseek-harness": "#4d6bfe",
  antigravity: "#f43f5e",
  "ark-cli": "#0ea5e9",
  hermes: "#22c55e",
  ollama: "#14b8a6",
  strata: "#8b5cf6",
  tokenezgo: "#f97316",
  "doubao-cli": "#f43f5e",
  doubao: "#ef4444",
  "custom-api": "#38bdf8",
  "custom-cli": "#eab308",
  "custom-acp": "#0ea5e9",
};

export function agentColor(kind: string | null | undefined): string {
  return (kind && AGENT_KIND_COLORS[kind]) || "#6b7280";
}
