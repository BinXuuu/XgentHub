import type { Subtask, TaskFlowSnapshot, TaskRun } from "../../api/types";

/** 图上显示的子任务：总管家那一轮（没有 parentSubtaskId 的主子任务）并进最左边的任务节点，不再单独画一个同名节点。 */
export function visibleSubtasks(snapshot: TaskFlowSnapshot): Subtask[] {
  return snapshot.subtasks.filter((subtask) => subtask.parentSubtaskId);
}

/** 任务卡片自己的运行：没挂在图上某个子任务的都算。没拆分的任务，运行都挂在不显示的主子任务上。 */
export function runsForTask(snapshot: TaskFlowSnapshot): TaskRun[] {
  const visible = new Set(visibleSubtasks(snapshot).map((subtask) => subtask.id));
  return snapshot.runs.filter((run) => !run.subtaskId || !visible.has(run.subtaskId));
}

function latest(runs: TaskRun[]): TaskRun | null {
  let found: TaskRun | null = null;
  for (const run of runs) if (!found || new Date(run.startedAt).getTime() > new Date(found.startedAt).getTime()) found = run;
  return found;
}

export function latestRunForTask(snapshot: TaskFlowSnapshot): TaskRun | null {
  return latest(runsForTask(snapshot));
}

/** 每个子任务最近一次运行（用来在节点上显示真的用了哪个 agent/model，而不是"指派给谁"这个静态字段）。 */
export function latestRunForSubtask(snapshot: TaskFlowSnapshot, subtaskId: string): TaskRun | null {
  return latest(snapshot.runs.filter((run) => run.subtaskId === subtaskId));
}
