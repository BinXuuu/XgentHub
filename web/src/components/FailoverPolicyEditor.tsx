import type { TaskFailoverPolicy } from "../api/types";

// 名单和失败时怎么办的编辑界面在 AgentPool.tsx（新建任务的 Agent 格子、任务头的「子 Agent ▾」「子模型 ▾」）。
export const DEFAULT_FAILOVER_POLICY: TaskFailoverPolicy = { mode: "manual", targets: [], maxSwitches: 2, coordinatorTargets: [] };
