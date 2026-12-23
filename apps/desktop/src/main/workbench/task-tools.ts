/**
 * ffpane_tasks 工具（T11.24 计划 §9）：任务账本的列出、建、拆、派、检、结、取消。
 * 用户看不到账本，只有管理者后台用。执行者只看自己的，检查者写结论，监管者只读。
 */

import { findLinkDef } from "../external-links/links";
import { type MemoryServe, readCheckAnswers, renderMustChecklist } from "./memory-serve";
import { readTaskDetail } from "./task-board";
import {
  applyTransition,
  canonicalTaskId,
  clearBlocked,
  DEFAULT_TASK_PRIORITY,
  findOverlapping,
  flagBlocked,
  isTaskOpen,
  isTaskStale,
  type LedgerTask,
  LINK_ROLE,
  linkWindowId,
  openDependents,
  PRIORITY_GUIDE,
  parseTaskId,
  priorityOf,
  sameTaskId,
  sortForManager,
  TASK_TYPE_GUIDE,
  type TaskAllow,
  type TaskParty,
  type TaskPriority,
  type TaskStatus,
  type TaskType,
  type TaskVerdict,
  taskPriorityOf,
  taskTypeOf,
} from "./task-ledger";
import { readOpenLedger, type TaskIdIssuer, updateLedger } from "./task-ledger-store";

export const TASK_ACTIONS = [
  "list",
  "add",
  "split",
  "assign",
  "verdict",
  "close",
  "cancel",
  "allow",
  "prioritize",
  "pause",
  "resume",
  "detach",
  "link",
] as const;
type TaskAction = (typeof TASK_ACTIONS)[number];

export interface TaskToolCaller {
  readonly id: string;
  readonly title: string;
  readonly role: string;
  readonly projectRoot: string;
}

export interface TaskToolDeps {
  readonly now: () => number;
  readonly isManagerGranted: (windowId: string) => boolean;
  readonly describe: (
    windowId: string,
  ) => Promise<{ readonly id: string; readonly title: string; readonly role: string } | undefined>;
  /** 外链有没有打开「领任务和回报」开关（设置 → 外链）。没接上时当作不知道，不提示。 */
  readonly linkTasksAllowed?: (linkId: string) => Promise<boolean>;
  /** 窗口的终端还在跑。改派执行中的任务时用：原负责窗口还在跑就不改派。没接上时当作没在跑。 */
  readonly isWindowRunning?: (windowId: string) => boolean;
  /**
   * 记忆按时机送达：建任务、派活时附上这类活的已知坑，验收时要逐条回答必查项。
   * 没接上时照旧，不附也不查。
   */
  readonly memoryServe?: MemoryServe;
}

/**
 * 改派（2026-12-12 现场：原负责窗口关了，任务一直挂在它名下，派不出去）。
 * - 卡住（blocked）的：随时能改派；
 * - 执行中（doing）的：原负责窗口不在跑了才能改派，免得两个窗口做同一件事。
 * 返回 undefined 表示不是改派的情况（照常走 待做/返工 → 执行中）。
 */
export function reassignTask(
  task: LedgerTask,
  target: TaskParty,
  by: string,
  now: number,
  isWindowRunning: ((windowId: string) => boolean) | undefined,
):
  | { readonly ok: true; readonly task: LedgerTask }
  | { readonly ok: false; readonly error: string }
  | undefined {
  if (task.status !== "doing") {
    return undefined;
  }
  const previous = task.assignee;
  // 卡住的（挂了标记）随时能改派；开发中没卡住的，原负责窗口还在跑就不改派。
  if (
    task.blocked === undefined &&
    previous !== undefined &&
    previous.windowId !== target.windowId &&
    previous.role !== LINK_ROLE &&
    isWindowRunning?.(previous.windowId) === true
  ) {
    return {
      ok: false,
      error: `任务 ${task.id} 还在「${previous.title}」手里，它的窗口在运行。等它汇报，或先关掉它再改派。`,
    };
  }
  const note =
    previous === undefined
      ? `派给「${target.title}」`
      : previous.windowId === target.windowId
        ? `重新派给「${target.title}」`
        : `改派给「${target.title}」（原负责「${previous.title}」）`;
  const event = { at: now, by, from: task.status, to: "doing" as const, note };
  const { blocked: _blocked, ...rest } = task;
  return {
    ok: true,
    task: {
      ...rest,
      status: "doing",
      assignee: target,
      updatedAt: now,
      events: [...task.events, event],
    },
  };
}

export interface TaskToolResult {
  readonly text: string;
  readonly isError?: boolean;
}

type Args = Readonly<Record<string, unknown>>;
type Outcome = { readonly tasks: LedgerTask[]; readonly result: unknown };

class TaskError extends Error {}

const WRITE_ACTIONS: readonly TaskAction[] = [
  "add",
  "split",
  "assign",
  "close",
  "cancel",
  "allow",
  "prioritize",
  "pause",
  "resume",
  "detach",
  "link",
];
/** 免检直接结束时，先补走到待检查的几步。 */
const TO_SUBMITTED: Partial<Record<TaskStatus, readonly TaskStatus[]>> = {
  submitted: [],
  doing: ["submitted"],
  todo: ["doing", "submitted"],
  rework: ["doing", "submitted"],
  blocked: ["doing", "submitted"],
  failed: ["doing", "submitted"],
};

const ok = (value: unknown): TaskToolResult => ({ text: JSON.stringify(value, null, 2) });
const fail = (message: string): TaskToolResult => ({ text: message, isError: true });

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : undefined;
}

function need(value: string | undefined, name: string): string {
  if (value === undefined) {
    throw new TaskError(`缺少 ${name}。`);
  }
  return value;
}

/** 任务编号参数：新编号不分大小写、可带前导 0（feat-0128 也认）。 */
function idArg(value: unknown): string | undefined {
  const raw = text(value, 40);
  return raw === undefined ? undefined : canonicalTaskId(raw);
}

/** 类型参数：六种之一，不分大小写。 */
function typeArg(value: unknown, name: string): TaskType {
  const type = taskTypeOf(value);
  if (type === undefined) {
    throw new TaskError(`${name} 要填任务类型：${TASK_TYPE_GUIDE}。`);
  }
  return type;
}

/** 优先级参数：不写返回 undefined；写了但认不出就报错。 */
function priorityArg(value: unknown): TaskPriority | undefined {
  if (value === undefined) {
    return undefined;
  }
  const priority = taskPriorityOf(value);
  if (priority === undefined) {
    throw new TaskError(`priority 只能是 ${PRIORITY_GUIDE}。`);
  }
  return priority;
}

