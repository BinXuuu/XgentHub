import test, { after } from "node:test";
import assert from "node:assert/strict";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("automation-webhook");
const { db } = await import("../src/db/index.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const service = await import("../src/services/automationService.ts");
const Fastify = (await import("fastify")).default;
const cookie = (await import("@fastify/cookie")).default;
const { registerAuthRoutes } = await import("../src/routes/auth.ts");
const { registerAutomationRoutes } = await import("../src/routes/automations.ts");

const app = Fastify({ logger: false });
await app.register(cookie);
registerAuthRoutes(app);
registerAutomationRoutes(app);
await app.ready();

after(async () => {
  await app.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await waitForSnapshotsIdle();
  db.close();
  env.cleanup();
});

const workspace = createWorkspace({ name: "Webhook", path: env.root, allowedAgentKinds: [] });
const settled = (taskId: string) =>
  waitFor(() => {
    const status = taskManager.getTask(taskId)?.status;
    return status && status !== "running" ? status : null;
  }, { timeoutMs: 10_000, description: "task to finish" });

function create(name: string, extra: Partial<Parameters<typeof service.createAutomation>[0]> = {}) {
  return service.createAutomation({ name, prompt: "看看这次推送改了什么", kind: "cron", rrule: "", agentId: "mock", workspaceId: workspace.id, permissionMode: "full", webhookEnabled: true, ...extra });
}
const hook = (token: string, payload?: string | object, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: `/api/hooks/automations/${token}`, payload: payload as any, headers });

test("不按时间的定时任务：没有下次运行时间，到点检查也不会碰它", () => {
  const automation = create("只靠 Webhook");
  assert.equal(automation.rrule, "");
  assert.equal(automation.nextRunAt, null);
  assert.equal(automation.scheduleText, "不按时间（只手动或 Webhook）");
  assert.ok(automation.webhookToken && automation.webhookToken.length >= 30, "开了 Webhook 就有一串足够长的密钥");
  assert.deepEqual(service.runDueAutomations(new Date(Date.now() + 30 * 24 * 3600_000)), []);
  assert.equal(service.setAutomationStatus(automation.id, "PAUSED").nextRunAt, null);
  assert.equal(service.setAutomationStatus(automation.id, "ACTIVE").nextRunAt, null);
  // 不开 Webhook 也行，那就只能手动运行。
  assert.equal(create("只手动", { webhookEnabled: false }).webhookToken, null);
});

test("Webhook 触发：不用登录；JSON 请求内容和 GitHub 事件名附在提示词后面，新建一个任务", async () => {
  const automation = create("推送后检查");
  const res = await hook(automation.webhookToken!, { ref: "refs/heads/main", commits: [{ message: "修了登录页" }] }, { "x-github-event": "push" });
  assert.equal(res.statusCode, 202);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.status, "started");
  const task = taskManager.getTask(body.taskId)!;
  assert.ok(task.prompt.startsWith("看看这次推送改了什么\n\n---\n这次是外部系统通过 Webhook 触发的（GitHub 事件：push），收到的内容如下："));
  assert.match(task.prompt, /"message": "修了登录页"/);
  const [run] = service.listAutomationRuns(automation.id);
  assert.equal(run!.trigger, "webhook");
  await settled(task.id);

  // 10 秒内再来一次：拒绝，不建任务。
  const again = await hook(automation.webhookToken!, { ref: "x" });
  assert.equal(again.statusCode, 429);
  assert.match(again.json().error, /太频繁/);
  assert.equal(service.listAutomationRuns(automation.id).length, 1);
});

test("Webhook 触发：纯文字、表单等任何格式都收；空请求就用原提示词", async () => {
  const text = create("文字");
  const res = await hook(text.webhookToken!, "服务器 CPU 超过 90%", { "content-type": "text/plain" });
  assert.equal(res.statusCode, 202);
  assert.match(taskManager.getTask(res.json().taskId)!.prompt, /```\n服务器 CPU 超过 90%\n```$/);
  await settled(res.json().taskId);

  const form = create("表单");
  const formRes = await hook(form.webhookToken!, "name=%E5%BC%A0%E4%B8%89&topic=bug", { "content-type": "application/x-www-form-urlencoded" });
  assert.equal(formRes.statusCode, 202);
  assert.match(taskManager.getTask(formRes.json().taskId)!.prompt, /name=%E5%BC%A0%E4%B8%89&topic=bug/);
  await settled(formRes.json().taskId);

  const empty = create("空");
  const emptyRes = await hook(empty.webhookToken!);
  assert.equal(emptyRes.statusCode, 202);
  assert.equal(taskManager.getTask(emptyRes.json().taskId)!.prompt, "看看这次推送改了什么");
  await settled(emptyRes.json().taskId);
});

test("地址不对 404，暂停时 409，换地址后旧的立即失效；编辑时不传开关就保持原地址", async () => {
  assert.equal((await hook("not-a-real-token")).statusCode, 404);

  const paused = create("暂停的");
  service.setAutomationStatus(paused.id, "PAUSED");
  const pausedRes = await hook(paused.webhookToken!, "hi");
  assert.equal(pausedRes.statusCode, 409);
  assert.match(pausedRes.json().error, /已暂停/);
  assert.equal(service.listAutomationRuns(paused.id).length, 0);

  const oldToken = paused.webhookToken!;
  const renewed = service.regenerateWebhookToken(paused.id);
  assert.notEqual(renewed.webhookToken, oldToken);
  assert.equal((await hook(oldToken)).statusCode, 404);

  const input = { name: "暂停的", prompt: "p", kind: "cron" as const, rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", agentId: "mock", workspaceId: workspace.id };
  assert.equal(service.updateAutomation(paused.id, input).webhookToken, renewed.webhookToken, "不传开关：原样保留");
  assert.equal(service.updateAutomation(paused.id, { ...input, webhookEnabled: true }).webhookToken, renewed.webhookToken, "已经开着：地址不变");
  assert.equal(service.updateAutomation(paused.id, { ...input, webhookEnabled: false }).webhookToken, null, "关掉");
  assert.equal((await hook(renewed.webhookToken!)).statusCode, 404);
});

test("换地址的接口要登录", async () => {
  const automation = create("换地址");
  const anonymous = await app.inject({ method: "POST", url: `/api/automations/${automation.id}/webhook/regenerate` });
  assert.equal(anonymous.statusCode, 401);
  const login = await app.inject({ method: "POST", url: "/api/login", payload: { token: "test-token" } });
  const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };
  const res = await app.inject({ method: "POST", url: `/api/automations/${automation.id}/webhook/regenerate`, headers });
  assert.equal(res.statusCode, 200);
  assert.notEqual(res.json().webhookToken, automation.webhookToken);
});

test("附带内容：太长的截掉并说明，内容里本身有 ``` 时换一种围栏", () => {
  const long = service.promptWithPayload("做事", "字".repeat(25_000));
  assert.match(long, /后面还有 5000 个字符没附上/);
  assert.ok(long.length < 21_000);
  const fenced = service.promptWithPayload("做事", "```js\ncode\n```");
  assert.ok(fenced.endsWith("~~~~\n```js\ncode\n```\n~~~~"));
  assert.equal(service.promptWithPayload("做事", "   "), "做事");
});

test("界面的时间表单：选「不按时间」存成空规则，编辑时还原回来", async () => {
  const { buildRrule, formFromRrule, DEFAULT_SCHEDULE } = await import("../../web/src/utils/automationSchedule.ts");
  assert.equal(buildRrule({ ...DEFAULT_SCHEDULE, mode: "none" }), "");
  assert.equal(formFromRrule("").mode, "none");
});
