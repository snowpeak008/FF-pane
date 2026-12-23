/**
 * 任务账本的纯逻辑（T11.24）：状态、转换、排序、父子汇总、重合查找。
 * 不碰磁盘，存储见 task-ledger-store.ts。账本用户看不到，只给管理者后台用。
 */

/**
 * 状态（2026-12-23 按行业做法分大类，docs/任务优先级状态与衍生任务计划.md）：
 * 没开始 = todo 待做、paused 暂停；在做 = doing 开发中、submitted 待检查、rework 返工、
 * incomplete 未完成（主体做完、子任务或衍生任务没做完）、blocked 卡住、failed 失败；结束 = done、cancelled。
 */
export const TASK_STATUSES = [
  "todo",
  "paused",
  "doing",
  "submitted",
  "rework",
  "incomplete",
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

/**
 * 优先级（Tony 2026-12-23 定，按行业做法和状态分开）：
 * urgent 立即、high 高、medium 中（缺省）、low 低。「停滞」是状态（paused），不是优先级。
 */
export const TASK_PRIORITIES = ["urgent", "high", "medium", "low"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export const DEFAULT_TASK_PRIORITY: TaskPriority = "medium";

export function isTaskPriority(value: unknown): value is TaskPriority {
  return typeof value === "string" && (TASK_PRIORITIES as readonly string[]).includes(value);
}

const PRIORITY_ZH: Readonly<Record<string, TaskPriority>> = {
  立即: "urgent",
  高: "high",
  中: "medium",
  低: "low",
};

/** 读优先级参数：英文或中文（立即、高、中、低）都认。认不出返回 undefined。 */
export function taskPriorityOf(value: unknown): TaskPriority | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const raw = value.trim().toLowerCase();
  return isTaskPriority(raw) ? raw : PRIORITY_ZH[raw];
}

/** 工具说明和报错里用的一句话。 */
export const PRIORITY_GUIDE = "urgent（立即）、high（高）、medium（中，缺省）、low（低）";

export function priorityOf(task: { readonly priority?: TaskPriority }): TaskPriority {
  return task.priority ?? DEFAULT_TASK_PRIORITY;
}

/** 开发中超过这么久没有任何动静（汇报、进度、改状态），标「很久没动」（Tony 定 48 小时）。 */
export const TASK_STALE_MS = 48 * 60 * 60 * 1000;

/** 开发中、很久没动。只标出来，不改状态。 */
export function isTaskStale(task: LedgerTask, now: number): boolean {
  return task.status === "doing" && now - task.updatedAt > TASK_STALE_MS;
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

/** 卡住标记：原因、谁标的、什么时候。 */
export interface TaskBlock {
  readonly reason: string;
  readonly by: string;
  readonly at: number;
}

/** 挂卡住标记，时间线记一笔，状态不动。 */
export function flagBlocked(task: LedgerTask, reason: string, by: string, now: number): LedgerTask {
  const clean =
    reason
      .replace(/[\r\n\t]+/g, " ")
      .trim()
      .slice(0, 300) || "没写原因";
  return {
    ...task,
    blocked: { reason: clean, by, at: now },
    updatedAt: now,
    events: [...task.events, { at: now, by, to: task.status, note: `卡住：${clean}` }],
  };
}

/** 摘卡住标记。没有标记原样返回；note 给了就记一笔。 */
export function clearBlocked(task: LedgerTask, by: string, now: number, note?: string): LedgerTask {
  if (task.blocked === undefined) {
    return task;
  }
  const { blocked: _blocked, ...rest } = task;
  return note === undefined
    ? rest
    : {
        ...rest,
        updatedAt: now,
        events: [...task.events, { at: now, by, to: task.status, note }],
      };
}

/**
 * 老账本里状态是 blocked 的：换成「卡住前的状态 + 卡住标记」（2026-12-24 以前卡住是一个状态）。
 * 卡住前的状态取时间线里最后一次进入 blocked 的 from；没有就当开发中。
 */
export function normalizeLegacyBlocked(task: LedgerTask): LedgerTask {
  if (task.status !== "blocked") {
    return task;
  }
  const entered = [...task.events].reverse().find((event) => event.to === "blocked");
  const before = entered?.from;
  const status: TaskStatus =
    before !== undefined && before !== "blocked" && isTaskOpen(before) ? before : "doing";
  const reason = task.progress ?? entered?.note ?? "卡住";
  return {
    ...task,
    status,
    blocked: task.blocked ?? {
      reason,
      by: entered?.by ?? "平台",
      at: entered?.at ?? task.updatedAt,
    },
  };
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
  /** 优先级，缺省按 medium（中）。 */
  readonly priority?: TaskPriority;
  /**
   * 从哪条任务做出来的（检查、复检、执行中发现的后续活）。原任务还有没结束的衍生任务就不能结束，
   * 只能标成 incomplete（未完成）。衍生任务不受「只拆一层」限制。
   */
  readonly from?: string;
  /** 暂停的原因（paused 时必填：等拍板、先放一放、排到后一批……）。 */
  readonly pausedReason?: string;
  /**
   * 卡住标记（docs/收尾五项计划.md §7，行业做法：卡住的活留在原状态，挂醒目的标记，不单独成一列）。
   * 执行报 blocked 时挂上；报 progress、done，或管理者重新派时摘掉。大任务的由平台按子任务汇总（by 为「平台」）。
   */
  readonly blocked?: TaskBlock;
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
  todo: ["doing", "paused", "cancelled"],
  paused: ["todo", "doing", "cancelled"],
  doing: ["submitted", "failed", "todo", "paused", "cancelled"],
  submitted: ["done", "rework", "incomplete", "cancelled"],
  rework: ["doing", "paused", "cancelled"],
  incomplete: ["submitted", "rework", "doing", "cancelled"],
  // 老账本才有：读进来时就换成「原状态 + 卡住标记」，不会再走到这里。
  blocked: ["doing", "todo", "failed", "paused", "cancelled"],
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
  incomplete: 4,
  doing: 5,
  todo: 6,
  paused: 7,
  done: 8,
  cancelled: 9,
};

const PRIORITY_RANK: Readonly<Record<TaskPriority, number>> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

/**
 * 管理者看的顺序：先按优先级，同一档里最该处理的状态在前，再按更新得早的在前。
 * 暂停的不论优先级都排最后（没开始，也不该派）。
 */
export function sortForManager(tasks: readonly LedgerTask[]): LedgerTask[] {
  return [...tasks].sort(
    (a, b) =>
      Number(a.status === "paused") - Number(b.status === "paused") ||
      PRIORITY_RANK[priorityOf(a)] - PRIORITY_RANK[priorityOf(b)] ||
      Number(b.blocked !== undefined) - Number(a.blocked !== undefined) ||
      MANAGER_RANK[a.status] - MANAGER_RANK[b.status] ||
      a.updatedAt - b.updatedAt,
  );
}

/** 有人在做的状态：开发中、待检查、返工、未完成。 */
const ACTIVE_WORK: readonly TaskStatus[] = ["doing", "submitted", "rework", "incomplete"];

/**
 * 大任务的状态由子任务汇总（取消的不算）：有失败 → failed（卡住是标记，不改状态，见 settleLedger），
 * 全部 done → submitted（交给管理者判定），有子任务在做（开发中、待检查、返工、未完成）→ doing，
 * 剩下的是待做、暂停和完成：还有待做的 → todo，只剩暂停的 → paused。没有子任务返回 undefined。
 * 2026-12-23 修：以前只要不是全待做、全完成就算 doing，没人在做也显示进行中（FEAT-47 现场）。
 */
export function rollupParentStatus(children: readonly LedgerTask[]): TaskStatus | undefined {
  const live = children.filter((child) => child.status !== "cancelled");
  if (live.length === 0) {
    return undefined;
  }
  if (live.some((child) => child.status === "failed")) {
    return "failed";
  }
  if (live.every((child) => child.status === "done")) {
    return "submitted";
  }
  if (live.some((child) => ACTIVE_WORK.includes(child.status))) {
    return "doing";
  }
  if (live.some((child) => child.status === "todo")) {
    return "todo";
  }
  return "paused";
}

/**
 * 每次写账本前由平台整理一遍（task-ledger-store 的 updateLedger 调）：
 * - 大任务的状态由子任务汇总；
 * - 未完成（incomplete）的任务：子任务、衍生任务都结束了，放回待检查，等管理者确认完成；
 *   还有没结束的，保持未完成（不被汇总改掉）。
 * 直接改状态、记一笔「平台」，不走转换表（这是汇总，不是谁的操作）。
 */
export function settleLedger(tasks: readonly LedgerTask[], now: number): LedgerTask[] {
  return tasks.map((task) => {
    if (!isTaskOpen(task.status)) {
      return task;
    }
    let next: TaskStatus | undefined;
    let note = "由子任务汇总";
    if (task.status === "incomplete") {
      if (openDependents(task, tasks).length > 0) {
        return task;
      }
      next = "submitted";
      note = "子任务、衍生任务都结束了，交管理者确认完成";
    } else {
      const kids = tasks.filter((item) => item.parentId === task.id);
      next = kids.length > 0 ? rollupParentStatus(kids) : undefined;
    }
    const flagged = rollupBlockedFlag(task, tasks, now);
    if (next === undefined || next === flagged.status) {
      return flagged;
    }
    const event: TaskEvent = { at: now, by: "平台", from: flagged.status, to: next, note };
    return { ...flagged, status: next, updatedAt: now, events: [...flagged.events, event] };
  });
}

/** 大任务的卡住标记由子任务汇总：有子任务卡住就挂「子任务 X 卡住」，都解开了就摘掉（只摘平台挂的）。 */
function rollupBlockedFlag(
  task: LedgerTask,
  tasks: readonly LedgerTask[],
  now: number,
): LedgerTask {
  const kids = tasks.filter((item) => item.parentId === task.id && isTaskOpen(item.status));
  if (kids.length === 0) {
    return task;
  }
  const stuck = kids.filter((kid) => kid.blocked !== undefined);
  if (stuck.length === 0) {
    return task.blocked?.by === "平台" ? clearBlocked(task, "平台", now) : task;
  }
  const reason = `子任务 ${stuck.map((kid) => kid.id).join("、")} 卡住`;
  if (task.blocked?.reason === reason) {
    return task;
  }
  if (task.blocked !== undefined && task.blocked.by !== "平台") {
    return task;
  }
  return { ...task, blocked: { reason, by: "平台", at: now } };
}

/** 这条任务还没结束的子任务和衍生任务（只看传进来的这批，一般是 active 账本）。 */
export function openDependents(task: LedgerTask, tasks: readonly LedgerTask[]): LedgerTask[] {
  return tasks.filter(
    (item) =>
      item.id !== task.id &&
      (item.parentId === task.id || (item.from !== undefined && sameTaskId(item.from, task.id))) &&
      isTaskOpen(item.status),
  );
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
