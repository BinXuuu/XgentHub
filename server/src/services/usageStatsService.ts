import path from "node:path";
import { config } from "../config.ts";
import { db } from "../db/index.ts";
import { readJsonFile, writeJsonAtomic } from "./jsonStore.ts";

// 「用量」页：把每次运行（任务、子任务、定时任务建的任务）记下的 token 按天、按 Agent、按模型、按任务加起来。
// 花费只按你自己填的单价算（元 / 百万 token）：各家价格常变、还有套餐和中转站，不内置猜的价格。
// 聊天目前不记用量（聊天走的是一问一答，拿不到 token 数），不在统计里。

export interface ModelPrice {
  /** 元 / 百万 token */
  input: number;
  cached: number;
  output: number;
}

export interface UsageBucket {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  runs: number;
  /** 按单价算出的花费（元）；这一组里没有一个模型填了单价时为 null。 */
  cost: number | null;
}

export interface UsageStats {
  days: number;
  since: string;
  totals: UsageBucket & { runsWithoutUsage: number; unpricedTokens: number };
  byDay: (UsageBucket & { date: string })[];
  byAgent: (UsageBucket & { agentId: string; runsWithoutUsage: number })[];
  byModel: (UsageBucket & { model: string; priced: boolean })[];
  /** deleted：任务已经删了（用量还在），界面上点不开。 */
  topTasks: (UsageBucket & { taskId: string; title: string; deleted: boolean })[];
  prices: Record<string, ModelPrice>;
}

const PRICES_FILE = "model-prices.json";
const pricesFile = () => path.join(config.dataDir, PRICES_FILE);
export const UNKNOWN_MODEL = "（没报模型）";

function validPrice(value: unknown): value is ModelPrice {
  if (!value || typeof value !== "object") return false;
  const price = value as Record<string, unknown>;
  return ["input", "cached", "output"].every((key) => typeof price[key] === "number" && Number.isFinite(price[key]) && (price[key] as number) >= 0);
}

export function getModelPrices(): Record<string, ModelPrice> {
  const saved = readJsonFile<Record<string, unknown>>(pricesFile(), {}, (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value));
  const result: Record<string, ModelPrice> = {};
  for (const [model, price] of Object.entries(saved)) if (validPrice(price)) result[model] = price;
  return result;
}

/** 设一个模型的单价；price 为 null 时删掉。 */
export function setModelPrice(model: string, price: ModelPrice | null): Record<string, ModelPrice> {
  const name = model.trim();
  if (!name) throw new Error("模型名不能为空");
  const prices = getModelPrices();
  if (price == null) delete prices[name];
  else {
    if (!validPrice(price)) throw new Error("单价要填 0 或正数（元 / 百万 token）");
    prices[name] = { input: price.input, cached: price.cached, output: price.output };
  }
  writeJsonAtomic(pricesFile(), prices);
  return prices;
}

function emptyBucket(): UsageBucket {
  return { inputTokens: 0, cachedTokens: 0, outputTokens: 0, totalTokens: 0, runs: 0, cost: null };
}

function localDate(iso: string): string {
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

interface RunRow {
  task_id: string;
  agent_id: string;
  model: string | null;
  task_model: string | null;
  title: string | null;
  started_at: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_tokens: number | null;
  deleted: number;
}

export function getUsageStats(days: number, now = new Date()): UsageStats {
  const span = [7, 30, 90].includes(days) ? days : 30;
  // 从 span-1 天前的 0 点算起：「最近 7 天」就是包括今天在内的 7 个自然日
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (span - 1));
  const since = start.toISOString();
  const rows = db
    .prepare(
      `SELECT r.task_id, r.agent_id, r.model, t.model AS task_model, t.title, r.started_at, r.input_tokens, r.output_tokens, r.cached_tokens, 0 AS deleted
       FROM task_runs r LEFT JOIN tasks t ON t.id = r.task_id
       WHERE r.started_at >= ?
       UNION ALL
       SELECT d.task_id, d.agent_id, d.model, NULL, d.title, d.started_at, d.input_tokens, d.output_tokens, d.cached_tokens, 1
       FROM deleted_task_usage d
       WHERE d.started_at >= ?`
    )
    .all(since, since) as unknown as RunRow[];
  const prices = getModelPrices();

  const totals = { ...emptyBucket(), runsWithoutUsage: 0, unpricedTokens: 0 };
  const byDay = new Map<string, UsageBucket>();
  const byAgent = new Map<string, UsageBucket & { runsWithoutUsage: number }>();
  const byModel = new Map<string, UsageBucket>();
  const byTask = new Map<string, UsageBucket & { title: string; deleted: boolean }>();

  const add = (bucket: UsageBucket, input: number, cached: number, output: number, cost: number | null) => {
    bucket.inputTokens += input;
    bucket.cachedTokens += cached;
    bucket.outputTokens += output;
    bucket.totalTokens += input + cached + output;
    bucket.runs += 1;
    if (cost != null) bucket.cost = (bucket.cost ?? 0) + cost;
  };

  for (const row of rows) {
    const agent = byAgent.get(row.agent_id) ?? { ...emptyBucket(), runsWithoutUsage: 0 };
    byAgent.set(row.agent_id, agent);
    const hasUsage = row.input_tokens != null || row.output_tokens != null || row.cached_tokens != null;
    if (!hasUsage) {
      agent.runsWithoutUsage += 1;
      totals.runsWithoutUsage += 1;
      continue;
    }
    const input = Number(row.input_tokens) || 0;
    const cached = Number(row.cached_tokens) || 0;
    const output = Number(row.output_tokens) || 0;
    const model = row.model?.trim() || row.task_model?.trim() || UNKNOWN_MODEL;
    const price = prices[model];
    const cost = price ? (input * price.input + cached * price.cached + output * price.output) / 1_000_000 : null;
    if (!price) totals.unpricedTokens += input + cached + output;

    add(totals, input, cached, output, cost);
    add(agent, input, cached, output, cost);
    const day = localDate(row.started_at);
    if (!byDay.has(day)) byDay.set(day, emptyBucket());
    add(byDay.get(day)!, input, cached, output, cost);
    if (!byModel.has(model)) byModel.set(model, emptyBucket());
    add(byModel.get(model)!, input, cached, output, cost);
    if (!byTask.has(row.task_id)) byTask.set(row.task_id, { ...emptyBucket(), title: row.title ?? "（已删除的任务）", deleted: Boolean(row.deleted) || row.title == null });
    add(byTask.get(row.task_id)!, input, cached, output, cost);
  }

  // 每一天都列出来（没用量的天是 0），图表上不会断
  const dayList: (UsageBucket & { date: string })[] = [];
  for (let i = 0; i < span; i += 1) {
    const date = localDate(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i).toISOString());
    dayList.push({ date, ...(byDay.get(date) ?? emptyBucket()) });
  }

  const byTotal = <T extends UsageBucket>(a: T, b: T) => b.totalTokens - a.totalTokens;
  return {
    days: span,
    since,
    totals,
    byDay: dayList,
    byAgent: [...byAgent.entries()].map(([agentId, bucket]) => ({ agentId, ...bucket })).sort((a, b) => byTotal(a, b) || b.runsWithoutUsage - a.runsWithoutUsage),
    byModel: [...byModel.entries()].map(([model, bucket]) => ({ model, priced: Boolean(prices[model]), ...bucket })).sort(byTotal),
    topTasks: [...byTask.entries()].map(([taskId, bucket]) => ({ taskId, ...bucket })).sort(byTotal).slice(0, 10),
    prices,
  };
}
