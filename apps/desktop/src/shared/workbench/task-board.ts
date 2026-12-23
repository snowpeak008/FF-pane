/**
 * 任务清单（Tony 2026-12-12 提出，12-17 改成独立界面、TAPD 式；docs/任务编号与任务清单计划.md）。
 * 纯函数，单测直接测。
 *
 * - 只是显示：管理者排了哪些任务、哪些在处理。不在这里改任务。
 * - 分组：进行中、待检查、待做、卡住、已完成（已完成默认折起来）。
 * - 点一条看详情：任务说明、验收、结论和时间线（只在点开时向主进程要这一条）。
 */

/** 账本里的状态（和 main/workbench/task-ledger.ts 的 TASK_STATUSES 一致）。 */
export type TaskBoardStatus =
  | "todo"
  | "paused"
  | "doing"
  | "submitted"
  | "rework"
  | "incomplete"
  | "blocked"
  | "failed"
  | "done"
  | "cancelled";

/** 优先级（和 main/workbench/task-ledger.ts 的 TASK_PRIORITIES 一致）。没写按 medium。 */
export const TASK_BOARD_PRIORITIES = ["urgent", "high", "medium", "low"] as const;
export type TaskBoardPriority = (typeof TASK_BOARD_PRIORITIES)[number];

export function isTaskBoardPriority(value: unknown): value is TaskBoardPriority {
  return typeof value === "string" && (TASK_BOARD_PRIORITIES as readonly string[]).includes(value);
}

const PRIORITY_ORDER: Readonly<Record<TaskBoardPriority, number>> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export function boardPriorityOf(item: {
  readonly priority?: TaskBoardPriority;
}): TaskBoardPriority {
  return item.priority ?? "medium";
}

/** 清单里的一条（只带显示要用的字段，不带任务说明和时间线）。 */
export interface TaskBoardItem {
  readonly id: string;
  readonly title: string;
  readonly status: TaskBoardStatus;
  readonly updatedAt: number;
  /** 负责的窗口（或外链）名字；还没派出去就没有。 */
  readonly assignee?: string;
  /** 执行情况，一行最新的。 */
  readonly progress?: string;
  /** 子任务属于哪条。 */
  readonly parentId?: string;
  /** 优先级；没写按 medium。 */
  readonly priority?: TaskBoardPriority;
  /** 从哪条任务做出来的（衍生任务）。 */
  readonly from?: string;
  /** 暂停的原因。 */
  readonly pausedReason?: string;
  /** 卡住标记的原因（卡住是标记，状态不动，docs/收尾五项计划.md §7）。 */
  readonly blocked?: string;
  /** 管理者在这个任务里允许的做法、文件类型、下载（§9.3）。 */
  readonly allow?: {
    readonly recipes?: readonly string[];
    readonly fileTypes?: readonly string[];
    readonly downloads?: string;
  };
}

/** 任务类型（和 main/workbench/task-ledger.ts 的 TASK_TYPES 一致）。 */
export const TASK_BOARD_TYPES = ["FEAT", "BUG", "ART", "PERF", "TEST", "RES"] as const;
export type TaskBoardType = (typeof TASK_BOARD_TYPES)[number];

/** 从编号看类型（FEAT-128 → FEAT）；老编号 t-xxxx 没有类型。 */
export function taskTypeOfId(id: string): TaskBoardType | undefined {
  const prefix = /^([A-Z]+)-\d+$/.exec(id)?.[1];
  return (TASK_BOARD_TYPES as readonly string[]).includes(prefix ?? "")
    ? (prefix as TaskBoardType)
    : undefined;
}

/** 按类型、优先级和关键字（编号或标题，不分大小写）筛。type、priority 为 undefined 是全部。 */
export function filterTaskBoard(
  items: readonly TaskBoardItem[],
  type: TaskBoardType | undefined,
  query: string,
  priority?: TaskBoardPriority,
): readonly TaskBoardItem[] {
  const needle = query.trim().toLowerCase();
  return items.filter(
    (item) =>
      (type === undefined || taskTypeOfId(item.id) === type) &&
      (priority === undefined || boardPriorityOf(item) === priority) &&
      (needle === "" ||
        item.id.toLowerCase().includes(needle) ||
        item.title.toLowerCase().includes(needle)),
  );
}

/** 时间线的一行。 */
export interface TaskDetailEvent {
  readonly at: number;
  readonly by: string;
  readonly from?: TaskBoardStatus;
  readonly to: TaskBoardStatus;
  readonly note: string;
}

/** 点开一条看的详情。 */
export interface TaskBoardDetail extends TaskBoardItem {
  readonly detail: string;
  readonly acceptance: string;
  readonly createdAt: number;
  readonly createdBy: string;
  readonly source?: string;
  /** 派活说明的路径。 */
  readonly brief?: string;
  /** 前一条任务的编号。 */
  readonly after?: string;
  readonly verdict?: { readonly result: "pass" | "rework" | "waived"; readonly reason: string };
  /** 新的在前。 */
  readonly events: readonly TaskDetailEvent[];
}

export type TaskBoardGroupKey = "doing" | "review" | "todo" | "stuck" | "paused" | "done";

/** 分组的先后，也是显示的先后。 */
export const TASK_BOARD_GROUPS: readonly TaskBoardGroupKey[] = [
  "doing",
  "review",
  "todo",
  "stuck",
  "paused",
  "done",
];

/**
 * 状态归到哪一组：返工、未完成（主体做完、衍生任务还在做）算开发中，失败算卡住（管理者必须处理），
 * 暂停单独一组（默认折起来）。
 */
