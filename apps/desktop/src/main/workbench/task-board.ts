/**
 * 画板左边的任务清单（docs/画板分页与任务清单计划.md §3.1）：从任务账本读出给界面看的清单，
 * 账本一变就通知界面。只读，不写账本。
 *
 * - 未完成的读 `.ffpane/tasks/active.json`（坏了用备份，和管理者读的一样）。
 * - 已完成、取消的在 `archive/YYYY-MM.jsonl` 里，从最新的月份往回读，最多 TASK_BOARD_DONE_LIMIT 条。
 *   归档只追加、很少变，而账本每回报一次进度就写一次：按文件的修改时间和大小记住读过的结果，没变就不重读。
 * - 账本经平台写时（管理者、执行者调工具）有 onLedgerWrite；有人直接改文件时靠监听目录。两个都接，
 *   同一项目 300ms 内合并成一次通知。
 */

import { type FSWatcher, watch } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { TaskBoardDetail, TaskBoardItem } from "../../shared/workbench/task-board";
import { isTaskStatus, type LedgerTask, sameTaskId } from "./task-ledger";
import { onLedgerWrite, readOpenLedger, tasksDir } from "./task-ledger-store";

/** 已完成那组最多显示几条（默认折起来，只看最近的）。 */
export const TASK_BOARD_DONE_LIMIT = 50;

export function toItem(task: LedgerTask): TaskBoardItem {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    updatedAt: task.updatedAt,
    ...(task.assignee !== undefined ? { assignee: task.assignee.title } : {}),
    ...(task.progress !== undefined && task.progress.trim() !== ""
      ? { progress: task.progress }
      : {}),
    ...(task.parentId !== undefined ? { parentId: task.parentId } : {}),
    ...(task.priority !== undefined ? { priority: task.priority } : {}),
    ...(task.from !== undefined ? { from: task.from } : {}),
    ...(task.pausedReason !== undefined ? { pausedReason: task.pausedReason } : {}),
    ...(task.blocked !== undefined ? { blocked: task.blocked.reason } : {}),
    ...(task.allow !== undefined ? { allow: task.allow } : {}),
  };
}

function parseArchiveLine(line: string): LedgerTask | undefined {
  try {
    const value = JSON.parse(line) as Partial<LedgerTask> | null;
    if (
      value !== null &&
      typeof value === "object" &&
      typeof value.id === "string" &&
      value.id !== "" &&
      typeof value.title === "string" &&
      isTaskStatus(value.status) &&
      typeof value.updatedAt === "number"
    ) {
      return value as LedgerTask;
    }
  } catch {
    // 坏的一行跳过
  }
  return undefined;
}

interface ArchiveCacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  /** 这个文件里的任务，从旧到新（已经去掉坏行）。 */
  readonly items: readonly TaskBoardItem[];
}

/** 归档文件路径 → 读过的结果。一个项目一个月一份，不会多。 */
const archiveCache = new Map<string, ArchiveCacheEntry>();

async function readArchiveFile(path: string): Promise<readonly TaskBoardItem[]> {
  let info: { readonly mtimeMs: number; readonly size: number };
  try {
    info = await stat(path);
  } catch {
    archiveCache.delete(path);
    return [];
  }
  const cached = archiveCache.get(path);
  if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return cached.items;
  }
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const items: TaskBoardItem[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    const task = parseArchiveLine(line);
    if (task !== undefined) {
      items.push(toItem(task));
    }
  }
  archiveCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, items });
  return items;
}

/** 最近结束的任务（新的在前），跳过 skip 里的编号（还在未完成里的）。 */
export function readRecentClosed(
  projectRoot: string,
  limit: number,
  skip: ReadonlySet<string> = new Set(),
): Promise<TaskBoardItem[]> {
  return readRecentClosedIn(join(tasksDir(projectRoot), "archive"), limit, skip);
}

/** 同上，直接给归档目录（远程开发记录的副本也用它，七-1 §6.2）。 */
export async function readRecentClosedIn(
  dir: string,
  limit: number,
  skip: ReadonlySet<string> = new Set(),
): Promise<TaskBoardItem[]> {
  let names: string[];
  try {
    names = (await readdir(dir))
      .filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name))
      .sort()
      .reverse();
  } catch {
    return [];
  }
  const out: TaskBoardItem[] = [];
  const seen = new Set(skip);
  for (const name of names) {
    const items = await readArchiveFile(join(dir, name));
    // 只追加，越往后越新。
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item === undefined || seen.has(item.id)) {
        continue;
      }
      seen.add(item.id);
      out.push(item);
      if (out.length >= limit) {
        return out;
      }
    }
  }
  return out;
}

