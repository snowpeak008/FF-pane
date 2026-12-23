/**
 * 任务优先级、暂停、未完成、衍生任务（docs/任务优先级状态与衍生任务计划.md，Tony 2026-12-23 定案）。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type LedgerTask, sortForManager, TASK_STALE_MS } from "../src/main/workbench/task-ledger";
import { readOpenLedger } from "../src/main/workbench/task-ledger-store";
import {
  bookReport,
  executeTasksTool,
  openTasksAssignedTo,
  type TaskToolCaller,
  type TaskToolDeps,
} from "../src/main/workbench/task-tools";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-prio-"));
  dirs.push(dir);
  return dir;
}

let clock = 1_000_000;
let running = new Set<string>(["w1", "w2"]);

const deps: TaskToolDeps = {
  now: () => clock,
  isManagerGranted: (id) => id === "m1",
  describe: async (id) => ({ id, title: `窗口 ${id}`, role: "worker" }),
  isWindowRunning: (id) => running.has(id),
};

const manager = (root: string): TaskToolCaller => ({
  id: "m1",
  title: "管理者",
  role: "manager",
  projectRoot: root,
});
const reviewer = (root: string): TaskToolCaller => ({
  id: "r1",
  title: "检查",
  role: "reviewer",
  projectRoot: root,
});

async function run(caller: TaskToolCaller, args: Record<string, unknown>) {
  clock += 1000;
  const result = await executeTasksTool(caller, args, deps);
  return {
    error: result.isError === true,
    text: result.text,
    json: (result.isError === true ? {} : JSON.parse(result.text)) as Record<string, unknown>,
  };
}

async function add(root: string, args: Record<string, unknown>): Promise<string> {
  const made = await run(manager(root), { action: "add", acceptance: "验收", ...args });
  expect(made.error, made.text).toBe(false);
  return made.json["created"] as string;
}

async function submit(root: string, taskId: string, windowId = "w1"): Promise<void> {
  await run(manager(root), { action: "assign", taskId, windowId });
  clock += 1000;
  await bookReport({
    projectRoot: root,
    taskId,
    status: "done",
    reporter: { windowId, title: `窗口 ${windowId}`, role: "worker" },
    summary: "做完了",
    now: () => clock,
  });
}

async function statusOf(root: string, id: string): Promise<string | undefined> {
  const { tasks } = await readOpenLedger(root);
  return tasks.find((task) => task.id === id)?.status;
}

describe("优先级", () => {
  it("缺省是中；中文、英文都认；写错报出可选值", async () => {
    const root = project();
    const plain = await run(manager(root), {
      action: "add",
      type: "FEAT",
      title: "甲",
      acceptance: "乙",
    });
    expect(plain.json["priority"]).toBe("medium");
    const urgent = await run(manager(root), {
      action: "add",
      type: "BUG",
      title: "丙",
      acceptance: "丁",
      priority: "立即",
    });
    expect(urgent.json["priority"]).toBe("urgent");
    const wrong = await run(manager(root), {
      action: "add",
      type: "BUG",
      title: "戊",
      acceptance: "己",
      priority: "P0",
    });
    expect(wrong.error).toBe(true);
    expect(wrong.text).toContain("urgent");
  });

  it("list 先按优先级排；暂停的不论优先级都排最后", () => {
    const base = {
      title: "x",
      detail: "",
      acceptance: "",
      createdBy: { windowId: "m", title: "m", role: "manager" },
      events: [],
      createdAt: 0,
    };
    const tasks: LedgerTask[] = [
      { ...base, id: "a", status: "failed", updatedAt: 1, priority: "low" },
      { ...base, id: "b", status: "todo", updatedAt: 1, priority: "urgent" },
      { ...base, id: "c", status: "paused", updatedAt: 1, priority: "urgent" },
      { ...base, id: "d", status: "todo", updatedAt: 1 },
    ];
    expect(sortForManager(tasks).map((task) => task.id)).toEqual(["b", "d", "a", "c"]);
  });

  it("prioritize 改一条或几条，记进时间线；子任务不写优先级就跟父任务", async () => {
    const root = project();
    const parent = await add(root, { type: "FEAT", title: "大活", priority: "high" });
    const split = await run(manager(root), {
      action: "split",
      parentId: parent,
      subtasks: [
        { title: "一", acceptance: "a" },
        { title: "二", acceptance: "b", priority: "low" },
      ],
    });
    const kids = (split.json["created"] as { id: string }[]).map((item) => item.id);
    const { tasks } = await readOpenLedger(root);
    expect(tasks.find((task) => task.id === kids[0])?.priority).toBe("high");
    expect(tasks.find((task) => task.id === kids[1])?.priority).toBe("low");
    const changed = await run(manager(root), {
      action: "prioritize",
      taskIds: kids,
      priority: "urgent",
      reason: "Tony 说先做",
    });
    expect(changed.json["changed"]).toEqual(kids);
    const after = await readOpenLedger(root);
    const kid = after.tasks.find((task) => task.id === kids[1]);
    expect(kid?.priority).toBe("urgent");
    expect(kid?.events.at(-1)?.note).toContain("low → urgent：Tony 说先做");
  });

  it("派活时提醒同类型里还有更高优先级的待做没派（只提醒，不拦）", async () => {
    const root = project();
    const low = await add(root, { type: "BUG", title: "小毛病", priority: "low" });
    await add(root, { type: "BUG", title: "要命的问题", priority: "urgent", force: true });
    const assigned = await run(manager(root), { action: "assign", taskId: low, windowId: "w1" });
    expect(assigned.error).toBe(false);
    expect(assigned.json["priorityNote"]).toContain("BUG-2（urgent）");
  });
});

describe("暂停", () => {
  it("必须写原因；暂停的派不出去；list 默认只报个数；resume 改回待做", async () => {
    const root = project();
    const id = await add(root, { type: "ART", title: "水下调浑" });
    expect((await run(manager(root), { action: "pause", taskId: id })).error).toBe(true);
    const paused = await run(manager(root), {
      action: "pause",
      taskId: id,
      reason: "等 Tony 看图后再定",
    });
    expect(paused.json["status"]).toBe("paused");
    const assign = await run(manager(root), { action: "assign", taskId: id, windowId: "w1" });
    expect(assign.error).toBe(true);
    expect(assign.text).toContain("等 Tony 看图后再定");
    const listed = await run(manager(root), { action: "list" });
    expect(listed.json["count"]).toBe(0);
    expect(listed.json["paused"]).toContain("1 条暂停");
    const all = await run(manager(root), { action: "list", includePaused: true });
    expect(all.json["count"]).toBe(1);
    await run(manager(root), { action: "resume", taskId: id });
    expect(await statusOf(root, id)).toBe("todo");
    const { tasks } = await readOpenLedger(root);
    expect(tasks[0]?.pausedReason).toBeUndefined();
  });
});

describe("衍生任务与未完成", () => {
  it("原任务还有衍生任务没做完：检查通过就标未完成；衍生做完后平台放回待检查；管理者再确认完成", async () => {
    const root = project();
    const origin = await add(root, { type: "FEAT", title: "整表重导" });
    await submit(root, origin);
    // 复检时发现的后续活，写清从哪条来
    const derived = await add(root, {
      type: "BUG",
      title: "重导不可重现",
      from: origin,
    });
    const { tasks } = await readOpenLedger(root);
    expect(tasks.find((task) => task.id === derived)?.from).toBe(origin);

    const verdict = await run(reviewer(root), {
      action: "verdict",
      taskId: origin,
      result: "pass",
      reason: "主体没问题",
    });
    expect(verdict.json["status"]).toBe("incomplete");
    expect(verdict.json["waitingFor"]).toEqual([`${derived}（todo）`]);
    expect(await statusOf(root, origin)).toBe("incomplete");

    // 未完成时管理者也结束不了
    const early = await run(manager(root), { action: "close", taskId: origin });
    expect(early.json["status"]).toBe("incomplete");
    expect(await statusOf(root, origin)).toBe("incomplete");

    // 衍生任务做完、结掉 → 原任务回到待检查，等管理者确认
    await submit(root, derived, "w2");
    await run(reviewer(root), { action: "verdict", taskId: derived, result: "pass", reason: "好" });
    await run(manager(root), { action: "close", taskId: derived });
    expect(await statusOf(root, origin)).toBe("submitted");
    const closed = await run(manager(root), { action: "close", taskId: origin });
    expect(closed.json["status"]).toBe("done");
  });

  it("detach 写理由把衍生任务拆出去，原任务就能结束；两边时间线都记一笔", async () => {
    const root = project();
    const origin = await add(root, { type: "FEAT", title: "营地告示板" });
    await submit(root, origin);
    const derived = await add(root, { type: "BUG", title: "告示板字库缺字", from: origin });
    await run(reviewer(root), {
      action: "verdict",
      taskId: origin,
      result: "pass",
      reason: "可以",
    });
    expect((await run(manager(root), { action: "detach", taskId: derived })).error).toBe(true);
    await run(manager(root), { action: "detach", taskId: derived, reason: "字库另开一期补" });
    expect(await statusOf(root, origin)).toBe("submitted");
    const done = await run(manager(root), { action: "close", taskId: origin });
    expect(done.json["status"]).toBe("done");
    const { tasks } = await readOpenLedger(root);
    const left = tasks.find((task) => task.id === derived);
    expect(left?.from).toBeUndefined();
    expect(left?.events.at(-1)?.note).toContain("字库另开一期补");
  });

  it("衍生任务不受「只拆一层」限制：子任务的后续活用 from 挂上去", async () => {
    const root = project();
    const parent = await add(root, { type: "FEAT", title: "第二章" });
    const split = await run(manager(root), {
      action: "split",
      parentId: parent,
      subtasks: [
        { title: "C1", acceptance: "a" },
        { title: "C2", acceptance: "b" },
      ],
    });
    const kid = (split.json["created"] as { id: string }[])[0]?.id as string;
    const viaParent = await run(manager(root), {
      action: "add",
      type: "BUG",
      title: "C1 返修",
      acceptance: "x",
      parentId: kid,
    });
    expect(viaParent.error).toBe(true);
    expect(viaParent.text).toContain("from");
    const viaFrom = await run(manager(root), {
      action: "add",
      type: "BUG",
      title: "C1 返修",
      acceptance: "x",
      from: kid,
    });
    expect(viaFrom.error).toBe(false);
  });
});

describe("汇总与留意", () => {
  it("子任务一条完成、一条待做：大任务显示待做，不再是没人在做的进行中", async () => {
    const root = project();
    const parent = await add(root, { type: "FEAT", title: "并行开发规矩" });
    const split = await run(manager(root), {
      action: "split",
      parentId: parent,
      subtasks: [
        { title: "工具", acceptance: "a" },
        { title: "合并", acceptance: "b" },
      ],
    });
    const [first] = (split.json["created"] as { id: string }[]).map((item) => item.id);
    await submit(root, first as string);
    expect(await statusOf(root, parent)).toBe("doing");
    await run(reviewer(root), { action: "verdict", taskId: first, result: "pass", reason: "好" });
    await run(manager(root), { action: "close", taskId: first });
    expect(await statusOf(root, parent)).toBe("todo");
  });

  it("开发中、负责窗口不在了：list 标没人在做；48 小时没动：标很久没动", async () => {
    const root = project();
    const gone = await add(root, { type: "FEAT", title: "没人管的" });
    const slow = await add(root, { type: "FEAT", title: "慢慢做的", force: true });
    await run(manager(root), { action: "assign", taskId: gone, windowId: "w1" });
    await run(manager(root), { action: "assign", taskId: slow, windowId: "w2" });
    running = new Set(["w2"]);
    clock += TASK_STALE_MS + 3_600_000;
    const listed = await run(manager(root), { action: "list" });
    const rows = listed.json["tasks"] as { id: string; attention?: string }[];
    expect(rows.find((row) => row.id === gone)?.attention).toContain("没人在做");
    expect(rows.find((row) => row.id === slow)?.attention).toContain("很久没动");
    running = new Set(["w1", "w2"]);
  });

  it("名下的任务：暂停的不算", async () => {
    const root = project();
    const a = await add(root, { type: "FEAT", title: "甲" });
    const b = await add(root, { type: "BUG", title: "乙" });
    await run(manager(root), { action: "assign", taskId: a, windowId: "w1" });
    await run(manager(root), { action: "assign", taskId: b, windowId: "w1" });
    await run(manager(root), { action: "pause", taskId: b, reason: "先放一放" });
    expect((await openTasksAssignedTo(root, "w1")).map((task) => task.id)).toEqual([a]);
  });
});

describe("补挂衍生任务（link）", () => {
  it("已有任务挂到还没结束的原任务：两边时间线都记，原任务从此被挡住", async () => {
    const root = project();
    const origin = await add(root, { type: "FEAT", title: "整表重导" });
    await submit(root, origin);
    const later = await add(root, { type: "BUG", title: "重导不可重现" });
    const linked = await run(manager(root), {
      action: "link",
      taskId: later,
      from: origin,
      reason: "复检时发现的",
    });
    expect(linked.json).toMatchObject({ taskId: later, from: origin, originStatus: "submitted" });
    const { tasks } = await readOpenLedger(root);
    expect(tasks.find((task) => task.id === later)?.from).toBe(origin);
    expect(tasks.find((task) => task.id === origin)?.events.at(-1)?.note).toContain(later);
    const verdict = await run(reviewer(root), {
      action: "verdict",
      taskId: origin,
      result: "pass",
      reason: "好",
    });
    expect(verdict.json["status"]).toBe("incomplete");
  });

  it("原任务已经结束进了归档：只记关系，返回里说明", async () => {
    const root = project();
    const origin = await add(root, { type: "FEAT", title: "营地告示板" });
    await submit(root, origin);
    await run(reviewer(root), { action: "verdict", taskId: origin, result: "pass", reason: "好" });
    await run(manager(root), { action: "close", taskId: origin });
    const later = await add(root, { type: "BUG", title: "告示板缺字" });
    const linked = await run(manager(root), { action: "link", taskId: later, from: origin });
    expect(linked.json["originStatus"]).toBe("done");
    expect(linked.json["note"]).toContain("只记关系");
  });

  it("挂自己、挂成一圈、挂不存在的、已经有 from 的都拒", async () => {
    const root = project();
    const a = await add(root, { type: "FEAT", title: "甲" });
    const b = await add(root, { type: "BUG", title: "乙", from: a });
    expect((await run(manager(root), { action: "link", taskId: a, from: a })).error).toBe(true);
    const loop = await run(manager(root), { action: "link", taskId: a, from: b });
    expect(loop.error).toBe(true);
    expect(loop.text).toContain("不能反过来挂");
    expect((await run(manager(root), { action: "link", taskId: a, from: "FEAT-999" })).error).toBe(
      true,
    );
    const c = await add(root, { type: "RES", title: "丙" });
    const twice = await run(manager(root), { action: "link", taskId: b, from: c });
    expect(twice.error).toBe(true);
    expect(twice.text).toContain("detach");
  });
});
