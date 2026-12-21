/**
 * 任务账本的纯逻辑（T11.24）：状态、转换、排序、父子汇总、重合查找。
 * 不碰磁盘，存储见 task-ledger-store.ts。账本用户看不到，只给管理者后台用。
 */

export const TASK_STATUSES = [
  "todo",
  "doing",
  "submitted",
  "rework",
  "blocked",
  "failed",
  "done",
  "cancelled",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** 已结束：移出 active，进归档。failed 不算结束，管理者必须处理。 */
export const TASK_CLOSED_STATUSES: readonly TaskStatus[] = ["done", "cancelled"];

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);
}

export function isTaskOpen(status: TaskStatus): boolean {
  return !TASK_CLOSED_STATUSES.includes(status);
}

export interface TaskParty {
  readonly windowId: string;
  readonly title: string;
  readonly role: string;
}

export interface TaskEvent {
  readonly at: number;
  readonly by: string;
  readonly from?: TaskStatus;
  readonly to: TaskStatus;
  readonly note: string;
}

export interface TaskVerdict {
  /** pass 通过；rework 返工；waived 免检（必须写理由）。 */
  readonly result: "pass" | "rework" | "waived";
  readonly reason: string;
}

export interface LedgerTask {
  readonly id: string;
  /** 只拆一层：有 parentId 的不能再当父任务。 */
  readonly parentId?: string;
  readonly title: string;
  readonly detail: string;
  readonly acceptance: string;
  readonly status: TaskStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly createdBy: TaskParty;
  /** 来源，例如「用户临时提」。 */
  readonly source?: string;
  readonly assignee?: TaskParty;
  readonly brief?: string;
  /** 执行情况，一行最新的。 */
  readonly progress?: string;
  readonly reportedBy?: TaskParty;
  readonly reviewedBy?: TaskParty;
  readonly verdict?: TaskVerdict;
  /** 前一条任务的 id，没 done 就不派这一条。 */
  readonly after?: string;
  /** 外链任务（assignee.role 为 link）被领走后的租期；过期没回报就收回待领取。 */
  readonly lease?: TaskLease;
  /** 外链最近一次按固定格式的回报（不可信输入，只供检查和判定参考）。 */
  readonly linkReport?: LinkReport;
  /** 管理者允许的做法、文件类型、下载（§9.3）。 */
  readonly allow?: TaskAllow;
  readonly events: readonly TaskEvent[];
}

/**
 * 管理者在任务里允许的、出沙盒或有风险的事（七-2 第 3 步，docs/远程多平台与联机方式计划.md §9.3）。
 * 执行者只能用自己当前任务里允许的；没允许的工具直接拒，让它汇报。
 */
export interface TaskAllow {
  /** 允许用的做法（B 的主人登记的名字）。 */
  readonly recipes?: readonly string[];
  /** 允许传的可执行文件类型（扩展名，带点，小写），比如 .dll。 */
  readonly fileTypes?: readonly string[];
  /** 允许下载什么（写给执行者和 B 的主人看的说明，平台不拦）。 */
  readonly downloads?: string;
  /** 允许写知识库（ffpane_knowledge 的 add、update、retire；docs/知识库整理计划.md §3.4）。 */
  readonly knowledge?: true;
}

export interface TaskLease {
  readonly claimedAt: number;
  readonly expiresAt: number;
}

export interface LinkReport {
  readonly at: number;
  readonly status: "progress" | "blocked" | "done" | "failed";
  readonly summary: string;
  readonly changedFiles: readonly string[];
  readonly remaining: readonly string[];
}

/** 外链在账本里的负责人身份：windowId 固定为 `link:<外链编号>`，role 为 link。 */
export const LINK_ROLE = "link";

export function linkWindowId(linkId: string): string {
  return `link:${linkId}`;
}

export function isLinkAssignee(task: LedgerTask, linkId?: string): boolean {
  return (
    task.assignee?.role === LINK_ROLE &&
    (linkId === undefined || task.assignee.windowId === linkWindowId(linkId))
  );
}

const TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  todo: ["doing", "blocked", "cancelled"],
  doing: ["submitted", "blocked", "failed", "todo", "cancelled"],
  submitted: ["done", "rework", "cancelled"],
  rework: ["doing", "blocked", "cancelled"],
  blocked: ["doing", "todo", "failed", "cancelled"],
  failed: ["todo", "doing", "cancelled"],
  done: [],
  cancelled: [],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * 任务类型（Tony 2026-12-17，docs/任务编号与任务清单计划.md）。编号是「类型-序号」，如 FEAT-128，
 * 每种类型在项目里各自从 1 数。管理者建任务时必须选类型，号由平台给。
 * 2026-12-17 以前的任务还是随机的 t-xxxx，不改。
 */