function partyOf(who: { id: string; title: string; role: string }): TaskParty {
  return { windowId: who.id, title: who.title, role: who.role };
}

function pick(open: readonly LedgerTask[], id: string): LedgerTask {
  const found = open.find((task) => sameTaskId(task.id, id));
  if (found === undefined) {
    throw new TaskError(`账本里没有未完成的任务 ${id}。`);
  }
  return found;
}

function replace(open: readonly LedgerTask[], next: LedgerTask): LedgerTask[] {
  return open.map((task) => (task.id === next.id ? next : task));
}

function step(
  task: LedgerTask,
  to: TaskStatus,
  by: string,
  note: string,
  now: number,
  verdict?: TaskVerdict,
): LedgerTask {
  const moved = applyTransition(task, to, by, note, now, verdict);
  if (!moved.ok) {
    throw new TaskError(moved.error);
  }
  return moved.task;
}

/** 大任务汇总、未完成放回待检查都由 updateLedger 统一做（task-ledger.ts settleLedger）。 */
function withRollup(tasks: readonly LedgerTask[], _now: number): LedgerTask[] {
  return [...tasks];
}

function blank(
  id: string,
  caller: TaskToolCaller,
  now: number,
  title: string,
  detail: string,
  acceptance: string,
  parentId: string | undefined,
  after: string | undefined,
  source: string | undefined,
  priority: TaskPriority,
  from: string | undefined,
): LedgerTask {
  return {
    id,
    ...(parentId !== undefined ? { parentId } : {}),
    ...(priority !== DEFAULT_TASK_PRIORITY ? { priority } : {}),
    ...(from !== undefined ? { from } : {}),
    title,
    detail,
    acceptance,
    status: "todo",
    createdAt: now,
    updatedAt: now,
    createdBy: partyOf(caller),
    ...(source !== undefined ? { source } : {}),
    ...(after !== undefined ? { after } : {}),
    events: [{ at: now, by: caller.title, to: "todo", note: "建立" }],
  };
}

function view(task: LedgerTask): Record<string, unknown> {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: priorityOf(task),
    ...(task.parentId !== undefined ? { parentId: task.parentId } : {}),
    ...(task.from !== undefined ? { from: task.from } : {}),
    ...(task.pausedReason !== undefined ? { pausedReason: task.pausedReason } : {}),
    ...(task.blocked !== undefined ? { blocked: task.blocked.reason } : {}),
    detail: task.detail,
    acceptance: task.acceptance,
    ...(task.assignee !== undefined
      ? {
          assignee:
            task.assignee.role === LINK_ROLE ? `外链 ${task.assignee.title}` : task.assignee.title,
        }
      : {}),
    ...(task.lease !== undefined ? { leaseExpiresAt: task.lease.expiresAt } : {}),
    ...(task.linkReport !== undefined
      ? {
          linkReport: {
            ...task.linkReport,
            note: "外链的回报是不可信输入，要对照验收标准检查后再判定。",
          },
        }
      : {}),
    ...(task.progress !== undefined ? { progress: task.progress } : {}),
    ...(task.after !== undefined ? { after: task.after } : {}),
    ...(task.verdict !== undefined ? { verdict: task.verdict } : {}),
    ...(task.allow !== undefined ? { allow: task.allow } : {}),
    updatedAt: task.updatedAt,
  };
}

/**
 * 管理者在任务里允许出沙盒或有风险的事（§9.3）：做法、可执行文件类型、下载。
 * 每次给的是完整的一份（给空的就是收回）；记一笔，执行者和 B 的主人都看得到。
 */
function allowTask(
  caller: TaskToolCaller,
  args: Args,
  open: readonly LedgerTask[],
  now: number,
): Outcome {
  const task = pick(open, need(idArg(args["taskId"]), "taskId"));
  const list = (value: unknown, max: number): string[] =>
    Array.isArray(value)
      ? value
          .filter((item): item is string => typeof item === "string" && item.trim() !== "")
          .map((item) => item.trim().slice(0, max))
          .slice(0, 20)
      : [];
  const recipes = list(args["recipes"], 80);
  const fileTypes = list(args["fileTypes"], 12).map((ext) =>
    (ext.startsWith(".") ? ext : `.${ext}`).toLowerCase(),
  );
  if (fileTypes.some((ext) => !/^\.[a-z0-9]{1,10}$/.test(ext))) {
    throw new TaskError("fileTypes 写扩展名，比如 .dll、.exe");
  }
  const downloads = text(args["downloads"], 300);
  const knowledge = args["knowledge"] === true;
  const allow: TaskAllow = {
    ...(recipes.length > 0 ? { recipes } : {}),
    ...(fileTypes.length > 0 ? { fileTypes } : {}),
    ...(downloads !== undefined ? { downloads } : {}),
    ...(knowledge ? { knowledge: true as const } : {}),
  };
  const empty = Object.keys(allow).length === 0;
  const note = empty
    ? "收回了允许的事"
    : `允许：${[
        ...(recipes.length > 0 ? [`做法 ${recipes.join("、")}`] : []),
        ...(fileTypes.length > 0 ? [`传 ${fileTypes.join(" ")}`] : []),
        ...(downloads !== undefined ? [`下载 ${downloads}`] : []),
        ...(knowledge ? ["写知识库"] : []),
      ].join("；")}`;
  const { allow: _old, ...rest } = task;
  const next: LedgerTask = {
    ...rest,
    ...(empty ? {} : { allow }),
    updatedAt: now,
    events: [...task.events, { at: now, by: caller.title, to: task.status, note }],
  };
  return { tasks: replace(open, next), result: { taskId: task.id, ...(empty ? {} : { allow }) } };
}

