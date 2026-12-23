/**
 * 外链任务队列（计划 docs/外链总设计与Antigravity接入计划.md §3.1、§3.2，第三期）。
 *
 * 复用项目里的任务账本（`.ffpane/tasks`），不另开一本：
 * - 管理者用 `ffpane_tasks assign` 带 `link` 派给外链 → 任务留在 todo（或 rework），负责人记成外链，等它来领。
 * - 外链调 `task_next` / `task_wait` 领走 → doing，记租期；报进度会续租期。
 * - 外链调 `task_report`：progress 续期、blocked 卡住、done 进待检查（不直接算完成）、failed 失败。
 * - 领走后超过租期没回报 → 收回 todo，时间线记一行「收回」，下次谁来领都行。
 *
 * 规矩：
 * - 回报一律当不可信输入：截断长度、去换行、只记在账本里，绝不凭它触发任何高权限动作；
 *   done 只到 submitted，判定仍由检查者和管理者做。
 * - 任务内容是「任务描述」，不是命令；FF-pane 不执行任何东西。
 * - 读账本发现没东西可领、没东西可收回时不写盘（task_wait 反复查也不会刷出一堆备份）。
 */

import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  applyTransition,
  clearBlocked,
  flagBlocked,
  isLinkAssignee,
  isTaskOpen,
  type LedgerTask,
  type LinkReport,
  sameTaskId,
} from "../workbench/task-ledger";
import { onLedgerWrite, readOpenLedger, updateLedger } from "../workbench/task-ledger-store";

/** 领走后多久没回报就收回。报进度会续期。 */
export const LINK_LEASE_MS = 30 * 60 * 1000;
/** task_wait 的默认和最长等待（要小于 Antigravity 的工具超时，那个值还没真机量过）。 */
export const TASK_WAIT_DEFAULT_SEC = 30;
export const TASK_WAIT_MAX_SEC = 55;
/** 账本没通知时的兜底轮询间隔（比如账本被别的进程改了）。 */
const WAIT_POLL_MS = 5000;
const BRIEF_MAX_BYTES = 32 * 1024;
const REPORT_SUMMARY_MAX = 1000;
const REPORT_LIST_MAX = 30;
const REPORT_ITEM_MAX = 200;

export interface LinkTaskProject {
  readonly id: string;
  readonly name: string;
  readonly rootPath: string;
}

export interface LinkIdentity {
  readonly id: string;
  readonly name: string;
}

export interface ClaimedTask {
  readonly project: LinkTaskProject;
  readonly task: LedgerTask;
}

const CLAIMABLE: readonly string[] = ["todo", "rework"];

/** 租期过了没回报的外链任务：退回 todo、去掉租期，时间线记一行。纯函数，返回 undefined 表示没有要收回的。 */
export function recycleExpired(
  open: readonly LedgerTask[],
  now: number,
): readonly LedgerTask[] | undefined {
  let changed = false;
  const next = open.map((task) => {
    if (
      task.status !== "doing" ||
      !isLinkAssignee(task) ||
      task.lease === undefined ||
      task.lease.expiresAt > now
    ) {
      return task;
    }
    const moved = applyTransition(
      task,
      "todo",
      "平台",
      `外链 ${task.assignee?.title ?? ""} 领走后超过租期没有回报，收回待领取`,
      now,
    );
    if (!moved.ok) {
      return task;
    }
    changed = true;
    const { lease: _lease, ...rest } = moved.task;
    return rest;
  });
  return changed ? next : undefined;
}

/** 这一条现在能不能被这个外链领：派给它、待领取或返工、前置任务已经做完。 */
export function isClaimable(
  task: LedgerTask,
  open: readonly LedgerTask[],
  linkId: string,
): boolean {
  if (!isLinkAssignee(task, linkId) || !CLAIMABLE.includes(task.status)) {
    return false;
  }
  if (task.after !== undefined && open.some((item) => item.id === task.after)) {
    return false;
  }
  return true;
}

/** 领一条：先派先领。纯函数，没有可领的返回 undefined。 */
export function claimFrom(
  open: readonly LedgerTask[],
  link: LinkIdentity,
  now: number,
  leaseMs = LINK_LEASE_MS,
): { readonly tasks: readonly LedgerTask[]; readonly claimed: LedgerTask } | undefined {
  const candidate = [...open]
    .filter((task) => isClaimable(task, open, link.id))
    .sort((a, b) => a.updatedAt - b.updatedAt)[0];
  if (candidate === undefined) {
    return undefined;
  }
  const moved = applyTransition(candidate, "doing", link.name, `外链 ${link.name} 领取`, now);
  if (!moved.ok) {
    return undefined;
  }
  const claimed: LedgerTask = {
    ...moved.task,
    lease: { claimedAt: now, expiresAt: now + leaseMs },
  };
  return { tasks: open.map((task) => (task.id === claimed.id ? claimed : task)), claimed };
}