export function taskGroupOf(status: TaskBoardStatus): TaskBoardGroupKey {
  switch (status) {
    case "doing":
    case "rework":
    case "incomplete":
      return "doing";
    case "submitted":
      return "review";
    case "todo":
      return "todo";
    case "paused":
      return "paused";
    // 老账本才有 blocked 状态，读进来已经换成标记；万一碰上按开发中放。
    case "blocked":
      return "doing";
    case "failed":
      return "stuck";
    case "done":
    case "cancelled":
      return "done";
  }
}

export interface TaskBoardGroup {
  readonly key: TaskBoardGroupKey;
  readonly items: readonly TaskBoardItem[];
}

/**
 * 按状态分组，每组里优先级高的在前，同一档里最近更新的在前（时间一样按编号排，结果稳定）。
 * 同一个编号出现两次（归档和未完成两边都有），留更新时间晚的那条。空的组也返回，界面决定显不显示。
 */
export function groupTaskBoard(items: readonly TaskBoardItem[]): readonly TaskBoardGroup[] {
  const latest = new Map<string, TaskBoardItem>();
  for (const item of items) {
    const before = latest.get(item.id);
    if (before === undefined || item.updatedAt >= before.updatedAt) {
      latest.set(item.id, item);
    }
  }
  const byGroup = new Map<TaskBoardGroupKey, TaskBoardItem[]>(
    TASK_BOARD_GROUPS.map((key) => [key, []]),
  );
  for (const item of latest.values()) {
    byGroup.get(taskGroupOf(item.status))?.push(item);
  }
  return TASK_BOARD_GROUPS.map((key) => ({
    key,
    items: (byGroup.get(key) ?? []).sort(
      (a, b) =>
        PRIORITY_ORDER[boardPriorityOf(a)] - PRIORITY_ORDER[boardPriorityOf(b)] ||
        b.updatedAt - a.updatedAt ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    ),
  }));
}

/** 清单里排好的一行：子任务紧跟在同组的父任务下面、缩进一格。 */
export interface TaskBoardRow {
  readonly item: TaskBoardItem;
  /** 0 是顶层；1 是挂在父任务下面的子任务。 */
  readonly depth: 0 | 1;
}

/**
 * 一组里的排法：父任务同在这一组时，子任务挂到它下面（子任务之间最近更新的在前）；
 * 父任务按它自己和子任务里最晚的更新时间排，子任务有动静父任务就往上走。
 * 父任务不在这一组的子任务照常单独排。
 */
export function nestTaskGroup(items: readonly TaskBoardItem[]): readonly TaskBoardRow[] {
  // 只挂一层：父任务本身也是子任务（账本被直接改过、或者互相指着）的，都当顶层，免得哪条显示不出来。
  const byId = new Map(items.map((item) => [item.id, item]));
  const isTop = (item: TaskBoardItem | undefined): boolean =>
    item !== undefined && (item.parentId === undefined || !byId.has(item.parentId));
  const children = new Map<string, TaskBoardItem[]>();
  const tops: TaskBoardItem[] = [];
  for (const item of items) {
    if (
      item.parentId !== undefined &&
      item.parentId !== item.id &&
      isTop(byId.get(item.parentId))
    ) {
      const list = children.get(item.parentId) ?? [];
      list.push(item);
      children.set(item.parentId, list);
    } else {
      tops.push(item);
    }
  }
  const byRecent = (a: TaskBoardItem, b: TaskBoardItem, aAt: number, bAt: number): number =>
    PRIORITY_ORDER[boardPriorityOf(a)] - PRIORITY_ORDER[boardPriorityOf(b)] ||
    bAt - aAt ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const latestOf = (item: TaskBoardItem): number =>
    Math.max(item.updatedAt, ...(children.get(item.id) ?? []).map((child) => child.updatedAt));
  const rows: TaskBoardRow[] = [];
  for (const top of [...tops].sort((a, b) => byRecent(a, b, latestOf(a), latestOf(b)))) {
    rows.push({ item: top, depth: 0 });
    const kids = [...(children.get(top.id) ?? [])].sort((a, b) =>
      byRecent(a, b, a.updatedAt, b.updatedAt),
    );
    for (const kid of kids) {
      rows.push({ item: kid, depth: 1 });
    }
  }
  return rows;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 没完成的任务多久没更新算「久没动静」，清单里标出来（Tony 2026-12-23 定 48 小时）。 */
export const TASK_STALE_MS = 2 * DAY;

export type TaskAge =
  | { readonly unit: "now" }
  | { readonly unit: "minutes" | "hours" | "days"; readonly count: number };

/** 距今多久（「刚刚 / 5 分钟前 / 3 小时前 / 2 天前」）。时间在将来的当「刚刚」。 */
export function taskAgeOf(at: number, now: number): TaskAge {
  const diff = Math.max(0, now - at);
  if (diff < MINUTE) {
    return { unit: "now" };
  }
  if (diff < HOUR) {
    return { unit: "minutes", count: Math.floor(diff / MINUTE) };
  }
  if (diff < DAY) {
    return { unit: "hours", count: Math.floor(diff / HOUR) };
  }
  return { unit: "days", count: Math.floor(diff / DAY) };
}

/** 没完成、没暂停，而且超过 TASK_STALE_MS 没更新。暂停的本来就不动，不算。 */
export function isTaskStale(item: TaskBoardItem, now: number): boolean {
  const group = taskGroupOf(item.status);
  return group !== "done" && group !== "paused" && now - item.updatedAt >= TASK_STALE_MS;
}
