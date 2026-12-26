import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";

// 一轮结束后要记下改了哪些文件，「文件 / Diff」页和图片墙都靠它。
// 不管这一轮是怎么启动的（发消息、拆分的子任务）、怎么结束的（跑完、被服务重启打断），画出来的图都不能漏。
const env = setupIsolatedDb("run-file-changes");
const { db } = await import("../src/db/index.ts");
const { createSnapshot, waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { createCustomAgent } = await import("../src/services/customAgentService.ts");
const { listTaskRuns } = await import("../src/services/coreModelService.ts");
const { orchestrator } = await import("../src/orchestrator/orchestratorService.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { collectImages, groupImagesByRequest } = await import("../../web/src/utils/imageWall.ts");

after(async () => {
  await waitForSnapshotsIdle();
  db.close();
  env.cleanup();
});

// 假的画图 Agent：要求里提到哪几张 xxx.svg 就画哪几张，自己不报改了什么。要求「一张一张画」时每 40 毫秒画一张
const script = path.join(env.root, "draw.cjs");
fs.writeFileSync(
  script,
  `const fs = require("node:fs");
fs.mkdirSync("concepts", { recursive: true });
const ask = process.argv.at(-1);
const names = ask.match(/[a-z]+\\.svg/g) ?? [];
const draw = () => fs.writeFileSync("concepts/" + names.shift(), "<svg><!-- " + process.hrtime.bigint() + " --></svg>");
while (names.length && !ask.includes("一张一张画")) draw();
setTimeout(() => console.log("画好了"), Math.max(400, names.length * 40 + 100));
const timer = setInterval(() => (names.length ? draw() : clearInterval(timer)), 40);
`
);
const drawer = createCustomAgent({ template: "cli", name: "测试画图 Agent", command: process.execPath, argsTemplate: `"${script.replaceAll("\\", "/")}" {prompt}` });

function makeWorkspace(name: string) {
  const dir = path.join(env.root, `ws-${name}`);
  fs.mkdirSync(dir);
  return { dir, workspace: createWorkspace({ name, path: dir, allowedAgentKinds: [] }) };
}
const imageRecords = (taskId: string) => taskManager.getFiles(taskId).filter((file) => file.path.endsWith(".svg")).map((file) => file.path);
const wall = (taskId: string) =>
  groupImagesByRequest(collectImages(taskManager.getFiles(taskId)), taskManager.listMessages(taskId)).map((group) => [group.title, group.images.map((image) => image.path)]);
const until = (what: string, ready: () => boolean) => waitFor(() => (ready() ? true : null), { timeoutMs: 20_000, description: what });

test("拆出来的子任务画的图也记下来；它们跟同一个快照比，前面记过、没再动过的不重复记", async () => {
  const { workspace } = makeWorkspace("subtasks");
  const task = taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, prompt: "分三步做：\n1. 画左边\n2. 画右边\n3. 重画左边", permissionMode: "full", autoPlanSubtasks: true, actor: "test" });
  await until("第一轮跑完", () => taskManager.getTask(task.id)?.status === "review");

  const runSubtask = async (prompt: string, expected: number) => {
    taskManager.dispatchNextSubtask(task.id, { agentId: drawer.id, prompt }, "test");
    const run = listTaskRuns(task.id).at(-1)!;
    await until("子任务跑完", () => Boolean(listTaskRuns(task.id).find((item) => item.id === run.id)?.finishedAt));
    await until("图片记下来", () => imageRecords(task.id).length >= expected);
    await waitForSnapshotsIdle();
  };
  await runSubtask("画 left.svg", 1);
  await runSubtask("画 right.svg", 2);
  assert.deepEqual(imageRecords(task.id), ["concepts/left.svg", "concepts/right.svg"]);
  // 重画过就要再记一次，不然图片墙不知道它变了
  await runSubtask("重画 left.svg", 3);
  assert.deepEqual(imageRecords(task.id), ["concepts/left.svg", "concepts/right.svg", "concepts/left.svg"]);
});

test("两个子任务同时画：先结束的那个比对时会看到另一个刚画好的，另一个结束时不能再记一遍", async () => {
  const { workspace } = makeWorkspace("parallel");
  const slow = [..."abcdefghijklmnopqrstuvwxyz"].map((letter) => `${letter}.svg`);
  const subtask = (index: number, title: string, prompt: string) => ({ index, title, description: "", dependsOn: [], targetAgentId: drawer.id, skillIds: [], prompt });
  const prompt = "两边同时画";
  const task = taskManager.createTask({
    agentId: "mock",
    workspaceId: workspace.id,
    prompt,
    permissionMode: "full",
    multiAgentPlan: { prompt, source: "llm", plannerAgentId: "mock", reasoning: "", warnings: [], subtasks: [subtask(1, "左边", "画 left.svg"), subtask(2, "右边", `一张一张画 ${slow.join(" ")}`)] },
    autoAdvancePlan: true,
    actor: "test",
  });
  await until("子任务和汇总都跑完", () => listTaskRuns(task.id).length >= 4 && listTaskRuns(task.id).every((run) => run.finishedAt));
  await until("图片记下来", () => new Set(imageRecords(task.id)).size > slow.length);
  await waitForSnapshotsIdle();
  assert.deepEqual(imageRecords(task.id).sort(), [...slow, "left.svg"].map((name) => `concepts/${name}`).sort());
});

