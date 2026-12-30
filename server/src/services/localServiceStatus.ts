import { setTimeout as delay } from "node:timers/promises";
import { config } from "../config.ts";
import { fetchStrataModels } from "../adapters/strata.ts";
import type { AgentAdapter } from "../adapters/types.ts";

/**
 * Hermes / Ollama / Strata 靠一个本机（或指定地址的）HTTP 服务干活：填了地址、装了软件都不代表服务开着。
 * 这里问一下开没开，给界面区分「连上了」和「没开」。只读模型列表，不会加载模型。
 */
const PROBES: Partial<Record<string, () => Promise<boolean>>> = {
  hermes: () => answers(config.hermes.baseUrl, "/v1/models", config.hermes.apiKey),
  ollama: () => answers(config.ollama.baseUrl, "/api/tags"),
  strata: async () => !(await fetchStrataModels()).error,
};

const CACHE_MS = 15_000;
const WAIT_MS = 1_500;

const online = new Map<string, boolean>();
let checkedAt = 0;
let pending: Promise<unknown> | null = null;

async function answers(baseUrl: string, path: string, apiKey?: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}${path}`, {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(WAIT_MS),
    });
    void res.body?.cancel();
    return res.status !== 401 && res.status !== 403;
  } catch {
    return false;
  }
}

/** 查一遍本地服务（结果缓存十几秒）。最多等一秒半，慢的让它在后台查完。 */
export async function ensureLocalServicesChecked(adapters: AgentAdapter[]): Promise<void> {
  if (!pending && Date.now() - checkedAt >= CACHE_MS) {
    const checks = adapters.flatMap((adapter) => {
      // Agent（角色）跟着底座走，不用单独查。
      const probe = adapter.roleInfo ? undefined : PROBES[adapter.kind];
      if (!probe || !adapter.isConfigured()) return [];
      const id = adapter.id ?? adapter.kind;
      if (!online.has(id)) online.set(id, false); // 第一次还没回话就先算没开：开着的服务几毫秒就回
      return [probe().then((ok) => void online.set(id, ok), () => void online.set(id, false))];
    });
    pending = Promise.all(checks).finally(() => {
      checkedAt = Date.now();
      pending = null;
    });
  }
  if (pending) await Promise.race([pending, delay(WAIT_MS, undefined, { ref: false })]);
}

/** 只有查过、确实没开才算；没查过的（不是本地服务类的）一律不算。 */
export function isServiceOffline(agentId: string): boolean {
  return online.get(agentId) === false;
}
