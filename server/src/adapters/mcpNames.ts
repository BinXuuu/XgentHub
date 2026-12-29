import { createHash } from "node:crypto";
import type { McpServerSpec } from "./types.ts";

/**
 * Codex、Claude Code 这些命令行的 MCP 名字只认英文：Codex 直接拒绝中文名，Claude Code 把每个汉字换成 `_`，
 * 同样字数的两个名字会撞在一起、同名工具丢一个。中文名换成带校验码的英文代号交给它们，本来就合规的名字原样用。
 */
export function safeMcpName(name: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(name)) return name;
  const ascii = name.replace(/^agenthub-/, "").replace(/[^A-Za-z0-9_]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  const hash = createHash("sha1").update(name).digest("hex").slice(0, 8);
  return `agenthub-${ascii ? `${ascii}-` : ""}${hash}`;
}

/** 审批卡和运行记录里的 `mcp__代号__工具` 换回原来的名字，不然看不出是哪个 MCP。 */
export function restoreMcpNames(text: string, servers: McpServerSpec[]): string {
  return servers.reduce((out, server) => {
    const alias = safeMcpName(server.name);
    return alias === server.name ? out : out.replaceAll(`mcp__${alias}__`, `mcp__${server.name}__`);
  }, text);
}