/** 在给定项目里依次找可领的任务，找到就领走。项目顺序就是传进来的顺序。 */
export async function claimNextLinkTask(
  projects: readonly LinkTaskProject[],
  link: LinkIdentity,
  now: () => number,
): Promise<ClaimedTask | undefined> {
  for (const project of projects) {
    const { tasks } = await readOpenLedger(project.rootPath);
    const open = tasks.filter((task) => isTaskOpen(task.status));
    const recyclable = recycleExpired(open, now()) !== undefined;
    const claimable = open.some((task) => isClaimable(task, open, link.id));
    if (!recyclable && !claimable) {
      continue;
    }
    let claimed: LedgerTask | undefined;
    await updateLedger(
      project.rootPath,
      (current) => {
        const at = now();
        const recycled = recycleExpired(current, at) ?? current;
        const taken = claimFrom(recycled, link, at);
        claimed = taken?.claimed;
        return { tasks: taken?.tasks ?? recycled };
      },
      now,
    );
    if (claimed !== undefined) {
      return { project, task: claimed };
    }
  }
  return undefined;
}

/** 只做收回（定时器用）：哪个项目有过期的就写，没有就不碰。返回收回了几条。 */
export async function recycleExpiredLinkTasks(
  projects: readonly LinkTaskProject[],
  now: () => number,
): Promise<number> {
  let count = 0;
  for (const project of projects) {
    try {
      const { tasks } = await readOpenLedger(project.rootPath);
      if (recycleExpired(tasks, now()) === undefined) {
        continue;
      }
      await updateLedger(
        project.rootPath,
        (current) => {
          const recycled = recycleExpired(current, now());
          if (recycled !== undefined) {
            count += recycled.filter((task, index) => task !== current[index]).length;
          }
          return { tasks: recycled ?? current };
        },
        now,
      );
    } catch {
      // 一个项目的账本读不了，不影响别的
    }
  }
  return count;
}

/** 等到下一次账本写入、或超时（以先到者为准）。 */
export function waitForLedgerChange(ms: number): Promise<void> {
  return new Promise((done) => {
    let finished = false;
    const finish = (): void => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      off();
      done();
    };
    const timer = setTimeout(finish, ms);
    const off = onLedgerWrite(() => finish());
  });
}

/** 挂着等新任务：有就领走返回，到点没有返回 undefined。 */
export async function waitAndClaimLinkTask(
  projects: () => Promise<readonly LinkTaskProject[]>,
  link: LinkIdentity,
  timeoutMs: number,
  now: () => number,
  sleep: (ms: number) => Promise<void> = (ms) => waitForLedgerChange(ms),
): Promise<ClaimedTask | undefined> {
  const deadline = now() + timeoutMs;
  for (;;) {
    const claimed = await claimNextLinkTask(await projects(), link, now);
    if (claimed !== undefined) {
      return claimed;
    }
    const left = deadline - now();
    if (left <= 0) {
      return undefined;
    }
    await sleep(Math.min(left, WAIT_POLL_MS));
  }
}

function clean(value: unknown, max: number): string {
  return typeof value === "string"
    ? value
        .replace(/[\r\n\t]+/g, " ")
        .trim()
        .slice(0, max)
    : "";
}

function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => clean(item, REPORT_ITEM_MAX))
    .filter((item) => item !== "")
    .slice(0, REPORT_LIST_MAX);
}

export type LinkReportStatus = LinkReport["status"];

export function isLinkReportStatus(value: unknown): value is LinkReportStatus {
  return value === "progress" || value === "blocked" || value === "done" || value === "failed";
}

/** 把外链交来的回报整理成固定格式：截断、去换行、列表限条数。 */
export function normalizeLinkReport(
  status: LinkReportStatus,
  args: Readonly<Record<string, unknown>>,
  now: number,
): LinkReport {
  return {
    at: now,
    status,
    summary: clean(args["summary"], REPORT_SUMMARY_MAX),
    changedFiles: cleanList(args["changedFiles"]),
    remaining: cleanList(args["remaining"]),
  };
}

export type ApplyReportResult =
  | { readonly ok: true; readonly task: LedgerTask; readonly tasks: readonly LedgerTask[] }
  | { readonly ok: false; readonly error: string };

/**
 * 按回报改账本（纯函数）。
 * - 只认派给这个外链的任务；
 * - 收回后又回报（todo / rework）：先补一步领取再按回报走；
 * - 同一状态重复回报只刷新回报内容（幂等），以最后一次为准；
 * - progress 续期，其余状态去掉租期。
 */
