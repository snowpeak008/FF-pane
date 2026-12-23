/**
 * 画板左边的任务清单（docs/画板分页与任务清单计划.md §3.1）：分组、排序、读账本和归档、账本变了通知。
 */

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTaskBoardWatcher,
  readRecentClosed,
  readTaskBoard,
  readTaskDetail,
} from "../src/main/workbench/task-board";
import type { LedgerTask } from "../src/main/workbench/task-ledger";
import { tasksDir, updateLedger } from "../src/main/workbench/task-ledger-store";
import {
  filterTaskBoard,
  groupTaskBoard,
  isTaskStale,
  nestTaskGroup,
  TASK_STALE_MS,
  type TaskBoardItem,
  taskAgeOf,
  taskGroupOf,
  taskTypeOfId,
} from "../src/shared/workbench/task-board";

const dirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-taskboard-"));
  dirs.push(dir);
  return dir;
}

function task(id: string, over: Partial<LedgerTask> = {}): LedgerTask {
  return {
    id,
    title: `任务 ${id}`,
    detail: "",
    acceptance: "",
    status: "todo",
    createdAt: 1,
    updatedAt: 1,
    createdBy: { windowId: "m", title: "管理者", role: "manager" },
    events: [],
    ...over,
  };
}

function writeActive(root: string, tasks: readonly LedgerTask[]): void {
  mkdirSync(tasksDir(root), { recursive: true });
  writeFileSync(join(tasksDir(root), "active.json"), JSON.stringify({ tasks }));
}

function writeArchive(root: string, name: string, lines: readonly string[]): void {
  mkdirSync(join(tasksDir(root), "archive"), { recursive: true });
  writeFileSync(join(tasksDir(root), "archive", name), `${lines.join("\n")}\n`);
}

const item = (id: string, status: TaskBoardItem["status"], updatedAt = 1): TaskBoardItem => ({
  id,
  title: id,
  status,
  updatedAt,
});

describe("优先级、暂停、未完成（2026-12-23）", () => {
  it("组里先按优先级、再按更新；能按优先级筛；未完成算开发中，暂停单独一组且不算很久没动", () => {
    const groups = groupTaskBoard([
      { ...item("a", "doing", 9), priority: "low" },
      { ...item("b", "doing", 1), priority: "urgent" },
      item("c", "incomplete", 5),
      item("p", "paused", 0),
    ]);
    expect(groups[0]?.items.map((entry) => entry.id)).toEqual(["b", "c", "a"]);
    expect(groups.find((group) => group.key === "paused")?.items.map((entry) => entry.id)).toEqual([
      "p",
    ]);
    const all = [{ ...item("a", "todo"), priority: "high" as const }, item("b", "todo")];
    expect(filterTaskBoard(all, undefined, "", "high").map((entry) => entry.id)).toEqual(["a"]);
    expect(filterTaskBoard(all, undefined, "", "medium").map((entry) => entry.id)).toEqual(["b"]);
    expect(isTaskStale(item("p", "paused", 0), TASK_STALE_MS * 10)).toBe(false);
    expect(isTaskStale(item("d", "doing", 0), TASK_STALE_MS * 10)).toBe(true);
  });
});

describe("分组", () => {
  it("返工算进行中，失败算卡住，取消算已完成", () => {
    expect(taskGroupOf("rework")).toBe("doing");
    expect(taskGroupOf("submitted")).toBe("review");
    expect(taskGroupOf("failed")).toBe("stuck");
    expect(taskGroupOf("cancelled")).toBe("done");
  });

  it("组的先后固定；组里最近更新的在前，时间一样按编号；空组也返回", () => {
    const groups = groupTaskBoard([
      item("b", "doing", 5),
      item("a", "doing", 5),
      item("c", "rework", 9),
      item("d", "done", 3),
    ]);
    expect(groups.map((group) => group.key)).toEqual([
      "doing",
      "review",
      "todo",
      "stuck",
      "paused",
      "done",
    ]);
    expect(groups[0]?.items.map((entry) => entry.id)).toEqual(["c", "a", "b"]);
    expect(groups[1]?.items).toEqual([]);
    expect(groups[5]?.items.map((entry) => entry.id)).toEqual(["d"]);
  });

  it("同一编号两边都有，留更新晚的那条", () => {
    const groups = groupTaskBoard([item("x", "doing", 1), item("x", "done", 2)]);
    expect(groups[0]?.items).toEqual([]);
    expect(groups[5]?.items.map((entry) => entry.status)).toEqual(["done"]);
  });
});

