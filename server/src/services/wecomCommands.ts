import { taskManager } from "./taskManager.ts";
import { getWorkspace, listWorkspaces } from "./workspaceService.ts";
import { getAdapter } from "../adapters/registry.ts";
import { currentTaskId, loadWecomAppSettings, setCurrentTask, taskIdByNumber, taskNumber } from "./wecomAppService.ts";
import type { Approval, Task, TaskStatus } from "../types.ts";

// 在企业微信里和 Xgent 说话：把一句话变成对任务的操作，返回要回复的文字。
// 指令都是大白话：新任务 / 列表 / 批准 / 拒绝 / 停止 / 看看 / #编号 / 帮助；
// 其它的话就是对「当前任务」说的（Agent 在问问题时当作回答，否则当作追问，正在干活就排队）。

const ACTOR = "wecom";

export const HELP_TEXT = [
  "在这里可以直接指挥 Xgent：",
  "· 新任务 帮我把登录页改成深色 —— 新建一个任务",
  "· 列表 —— 看在跑的和最近的任务",
  "· #3 —— 切到 3 号任务；「#3 再加个测试」—— 直接对 3 号说",
  "· 看看 —— 当前任务的进度和最新回复",
  "· 批准 / 拒绝 —— 处理等你批准的命令",
  "· 停止 —— 停下当前任务",
  "· 其它的话 —— 接着跟当前任务说（Agent 在问你问题时就是回答）",
].join("\n");

const STATUS_LABEL: Record<TaskStatus, string> = {
  running: "进行中",
  needs_approval: "等你批准",
  review: "待复核",
  done: "已完成",
  failed: "失败",
  stopped: "已停止",
};

function pendingApprovals(taskId?: string): Approval[] {
  return taskManager.listApprovals(taskId).filter((item) => item.status === "pending");
}

function lastAgentReply(taskId: string): string {
  const messages = taskManager.listMessages(taskId);
  for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i].role === "agent" && messages[i].content.trim()) return messages[i].content.trim();
  return "";
}

function taskLine(task: Task): string {
  return `#${taskNumber(task.id, false)} ${task.notStarted ? "未开始" : task.autoRetry ? "失败，稍后自动重试" : STATUS_LABEL[task.status] ?? task.status} · ${task.title}`;
}

function describeTask(task: Task): string {
  const lines = [taskLine(task), `Agent：${getAdapter(task.agentId)?.name ?? task.agentId}`];
  const approval = pendingApprovals(task.id)[0];
  if (approval?.questions?.length) lines.push("", formatQuestions(approval));
  else if (approval) lines.push("", `等你批准：${approval.command}`, "回复「批准」或「拒绝」");
  const reply = lastAgentReply(task.id);
  if (reply && !approval) lines.push("", reply.length > 800 ? `…${reply.slice(-800)}` : reply);
  return lines.join("\n");
}

function formatQuestions(approval: Approval): string {
  const questions = approval.questions ?? [];
  const lines = ["Agent 在问你："];
  questions.forEach((question, index) => {
    lines.push(`${questions.length > 1 ? `${index + 1}. ` : ""}${question.question}`);
    question.options.forEach((option, i) => lines.push(`   ${i + 1}) ${option.label}${option.description ? ` —— ${option.description}` : ""}`));
  });
  lines.push(questions.length > 1 ? "每个问题回一行，按顺序；有选项的可以回数字。回「跳过」不回答" : "直接回复答案，有选项的可以回数字。回「跳过」不回答");
  return lines.join("\n");
}

function resolveTask(no: number | null): Task | null {
  const id = no ? taskIdByNumber(no) : currentTaskId();
  return id ? (taskManager.getTask(id) ?? null) : null;
}

function answerQuestions(task: Task, approval: Approval, text: string): string {
  const questions = approval.questions ?? [];
  if (/^(跳过|不回答|skip)$/i.test(text)) {
    taskManager.approveAction(task.id, approval.id, "deny", undefined, ACTOR);
    return `已跳过，#${taskNumber(task.id)} 继续干活。`;
  }
  if (questions.some((question) => question.secret)) return "这个问题要填密码之类的东西，为了安全请到电脑上回答。";
  const parts = questions.length > 1 ? text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [text];
  if (parts.length < questions.filter((question) => question.required).length) return `一共 ${questions.length} 个问题，请每个回一行。\n\n${formatQuestions(approval)}`;
  const answers: Record<string, string[]> = {};
  questions.forEach((question, index) => {
    const raw = parts[index] ?? "";
    const pick = (value: string) => {
      const n = Number(value);
      return Number.isInteger(n) && n >= 1 && n <= question.options.length ? question.options[n - 1].label : value;
    };
    answers[question.id] = question.multiple ? raw.split(/[,，、\s]+/).filter(Boolean).map(pick) : raw ? [pick(raw)] : [];
  });
  taskManager.approveAction(task.id, approval.id, "approve_once", undefined, ACTOR, answers);
  return `已回答，#${taskNumber(task.id)} 继续干活。`;
}

function decide(task: Task | null, deny: boolean, note: string): string {
  let approval: Approval | undefined;
  if (task) approval = pendingApprovals(task.id).find((item) => !item.questions?.length);
  else {
    const all = pendingApprovals().filter((item) => !item.questions?.length);
    if (all.length > 1) return `有 ${all.length} 个命令在等你批准，请带上编号，比如「#3 批准」。发「列表」看编号。`;
    approval = all[0];
  }
  if (!approval) return task ? `#${taskNumber(task.id)} 没有等你批准的命令。` : "现在没有等你批准的命令。";
  const owner = taskManager.getTask(approval.taskId)!;
  const no = taskNumber(owner.id);
  if (!deny && approval.riskLevel === "high" && !loadWecomAppSettings().allowHighRisk) {
    return `#${no} 这条是高风险命令，为了安全请到电脑上批准：\n${approval.command}\n（设置里可以改成企业微信也能批）`;
  }
  taskManager.approveAction(owner.id, approval.id, deny ? "deny" : "approve_once", note || undefined, ACTOR);
  return deny ? `已拒绝 #${no} 的命令：${approval.command}` : `已批准 #${no} 的命令：${approval.command}`;
}

