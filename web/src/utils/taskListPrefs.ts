/** 左边列表的个人习惯，记在这个浏览器里：哪些工作区置顶、任务和聊天列表有没有收起来（各记各的）。 */
const PINNED_KEY = "xgent.tasks.pinnedWorkspaces";
const COLLAPSED_KEYS = { tasks: "xgent.tasks.listCollapsed", chats: "xgent.chats.listCollapsed" };
type ListName = keyof typeof COLLAPSED_KEYS;

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* 浏览器不让存的话，这次打开期间照样生效 */
  }
}

/** 置顶的工作区 id，最近置顶的排前面。 */
export function readPinnedWorkspaces(): string[] {
  try {
    const stored = JSON.parse(read(PINNED_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function savePinnedWorkspaces(ids: string[]) {
  write(PINNED_KEY, JSON.stringify(ids));
}

export function readListCollapsed(list: ListName): boolean {
  return read(COLLAPSED_KEYS[list]) === "1";
}

export function saveListCollapsed(list: ListName, collapsed: boolean) {
  write(COLLAPSED_KEYS[list], collapsed ? "1" : "0");
}