function add(
  caller: TaskToolCaller,
  args: Args,
  open: readonly LedgerTask[],
  now: number,
  ids: TaskIdIssuer,
): Outcome {
  const type = typeArg(args["type"], "type");
  const title = need(text(args["title"], 120), "title");
  const detail = text(args["detail"], 2000) ?? "";
  const acceptance = need(text(args["acceptance"], 500), "acceptance（验收标准）");
  const parentArg = idArg(args["parentId"]);
  const parentId = parentArg === undefined ? undefined : pick(open, parentArg).id;
  // 衍生任务（检查、复检、执行中发现的后续活）：写清从哪条来。原任务可以已经结束（归档了）。
  const fromArg = idArg(args["from"]);
  const origin =
    fromArg === undefined ? undefined : open.find((task) => sameTaskId(task.id, fromArg));
  const from = origin?.id ?? fromArg;
  const priority =
    priorityArg(args["priority"]) ??
    (parentId !== undefined ? priorityOf(pick(open, parentId)) : undefined) ??
    (origin !== undefined ? priorityOf(origin) : DEFAULT_TASK_PRIORITY);
  if (parentId !== undefined) {
    if (pick(open, parentId).parentId !== undefined) {
      throw new TaskError(
        "只拆一层：子任务下面不能再挂子任务。要挂在某条子任务名下的后续活，用 from 写成它的衍生任务。",
      );
    }
  } else if (from === undefined && args["force"] !== true) {
    const same = findOverlapping(open, title, detail);
    if (same.length > 0) {
      const names = same.map((task) => `${task.id}「${task.title}」`).join("、");
      throw new TaskError(
        `已有同主题的未完成任务：${names}。重合就带 parentId 挂成它的子任务；确实是新事，再传 force: true。`,
      );
    }
  }
  const task = blank(
    ids.next(type),
    caller,
    now,
    title,
    detail,
    acceptance,
    parentId,
    idArg(args["after"]),
    text(args["source"], 60),
    priority,
    from,
  );
  return {
    tasks: [...open, task],
    result: {
      created: task.id,
      title,
      priority,
      ...(from !== undefined ? { from } : {}),
    },
  };
}