test("服务重启打断的一轮：已经画好的图照样记下来，算在原来那条要求下面", async () => {
  const { dir, workspace } = makeWorkspace("restart");
  const task = taskManager.createTask({ agentId: drawer.id, workspaceId: workspace.id, title: "画到一半", actor: "test" });
  // 造出「画到一半服务被关掉」的样子
  db.prepare("INSERT INTO task_messages (id, task_id, role, content, images, created_at) VALUES ('ask', ?, 'user', '画一套图标', '[]', ?)").run(task.id, new Date().toISOString());
  const { run } = orchestrator.startRun({ task, prompt: "画一套图标", images: [], source: "create_task" });
  await createSnapshot({ workspaceId: workspace.id, workspacePath: dir, taskId: task.id, runId: run.id, messageId: "ask", kind: "before_run" });
  db.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(task.id);
  fs.mkdirSync(path.join(dir, "concepts"));
  fs.writeFileSync(path.join(dir, "concepts", "half.svg"), "<svg/>");

  const { taskIds } = taskManager.recoverInterruptedWork();
  // 打开了「重启后自动接着跑」时，紧跟着就会发一句话、跑下一轮
  assert.deepEqual(taskManager.resumeInterruptedTasks(taskIds), [task.id]);
  await until("图片记下来", () => imageRecords(task.id).length > 0);
  assert.deepEqual(wall(task.id), [["画一套图标", ["concepts/half.svg"]]]);
  await until("接着做的那一轮跑完", () => taskManager.getTask(task.id)?.status === "review");
  await waitForSnapshotsIdle();
  assert.deepEqual(imageRecords(task.id), ["concepts/half.svg"]);
});

test("排着队的下一条马上接着跑时，前一轮画的图还算在前一条要求下面", async () => {
  const { workspace } = makeWorkspace("queue");
  const task = taskManager.createTask({ agentId: drawer.id, workspaceId: workspace.id, title: "排队", prompt: "画 first.svg", permissionMode: "full", actor: "test" });
  taskManager.enqueueMessage(task.id, "再画 second.svg", [], "test");
  await until("两张图都记下来", () => imageRecords(task.id).length >= 2);
  assert.deepEqual(wall(task.id), [
    ["再画 second.svg", ["concepts/second.svg"]],
    ["画 first.svg", ["concepts/first.svg"]],
  ]);
});

test("画到一半点停止、马上换个说法重发：两轮的图各归各的要求，不重复", async () => {
  const { dir, workspace } = makeWorkspace("stop-and-resend");
  const task = taskManager.createTask({ agentId: drawer.id, workspaceId: workspace.id, title: "换个说法", prompt: "画 wrong.svg", permissionMode: "full", actor: "test" });
  await until("第一张画出来", () => fs.existsSync(path.join(dir, "concepts", "wrong.svg")));
  await taskManager.stopTask(task.id, "test");
  taskManager.sendMessage(task.id, "画 right.svg", [], "test");
  await until("第二轮跑完", () => taskManager.getTask(task.id)?.status === "review");
  await until("两张图都记下来", () => imageRecords(task.id).length >= 2);
  await waitForSnapshotsIdle();
  assert.deepEqual(imageRecords(task.id), ["concepts/wrong.svg", "concepts/right.svg"]);
  assert.deepEqual(wall(task.id), [
    ["画 right.svg", ["concepts/right.svg"]],
    ["画 wrong.svg", ["concepts/wrong.svg"]],
  ]);
});

test("自己会上报改动的 Agent：跑脚本画出来的图它不报，要补上；别的文件以它报的为准", async () => {
  const { dir, workspace } = makeWorkspace("self-report");
  const task = taskManager.createTask({ agentId: "mock", workspaceId: workspace.id, title: "自己上报", prompt: "做点事", permissionMode: "full", actor: "test" });
  await until("开始前的快照", () => taskManager.listSnapshots(task.id).length > 0);
  fs.writeFileSync(path.join(dir, "by-script.svg"), "<svg/>");
  fs.writeFileSync(path.join(dir, "notes.txt"), "它没报的文字");
  await until("图片记下来", () => imageRecords(task.id).length > 0);
  const paths = taskManager.getFiles(task.id).map((file) => file.path);
  assert.equal(paths.length, 2, `mock 自己报的一个 + 补上的一张图，实际：${paths}`);
  assert.ok(paths.includes("by-script.svg"));
});