export interface TaskBoardRead {
  readonly items: readonly TaskBoardItem[];
  /** active.json 坏了，这份是从备份恢复的（或者备份也不行，只能当空账本）。 */
  readonly recovered: boolean;
  /** 坏了、备份也读不了（清单是空的不代表没有任务）。 */
  readonly unreadable?: boolean;
}

export async function readTaskBoard(
  projectRoot: string,
  doneLimit = TASK_BOARD_DONE_LIMIT,
): Promise<TaskBoardRead> {
  const open = await readOpenLedger(projectRoot);
  const closed = await readRecentClosed(
    projectRoot,
    doneLimit,
    new Set(open.tasks.map((task) => task.id)),
  );
  return {
    items: [...open.tasks.map(toItem), ...closed],
    recovered: open.recovered,
    ...(open.unreadable === true ? { unreadable: true } : {}),
  };
}

function toDetail(task: LedgerTask): TaskBoardDetail {
  return {
    ...toItem(task),
    detail: task.detail ?? "",
    acceptance: task.acceptance ?? "",
    createdAt: task.createdAt,
    createdBy: task.createdBy?.title ?? "",
    ...(task.source !== undefined ? { source: task.source } : {}),
    ...(task.brief !== undefined ? { brief: task.brief } : {}),
    ...(task.after !== undefined ? { after: task.after } : {}),
    ...(task.verdict !== undefined ? { verdict: task.verdict } : {}),
    events: [...(Array.isArray(task.events) ? task.events : [])].reverse(),
  };
}

/**
 * 点开一条看详情：先找未完成的，再从归档最新的月份往回找（同一条在归档里有多行时取最后一行）。
 * 找不到返回 undefined。
 */
export async function readTaskDetail(
  projectRoot: string,
  taskId: string,
): Promise<TaskBoardDetail | undefined> {
  const open = await readOpenLedger(projectRoot);
  const live = open.tasks.find((task) => sameTaskId(task.id, taskId));
  if (live !== undefined) {
    return toDetail(live);
  }
  const dir = join(tasksDir(projectRoot), "archive");
  let names: string[];
  try {
    names = (await readdir(dir))
      .filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name))
      .sort()
      .reverse();
  } catch {
    return undefined;
  }
  for (const name of names) {
    let text: string;
    try {
      text = await readFile(join(dir, name), "utf8");
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index] ?? "";
      if (line.trim() === "") {
        continue;
      }
      const task = parseArchiveLine(line);
      if (task !== undefined && sameTaskId(task.id, taskId)) {
        return toDetail(task);
      }
    }
  }
  return undefined;
}

const NOTIFY_DEBOUNCE_MS = 300;

export interface TaskBoardWatcher {
  /** 界面打开了这个项目的任务清单：开始监听（重复调用没关系；目录还没有时下次再试）。 */
  readonly watch: (projectId: string, projectRoot: string) => void;
  readonly dispose: () => void;
}

/** 账本变了就（合并后）调 notify(projectId)。只管界面看过的项目。 */
export function createTaskBoardWatcher(notify: (projectId: string) => void): TaskBoardWatcher {
  /** 项目根（resolve 过）→ 项目编号。 */
  const projectsByRoot = new Map<string, string>();
  const watchers = new Map<string, FSWatcher>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const schedule = (root: string): void => {
    const projectId = projectsByRoot.get(root);
    if (projectId === undefined) {
      return;
    }
    const before = timers.get(root);
    if (before !== undefined) {
      clearTimeout(before);
    }
    const timer = setTimeout(() => {
      timers.delete(root);
      notify(projectId);
    }, NOTIFY_DEBOUNCE_MS);
    timer.unref?.();
    timers.set(root, timer);
  };

  const startDirWatch = (root: string): void => {
    if (watchers.has(root)) {
      return;
    }
    try {
      const watcher = watch(tasksDir(root), { persistent: false }, () => schedule(root));
      watcher.on("error", () => {
        watcher.close();
        watchers.delete(root);
      });
      watchers.set(root, watcher);
    } catch {
      // 还没有账本目录：平台第一次写账本时 onLedgerWrite 会补上
    }
  };

  const offWrite = onLedgerWrite((written) => {
    const root = resolve(written);
    if (projectsByRoot.has(root)) {
      startDirWatch(root);
      schedule(root);
    }
  });

  return {
    watch: (projectId, projectRoot) => {
      const root = resolve(projectRoot);
      projectsByRoot.set(root, projectId);
      startDirWatch(root);
    },
    dispose: () => {
      offWrite();
      for (const watcher of watchers.values()) {
        watcher.close();
      }
      watchers.clear();
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
      projectsByRoot.clear();
    },
  };
}