describe("读账本", () => {
  it("没有账本：空清单", async () => {
    expect(await readTaskBoard(project())).toEqual({ items: [], recovered: false });
  });

  it("未完成的加最近结束的；只带显示要用的字段", async () => {
    const root = project();
    writeActive(root, [
      task("t1", {
        status: "doing",
        assignee: { windowId: "w1", title: "执行者 1", role: "executor" },
        progress: "做到一半",
        brief: "不该带出去",
      }),
    ]);
    writeArchive(root, "2026-12.jsonl", [JSON.stringify(task("t0", { status: "done" }))]);
    const { items } = await readTaskBoard(root);
    expect(items).toEqual([
      {
        id: "t1",
        title: "任务 t1",
        status: "doing",
        updatedAt: 1,
        assignee: "执行者 1",
        progress: "做到一半",
      },
      { id: "t0", title: "任务 t0", status: "done", updatedAt: 1 },
    ]);
  });

  it("归档从最新的月份、最后一行往回读，跳过坏行、重复和还没完成的，最多 limit 条", async () => {
    const root = project();
    writeArchive(root, "2026-11.jsonl", [
      JSON.stringify(task("old1", { status: "done" })),
      JSON.stringify(task("old2", { status: "cancelled" })),
    ]);
    writeArchive(root, "2026-12.jsonl", [
      JSON.stringify(task("new1", { status: "done" })),
      "{坏的一行",
      JSON.stringify(task("open", { status: "done" })),
      JSON.stringify(task("new2", { status: "done" })),
      JSON.stringify(task("new2", { status: "done" })),
    ]);
    writeArchive(root, "备注.txt", ["不是归档"]);
    const ids = (await readRecentClosed(root, 3, new Set(["open"]))).map((entry) => entry.id);
    expect(ids).toEqual(["new2", "new1", "old2"]);
  });
});