export const TASK_TYPES = ["FEAT", "BUG", "ART", "PERF", "TEST", "RES"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/** 写给 AI 看的类型说明（工具说明、报错里用）。 */
export const TASK_TYPE_GUIDE =
  "FEAT 功能（新功能、玩法、系统）、BUG 缺陷（修错、修回退）、ART 美术（模型、贴图、特效、出效果图）、PERF 性能（优化、定位）、TEST 测试（回归、冒烟、验收）、RES 调研（查资料、出方案、写计划）";

export function isTaskType(value: unknown): value is TaskType {
  return typeof value === "string" && (TASK_TYPES as readonly string[]).includes(value);
}

/** 读类型参数：不分大小写。不是六种之一返回 undefined。 */
export function taskTypeOf(value: unknown): TaskType | undefined {
  const upper = typeof value === "string" ? value.trim().toUpperCase() : undefined;
  return isTaskType(upper) ? upper : undefined;
}

const TYPED_ID = /^([A-Za-z]+)-0*(\d{1,9})$/;

/** 新编号拆成类型和序号；老的 t-xxxx 和别的写法返回 undefined。 */
export function parseTaskId(
  id: string,
): { readonly type: TaskType; readonly seq: number } | undefined {
  const match = TYPED_ID.exec(id.trim());
  const type = taskTypeOf(match?.[1]);
  const seq = Number(match?.[2]);
  return type !== undefined && Number.isInteger(seq) && seq > 0 ? { type, seq } : undefined;
}

export function formatTaskId(type: TaskType, seq: number): string {
  return `${type}-${seq}`;
}

/** 规范写法：新编号统一成大写、去掉前导 0（feat-0128 → FEAT-128）；老编号原样（去空白）。 */
export function canonicalTaskId(raw: string): string {
  const parsed = parseTaskId(raw);
  return parsed === undefined ? raw.trim() : formatTaskId(parsed.type, parsed.seq);
}

export function sameTaskId(a: string, b: string): boolean {
  return canonicalTaskId(a) === canonicalTaskId(b);
}

/** 这些编号里某类型的最大序号，没有返回 0。 */
export function maxTaskSeq(ids: Iterable<string>, type: TaskType): number {
  let max = 0;
  for (const id of ids) {
    const parsed = parseTaskId(id);
    if (parsed !== undefined && parsed.type === type && parsed.seq > max) {
      max = parsed.seq;
    }
  }
  return max;
}

export type TransitionResult =
  | { readonly ok: true; readonly task: LedgerTask }
  | { readonly ok: false; readonly error: string };

/**
 * 改状态并在时间线追加一行。done 必须有通过或免检的结论；免检必须写理由。
 * 谁有权做哪一步由工具层判断，这里只管状态本身合不合法。
 */
export function applyTransition(
  task: LedgerTask,
  to: TaskStatus,
  by: string,
  note: string,
  now: number,
  verdict?: TaskVerdict,
): TransitionResult {
  if (!canTransition(task.status, to)) {
    return { ok: false, error: `任务现在是 ${task.status}，不能直接改成 ${to}。` };
  }
  const finalVerdict = verdict ?? task.verdict;
  if (to === "done") {
    if (finalVerdict === undefined || finalVerdict.result === "rework") {
      return { ok: false, error: "标完成要先有通过或免检的结论。" };
    }
    if (finalVerdict.result === "waived" && finalVerdict.reason.trim() === "") {
      return { ok: false, error: "免检必须写理由。" };
    }
  }
  const event: TaskEvent = { at: now, by, from: task.status, to, note: note.trim() };
  return {
    ok: true,
    task: {
      ...task,
      status: to,
      updatedAt: now,
      ...(verdict !== undefined ? { verdict } : {}),
      events: [...task.events, event],
    },
  };
}

const MANAGER_RANK: Readonly<Record<TaskStatus, number>> = {
  failed: 0,
  blocked: 1,
  submitted: 2,
  rework: 3,
  doing: 4,
  todo: 5,
  done: 6,
  cancelled: 7,
};

/** 管理者看的顺序：最该处理的在前，同级里更新得早的在前。 */
export function sortForManager(tasks: readonly LedgerTask[]): LedgerTask[] {
  return [...tasks].sort(
    (a, b) => MANAGER_RANK[a.status] - MANAGER_RANK[b.status] || a.updatedAt - b.updatedAt,
  );
}

/**
 * 大任务的状态由子任务汇总（取消的不算）：有失败 → failed，有卡住 → blocked，
 * 全部 done → submitted（交给管理者判定），全部 todo → todo，其余 → doing。没有子任务返回 undefined。
 */
export function rollupParentStatus(children: readonly LedgerTask[]): TaskStatus | undefined {
  const live = children.filter((child) => child.status !== "cancelled");
  if (live.length === 0) {
    return undefined;
  }
  if (live.some((child) => child.status === "failed")) {
    return "failed";
  }
  if (live.some((child) => child.status === "blocked")) {
    return "blocked";
  }
  if (live.every((child) => child.status === "done")) {
    return "submitted";
  }
  if (live.every((child) => child.status === "todo")) {
    return "todo";
  }
  return "doing";
}

function grams(text: string): Set<string> {
  const chars = [...text.toLowerCase()].filter((c) => {
    const k = c.charCodeAt(0);
    return k > 127 || (k >= 48 && k <= 57) || (k >= 97 && k <= 122);
  });
  const out = new Set<string>();
  for (let i = 0; i + 1 < chars.length; i += 1) {
    out.add((chars[i] ?? "") + (chars[i + 1] ?? ""));
  }
  return out;
}

/** 两段文字共有的相邻两字占较短一段的比例，0 到 1。 */
export function overlapScore(a: string, b: string): number {
  const ga = grams(a);
  const gb = grams(b);
  if (ga.size === 0 || gb.size === 0) {
    return 0;
  }
  let hit = 0;
  for (const g of ga) {
    if (gb.has(g)) {
      hit += 1;
    }
  }
  return hit / Math.min(ga.size, gb.size);
}

/** 新建前先看有没有同主题的未完成大任务，有就应该挂成它的子任务。只看顶层任务。 */
export function findOverlapping(
  open: readonly LedgerTask[],
  title: string,
  detail: string,
  threshold = 0.35,
): LedgerTask[] {
  const probe = `${title} ${detail}`;
  return open
    .filter((task) => task.parentId === undefined && isTaskOpen(task.status))
    .map((task) => ({ task, score: overlapScore(probe, `${task.title} ${task.detail}`) }))
    .filter((item) => item.score >= threshold)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.task);
}
