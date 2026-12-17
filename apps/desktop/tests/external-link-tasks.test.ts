/**
 * 外链第三期：任务队列（派给外链、领取、租期收回、回报、写权限开关）。
 * 用真的临时项目目录和真的账本存储，不碰用户目录、不启动任何外部软件。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyLinkReport,
  claimFrom,
  claimNextLinkTask,
  LINK_LEASE_MS,
  normalizeLinkReport,
  readBrief,
  recycleExpired,
  recycleExpiredLinkTasks,
  waitAndClaimLinkTask,
} from "../src/main/external-links/link-tasks";
import {
  createLinksToolExecutor,
  type EgressRecord,
} from "../src/main/external-links/links-channel";
import type { LedgerTask } from "../src/main/workbench/task-ledger";
import { readOpenLedger, updateLedger } from "../src/main/workbench/task-ledger-store";
import { executeTasksTool, type TaskToolDeps } from "../src/main/workbench/task-tools";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeProject(name = "游戏"): { id: string; name: string; rootPath: string } {
  const rootPath = mkdtempSync(join(tmpdir(), "ffpane-linktasks-"));
  dirs.push(rootPath);
  return { id: name, name, rootPath };
}

const LINK = { id: "antigravity", name: "Antigravity" };
let clock = 10_000;
const now = (): number => clock;

const managerDeps = (allowed: boolean): TaskToolDeps => ({
  now,
  isManagerGranted: (id) => id === "m1",
  describe: async (id) => ({ id, title: `窗口 ${id}`, role: "worker" }),
  linkTasksAllowed: async () => allowed,
});

const manager = (root: string) => ({
  id: "m1",
  title: "管理者",
  role: "manager",
  projectRoot: root,
});

async function addTask(root: string, title: string, extra: Record<string, unknown> = {}) {
  clock += 1;
  const result = await executeTasksTool(
    manager(root),
    { action: "add", type: "FEAT", title, acceptance: "能跑", force: true, ...extra },
    managerDeps(true),
  );
  expect(result.isError).toBeUndefined();
  return (JSON.parse(result.text) as { created: string }).created;
}

async function assignToLink(root: string, taskId: string, allowed = true) {
  clock += 1;
  return await executeTasksTool(
    manager(root),
    { action: "assign", taskId, link: "antigravity" },
    managerDeps(allowed),
  );
}

async function ledger(root: string): Promise<readonly LedgerTask[]> {
  return (await readOpenLedger(root)).tasks;
}

function executor(
  projects: readonly { id: string; name: string; rootPath: string }[],
  allowed: boolean,
  records: EgressRecord[] = [],
) {
  return createLinksToolExecutor({
    listLinks: async () => [],
    listProjects: async () => projects,
    logEgress: (record) => {
      records.push(record);
    },
    now,
    link: LINK,
    tasksAllowed: async () => allowed,
    waitSleep: async (ms) => {
      clock += ms;
    },
  });
}

describe("管理者派给外链", () => {
  it("任务留在待领取，负责人记成外链；没打开开关时提醒管理者", async () => {
    const { rootPath } = makeProject();
    const id = await addTask(rootPath, "修存档");
    const blocked = await assignToLink(rootPath, id, false);
    const parsed = JSON.parse(blocked.text) as { status: string; note?: string };
    expect(parsed.status).toBe("todo");
    expect(parsed.note).toContain("允许");
    const [task] = await ledger(rootPath);
    expect(task?.assignee).toEqual({
      windowId: "link:antigravity",
      title: "Antigravity",
      role: "link",
    });
    expect(task?.status).toBe("todo");
    const allowed = JSON.parse((await assignToLink(rootPath, id, true)).text) as { note?: string };
    expect(allowed.note).toBeUndefined();
  });

  it("不认识的外链、大任务、前置没做完的都拒绝", async () => {
    const { rootPath } = makeProject();
    const first = await addTask(rootPath, "第一步");
    const second = await addTask(rootPath, "第二步", { after: first });
    clock += 1;
    const unknown = await executeTasksTool(
      manager(rootPath),
      { action: "assign", taskId: first, link: "cursor-app" },
      managerDeps(true),
    );
    expect(unknown.isError).toBe(true);
    const waiting = await assignToLink(rootPath, second);
    expect(waiting.isError).toBe(true);
    expect(waiting.text).toContain("第一步");
  });

  it("账本人读视图标出外链在等领取", async () => {
    const { rootPath } = makeProject();
    await assignToLink(rootPath, await addTask(rootPath, "修存档"));
    const { readFile } = await import("node:fs/promises");
    const view = await readFile(join(rootPath, ".ffpane", "tasks", "账本.md"), "utf8");
    expect(view).toContain("外链 Antigravity（等它来领）");
  });
});

describe("领取与租期（纯逻辑）", () => {
  const base = (over: Partial<LedgerTask>): LedgerTask => ({
    id: "t1",
    title: "x",
    detail: "",
    acceptance: "y",
    status: "todo",
    createdAt: 1,
    updatedAt: 1,
    createdBy: { windowId: "m1", title: "管理者", role: "manager" },
    assignee: { windowId: "link:antigravity", title: "Antigravity", role: "link" },
    events: [],
    ...over,
  });

  it("先派先领；派给窗口的、别的外链的不领", () => {
    const tasks = [
      base({ id: "late", updatedAt: 5 }),
      base({ id: "early", updatedAt: 2 }),
      base({
        id: "win",
        updatedAt: 1,
        assignee: { windowId: "w1", title: "执行", role: "worker" },
      }),
      base({
        id: "other",
        updatedAt: 1,
        assignee: { windowId: "link:x", title: "X", role: "link" },
      }),
    ];
    const taken = claimFrom(tasks, LINK, 100);
    expect(taken?.claimed.id).toBe("early");
    expect(taken?.claimed.status).toBe("doing");
    expect(taken?.claimed.lease).toEqual({ claimedAt: 100, expiresAt: 100 + LINK_LEASE_MS });
  });

  it("返工的也能领；doing、blocked、submitted 不领", () => {
    expect(claimFrom([base({ status: "rework" })], LINK, 1)?.claimed.id).toBe("t1");
    for (const status of ["doing", "blocked", "submitted"] as const) {
      expect(claimFrom([base({ status })], LINK, 1)).toBeUndefined();
    }
  });

  it("租期过了收回待领取并记一行；没过期的不动", () => {
    const live = base({ id: "live", status: "doing", lease: { claimedAt: 1, expiresAt: 500 } });
    const dead = base({ id: "dead", status: "doing", lease: { claimedAt: 1, expiresAt: 50 } });
    expect(recycleExpired([live], 100)).toBeUndefined();
    const next = recycleExpired([live, dead], 100);
    const back = next?.find((t) => t.id === "dead");
    expect(back?.status).toBe("todo");
    expect(back?.lease).toBeUndefined();
    expect(back?.events.at(-1)?.note).toContain("收回");
    expect(next?.find((t) => t.id === "live")).toBe(live);
  });
});

describe("回报（纯逻辑）", () => {
  const doing: LedgerTask = {
    id: "t1",
    title: "x",
    detail: "",
    acceptance: "y",
    status: "doing",
    createdAt: 1,
    updatedAt: 1,
    createdBy: { windowId: "m1", title: "管理者", role: "manager" },
    assignee: { windowId: "link:antigravity", title: "Antigravity", role: "link" },
    lease: { claimedAt: 1, expiresAt: 10 },
    events: [],
  };

  it("回报内容截断、去换行、列表限 30 条", () => {
    const report = normalizeLinkReport(
      "done",
      {
        summary: `第一行\n第二行${"长".repeat(2000)}`,
        changedFiles: Array.from({ length: 50 }, (_, i) => `f${i}.ts`),
        remaining: ["", 3, "补测试"],
      },
      5,
    );
    expect(report.summary.includes("\n")).toBe(false);
    expect(report.summary.length).toBe(1000);
    expect(report.changedFiles).toHaveLength(30);
    expect(report.remaining).toEqual(["补测试"]);
  });

  it("progress 续租期；done 进待检查、去掉租期；重复 done 只刷新回报", () => {
    const progress = applyLinkReport(
      [doing],
      "t1",
      LINK,
      normalizeLinkReport("progress", { summary: "一半" }, 100),
    );
    expect(progress.ok && progress.task.lease?.expiresAt).toBe(100 + LINK_LEASE_MS);
    expect(progress.ok && progress.task.status).toBe("doing");
    const done = applyLinkReport(
      [doing],
      "t1",
      LINK,
      normalizeLinkReport("done", { summary: "好了", changedFiles: ["a.ts"] }, 200),
    );
    expect(done.ok && done.task.status).toBe("submitted");
    expect(done.ok && done.task.lease).toBeUndefined();
    expect(done.ok && done.task.linkReport?.changedFiles).toEqual(["a.ts"]);
    if (!done.ok) {
      throw new Error("unreachable");
    }
    const again = applyLinkReport(
      done.tasks,
      "t1",
      LINK,
      normalizeLinkReport("done", { summary: "补一句" }, 300),
    );
    expect(again.ok && again.task.status).toBe("submitted");
    expect(again.ok && again.task.linkReport?.summary).toBe("补一句");
    expect(again.ok && again.task.events.length).toBe(done.task.events.length);
    // 已交检查后再报进度：拒绝
    const late = applyLinkReport(
      done.tasks,
      "t1",
      LINK,
      normalizeLinkReport("progress", { summary: "还在做" }, 400),
    );
    expect(late.ok).toBe(false);
  });

  it("收回后又回报：先补领取再按回报走", () => {
    const back = recycleExpired([doing], 100) ?? [];
    const result = applyLinkReport(
      back,
      "t1",
      LINK,
      normalizeLinkReport("done", { summary: "好了" }, 200),
    );
    expect(result.ok && result.task.status).toBe("submitted");
  });

  it("不是派给这个外链的任务不能回报", () => {
    const other = { ...doing, assignee: { windowId: "w1", title: "执行", role: "worker" } };
    const result = applyLinkReport(
      [other],
      "t1",
      LINK,
      normalizeLinkReport("done", { summary: "x" }, 1),
    );
    expect(result.ok).toBe(false);
  });
});

describe("外链工具（task_next、task_wait、task_report）", () => {
  it("没打开开关：三个工具都拒绝，账本不动", async () => {
    const project = makeProject();
    const id = await addTask(project.rootPath, "修存档");
    await assignToLink(project.rootPath, id);
    const exec = executor([project], false);
    for (const name of ["task_next", "task_wait", "task_report"]) {
      const result = await exec(name, { taskId: id, status: "done", summary: "x" });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("允许");
    }
    expect((await ledger(project.rootPath))[0]?.status).toBe("todo");
  });

  it("完整走一遍：领取 → 报进度 → 交检查；出口日志只记任务号", async () => {
    const project = makeProject();
    const id = await addTask(project.rootPath, "修存档", { detail: "存档丢了" });
    await assignToLink(project.rootPath, id);
    const records: EgressRecord[] = [];
    const exec = executor([project], true, records);

    const next = await exec("task_next", {});
    expect(next.isError).toBeUndefined();
    expect(next.text).toContain(id);
    expect(next.text).toContain("存档丢了");
    expect(next.text).toContain(project.rootPath);
    expect((await ledger(project.rootPath))[0]?.status).toBe("doing");

    expect((await exec("task_next", {})).text).toContain("暂无");

    clock += 1;
    const progress = await exec("task_report", { taskId: id, status: "progress", summary: "一半" });
    expect(progress.text).toContain("租期已续");
    clock += 1;
    const done = await exec("task_report", {
      taskId: id,
      status: "done",
      summary: "修好了",
      changedFiles: ["src/save.ts"],
    });
    expect(done.isError).toBeUndefined();
    const [task] = await ledger(project.rootPath);
    expect(task?.status).toBe("submitted");
    expect(task?.reportedBy?.role).toBe("link");
    expect(task?.linkReport?.changedFiles).toEqual(["src/save.ts"]);

    expect(records.map((r) => r.tool)).toEqual([
      "task_next",
      "task_next",
      "task_report",
      "task_report",
    ]);
    expect(records[0]?.taskId).toBe(id);
    expect(JSON.stringify(records)).not.toContain("存档丢了");
  });

  it("回报格式不对、空说明都拒绝", async () => {
    const project = makeProject();
    const exec = executor([project], true);
    expect(
      (await exec("task_report", { taskId: "t-x", status: "finished", summary: "x" })).isError,
    ).toBe(true);
    expect(
      (await exec("task_report", { taskId: "t-x", status: "done", summary: "  " })).isError,
    ).toBe(true);
    expect(
      (await exec("task_report", { taskId: "t-x", status: "done", summary: "x" })).text,
    ).toContain("没有未完成的任务");
  });

  it("指定项目只领那个项目的；不认识的项目报错", async () => {
    const a = makeProject("甲");
    const b = makeProject("乙");
    await assignToLink(b.rootPath, await addTask(b.rootPath, "乙的活"));
    const exec = executor([a, b], true);
    expect((await exec("task_next", { project: "甲" })).text).toContain("暂无");
    expect((await exec("task_next", { project: "乙" })).text).toContain("乙的活");
    expect((await exec("task_next", { project: "丙" })).isError).toBe(true);
  });

  it("task_wait：到点没有就返回暂无，不写账本", async () => {
    const project = makeProject();
    await addTask(project.rootPath, "没派给外链");
    const before = await ledger(project.rootPath);
    const result = await executor([project], true)("task_wait", { timeoutSec: 3 });
    expect(result.text).toContain("暂无");
    expect(await ledger(project.rootPath)).toEqual(before);
  });

  it("task_wait：等待期间派来的任务会被领走（账本一写就醒）", async () => {
    const project = makeProject();
    const id = await addTask(project.rootPath, "晚点派");
    const realNow = (): number => Date.now();
    const waiting = waitAndClaimLinkTask(async () => [project], LINK, 5000, realNow);
    setTimeout(() => {
      void assignToLink(project.rootPath, id);
    }, 100);
    const started = Date.now();
    const claimed = await waiting;
    expect(claimed?.task.id).toBe(id);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("租期收回（定时器那条路）", () => {
  it("只写有过期任务的项目", async () => {
    const busy = makeProject("甲");
    const idle = makeProject("乙");
    await assignToLink(busy.rootPath, await addTask(busy.rootPath, "会过期"));
    await claimNextLinkTask([busy], LINK, now);
    await updateLedger(idle.rootPath, (open) => ({ tasks: [...open] }), now);
    const { stat } = await import("node:fs/promises");
    const idleFile = join(idle.rootPath, ".ffpane", "tasks", "active.json");
    const idleBefore = (await stat(idleFile)).mtimeMs;

    expect(await recycleExpiredLinkTasks([busy, idle], now)).toBe(0);
    clock += LINK_LEASE_MS + 1;
    expect(await recycleExpiredLinkTasks([busy, idle], now)).toBe(1);
    expect((await ledger(busy.rootPath))[0]?.status).toBe("todo");
    expect((await stat(idleFile)).mtimeMs).toBe(idleBefore);
  });
});

describe("派活说明", () => {
  it("只读 .ffpane/briefs 里的；别处的不带", async () => {
    const { rootPath } = makeProject();
    mkdirSync(join(rootPath, ".ffpane", "briefs"), { recursive: true });
    writeFileSync(join(rootPath, ".ffpane", "briefs", "b.md"), "照这个做");
    writeFileSync(join(rootPath, "secret.md"), "不该发出去");
    expect(await readBrief(rootPath, ".ffpane/briefs/b.md")).toBe("照这个做");
    expect(await readBrief(rootPath, "secret.md")).toBeUndefined();
    expect(await readBrief(rootPath, ".ffpane/briefs/../../secret.md")).toBeUndefined();
    expect(await readBrief(rootPath, undefined)).toBeUndefined();
  });
});