export function applyLinkReport(
  open: readonly LedgerTask[],
  taskId: string,
  link: LinkIdentity,
  report: LinkReport,
  leaseMs = LINK_LEASE_MS,
): ApplyReportResult {
  const task = open.find((item) => sameTaskId(item.id, taskId));
  if (task === undefined) {
    return { ok: false, error: `没有未完成的任务 ${taskId}（可能已被管理者结束或取消）。` };
  }
  if (!isLinkAssignee(task, link.id)) {
    return { ok: false, error: `任务 ${taskId} 不是派给 ${link.name} 的，不能回报。` };
  }
  if (task.status === "submitted" && report.status !== "done") {
    return { ok: false, error: `任务 ${taskId} 已交检查，等管理者判定；返工会重新派回来。` };
  }
  const now = report.at;
  // 卡住是标记（docs/收尾五项计划.md §7）：报 blocked 时状态留在开发中、挂标记。
  const target =
    report.status === "progress" || report.status === "blocked"
      ? "doing"
      : report.status === "done"
        ? "submitted"
        : "failed";
  const note = report.summary === "" ? "外链回报" : report.summary.slice(0, 300);
  let current: LedgerTask = task;
  if (current.status === "todo" || current.status === "rework") {
    const reclaimed = applyTransition(
      current,
      "doing",
      link.name,
      `外链 ${link.name} 回报时补领取`,
      now,
    );
    if (!reclaimed.ok) {
      return { ok: false, error: reclaimed.error };
    }
    current = reclaimed.task;
  }
  if (current.status !== target) {
    const moved = applyTransition(current, target, link.name, note, now);
    if (!moved.ok) {
      return { ok: false, error: moved.error };
    }
    current = moved.task;
  }
  current =
    report.status === "blocked"
      ? flagBlocked(current, note, link.name, now)
      : clearBlocked(current, link.name, now);
  const { lease: _lease, ...rest } = current;
  const next: LedgerTask = {
    ...rest,
    updatedAt: now,
    progress: note,
    reportedBy: { windowId: task.assignee?.windowId ?? "", title: link.name, role: "link" },
    linkReport: report,
    ...(report.status === "progress"
      ? { lease: { claimedAt: task.lease?.claimedAt ?? now, expiresAt: now + leaseMs } }
      : {}),
  };
  return { ok: true, task: next, tasks: open.map((item) => (item.id === next.id ? next : item)) };
}

/** 在给定项目里找到这条任务并按回报改账本。 */
export async function reportLinkTask(
  projects: readonly LinkTaskProject[],
  link: LinkIdentity,
  taskId: string,
  report: LinkReport,
): Promise<
  { readonly project: LinkTaskProject; readonly task: LedgerTask } | { readonly error: string }
> {
  for (const project of projects) {
    const { tasks } = await readOpenLedger(project.rootPath);
    if (!tasks.some((task) => sameTaskId(task.id, taskId))) {
      continue;
    }
    let outcome: ApplyReportResult | undefined;
    await updateLedger(
      project.rootPath,
      (current) => {
        outcome = applyLinkReport(current, taskId, link, report);
        return { tasks: outcome.ok ? outcome.tasks : current };
      },
      () => report.at,
    );
    if (outcome === undefined) {
      return { error: "记账失败。" };
    }
    return outcome.ok ? { project, task: outcome.task } : { error: outcome.error };
  }
  return { error: `没有未完成的任务 ${taskId}（可能已被管理者结束或取消）。` };
}

/** 派活说明：只读项目 `.ffpane/briefs/` 里的文件，最多 32KB。读不了就不带。 */
export async function readBrief(
  projectRoot: string,
  brief: string | undefined,
): Promise<string | undefined> {
  if (brief === undefined || brief.trim() === "") {
    return undefined;
  }
  try {
    const briefsReal = await realpath(join(projectRoot, ".ffpane", "briefs"));
    const candidate = isAbsolute(brief) ? brief : resolve(projectRoot, brief);
    const real = await realpath(candidate);
    const rel = relative(briefsReal, real);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      return undefined;
    }
    const raw = await readFile(real);
    const text = raw.subarray(0, BRIEF_MAX_BYTES).toString("utf8");
    return raw.byteLength > BRIEF_MAX_BYTES ? `${text}\n[说明超过 32KB，已截断]` : text;
  } catch {
    return undefined;
  }
}

/** 领到任务后给外链看的文字。 */
export function describeClaimedTask(claimed: ClaimedTask, brief: string | undefined): string {
  const { project, task } = claimed;
  const lines = [
    `领到任务 ${task.id}`,
    `项目：${project.name}（目录：${project.rootPath}）`,
    `标题：${task.title}`,
  ];
  if (task.detail !== "") {
    lines.push(`内容：${task.detail}`);
  }
  lines.push(`验收标准：${task.acceptance}`);
  if (task.verdict?.result === "rework") {
    lines.push(`这是返工，上次检查意见：${task.verdict.reason}`);
  }
  if (brief !== undefined) {
    lines.push("", "派活说明：", brief, "");
  }
  const minutes = Math.round(LINK_LEASE_MS / 60000);
  lines.push(
    `租期 ${minutes} 分钟：干活期间用 task_report status=progress 报进度（会续期），过期没回报任务会被收回。`,
    "做完用 task_report status=done，写 summary、changedFiles（改了哪些文件）、remaining（还没做完的）。卡住用 blocked，做不了用 failed。",
    "done 只是交检查，是否完成由 FF-pane 的检查和管理者判定。",
  );
  return lines.join("\n");
}