describe("账本变了通知", () => {
  it("平台写账本时通知；没打开过的项目不通知；300ms 内合并", async () => {
    const watched = project();
    const other = project();
    const notify = vi.fn();
    const watcher = createTaskBoardWatcher(notify);
    try {
      watcher.watch("p1", watched);
      await updateLedger(watched, () => ({ tasks: [task("a")] }));
      await updateLedger(watched, (open) => ({ tasks: [...open, task("b")] }));
      await updateLedger(other, () => ({ tasks: [task("c")] }));
      await vi.waitFor(() => expect(notify).toHaveBeenCalledWith("p1"), { timeout: 2000 });
      await new Promise((done) => setTimeout(done, 500));
      expect(notify.mock.calls.every(([id]) => id === "p1")).toBe(true);
      expect(notify.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      watcher.dispose();
    }
  });

  it("有人直接改账本文件也通知", async () => {
    const root = project();
    writeActive(root, []);
    const notify = vi.fn();
    const watcher = createTaskBoardWatcher(notify);
    try {
      watcher.watch("p1", root);
      writeActive(root, [task("a")]);
      await vi.waitFor(() => expect(notify).toHaveBeenCalledWith("p1"), { timeout: 3000 });
    } finally {
      watcher.dispose();
    }
  });
});

describe("清单的排法和时间", () => {
  const sub = (id: string, parentId: string, updatedAt: number): TaskBoardItem => ({
    ...item(id, "submitted", updatedAt),
    parentId,
  });

  it("子任务挂在同组的父任务下面；子任务有动静，父任务往上走；父任务不在这组的照常排", () => {
    const rows = nestTaskGroup([
      item("p1", "submitted", 10),
      item("p2", "submitted", 20),
      sub("c1", "p1", 30),
      sub("c2", "p1", 5),
      sub("orphan", "elsewhere", 15),
    ]);
    expect(rows.map((row) => [row.item.id, row.depth])).toEqual([
      ["p1", 0],
      ["c1", 1],
      ["c2", 1],
      ["p2", 0],
      ["orphan", 0],
    ]);
  });

  it("账本被直接改成两层、或者互相指着：每条都还在，挂不上的当顶层", () => {
    const rows = nestTaskGroup([
      item("top", "submitted", 1),
      sub("mid", "top", 2),
      sub("deep", "mid", 3),
      sub("x", "y", 4),
      sub("y", "x", 5),
    ]);
    expect(rows.map((row) => row.item.id).sort()).toEqual(["deep", "mid", "top", "x", "y"]);
    expect(rows.find((row) => row.item.id === "mid")?.depth).toBe(1);
    expect(rows.find((row) => row.item.id === "deep")?.depth).toBe(0);
  });

  it("多久以前：刚刚、分钟、小时、天；将来的当刚刚", () => {
    const now = 10 * 24 * 3_600_000;
    expect(taskAgeOf(now - 30_000, now)).toEqual({ unit: "now" });
    expect(taskAgeOf(now + 60_000, now)).toEqual({ unit: "now" });
    expect(taskAgeOf(now - 5 * 60_000, now)).toEqual({ unit: "minutes", count: 5 });
    expect(taskAgeOf(now - 3 * 3_600_000, now)).toEqual({ unit: "hours", count: 3 });
    expect(taskAgeOf(now - 8 * 24 * 3_600_000, now)).toEqual({ unit: "days", count: 8 });
  });

  it("没完成又两天没动静才算久没动静；已完成的不算", () => {
    const now = 10 * 24 * 3_600_000;
    expect(isTaskStale(item("a", "submitted", now - TASK_STALE_MS), now)).toBe(true);
    expect(isTaskStale(item("b", "doing", now - TASK_STALE_MS + 1), now)).toBe(false);
    expect(isTaskStale(item("c", "done", 0), now)).toBe(false);
  });
});

describe("归档读过就记住", () => {
  it("文件没变用上次的结果；追加了新的一行就重读", async () => {
    const root = project();
    writeArchive(root, "2026-12.jsonl", [JSON.stringify(task("a", { status: "done" }))]);
    expect((await readRecentClosed(root, 10)).map((entry) => entry.id)).toEqual(["a"]);
    expect((await readRecentClosed(root, 10)).map((entry) => entry.id)).toEqual(["a"]);
    appendFileSync(
      join(tasksDir(root), "archive", "2026-12.jsonl"),
      `${JSON.stringify(task("b", { status: "cancelled" }))}\n`,
    );
    expect((await readRecentClosed(root, 10)).map((entry) => entry.id)).toEqual(["b", "a"]);
  });
});

describe("TAPD 式清单：类型筛选和详情（2026-12-17）", () => {
  it("从编号看类型；按类型筛、按编号或标题搜（不分大小写）", () => {
    expect(taskTypeOfId("FEAT-12")).toBe("FEAT");
    expect(taskTypeOfId("t-388082ecfa")).toBeUndefined();
    expect(taskTypeOfId("XYZ-1")).toBeUndefined();
    const list = [
      { ...item("FEAT-1", "todo"), title: "做营地" },
      { ...item("BUG-3", "doing"), title: "修存档" },
      { ...item("t-abc", "todo"), title: "老任务营地" },
    ];
    expect(filterTaskBoard(list, "BUG", "").map((one) => one.id)).toEqual(["BUG-3"]);
    expect(filterTaskBoard(list, undefined, "营地").map((one) => one.id)).toEqual([
      "FEAT-1",
      "t-abc",
    ]);
    expect(filterTaskBoard(list, undefined, "bug-3").map((one) => one.id)).toEqual(["BUG-3"]);
    expect(filterTaskBoard(list, "FEAT", "存档")).toEqual([]);
  });

  it("详情：未完成的从账本读、结束的从归档读（同一条取最后一行）；时间线新的在前；编号不分大小写", async () => {
    const root = project();
    writeActive(root, [
      task("FEAT-2", {
        detail: "做告示板",
        acceptance: "能接任务",
        events: [
          { at: 1, by: "管理者", to: "todo", note: "建立" },
          { at: 2, by: "管理者", from: "todo", to: "doing", note: "派给「执行 1」" },
        ],
      }),
    ]);
    writeArchive(root, "2026-12.jsonl", [
      JSON.stringify(task("BUG-1", { status: "doing", updatedAt: 5 })),
      JSON.stringify(
        task("BUG-1", {
          status: "done",
          updatedAt: 9,
          verdict: { result: "pass", reason: "测过" },
        }),
      ),
    ]);
    const live = await readTaskDetail(root, "feat-2");
    expect(live?.detail).toBe("做告示板");
    expect(live?.acceptance).toBe("能接任务");
    expect(live?.createdBy).toBe("管理者");
    expect(live?.events.map((event) => event.to)).toEqual(["doing", "todo"]);
    const closed = await readTaskDetail(root, "BUG-1");
    expect(closed?.status).toBe("done");
    expect(closed?.verdict?.reason).toBe("测过");
    expect(await readTaskDetail(root, "ART-9")).toBeUndefined();
  });
});
