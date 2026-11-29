import crypto from "node:crypto";
import os from "node:os";
import { config } from "../config.ts";
import { writeEnvValues } from "./agentConfigService.ts";

// 开源版的「手机扫码登录」：设置页生成一个一次性的配对码，画成二维码（网址 + 配对码），
// 手机扫码打开 /api/pair?c=… 就直接登录，不用在手机上输访问令牌。配对码 10 分钟内有效、用一次就作废。
// 前提是服务开了局域网访问（HOST=0.0.0.0 + ALLOW_LAN_BIND=true），手机和电脑在同一个网络里。

export const PAIR_TTL_MS = 10 * 60 * 1000;

const pairCodes = new Map<string, number>(); // code -> expiresAt

export interface LanAddress {
  name: string;
  address: string;
}

/** 这台电脑的局域网 IPv4 地址：常用的网卡（Wi-Fi、以太网）、内网地址排前面，虚拟网卡排后面。 */
export function lanAddresses(interfaces = os.networkInterfaces()): LanAddress[] {
  const virtual = /vethernet|virtualbox|vmware|hyper-v|wsl|docker|loopback|vpn|tap|tun|zerotier|npcap/i;
  const preferred = /wlan|wi-?fi|无线|以太网|ethernet|本地连接|^en\d|^eth\d|^wl/i;
  const isPrivate = (ip: string) => /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
  const result: (LanAddress & { rank: number })[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const item of entries ?? []) {
      if (item.family !== "IPv4" || item.internal || item.address.startsWith("169.254.")) continue;
      const rank = (virtual.test(name) ? 4 : 0) + (isPrivate(item.address) ? 0 : 2) + (preferred.test(name) ? 0 : 1);
      result.push({ name, address: item.address, rank });
    }
  }
  return result.sort((a, b) => a.rank - b.rank || a.address.localeCompare(b.address)).map(({ name, address }) => ({ name, address }));
}

function adminTokenReady(): boolean {
  return Boolean(config.adminToken && config.adminToken !== "change-me-please");
}

export interface PhoneAccessStatus {
  /** 服务在监听局域网（手机能连上） */
  lanEnabled: boolean;
  /** 设了访问令牌（扫码登录要靠它；没设令牌开局域网谁都能进） */
  tokenReady: boolean;
  host: string;
  port: number;
  addresses: LanAddress[];
}

export function phoneAccessStatus(): PhoneAccessStatus {
  const host = config.host;
  const lanEnabled = host === "0.0.0.0" || host === "::" || !["127.0.0.1", "localhost", "::1"].includes(host);
  return { lanEnabled, tokenReady: adminTokenReady(), host, port: config.port, addresses: lanAddresses() };
}

/** 生成一次性配对码（顺手清掉过期的）。 */
export function createPairCode(now = Date.now()): { code: string; expiresAt: string } {
  for (const [code, expiresAt] of pairCodes) if (expiresAt <= now) pairCodes.delete(code);
  const code = crypto.randomBytes(18).toString("base64url");
  pairCodes.set(code, now + PAIR_TTL_MS);
  return { code, expiresAt: new Date(now + PAIR_TTL_MS).toISOString() };
}

/** 用掉配对码：有效返回 true，并立刻作废（同一个码不能用第二次）。 */
export function consumePairCode(code: string, now = Date.now()): boolean {
  const expiresAt = pairCodes.get(code);
  pairCodes.delete(code);
  return Boolean(expiresAt && expiresAt > now);
}

/**
 * 打开局域网访问：在 .env 里写 HOST=0.0.0.0、ALLOW_LAN_BIND=true，重启 Xgent 后生效。
 * 没设访问令牌时不让开——不然同一个网络里谁都能直接进来。
 */
export function enableLanAccess(write: (updates: Map<string, string>) => void = writeEnvValues): { restartRequired: true } {
  if (!adminTokenReady()) throw new Error("还没设置访问令牌（ADMIN_TOKEN）。先在 .env 里设一个，不然同一个网络里谁都能打开 Xgent");
  write(
    new Map([
      ["HOST", "0.0.0.0"],
      ["ALLOW_LAN_BIND", "true"],
    ])
  );
  return { restartRequired: true };
}

export function resetPairCodesForTest(): void {
  pairCodes.clear();
}
