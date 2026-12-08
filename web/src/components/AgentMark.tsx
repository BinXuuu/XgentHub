import { agentColor } from "../utils/agentColors";

/** 谁在说话：Agent 颜色的小圆角方块 + 名字第一个字。只是装饰，名字本身就在旁边，读屏软件跳过它。 */
export function AgentMark({ name, kind }: { name: string; kind?: string | null }) {
  const initial = Array.from(name.trim())[0]?.toUpperCase() ?? "A";
  return (
    <span className="agent-mark" style={{ background: agentColor(kind) }} aria-hidden="true">
      {initial}
    </span>
  );
}
