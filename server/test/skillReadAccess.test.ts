import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("skill-read-access");
const { db } = await import("../src/db/index.ts");
const { buildSkillReadAccess } = await import("../src/services/skillAccessService.ts");
const { createSkillFileHandler, loadSkillReadGrants, SKILL_GRANTS_ENV, SKILL_READER_NAME } = await import("../src/mcp/skillFiles.ts");
const { createResourceLibraryItem } = await import("../src/services/resourceLibraryService.ts");
const { connectMcp } = await import("../src/services/mcpClient.ts");
const { createWorkspace, updateWorkspaceResources } = await import("../src/services/workspaceService.ts");
const { createRole, roleAgentId } = await import("../src/services/roleService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { getAdapter } = await import("../src/adapters/registry.ts");
const { toolsPrompt, openToolSet } = await import("../src/adapters/toolLoop.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");

after(async () => { await waitForSnapshotsIdle(); db.close(); env.cleanup(); });
function fixture(name: string) {
  const root = path.join(env.root, name);
  fs.mkdirSync(path.join(root, "references"), { recursive: true });
  fs.writeFileSync(path.join(root, "SKILL.md"), `# ${name}\n读取 references/proof.txt 后再回答。`);
  fs.writeFileSync(path.join(root, "references/proof.txt"), `${name}-proof-中文`);
  const item = createResourceLibraryItem("skill", { title: name, content: "只有简介，不含证明内容", sourcePath: path.join(root, "SKILL.md") });
  return { root: fs.realpathSync.native(root), item };
}
const a = fixture("workspace-skill"); const b = fixture("role-skill"); const unselected = fixture("not-selected");

test("the live stdio reader exposes only read tools and reads complete selected Skill files", async () => {
  const access = buildSkillReadAccess([a.item.id, a.item.id, b.item.id]);
  assert.ok(access.server);
  const session = await connectMcp(access.server, { cwd: env.root, timeoutMs: 10000 });
  try {
    const tools = await session.listTools();
    assert.equal(tools.length, 3);
    assert.ok(tools.every(tool => tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint === false));
    const listed = await session.callTool("xgent_list_skills", { access_id: access.accessId }, 5000);
    const entries = JSON.parse(listed.content![0]!.text!);
    assert.deepEqual(entries.map((item: any) => item.skill_id), [a.item.id, b.item.id]);
    const skill = await session.callTool("xgent_read_skill_file", { access_id: access.accessId, skill_id: a.item.id }, 5000);
    assert.match(skill.content![0]!.text!, /读取 references\/proof.txt/);
    const ref = await session.callTool("xgent_read_skill_file", { access_id: access.accessId, skill_id: b.item.id, path: "references/proof.txt" }, 5000);
    assert.match(ref.content![0]!.text!, /role-skill-proof-中文/);
    const page = await session.callTool("xgent_read_skill_file", { access_id: access.accessId, skill_id: a.item.id, path: "references/proof.txt", start_at: 4, max_chars: 5 }, 5000);
    assert.match(page.content![0]!.text!, /"next_start_at":9/);
    const denied = await session.callTool("xgent_read_skill_file", { access_id: access.accessId, skill_id: unselected.item.id }, 5000);
    assert.equal(denied.isError, true);
  } finally { session.close(); access.close(); }
});

test("writes, traversal, absolute paths and symlink/junction escapes are rejected without changing files", async () => {
  const access = buildSkillReadAccess([a.item.id]);
  const handle = createSkillFileHandler(id => loadSkillReadGrants(access.server!.env![SKILL_GRANTS_ENV]!, id));
  const call = (name: string, args: object) => handle({ id: 1, method: "tools/call", params: { name, arguments: { access_id: access.accessId, ...args } } }) as Promise<any>;
  const before = fs.readFileSync(path.join(a.root, "SKILL.md"), "utf8");
  for (const name of ["write_file", "xgent_write_skill_file", "delete_file", "execute_script"]) assert.equal((await call(name, { access_id: access.accessId, skill_id: a.item.id, content: "changed" })).result.isError, true);
  for (const filename of ["../not-selected/SKILL.md", path.join(unselected.root, "SKILL.md"), "C:\\Windows\\win.ini", "SKILL.md:stream"]) {
    assert.equal((await call("xgent_read_skill_file", { access_id: access.accessId, skill_id: a.item.id, path: filename })).result.isError, true);
  }
  assert.equal((await call("xgent_read_skill_file", { access_id: access.accessId, skill_id: a.item.id, content: "overwrite" })).result.isError, true);
  const link = path.join(a.root, "escape");
  fs.symlinkSync(unselected.root, link, process.platform === "win32" ? "junction" : "dir");
  assert.equal((await call("xgent_read_skill_file", { access_id: access.accessId, skill_id: a.item.id, path: "escape/SKILL.md" })).result.isError, true);
  assert.equal(fs.readFileSync(path.join(a.root, "SKILL.md"), "utf8"), before);
  assert.deepEqual(fs.readdirSync(unselected.root).sort(), ["SKILL.md", "references"]);
  access.close();
  assert.equal((await call("xgent_list_skills", {})).result.isError, true, "closed grants cannot be reused even by a persistent MCP server");
});

test("the TaskManager automatically unions workspace and role grants without adding writable paths", async () => {
  const workspacePath = path.join(env.root, "workspace"); fs.mkdirSync(workspacePath);
  const workspace = createWorkspace({ name: "只读 Skill 测试", path: workspacePath, allowedAgentKinds: [] });
  updateWorkspaceResources(workspace.id, { skillIds: [a.item.id] });
  const role = createRole({ name: "只读角色", baseAgentId: "mock", baseAgentKind: "mock", skillIds: [a.item.id, b.item.id] });
  const base = getAdapter("mock")!;
  const originalRun = base.run; const originalContinue = base.continueTask;
  const descriptor = Object.getOwnPropertyDescriptor(base, "supportsMcp");
  const seen: any[] = [];
  Object.defineProperty(base, "supportsMcp", { configurable: true, value: true });
  base.run = base.continueTask = async ctx => {
    seen.push(ctx);
    const reader = ctx.mcpServers.find(server => server.name === SKILL_READER_NAME);
    if (reader) {
      const session = await connectMcp(reader, { cwd: workspacePath, timeoutMs: 10000 });
      try {
        const accessId = /access_id=([a-f0-9]{64})/.exec(ctx.workspacePrompt!)![1];
        const selected = await session.callTool("xgent_list_skills", { access_id: accessId }, 5000);
        (ctx as any).readSkills = JSON.parse(selected.content![0]!.text!);
        ctx.agentMessage(selected.content![0]!.text!);
      } finally { session.close(); }
    }
    ctx.setStatus("review");
  };
  try {
    const run = async (agentId: string) => {
      const task = taskManager.createTask({ agentId, workspaceId: workspace.id, title: "只读授权", prompt: "只读验证", permissionMode: "supervised", actor: "test" });
      await waitFor(() => taskManager.getTask(task.id)?.status === "review" ? true : null, { timeoutMs: 12000 });
      return seen.at(-1)!;
    };
    let ctx = await run(roleAgentId(role.id));
    assert.deepEqual(ctx.workspaceAccessPaths, [workspacePath]);
    const grants = ctx.readSkills;
    assert.deepEqual(grants.map((grant: any) => grant.skill_id), [a.item.id, b.item.id]);
    assert.match(ctx.workspacePrompt, /自动开放专用只读访问/);
    updateWorkspaceResources(workspace.id, { skillIds: [] });
    ctx = await run(roleAgentId(role.id));
    assert.ok(ctx.mcpServers.some((server: any) => server.name === SKILL_READER_NAME), "role grants work without workspace Skills");
    ctx = await run("mock");
    assert.ok(!ctx.mcpServers.some((server: any) => server.name === SKILL_READER_NAME), "no selection means no grant");
    assert.equal(buildSkillReadAccess([]).server, null);
  } finally {
    base.run = originalRun; base.continueTask = originalContinue;
    if (descriptor) Object.defineProperty(base, "supportsMcp", descriptor); else delete (base as any).supportsMcp;
  }
});

test("API tool prompts correctly distinguish selected Skill reads from workspace file access", async () => {
  const access = buildSkillReadAccess([b.item.id]);
  const tools = await openToolSet({ log() {}, terminal() {}, workspacePath: env.root, planMode: true }, [access.server!]);
  try {
    assert.equal(tools.tools.length, 3, "Skill reading is available even in plan mode");
    assert.match(toolsPrompt(tools, env.root)!, /包含工作区外的 Skill/);
    assert.match(toolsPrompt(tools, env.root)!, /不允许写入/);
  } finally { tools.close(); access.close(); }
});
