import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { codeBuddyAuthDir } from "../services/cliAccountService.ts";

export interface ProviderQuota { text: string; authenticated: boolean | null }
const cache = new Map<string, { at: number; value: Promise<ProviderQuota>; pending: boolean }>();
const stamp = () => `快照时间：${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}`;
const amount = (value: unknown): number | null => {
  if ((typeof value !== "string" && typeof value !== "number") || String(value).trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};
const display = (value: number) => value.toFixed(12).replace(/\.?0+$/, "") || "0";

function cached(key: string, refresh: boolean, read: () => Promise<ProviderQuota>) {
  const hit = cache.get(key);
  if (hit && (hit.pending || Date.now() - hit.at < 120_000 && !refresh)) return hit.value;
  const entry = { at: Date.now(), pending: true, value: null as unknown as Promise<ProviderQuota> };
  const value = read().catch((error: Error) => ({ text: `额度状态：${error.message === "quota_forbidden" ? "当前账号没有额度查询权限" : "查询失败，请稍后刷新"}\n${stamp()}`, authenticated: null }))
    .finally(() => { entry.pending = false; entry.at = Date.now(); });
  entry.value = value;
  cache.set(key, entry);
  return value;
}

async function query(url: string, headers: Record<string, string>, body?: unknown) {
  const response = await fetch(url, { method: body === undefined ? "GET" : "POST", headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "error", signal: AbortSignal.timeout(12_000) });
  if (response.status === 401) return { authenticated: false as const, body: null };
  if (response.status === 403) throw new Error("quota_forbidden");
  if (!response.ok) throw new Error("额度查询失败");
  return { authenticated: true as const, body: await response.json() };
}

export function parseDeepSeekWallets(body: any, account: boolean): string | null {
  if (account && body?.data?.biz_code !== undefined && ![0, "0"].includes(body.data.biz_code)) return null;
  const data = account ? (body?.code === 0 || body?.code === "0" ? body.data?.biz_data : body) : body;
  const wallets = new Map<string, number>();
  if (account) {
    if (!Array.isArray(data?.normal_wallets) || !Array.isArray(data?.bonus_wallets)) return null;
    for (const wallet of [...data.normal_wallets, ...data.bonus_wallets]) {
      const value = amount(wallet?.balance);
      if (!['CNY', 'USD'].includes(wallet?.currency) || value === null) return null;
      wallets.set(wallet.currency, (wallets.get(wallet.currency) ?? 0) + value);
    }
  } else {
    if (!Array.isArray(data?.balance_infos)) return null;
    for (const wallet of data.balance_infos) {
      const value = amount(wallet?.total_balance);
      if (!['CNY', 'USD'].includes(wallet?.currency) || value === null) return null;
      wallets.set(wallet.currency, value);
    }
  }
  if (!wallets.size) return null;
  return `余额：${[...wallets].sort(([a], [b]) => a.localeCompare(b)).map(([currency, value]) => `${display(value)} ${currency}`).join(" / ")}`;
}

/** Read only the host-generated grant record. Never search arbitrary tokens or log credentials. */
export function readDeepSeekGrant(home: string): string | null {
  try {
    const text = fs.readFileSync(path.join(home, ".credentials.yaml"), "utf8");
    const block = /^  deepseek-account-platform\/default:\s*\r?\n((?:    [^\n]*\n?)*)/m.exec(text)?.[1];
    if (!block) return null;
    const scalar = (name: string) => {
      const raw = new RegExp(`^      ${name}:\\s*(.+)$`, "m").exec(block)?.[1]?.trim();
      if (!raw) return null;
      if (raw.startsWith('"')) { try { const value = JSON.parse(raw); return typeof value === "string" ? value : null; } catch { return null; } }
      if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replace(/''/g, "'");
      return /^[A-Za-z0-9._~:/+-]+$/.test(raw) ? raw : null;
    };
    return scalar("issuer") === "https://platform.deepseek.com" ? scalar("token") : null;
  } catch { return null; }
}

export function deepSeekQuota(home: string, apiKey: string | null, refresh = false): Promise<ProviderQuota> {
  const token = apiKey ?? readDeepSeekGrant(home);
  if (!token) return Promise.resolve({ text: "额度状态：未登录，请先登录 DeepSeek 账号或配置 API Key", authenticated: false });
  const key = `deepseek:${home}:${createHash("sha256").update(token).digest("hex")}`;
  return cached(key, refresh, async () => {
    const result = await query(apiKey ? "https://api.deepseek.com/user/balance" : "https://platform.deepseek.com/api/v0/users/get_user_summary",
      apiKey ? { Authorization: `Bearer ${token}` } : { "X-Dsh-Auth-Token": token, "User-Agent": "Xgent-Hub" });
    if (!result.authenticated) return { text: "额度状态：登录已失效，请重新登录 DeepSeek", authenticated: false };
    const balance = parseDeepSeekWallets(result.body, !apiKey);
    return { text: ["DeepSeek 额度", balance ?? "额度状态：服务商未返回可识别的余额", `额度说明：${apiKey ? "API 账号余额" : "DeepSeek 登录账号钱包余额"}，不代表免费请求次数或订阅百分比`, stamp()].join("\n"), authenticated: true };
  });
}

export function parseCodeBuddyCredits(body: any): string | null {
  let total = 0, remaining = 0, found = false, completeTotals = true, incompleteBalance = false;
  const visit = (value: any, depth = 0) => {
    if (!value || depth > 8) return;
    if (Array.isArray(value)) { value.forEach(item => visit(item, depth + 1)); return; }
    if (typeof value !== "object") return;
    const size = amount(value.CycleCapacitySize ?? value.CapacitySize);
    const left = amount(value.CycleCapacityRemain ?? value.CapacityRemain);
    if (size !== null && left === null) incompleteBalance = true;
    if (left !== null) {
      if (size === null || left > size) completeTotals = false;
      remaining += left; if (size !== null) total += size;
      found = true; return;
    }
    Object.values(value).forEach(item => visit(item, depth + 1));
  };
  visit(body);
  if (!found || incompleteBalance) return null;
  return `点数余额：${display(remaining)} Credits${completeTotals && total > 0 ? `\n套餐额度：剩余 ${Math.round(remaining / total * 1000) / 10}%\n额度说明：总额 ${display(total)} Credits` : ""}`;
}

export function codeBuddyQuota(home: string, refresh = false): Promise<ProviderQuota> {
  // This is the CLI's product.json authentication id. Do not mix in the separate desktop account.
  const file = path.join(codeBuddyAuthDir(home), "Tencent-Cloud.coding-copilot.info");
  let credential: any;
  try { credential = JSON.parse(fs.readFileSync(file, "utf8")); } catch {
    return Promise.resolve({ text: "额度状态：未登录，请先登录 WorkBuddy / CodeBuddy", authenticated: false });
  }
  const token = credential.auth?.accessToken;
  if (typeof token !== "string" || !token) return Promise.resolve({ text: "额度状态：当前凭据格式不支持只读额度查询，请在客户端查看", authenticated: null });
  const domain = credential.auth?.domain;
  const hosts = new Set(["www.codebuddy.cn", "www.codebuddy.ai", "copilot.tencent.com"]);
  if (!hosts.has(domain)) return Promise.resolve({ text: "额度状态：此部署的额度接口尚未配置", authenticated: null });
  return cached(`codebuddy:${home}:${createHash("sha256").update(token).digest("hex")}`, refresh, async () => {
    const origin = `https://${domain}`;
    const result = await query(origin + "/v2/billing/meter/get-user-resource", {
      Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-User-Id": encodeURIComponent(String(credential.account?.uid ?? "")),
      "X-Domain": domain, "X-IDE-Type": "CLI", "X-IDE-Name": "CLI", "X-Product": "SaaS", Origin: origin, Referer: origin + "/",
    }, { PageNumber: 1, PageSize: 100, ProductCode: "p_tcaca", Status: [0, 3] });
    if (!result.authenticated) return { text: "额度状态：登录已失效，请重新登录 WorkBuddy / CodeBuddy", authenticated: false };
    return { text: ["WorkBuddy / CodeBuddy 额度", parseCodeBuddyCredits(result.body) ?? "额度状态：服务商未返回可识别的积分", stamp()].join("\n"), authenticated: true };
  });
}
