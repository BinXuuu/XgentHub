import { db } from "../db/index.ts";
import type { ModelOption } from "../types.ts";

// 只会对话的 API 底座（自定义 API、中转站、Doubao）每次请求都必须写明模型，服务端没有「默认模型」这回事。
// 用户既没选模型、配置里也没填默认模型时，由这里挑一个：
//   1. 最近一次用这个底座（或套在它上面的 Agent）跑成功的模型，前提是现在的列表里还有它；
//   2. 从来没选过：列表里第一个能聊天的（跳过画图、语音、向量这类）。
// 自己电脑上的模型（Ollama，或地址填本机 / 局域网的自定义 API）不自动挑：加载模型会占满显卡，用哪个必须用户自己选。

const LIST_TTL_MS = 10 * 60_000;
const LIST_TIMEOUT_MS = 15_000;
const RECENT_LIMIT = 20;

/** 名字一看就不是用来聊天的：画图、视频、语音、向量、重排、审核。 */
const NOT_CHAT =
  /embed|rerank|moderation|whisper|transcri|speech|realtime|(^|[^a-z])(tts|asr|stt|bge|gte|e5|mj|sdxl|sora|veo|kling|suno|imagen|flux|vidu)([^a-z]|$)|audio|music|image|dall-?e|stable-?diffusion|midjourney|seedream|seedance|seededit|cogview|cogvideo|hailuo|t2v|i2v|t2i|video/i;

export function canChat(modelId: string): boolean {
  return !NOT_CHAT.test(modelId);
}

/** 地址是本机或局域网：背后多半是自己显卡上跑的模型（LM Studio、vLLM、Ollama 的兼容接口）。 */
export function isSelfHosted(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return false;
  }
  if (/^(10|127)\.\d+\.\d+\.\d+$|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^0\.0\.0\.0$/.test(host)) return true;
  // 不带点的是本机名或局域网里的电脑名；fc / fd / fe80 开头的是 IPv6 的内网地址
  return host.includes(":") ? /^(::1$|f[cd]|fe80)/.test(host) : !host.includes(".") || /\.(local|lan|localhost)$/.test(host);
}

/** recent 从新到旧。列表是空的（服务没给）时，退回最近用过的那个。 */
export function chooseModel(models: ModelOption[], recent: string[]): string | null {
  const usable = recent.filter(canChat);
  if (models.length === 0) return usable[0] ?? null;
  const ids = new Set(models.map((model) => model.id));
  return usable.find((id) => ids.has(id)) ?? models.find((model) => canChat(model.id))?.id ?? null;
}

/** 这个底座最近跑成功过的模型，从新到旧。只算用户自己选过的：自动挑的不会写进记录。 */
function recentModels(agentId: string): string[] {
  const rows = db
    .prepare(
      `WITH ids(id) AS (SELECT ? UNION SELECT 'role:' || id FROM agent_roles WHERE base_agent_id = ?)
       SELECT model, MAX(at) AS at FROM (
         SELECT model, started_at AS at FROM task_runs
          WHERE agent_id IN (SELECT id FROM ids) AND model <> '' AND status IN ('done', 'review')
         UNION ALL
         SELECT c.model, m.created_at FROM chats c JOIN chat_messages m
             ON m.rowid = (SELECT rowid FROM chat_messages WHERE chat_id = c.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
          WHERE c.agent_id IN (SELECT id FROM ids) AND c.model <> '' AND c.status = 'idle' AND m.role = 'agent'
       ) GROUP BY model ORDER BY at DESC LIMIT ${RECENT_LIMIT}`
    )
    .all(agentId, agentId) as unknown as Array<{ model: string }>;
  return rows.map((row) => row.model);
}

const lists = new Map<string, { at: number; models: ModelOption[] }>();

/** 配置改了（换地址、换 Key）：下次重新拿列表。 */
export function forgetAutoModel(agentId: string): void {
  lists.delete(agentId);
}

async function loadList(agentId: string, listModels: () => Promise<ModelOption[]>): Promise<ModelOption[]> {
  const cached = lists.get(agentId);
  if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached.models;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ModelOption[]>((resolve) => {
    timer = setTimeout(() => resolve([]), LIST_TIMEOUT_MS);
  });
  const models = await Promise.race([listModels().catch(() => []), timeout]).finally(() => clearTimeout(timer));
  // 这次没拿到就先用旧的，下次再问
  if (models.length === 0) return cached?.models ?? [];
  lists.set(agentId, { at: Date.now(), models });
  return models;
}

/** 挑一个模型；挑不出来（服务没给列表，也没用过）返回 null。 */
export async function autoModel(agentId: string, listModels: () => Promise<ModelOption[]>): Promise<string | null> {
  return chooseModel(await loadList(agentId, listModels), recentModels(agentId));
}

/** 不联网，只看已经拿到的列表；给页面显示「默认会用哪个」。还没拿过列表时返回 null。 */
export function knownAutoModel(agentId: string): string | null {
  const cached = lists.get(agentId);
  return cached ? chooseModel(cached.models, recentModels(agentId)) : null;
}

/** 挑不出来时给用户看的话。 */
export function noModelMessage(name: string): string {
  return `没有指定模型：没法给 ${name} 自动选（没拿到模型列表，或者它是你自己电脑上的模型，要你来定）。请点「切换」选一个模型，或在底座配置里填默认模型。`;
}
