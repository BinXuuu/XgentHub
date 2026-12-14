import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config.ts";
import { readJsonFile, writeJsonAtomic } from "./jsonStore.ts";

export interface AccessIssue {
  code: string;
  message: string;
  verificationUrl: string | null;
  observedAt: string;
}
const verificationMessage = "Google 返回 HTTP 403 / VALIDATION_REQUIRED：账号已登录，但需要完成额外账号验证后才能调用模型。请使用当前账号打开验证页面，完成后点击“检查连接”。";

export function parseAccessIssue(text: string): Omit<AccessIssue, "observedAt"> | null {
  if (!/VALIDATION_REQUIRED/.test(text)) return null;
  let verificationUrl: string | null = null;
  for (const match of text.matchAll(/"validation_url"\s*:\s*"((?:\\.|[^"\\])*)"/g)) {
    try {
      const value = JSON.parse(`"${match[1]}"`);
      const url = new URL(value);
      if (url.protocol === "https:" && url.hostname === "accounts.google.com" && !url.username && !url.password) verificationUrl = url.href;
    } catch { /* Incomplete log entries are ignored. */ }
  }
  return { code: "VALIDATION_REQUIRED", message: verificationMessage, verificationUrl };
}

type LogIssue = { key: string; issue: AccessIssue };
const logCache = new Map<string, { at: number; value: LogIssue | null }>();
function latestLogIssue(email: string | null, force = false): LogIssue | null {
  const key = `${process.env.ANTIGRAVITY_GEMINI_DIR || ""}:${email || ""}`;
  const cached = logCache.get(key);
  if (!force && cached && Date.now() - cached.at < 3000) return cached.value;
  const value = scanLogIssue(email);
  logCache.set(key, { at: Date.now(), value });
  return value;
}

function scanLogIssue(email: string | null): LogIssue | null {
  const dir = path.join(process.env.ANTIGRAVITY_GEMINI_DIR || path.join(os.homedir(), ".gemini"), "antigravity-cli", "log");
  try {
    const files = fs.readdirSync(dir).filter(name => name.endsWith(".log"))
      .map(name => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime).slice(0, 5);
    for (const file of files) {
      const fd = fs.openSync(path.join(dir, file.name), "r");
      let text: string;
      let owner: string | null;
      try {
        const size = fs.fstatSync(fd).size;
        const head = Buffer.alloc(Math.min(size, 16_384));
        fs.readSync(fd, head, 0, head.length, 0);
        owner = /authenticated successfully as (\S+@\S+)/.exec(head.toString("utf8"))?.[1] ?? null;
        const tail = Buffer.alloc(Math.min(size, 131_072));
        fs.readSync(fd, tail, 0, tail.length, Math.max(0, size - tail.length));
        text = tail.toString("utf8");
      } finally { fs.closeSync(fd); }
      if (email && (!owner || owner.toLowerCase() !== email.toLowerCase())) continue;
      const issue = parseAccessIssue(text);
      if (issue) return { key: `${file.name}:${text.lastIndexOf("VALIDATION_REQUIRED")}`, issue: { ...issue, observedAt: new Date(file.mtime).toISOString() } };
    }
  } catch { /* Missing logs do not imply that the account is verified. */ }
  return null;
}

interface Probe { checkedAt: string; logKey: string | null; error: string | null }
const storePath = () => path.join(config.dataDir, "antigravity-access-checks.json");
function probes(): Record<string, Probe> { return readJsonFile(storePath(), {}, value => Boolean(value) && typeof value === "object" && !Array.isArray(value)); }

export function readAntigravityAccessIssue(email: string | null): AccessIssue | null {
  const log = latestLogIssue(email);
  const probe = probes()[(email || "unknown").toLowerCase()];
  if (probe && (!log || probe.logKey === log.key || Date.parse(probe.checkedAt) > Date.parse(log.issue.observedAt))) {
    if (!probe.error) return null;
    if (/Verification Required|VALIDATION_REQUIRED|账号验证/i.test(probe.error)) {
      return { ...(log?.issue ?? { code: "VALIDATION_REQUIRED", message: verificationMessage, verificationUrl: null }), observedAt: probe.checkedAt };
    }
    return { code: "CONNECTION_FAILED", message: probe.error, verificationUrl: null, observedAt: probe.checkedAt };
  }
  return log?.issue ?? null;
}

export function recordAntigravityAccessProbe(email: string | null, error: string | null): void {
  const entries = probes();
  entries[(email || "unknown").toLowerCase()] = { checkedAt: new Date().toISOString(), logKey: latestLogIssue(email, true)?.key ?? null, error: error?.slice(0, 600) ?? null };
  writeJsonAtomic(storePath(), entries);
}
