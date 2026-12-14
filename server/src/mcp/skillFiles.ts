import fs from "node:fs";
import path from "node:path";

export const SKILL_READER_NAME = "xgent-skills-readonly";
export const SKILL_GRANTS_ENV = "XGENT_SKILL_READ_GRANTS_DIR";
export interface SkillReadGrant { id: string; name: string; root: string; entry: string }
const MAX_FILE_BYTES = 5 * 1024 * 1024;

const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) => ({
  name, description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
});
const skillId = { type: "string", description: "xgent_list_skills 返回的 skill_id" };
const accessId = { type: "string", description: "本轮系统提示给出的 access_id；必须使用当前轮的授权" };
export const SKILL_FILE_TOOLS = [
  tool("xgent_list_skills", "列出本次已授权只读的 Skill，含 skill_id、名称和入口。工作区及角色勾选的都包含，未勾选的不开放。", { access_id: accessId }, ["access_id"]),
  tool("xgent_read_skill_file", "只读加载已授权 Skill 的 SKILL.md、参考资料或脚本正文。path 使用相对于该 Skill 目录的路径，默认读取入口；长文件可按 next_start_at 继续读取。不能写文件或执行脚本。", {
    access_id: accessId, skill_id: skillId, path: { type: "string" }, start_at: { type: "integer", minimum: 0 }, max_chars: { type: "integer", minimum: 1, maximum: 12000 },
  }, ["access_id", "skill_id"]),
  tool("xgent_list_skill_files", "只读查看已授权 Skill 目录内的文件和子目录，便于查找 references、scripts 等资料。path 是 Skill 内的相对目录，默认根目录。", {
    access_id: accessId, skill_id: skillId, path: { type: "string" },
  }, ["access_id", "skill_id"]),
];

/** Global MCP configurations contain no usable grant: each call needs a live per-turn capability. */
export function loadSkillReadGrants(directory: string, accessId: string): SkillReadGrant[] {
  if (!directory || !path.isAbsolute(directory) || !/^[a-f0-9]{64}$/.test(accessId)) throw new Error("缺少有效的本轮 Skill 只读授权");
  const file = path.join(directory, `${accessId}.json`);
  let manifest: any;
  try { manifest = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error("本轮 Skill 只读授权已结束或不存在"); }
  if (!Number.isSafeInteger(manifest.ownerPid) || !Number.isFinite(manifest.expiresAt) || manifest.expiresAt <= Date.now() || !Array.isArray(manifest.grants)) throw new Error("Skill 只读授权已失效");
  try { process.kill(manifest.ownerPid, 0); } catch { throw new Error("授权所属的 Xgent 运行进程已结束"); }
  return manifest.grants;
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function createSkillFileHandler(getGrants: (accessId: string) => SkillReadGrant[]) {
  const ok = (text: string) => ({ content: [{ type: "text", text }] });
  const fail = (text: string) => ({ ...ok(text), isError: true });
  const resolveFile = (grant: SkillReadGrant, relative: unknown, fallback: string) => {
    if (relative !== undefined && typeof relative !== "string") throw new Error("path 必须是相对路径字符串");
    const value = relative === undefined ? fallback : String(relative);
    if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || /[:\0]/.test(value)) throw new Error("只能使用该 Skill 内的相对路径");
    // Both checks matter: lexical traversal and filesystem symlinks/junctions must stay inside the grant.
    const target = path.resolve(grant.root, value);
    if (!inside(grant.root, target)) throw new Error("拒绝访问 Skill 目录之外的路径");
    const currentRoot = fs.realpathSync.native(grant.root);
    const real = fs.realpathSync.native(target);
    if (currentRoot !== grant.root || !inside(grant.root, real)) throw new Error("拒绝访问指向 Skill 目录之外的链接");
    return real;
  };
  return async function handle(message: { id?: number | string | null; method?: string; params?: any }) {
    if (!message || typeof message !== "object" || Array.isArray(message)) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
    if (message.id === undefined || message.id === null) return null;
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") return reply({ protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: SKILL_READER_NAME, version: "1" } });
    if (message.method === "ping") return reply({});
    if (message.method === "tools/list") return reply({ tools: SKILL_FILE_TOOLS });
    if (message.method !== "tools/call") return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "只支持 Skill 只读工具" } };
    const name = message.params?.name;
    const definition = SKILL_FILE_TOOLS.find(item => item.name === name);
    if (!definition) return reply(fail("该工具不存在；Skill 通道只提供读取和列目录，不提供写入、删除或执行"));
    const args = message.params?.arguments ?? {};
    try {
      if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("参数必须是对象");
      if (Object.keys(args).some(key => !Object.hasOwn(definition.inputSchema.properties, key))) throw new Error("参数包含该只读工具不支持的字段");
      if (typeof args.access_id !== "string") throw new Error("请提供本轮 Skill 只读授权 access_id");
      const byId = new Map(getGrants(args.access_id).map(grant => [grant.id, grant]));
      if (name === "xgent_list_skills") return reply(ok(JSON.stringify([...byId.values()].map(({ id, name, entry }) => ({ skill_id: id, name, entry })))));
      const grant = typeof args.skill_id === "string" ? byId.get(args.skill_id) : undefined;
      if (!grant) throw new Error("这个 Skill 未勾选或没有只读授权");
      const file = resolveFile(grant, args.path, name === "xgent_read_skill_file" ? grant.entry : ".");
      if (name === "xgent_list_skill_files") {
        const entries = fs.readdirSync(file, { withFileTypes: true });
        const files = entries.slice(0, 500).map(entry => {
          try {
            const real = resolveFile(grant, path.relative(grant.root, path.join(file, entry.name)), ".");
            return { name: entry.name, type: fs.statSync(real).isDirectory() ? "directory" : "file" };
          } catch { return { name: entry.name, type: "inaccessible-link" }; }
        });
        return reply(ok(JSON.stringify({ files, truncated: entries.length > files.length })));
      }
      const start = args.start_at ?? 0; const max = args.max_chars ?? 8000;
      if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(max) || max < 1 || max > 12000) throw new Error("start_at/max_chars 超出允许范围");
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error("只能读取不超过 5 MB 的普通文本文件");
      const data = fs.readFileSync(file);
      if (data.includes(0)) throw new Error("这是二进制文件，Skill 只读通道仅提供文本内容");
      const text = data.toString("utf8"); const content = text.slice(start, start + max);
      const metadata = { skill_id: grant.id, path: path.relative(grant.root, file), start_at: start, total_chars: text.length, next_start_at: start + content.length < text.length ? start + content.length : null };
      return reply(ok(`${JSON.stringify(metadata)}\n\n${content}`));
    } catch (error) {
      return reply(fail(`Skill 读取失败：${(error as Error).message}`));
    }
  };
}