function createTask(prompt: string): string {
  const settings = loadWecomAppSettings();
  const workspace = (settings.defaultWorkspaceId && getWorkspace(settings.defaultWorkspaceId)) || listWorkspaces()[0];
  if (!workspace) return "还没有工作区，先在电脑上建一个。";
  const agentId = settings.defaultAgentId || "codex";
  if (!getAdapter(agentId)) return `默认的 Agent「${agentId}」不可用，到 Xgent 设置里「企业微信自建应用」换一个。`;
  const firstLine = prompt.split(/\r?\n/)[0].trim();
  const task = taskManager.createTask({
    agentId,
    workspaceId: workspace.id,
    title: firstLine.length > 40 ? `${firstLine.slice(0, 40)}…` : firstLine,
    prompt,
    actor: ACTOR,
  });
  const no = taskNumber(task.id);
  return `已新建任务 #${no}，交给 ${getAdapter(agentId)?.name ?? agentId}，工作区「${workspace.name}」。做完会通知你。`;
}

function listTasks(): string {
  const tasks = taskManager.listTasks().filter((task) => !task.archivedAt);
  const active = tasks.filter((task) => task.status === "running" || task.status === "needs_approval");
  const recent = tasks.filter((task) => !active.includes(task)).slice(0, Math.max(3, 8 - active.length));
  if (!active.length && !recent.length) return "还没有任务。发「新任务 …」建一个。";
  const lines: string[] = [];
  if (active.length) lines.push("在跑的：", ...active.map(taskLine));
  if (recent.length) lines.push(...(active.length ? [""] : []), "最近的：", ...recent.map(taskLine));
  const current = currentTaskId();
  const currentTask = current ? taskManager.getTask(current) : undefined;
  if (currentTask) lines.push("", `当前任务：#${taskNumber(currentTask.id, false)}`);
  return lines.join("\n");
}

export async function handleWecomCommand(input: { from: string; text: string }): Promise<string> {
  let text = input.text.trim();
  if (!text) return HELP_TEXT;

  // 开头的「#3」：指定任务
  let no: number | null = null;
  const numbered = /^#\s*(\d+)\s*/.exec(text);
  if (numbered) {
    no = Number(numbered[1]);
    text = text.slice(numbered[0].length).trim();
    if (!taskIdByNumber(no) || !resolveTask(no)) return `没有 #${no} 这个任务。发「列表」看编号。`;
  }

  if (/^(帮助|help|指令|\?|？)$/i.test(text)) return HELP_TEXT;
  if (/^(列表|任务|任务列表|ls)$/i.test(text)) return listTasks();

  const create = /^(新任务|新建任务|新建|new)[\s:：,，]*([\s\S]+)$/i.exec(text);
  if (create && !no) return createTask(create[2].trim());

  const task = resolveTask(no);
  if (no && task) setCurrentTask(task.id);

  // 只发了「#3」：切过去，顺便告诉你它的情况
  if (!text) return task ? `已切到 #${no}。\n${describeTask(task)}` : HELP_TEXT;

  if (/^(看看|查看|进度|状态)$/.test(text)) return task ? describeTask(task) : "还没有当前任务。发「列表」看编号，或者「新任务 …」建一个。";

  // 「批准 / 拒绝」一定当指令；「可以 / 好的 / 不行」这类口头话只在真有命令等批准时才算，不然就是普通的一句话
  const explicitApprove = /^(批准|同意|允许)$/.test(text);
  const explicitDeny = /^(拒绝|不同意)(?:[\s,，:：]+([\s\S]*))?$/.exec(text);
  const softApprove = /^(可以|好|好的|行|ok|yes|y)$/i.test(text);
  const softDeny = /^(不行|不要|no|n)$/i.test(text);
  if (explicitApprove || explicitDeny || softApprove || softDeny) {
    const waiting = task ? pendingApprovals(task.id).some((item) => !item.questions?.length) : pendingApprovals().some((item) => !item.questions?.length);
    if (explicitApprove || explicitDeny || waiting) return decide(task, Boolean(explicitDeny || softDeny), explicitDeny?.[2]?.trim() ?? "");
  }

  if (/^(停止|停下|停|stop)$/i.test(text)) {
    if (!task) return "还没有当前任务。";
    await taskManager.stopTask(task.id, ACTOR);
    return `已停止 #${taskNumber(task.id)}。`;
  }

  if (!task) return `还没有当前任务。发「新任务 …」建一个，或者「#编号 …」对某个任务说。\n\n${HELP_TEXT}`;

  const pending = pendingApprovals(task.id);
  const question = pending.find((item) => item.questions?.length);
  if (question) return answerQuestions(task, question, text);
  const command = pending.find((item) => !item.questions?.length);
  if (command) return `#${taskNumber(task.id)} 在等你批准命令：\n${command.command}\n先回复「批准」或「拒绝」，再接着说。`;

  const busy = task.status === "running";
  taskManager.enqueueMessage(task.id, text, [], ACTOR);
  return busy ? `#${taskNumber(task.id)} 正在干活，这句话排上队了，这一轮做完自动发出。` : `已发给 #${taskNumber(task.id)}，做完会通知你。`;
}
