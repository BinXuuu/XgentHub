import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { AgentDescriptor } from "../api/types";

/**
 * 不选模型时实际会用哪个。API 底座没填默认模型时由服务端自动挑一个，所以要问它；说不准时返回 null。
 * revision 变了会重新问一次（比如聊天里又回了一条）。
 */
export function useDefaultModel(agent: AgentDescriptor | null | undefined, revision: unknown = 0): string | null {
  const [found, setFound] = useState<{ agentId: string; model: string | null } | null>(null);
  const agentId = agent?.supportsModelSelection && agent.configured ? agent.id : null;
  useEffect(() => {
    if (!agentId) return;
    let cancelled = false;
    api
      .getDefaultModel(agentId)
      .then(({ model }) => !cancelled && setFound({ agentId, model }))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [agentId, revision]);
  if (!agent) return null;
  return (found?.agentId === agent.id ? found.model : null) ?? agent.defaultModel;
}

/** 模型选择框里「默认」那一项怎么写。 */
export function defaultModelLabel(model: string | null): string {
  return model ? `默认：${model}` : "默认";
}