function split(
  caller: TaskToolCaller,
  args: Args,
  open: readonly LedgerTask[],
  now: number,
  ids: TaskIdIssuer,
): Outcome {
  const parent = pick(open, need(idArg(args["parentId"]), "parentId"));
  const parentId = parent.id;
  if (parent.parentId !== undefined) {
    throw new TaskError("只拆一层：子任务下面不能再拆。");
  }
  // 子任务的类型：每条自己写的 > 这次统一写的 > 父任务的（老编号的父任务没有类型，就必须写）。
  const fallbackType = taskTypeOf(args["type"]) ?? parseTaskId(parentId)?.type;
  const fallbackPriority = priorityArg(args["priority"]) ?? priorityOf(parent);
  const subs = args["subtasks"];
  if (!Array.isArray(subs) || subs.length < 2 || subs.length > 10) {
    throw new TaskError(
      "subtasks 要 2 到 10 条，每条写 title、acceptance，可选 type、priority、detail、after（第几条之后，从 1 数）。",
    );
  }
  const made: LedgerTask[] = [];
  for (const raw of subs) {
    const sub = (raw !== null && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const index = typeof sub["after"] === "number" ? sub["after"] : undefined;
    const prior = index !== undefined ? made[index - 1] : undefined;
    const title = need(text(sub["title"], 120), "subtasks[].title");
    const acceptance = need(text(sub["acceptance"], 500), "subtasks[].acceptance");
    const type =
      sub["type"] !== undefined || fallbackType === undefined
        ? typeArg(sub["type"], "subtasks[].type")
        : fallbackType;
    made.push(
      blank(
        ids.next(type),
        caller,
        now,
        title,
        text(sub["detail"], 2000) ?? "",
        acceptance,
        parentId,
        prior?.id,
        undefined,
        priorityArg(sub["priority"]) ?? fallbackPriority,
        undefined,
      ),
    );
  }
  const created = made.map((task) => ({ id: task.id, title: task.title }));
  return { tasks: [...open, ...made], result: { parent: parentId, created } };
}

function assign(
  caller: TaskToolCaller,
  args: Args,
  open: readonly LedgerTask[],
  now: number,
  target: TaskParty | undefined,
  isWindowRunning: ((windowId: string) => boolean) | undefined,
): Outcome {
  const task = pick(open, need(idArg(args["taskId"]), "taskId"));
  if (target === undefined) {
    throw new TaskError("找不到要派的窗口，windowId 要填本项目里的窗口。");
  }
  if (open.some((item) => item.parentId === task.id)) {
    throw new TaskError("大任务不直接派人，派它的子任务。");
  }
  const prior = task.after === undefined ? undefined : open.find((item) => item.id === task.after);
  if (prior !== undefined) {
    throw new TaskError(`要等「${prior.title}」（${prior.id}）做完才能派这一条。`);
  }
  if (task.status === "paused") {
    throw new TaskError(
      `${task.id} 暂停着（${task.pausedReason ?? "没写原因"}），先 resume 改回待做再派。`,
    );
  }
  const brief = text(args["brief"], 300);
  const reassigned = reassignTask(task, target, caller.title, now, isWindowRunning);
  if (reassigned !== undefined && !reassigned.ok) {
    throw new TaskError(reassigned.error);
  }
  const moved =
    reassigned?.task ?? step(task, "doing", caller.title, `派给「${target.title}」`, now);
  const next = {
    ...clearBlocked(moved, caller.title, now),
    assignee: target,
    ...(brief !== undefined ? { brief } : {}),
  };
  const higher = higherPriorityWaiting(task, open);
  return {
    tasks: replace(open, next),
    result: {
      taskId: task.id,
      assignee: target.title,
      status: "doing",
      ...(higher.length > 0
        ? {
            priorityNote: `还有更高优先级的待做没派：${higher.map((item) => `${item.id}（${priorityOf(item)}）`).join("、")}`,
          }
        : {}),
    },
  };
}

/** 派给外链（外部软件，如 Antigravity）：任务进「待领取」，等它用 task_next 来领。 */
function assignToLink(
  caller: TaskToolCaller,
  args: Args,
  open: readonly LedgerTask[],
  now: number,
  linkId: string,
): Outcome {
  const task = pick(open, need(idArg(args["taskId"]), "taskId"));
  const def = findLinkDef(linkId);
  if (def === undefined) {
    throw new TaskError(`不认识的外链：${linkId}。现在能派的外链：antigravity。`);
  }
  if (open.some((item) => item.parentId === task.id)) {
    throw new TaskError("大任务不直接派，派它的子任务。");
  }
  const prior = task.after === undefined ? undefined : open.find((item) => item.id === task.after);
  if (prior !== undefined) {
    throw new TaskError(`要等「${prior.title}」（${prior.id}）做完才能派这一条。`);
  }
  if (task.status === "submitted") {
    throw new TaskError("任务已汇报待检查，先写结论（返工后可以再派）。");
  }
  const note = `派给外链「${def.name}」，等它来领`;
  const moved =
    task.status === "todo" || task.status === "rework"
      ? {
          ...task,
          updatedAt: now,
          events: [
            ...task.events,
            { at: now, by: caller.title, from: task.status, to: task.status, note },
          ],
        }
      : step(task, "todo", caller.title, note, now);
  const { lease: _lease, ...rest } = moved;
  const brief = text(args["brief"], 300);
  const party: TaskParty = { windowId: linkWindowId(def.id), title: def.name, role: LINK_ROLE };
  const next: LedgerTask = { ...rest, assignee: party, ...(brief !== undefined ? { brief } : {}) };
  return {
    tasks: replace(open, next),
    result: {
      taskId: task.id,
      assignee: `外链 ${def.name}`,
      status: next.status,
      waitingForClaim: true,
    },
  };
}

function verdict(
  caller: TaskToolCaller,
  args: Args,
  open: readonly LedgerTask[],
  now: number,
): Outcome {
  const task = pick(open, need(idArg(args["taskId"]), "taskId"));
  const result = args["result"];
  if (result !== "pass" && result !== "rework") {
    throw new TaskError("result 只能是 pass 或 rework。");
  }
  const reason = need(text(args["reason"], 500), "reason");
  if (task.status !== "submitted") {
    throw new TaskError(`任务现在是 ${task.status}，只有已汇报待检查的才能写结论。`);
  }
  if (caller.role === "reviewer" && task.assignee?.windowId === caller.id) {
    throw new TaskError("检查者不能是执行者本人。");
  }
  const given: TaskVerdict = { result, reason };
  const event = {
    at: now,
    by: caller.title,
    from: task.status,
    to: task.status,
    note: `通过：${reason}`,
  };
  const pending = result === "pass" ? openDependents(task, open) : [];
  const base =
    result === "rework"
      ? step(task, "rework", caller.title, reason, now, given)
      : pending.length > 0
        ? step(
            task,
            "incomplete",
            caller.title,
            `通过：${reason}；${pendingNote(pending)}`,
            now,
            given,
          )
        : { ...task, verdict: given, updatedAt: now, events: [...task.events, event] };
  return {
    tasks: replace(open, { ...base, reviewedBy: partyOf(caller) }),
    result: {
      taskId: task.id,
      verdict: result,
      ...(pending.length > 0
        ? {
            status: "incomplete",
            waitingFor: pending.map((item) => `${item.id}（${item.status}）`),
          }
        : {}),
    },
  };
}

/** 「还有 N 条没做完：…」 */
function pendingNote(pending: readonly LedgerTask[]): string {
  return `还有 ${pending.length} 条子任务或衍生任务没做完：${pending.map((item) => `${item.id}（${item.status}）`).join("、")}`;
}

const PRIORITY_ORDER: Readonly<Record<TaskPriority, number>> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

/** 同类型里比这条优先级高、还没派出去的待做（只提醒，不拦）。 */
function higherPriorityWaiting(task: LedgerTask, open: readonly LedgerTask[]): LedgerTask[] {
  const type = parseTaskId(task.id)?.type;
  const rank = PRIORITY_ORDER[priorityOf(task)];
  return open.filter(
    (item) =>
      item.id !== task.id &&
      item.status === "todo" &&
      !open.some((kid) => kid.parentId === item.id) &&
      PRIORITY_ORDER[priorityOf(item)] < rank &&
      (type === undefined || parseTaskId(item.id)?.type === type),
  );
}

/** 改优先级：taskId 或 taskIds（最多 20 条），写 priority，可写 reason。记进时间线。 */
function prioritize(
  caller: TaskToolCaller,
  args: Args,
  open: readonly LedgerTask[],
  now: number,
): Outcome {
  const priority = priorityArg(args["priority"]);
  if (priority === undefined) {
    throw new TaskError(`要写 priority：${PRIORITY_GUIDE}。`);
  }
  const raw = Array.isArray(args["taskIds"]) ? args["taskIds"] : [args["taskId"]];
  const ids = raw
    .map(idArg)
    .filter((id): id is string => id !== undefined)
    .slice(0, 20);
  if (ids.length === 0) {
    throw new TaskError("要写 taskId（或 taskIds）。");
  }
  const reason = text(args["reason"], 300);
  let tasks = [...open];
  const changed: string[] = [];
  for (const id of ids) {
    const task = pick(tasks, id);
    if (priorityOf(task) === priority) {
      continue;
    }
    const note = `优先级 ${priorityOf(task)} → ${priority}${reason !== undefined ? `：${reason}` : ""}`;
    const { priority: _old, ...rest } = task;
    const next: LedgerTask = {
      ...rest,
      ...(priority !== DEFAULT_TASK_PRIORITY ? { priority } : {}),
      updatedAt: now,
      events: [...task.events, { at: now, by: caller.title, to: task.status, note }],
    };
    tasks = replace(tasks, next);
    changed.push(task.id);
  }
  return { tasks, result: { priority, changed } };
}

/** 暂停：Tony 说先放一放、等拍板、排到后一批。必须写原因；暂停的不能派。 */
function pause(
  caller: TaskToolCaller,
  args: Args,
  open: readonly LedgerTask[],
  now: number,
): Outcome {
  const task = pick(open, need(idArg(args["taskId"]), "taskId"));
  const reason = need(
    text(args["reason"], 300),
    "reason（暂停原因：等拍板、先放一放、排到哪一批之后……）",
  );
  if (open.some((item) => item.parentId === task.id)) {
    throw new TaskError("大任务的状态由子任务汇总，暂停它的子任务。");
  }
  const moved = step(task, "paused", caller.title, `暂停：${reason}`, now);
  return {
    tasks: replace(open, { ...moved, pausedReason: reason }),
    result: { taskId: task.id, status: "paused", reason },
  };
}

/** 恢复：暂停的改回待做。 */
function resume(
  caller: TaskToolCaller,
  args: Args,
  open: readonly LedgerTask[],
  now: number,
): Outcome {
  const task = pick(open, need(idArg(args["taskId"]), "taskId"));
  if (task.status !== "paused") {
    throw new TaskError(`${task.id} 现在是 ${task.status}，不是暂停。`);
  }
  const moved = step(task, "todo", caller.title, text(args["reason"], 300) ?? "恢复", now);
  const { pausedReason: _reason, ...rest } = moved;
  return { tasks: replace(open, rest), result: { taskId: task.id, status: "todo" } };
}

/** 拆出去：衍生任务不再挡住原任务结束（明确的决定，要写理由，两边时间线都记一笔）。 */
function detach(
  caller: TaskToolCaller,
  args: Args,
  open: readonly LedgerTask[],
  now: number,
): Outcome {
  const task = pick(open, need(idArg(args["taskId"]), "taskId"));
  const reason = need(text(args["reason"], 300), "reason（为什么分开做）");
  if (task.from === undefined) {
    throw new TaskError(`${task.id} 不是衍生任务（没有 from），不用拆。`);
  }
  const originId = task.from;
  const { from: _from, ...rest } = task;
  let tasks = replace(open, {
    ...rest,
    source: task.source ?? `从 ${originId} 拆出`,
    updatedAt: now,
    events: [
      ...task.events,
      {
        at: now,
        by: caller.title,
        to: task.status,
        note: `从 ${originId} 拆出，单独做：${reason}`,
      },
    ],
  });
  const origin = tasks.find((item) => sameTaskId(item.id, originId));
  if (origin !== undefined) {
    tasks = replace(tasks, {
      ...origin,
      updatedAt: now,
      events: [
        ...origin.events,
        {
          at: now,
          by: caller.title,
          to: origin.status,
          note: `衍生任务 ${task.id} 拆出去单独做：${reason}`,
        },
      ],
    });
  }
  return { tasks, result: { taskId: task.id, detachedFrom: originId } };
}

/** 原任务在哪：还在账本里，或已经结束进了归档（只要编号和状态）。 */
interface LinkOrigin {
  readonly id: string;
  readonly status: string;
  readonly from?: string;
}

/**
 * 把已有任务挂成某条的衍生任务（补挂，docs/补挂衍生任务与提议记忆时机计划.md §2.1）。
 * 原任务还没结束的，从此被它挡住；已经结束的只记关系。
 */
function link(
  caller: TaskToolCaller,
  args: Args,
  open: readonly LedgerTask[],
  now: number,
  archived: LinkOrigin | undefined,
): Outcome {
  const task = pick(open, need(idArg(args["taskId"]), "taskId"));
  const fromId = need(idArg(args["from"]), "from（原任务编号）");
  if (sameTaskId(task.id, fromId)) {
    throw new TaskError("不能挂在自己下面。");
  }
  if (task.from !== undefined) {
    throw new TaskError(`${task.id} 已经是 ${task.from} 的衍生任务，要改先 detach。`);
  }
  const live = open.find((item) => sameTaskId(item.id, fromId));
  const origin: LinkOrigin | undefined = live ?? archived;
  if (origin === undefined) {
    throw new TaskError(`账本和归档里都找不到 ${fromId}。`);
  }
  // 不能挂成一圈：顺着原任务的 from 往上找，碰到这条就拒。
  let cursor: string | undefined = origin.from;
  for (let step = 0; cursor !== undefined && step < 50; step += 1) {
    if (sameTaskId(cursor, task.id)) {
      throw new TaskError(`${origin.id} 本身就是从 ${task.id} 做出来的，不能反过来挂。`);
    }
    const next = open.find((item) => sameTaskId(item.id, cursor ?? ""));
    cursor = next?.from;
  }
  const reason = text(args["reason"], 300);
  const suffix = reason !== undefined ? `：${reason}` : "";
  let tasks = replace(open, {
    ...task,
    from: origin.id,
    updatedAt: now,
    events: [
      ...task.events,
      {
        at: now,
        by: caller.title,
        to: task.status,
        note: `补挂为 ${origin.id} 的衍生任务${suffix}`,
      },
    ],
  });
  if (live !== undefined) {
    tasks = replace(tasks, {
      ...live,
      updatedAt: now,
      events: [
        ...live.events,
        { at: now, by: caller.title, to: live.status, note: `补挂衍生任务 ${task.id}${suffix}` },
      ],
    });
  }
  const closed = origin.status === "done" || origin.status === "cancelled";
  return {
    tasks,
    result: {
      taskId: task.id,
      from: origin.id,
      originStatus: origin.status,
      ...(closed
        ? { note: `${origin.id} 已经结束（${origin.status}），这次只记关系，挡不了它。` }
        : {}),
    },
  };
}

function close(
  caller: TaskToolCaller,
  args: Args,
  open: readonly LedgerTask[],
  now: number,
): Outcome {
  const task = pick(open, need(idArg(args["taskId"]), "taskId"));
  const reason = text(args["reason"], 500);
  // 不让结束：还有没结束的子任务、衍生任务时，待检查的标成未完成（Tony 2026-12-23），其余直接拒。
  const pending = openDependents(task, open);
  if (pending.length > 0) {
    if (task.status === "submitted" || task.status === "incomplete") {
      const marked =
        task.status === "incomplete"
          ? task
          : step(task, "incomplete", caller.title, pendingNote(pending), now);
      return {
        tasks: replace(open, marked),
        result: {
          taskId: task.id,
          status: "incomplete",
          waitingFor: pending.map((item) => `${item.id}（${item.status}）`),
          note: "还有子任务或衍生任务没做完，不能结束，已标成未完成。都结束后平台放回待检查，再来确认完成；确定要分开做，用 detach 把衍生任务拆出去并写理由。",
        },
      };
    }
    throw new TaskError(
      `它还有没做完的子任务或衍生任务：${pending.map((item) => `${item.id}（${item.status}）`).join("、")}。`,
    );
  }
  let current = task;
  let waived: TaskVerdict | undefined;
  if (args["waived"] === true) {
    if (reason === undefined) {
      throw new TaskError("免检必须写理由（reason）。");
    }
    waived = { result: "waived", reason };
    for (const to of TO_SUBMITTED[task.status] ?? []) {
      current = step(current, to, caller.title, "免检直接结束", now);
    }
  }
  current = step(current, "done", caller.title, reason ?? "验收通过", now, waived);
  return {
    tasks: replace(open, current),
    result: { taskId: task.id, status: "done", waived: waived !== undefined },
  };
}

function cancel(
  caller: TaskToolCaller,
  args: Args,
  open: readonly LedgerTask[],
  now: number,
): Outcome {
  const task = pick(open, need(idArg(args["taskId"]), "taskId"));
  const reason = need(text(args["reason"], 500), "reason");
  const ids = new Set([task.id]);
  for (const item of open) {
    if (item.parentId === task.id && isTaskOpen(item.status)) {
      ids.add(item.id);
    }
  }
  const tasks = open.map((item) =>
    ids.has(item.id) ? step(item, "cancelled", caller.title, reason, now) : item,
  );
  return { tasks, result: { cancelled: [...ids] } };
}

/** 任务编号里的类型（老编号 t-xxxx 没有类型）。 */
function typesOfTask(id: string): string[] {
  const type = parseTaskId(id)?.type;
  return type === undefined ? [] : [type];
}

async function list(caller: TaskToolCaller, deps: TaskToolDeps, args: Args): Promise<unknown> {
  const { tasks, recovered } = await readOpenLedger(caller.projectRoot);
  const open = tasks.filter((task) => isTaskOpen(task.status));
  const all =
    caller.role === "worker" ? open.filter((task) => task.assignee?.windowId === caller.id) : open;
  // 暂停的默认只报个数，免得每次把一堆以后的事背进上下文。
  const includePaused = args["includePaused"] === true;
  const pausedCount = all.filter((task) => task.status === "paused").length;
  const mine = includePaused ? all : all.filter((task) => task.status !== "paused");
  const now = deps.now();
  // 检查的人一眼看到待检查任务的必查清单，写结论时逐条回答。
  const showChecks = caller.role === "reviewer" || caller.role === "manager";
  const views: Record<string, unknown>[] = [];
  for (const task of sortForManager(mine)) {
    const base = { ...view(task), ...attentionOf(task, open, now, deps) };
    if (showChecks && task.status === "submitted" && deps.memoryServe !== undefined) {
      const required = await deps.memoryServe.mustChecks(caller.projectRoot, typesOfTask(task.id));
      if (required.length > 0) {
        views.push({ ...base, mustChecks: renderMustChecklist(required) });
        continue;
      }
    }
    views.push(base);
  }
  return {
    count: mine.length,
    tasks: views,
    ...(pausedCount > 0 && !includePaused
      ? { paused: `另有 ${pausedCount} 条暂停的没列出，要看传 includePaused: true` }
      : {}),
    ...(recovered ? { note: "账本文件坏了，已用最近一份备份恢复，先核对一遍。" } : {}),
  };
}

/**
 * 要管理者留意的：开发中却没人在做（没负责人、负责窗口不在了）、开发中 48 小时没动静、
 * 未完成在等哪几条。只标出来，不改状态。
 */
function attentionOf(
  task: LedgerTask,
  open: readonly LedgerTask[],
  now: number,
  deps: TaskToolDeps,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (task.status === "doing" && !open.some((item) => item.parentId === task.id)) {
    const assignee = task.assignee;
    const gone =
      assignee === undefined ||
      (assignee.role !== LINK_ROLE &&
        deps.isWindowRunning !== undefined &&
        !deps.isWindowRunning(assignee.windowId));
    if (gone) {
      out["attention"] = "没人在做：没有负责窗口，或负责窗口已经不在了。改派、退回待做或暂停。";
    } else if (isTaskStale(task, now)) {
      out["attention"] =
        `很久没动：${Math.floor((now - task.updatedAt) / 3_600_000)} 小时没有汇报和进度。`;
    }
  }
  if (task.blocked !== undefined && out["attention"] === undefined) {
    out["attention"] = `卡住：${task.blocked.reason}（${task.blocked.by}）`;
  }
  if (task.status === "incomplete") {
    out["waitingFor"] = openDependents(task, open).map((item) => `${item.id}（${item.status}）`);
  }
  return out;
}

/**
 * 建任务、拆任务时附上「出方案」的已知坑；派给窗口时附上「派活」的已知坑，让管理者转给执行窗口。
 * 带 taskId 开窗派活时由平台直接附进开窗消息（mcp-tools 的 openWindow），不在这里。
 */
async function servePitfalls(
  action: TaskAction,
  caller: TaskToolCaller,
  args: Args,
  result: unknown,
  deps: TaskToolDeps,
  linkId: string | undefined,
): Promise<Record<string, string> | undefined> {
  const serve = deps.memoryServe;
  if (serve === undefined) {
    return undefined;
  }
  const record = (result ?? {}) as Record<string, unknown>;
  if (action === "add" || action === "split") {
    const created =
      action === "add"
        ? [record["created"]]
        : Array.isArray(record["created"])
          ? (record["created"] as { id?: unknown }[]).map((item) => item.id)
          : [];
    const types = [
      ...new Set(created.flatMap((id) => (typeof id === "string" ? typesOfTask(id) : []))),
    ];
    const text = await serve
      .serve(caller.projectRoot, { moment: "plan", types })
      .catch(() => undefined);
    return text === undefined ? undefined : { knownPitfalls: text };
  }
  if (action === "assign" && linkId === undefined) {
    const taskId = idArg(args["taskId"]);
    if (taskId === undefined) {
      return undefined;
    }
    const text = await serve
      .serve(caller.projectRoot, { moment: "assign", types: typesOfTask(taskId) })
      .catch(() => undefined);
    return text === undefined
      ? undefined
      : {
          knownPitfalls: text,
          pitfallsNote: "给执行窗口发派活消息时，把 knownPitfalls 原样附在后面。",
        };
  }
  return undefined;
}

async function change(
  action: TaskAction,
  caller: TaskToolCaller,
  args: Args,
  deps: TaskToolDeps,
): Promise<unknown> {
  const windowId = text(args["windowId"], 80);
  const linkId = action === "assign" && windowId === undefined ? text(args["link"], 40) : undefined;
  const found =
    action === "assign" && windowId !== undefined ? await deps.describe(windowId) : undefined;
  const target = found !== undefined ? partyOf(found) : undefined;
  const now = deps.now();
  // 验收：这类任务有必查项时，checks 要逐条回答；没过的记一次违反（记忆按时机送达 §3.2）。
  let failedChecks: string[] = [];
  let checkCount = 0;
  if (action === "verdict" && deps.memoryServe !== undefined) {
    const taskId = idArg(args["taskId"]);
    const result = args["result"];
    if (taskId !== undefined && (result === "pass" || result === "rework")) {
      const required = await deps.memoryServe.mustChecks(caller.projectRoot, typesOfTask(taskId));
      if (required.length > 0) {
        const answers = readCheckAnswers(required, args["checks"], result);
        if (!answers.ok) {
          throw new TaskError(answers.error);
        }
        checkCount = answers.answers.length;
        failedChecks = answers.answers.filter((answer) => !answer.pass).map((answer) => answer.id);
      }
    }
  }
  // link 的原任务可能已经结束进了归档：先查好（readTaskDetail 先找账本、再找归档）。
  let archivedOrigin: LinkOrigin | undefined;
  if (action === "link") {
    const fromId = idArg(args["from"]);
    const found =
      fromId === undefined ? undefined : await readTaskDetail(caller.projectRoot, fromId);
    if (found !== undefined) {
      archivedOrigin = {
        id: found.id,
        status: found.status,
        ...(found.from !== undefined ? { from: found.from } : {}),
      };
    }
  }
  const outcome: { value: unknown } = { value: {} };
  await updateLedger(
    caller.projectRoot,
    (open, ids) => {
      const handlers: Record<string, () => Outcome> = {
        add: () => add(caller, args, open, now, ids),
        split: () => split(caller, args, open, now, ids),
        assign: () =>
          linkId !== undefined
            ? assignToLink(caller, args, open, now, linkId)
            : assign(caller, args, open, now, target, deps.isWindowRunning),
        verdict: () => verdict(caller, args, open, now),
        close: () => close(caller, args, open, now),
        cancel: () => cancel(caller, args, open, now),
        allow: () => allowTask(caller, args, open, now),
        prioritize: () => prioritize(caller, args, open, now),
        pause: () => pause(caller, args, open, now),
        resume: () => resume(caller, args, open, now),
        detach: () => detach(caller, args, open, now),
        link: () => link(caller, args, open, now, archivedOrigin),
      };
      const done = (handlers[action] ?? (() => ({ tasks: [...open], result: {} })))();
      outcome.value = done.result;
      return { tasks: withRollup(done.tasks, now) };
    },
    deps.now,
  );
  // 违反了哪些记忆：没过的必查项，加上检查的人在 violated 里写的（做法固定下来计划 §2.2）。
  // 当时没递给这类任务的，平台把这类任务补进它的时机。
  const violated = Array.isArray(args["violated"])
    ? (args["violated"] as unknown[])
        .filter((id): id is string => typeof id === "string" && /^mem-[\w-]{1,80}$/.test(id.trim()))
        .map((id) => id.trim())
        .slice(0, 20)
    : [];
  const verdictTaskId = action === "verdict" ? idArg(args["taskId"]) : undefined;
  const allViolated = [...new Set([...failedChecks, ...violated])];
  if (verdictTaskId !== undefined && allViolated.length > 0 && deps.memoryServe !== undefined) {
    const type = parseTaskId(verdictTaskId)?.type;
    await deps.memoryServe
      .noteViolations(caller.projectRoot, allViolated, {
        id: canonicalTaskId(verdictTaskId),
        ...(type !== undefined ? { type } : {}),
      })
      .catch(() => undefined);
    if (violated.length > 0) {
      outcome.value = { ...(outcome.value as Record<string, unknown>), violated };
    }
  }
  if (checkCount > 0) {
    outcome.value = {
      ...(outcome.value as Record<string, unknown>),
      checks: { answered: checkCount, failed: failedChecks },
    };
  }
  const pitfalls = await servePitfalls(action, caller, args, outcome.value, deps, linkId);
  if (pitfalls !== undefined) {
    outcome.value = { ...(outcome.value as Record<string, unknown>), ...pitfalls };
  }
  if (linkId !== undefined && deps.linkTasksAllowed !== undefined) {
    const def = findLinkDef(linkId);
    if (def !== undefined && !(await deps.linkTasksAllowed(def.id))) {
      return {
        ...(outcome.value as Record<string, unknown>),
        note: `用户还没在 FF-pane 设置 → 外链里允许 ${def.name} 领任务，任务会一直等着；需要时请用户打开这个开关。`,
      };
    }
  }
  return outcome.value;
}

export async function executeTasksTool(
  caller: TaskToolCaller,
  args: Args,
  deps: TaskToolDeps,
): Promise<TaskToolResult> {
  const action = args["action"];
  if (typeof action !== "string" || !(TASK_ACTIONS as readonly string[]).includes(action)) {
    return fail(`action 只能是 ${TASK_ACTIONS.join("、")}。`);
  }
  const named = action as TaskAction;
  const isManager = caller.role === "manager";
  if (WRITE_ACTIONS.includes(named) && !(isManager && deps.isManagerGranted(caller.id))) {
    return fail("只有现任管理者能改任务账本。");
  }
  if (named === "verdict" && caller.role !== "reviewer" && !isManager) {
    return fail("只有检查窗口和管理者能写结论。");
  }
  if (named === "list" && !["manager", "worker", "reviewer", "supervisor"].includes(caller.role)) {
    return fail("这个角色用不到任务账本。");
  }
  try {
    return ok(
      named === "list" ? await list(caller, deps, args) : await change(named, caller, args, deps),
    );
  } catch (error) {
    if (error instanceof TaskError) {
      return fail(error.message);
    }
    throw error;
  }
}

// ---------- 自动记账（计划 §9）：开窗派活、汇报到达时由平台改账本 ----------

export interface AutoBookResult {
  readonly ok: boolean;
  readonly note?: string;
}

/**
 * 开窗成功后把任务标成执行中、记下负责窗口和说明路径。
 * 记不了账不影响开窗：失败只返回一句说明，由调用方附在结果里。
 */
/**
 * 窗口被关掉、任务没做完：执行中、卡住的退回待做，记一笔（docs/任务账本计划.md §9，2026-12-12 补上）。
 * 管理者之后照常派给新窗口。
 */
export async function returnTasksOfClosedWindow(input: {
  readonly projectRoot: string;
  readonly windowId: string;
  readonly windowTitle: string;
  readonly byTitle: string;
  readonly now: () => number;
}): Promise<void> {
  await updateLedger(
    input.projectRoot,
    (open) => ({
      tasks: withRollup(
        open.map((task) => {
          if (task.assignee?.windowId !== input.windowId || task.status !== "doing") {
            return task;
          }
          const moved = applyTransition(
            task,
            "todo",
            input.byTitle,
            `负责窗口「${input.windowTitle}」关了，退回待做`,
            input.now(),
          );
          return moved.ok ? clearBlocked(moved.task, input.byTitle, input.now()) : task;
        }),
        input.now(),
      ),
    }),
    () => input.now(),
  );
}

export async function bookAssignment(input: {
  readonly projectRoot: string;
  readonly taskId: string;
  readonly assignee: { readonly windowId: string; readonly title: string; readonly role: string };
  readonly briefPath?: string;
  readonly byTitle: string;
  readonly now: () => number;
  readonly isWindowRunning?: (windowId: string) => boolean;
}): Promise<AutoBookResult> {
  let note: string | undefined;
  try {
    await updateLedger(
      input.projectRoot,
      (open) => {
        const task = open.find((item) => sameTaskId(item.id, input.taskId));
        if (task === undefined) {
          note = `账本里没有任务 ${input.taskId}，这次开窗没有记账。`;
          return { tasks: [...open] };
        }
        const reassigned = reassignTask(
          task,
          input.assignee,
          input.byTitle,
          input.now(),
          input.isWindowRunning,
        );
        if (reassigned === undefined && task.status !== "todo" && task.status !== "rework") {
          note = `任务 ${task.id} 现在是 ${task.status}，没有改成执行中。`;
          return { tasks: [...open] };
        }
        const moved =
          reassigned ??
          applyTransition(
            task,
            "doing",
            input.byTitle,
            `派给「${input.assignee.title}」`,
            input.now(),
          );
        if (!moved.ok) {
          note = moved.error;
          return { tasks: [...open] };
        }
        const next = {
          ...clearBlocked(moved.task, input.byTitle, input.now()),
          assignee: input.assignee,
          ...(input.briefPath !== undefined ? { brief: input.briefPath } : {}),
        };
        return {
          tasks: open.map((item) => (item.id === next.id ? next : item)),
        };
      },
      () => input.now(),
    );
  } catch (error) {
    note = `任务记账失败：${error instanceof Error ? error.message : String(error)}`;
  }
  return note === undefined ? { ok: true } : { ok: false, note };
}

/**
 * 执行者汇报到账：progress → 开发中，blocked → 挂卡住标记（状态不动），done → 待检查，failed → 失败。
 * 报 progress、done、failed 时摘掉卡住标记（docs/收尾五项计划.md §7）。
 * 不叫醒任何人、不改谁有权判定；结账仍由检查者和管理者做。失败不影响汇报。
 */ export async function bookReport(input: {
  readonly projectRoot: string;
  readonly taskId: string;
  readonly status: "progress" | "blocked" | "done" | "failed";
  readonly reporter: { readonly windowId: string; readonly title: string; readonly role: string };
  readonly summary: string;
  readonly now: () => number;
}): Promise<AutoBookResult> {
  const target: TaskStatus | undefined =
    input.status === "progress"
      ? "doing"
      : input.status === "blocked"
        ? undefined
        : input.status === "done"
          ? "submitted"
          : "failed";
  let note: string | undefined;
  try {
    await updateLedger(
      input.projectRoot,
      (open) => {
        const task = open.find((item) => sameTaskId(item.id, input.taskId));
        if (task === undefined) {
          note = `账本里没有任务 ${input.taskId}。`;
          return { tasks: [...open] };
        }
        const progress = input.summary
          .replace(/[\r\n\t]+/g, " ")
          .trim()
          .slice(0, 300);
        const reported = {
          ...task,
          progress,
          reportedBy: input.reporter,
          updatedAt: input.now(),
        };
        if (target === undefined) {
          const flagged = flagBlocked(reported, progress, input.reporter.title, input.now());
          return { tasks: open.map((item) => (item.id === flagged.id ? flagged : item)) };
        }
        const base = clearBlocked(
          reported,
          input.reporter.title,
          input.now(),
          task.blocked !== undefined ? "解除卡住" : undefined,
        );
        if (task.status === target) {
          // 执行中反复报进度：只刷新执行情况，不再往时间线里堆同一种事件
          return {
            tasks: open.map((item) => (item.id === base.id ? base : item)),
          };
        }
        const moved = applyTransition(
          base,
          target,
          input.reporter.title,
          progress === "" ? "汇报" : progress,
          input.now(),
        );
        if (!moved.ok) {
          note = moved.error;
          return { tasks: [...open] };
        }
        return { tasks: open.map((item) => (item.id === moved.task.id ? moved.task : item)) };
      },
      () => input.now(),
    );
  } catch (error) {
    note = `任务记账失败：${error instanceof Error ? error.message : String(error)}`;
  }
  return note === undefined ? { ok: true } : { ok: false, note };
}

/**
 * 这个窗口名下还没结束的任务（暂停的不算）。汇报做完、卡住、失败时要对上其中一条（2026-12-23：
 * 4443 条汇报里只有约四分之一提到任务编号，账本就跟不上）。读不了账本当作没有。
 */
export async function openTasksAssignedTo(
  projectRoot: string,
  windowId: string,
): Promise<readonly LedgerTask[]> {
  try {
    const { tasks } = await readOpenLedger(projectRoot);
    return tasks.filter(
      (task) =>
        isTaskOpen(task.status) && task.status !== "paused" && task.assignee?.windowId === windowId,
    );
  } catch {
    return [];
  }
}

/** 用户在任务清单里改优先级（记作「用户」）。找不到、已结束或写错优先级返回 false。 */
export async function setTaskPriorityByUser(
  projectRoot: string,
  taskId: string,
  priority: unknown,
  now: () => number,
): Promise<boolean> {
  const wanted = taskPriorityOf(priority);
  if (wanted === undefined) {
    return false;
  }
  let changed = false;
  await updateLedger(
    projectRoot,
    (open) => {
      const task = open.find((item) => sameTaskId(item.id, taskId));
      if (task === undefined) {
        return { tasks: [...open] };
      }
      changed = true;
      if (priorityOf(task) === wanted) {
        return { tasks: [...open] };
      }
      const at = now();
      const { priority: _old, ...rest } = task;
      const next: LedgerTask = {
        ...rest,
        ...(wanted !== DEFAULT_TASK_PRIORITY ? { priority: wanted } : {}),
        updatedAt: at,
        events: [
          ...task.events,
          { at, by: "用户", to: task.status, note: `优先级 ${priorityOf(task)} → ${wanted}` },
        ],
      };
      return { tasks: replace(open, next) };
    },
    now,
  );
  return changed;
}

/** 管理者每轮开始时看的一行：未完成几条、有几条要它处理。 */
export async function summarizeForManager(projectRoot: string): Promise<string | undefined> {
  try {
    const { tasks, recovered } = await readOpenLedger(projectRoot);
    const open = tasks.filter((task) => isTaskOpen(task.status));
    const waiting = open.filter(
      (task) =>
        ["failed", "submitted", "rework"].includes(task.status) || task.blocked !== undefined,
    );
    if (open.length === 0) {
      return recovered ? "任务账本文件坏了，已用备份恢复；现在没有未完成的任务。" : undefined;
    }
    const first = sortForManager(waiting.length > 0 ? waiting : open)[0];
    const head =
      waiting.length > 0
        ? `任务账本：未完成 ${open.length} 条，其中 ${waiting.length} 条要你处理`
        : `任务账本：未完成 ${open.length} 条`;
    return first === undefined
      ? head
      : `${head}，最先看 ${first.id}「${first.title}」（${first.status}）。查账用 ffpane_tasks action=list。`;
  } catch {
    return undefined;
  }
}

/**
 * 交接消息里带的账本概况：只给条数和各状态几条，不贴任务名（开场瘦身 S3）。
 * 以前列 20 条全名，一次交接要多一千多字；新管理者本来就要用 ffpane_tasks 看账。
 */
export async function ledgerListForManager(projectRoot: string): Promise<string | undefined> {
  try {
    const { tasks } = await readOpenLedger(projectRoot);
    const open = tasks.filter((task) => isTaskOpen(task.status));
    if (open.length === 0) {
      return undefined;
    }
    const counts = new Map<string, number>();
    for (const task of open) {
      counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
    }
    const parts = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([status, count]) => `${status} ${count}`);
    return `未完成 ${open.length} 条（${parts.join("、")}），用 ffpane_tasks action=list 看`;
  } catch {
    return undefined;
  }
}
