/**
 * 外链第四期：待领取摘要（角标）、交接与换新对话、出口日志读取和清空。
 * 用真的临时目录和真的账本存储，不碰用户目录、不启动任何外部软件。
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearEgressLog,
  countClaim,
  HANDOFF_NOTE_MAX,
  HANDOFF_SUGGEST_AFTER_CLAIMS,
  LINK_WAIT_STALE_MS,
  readEgressEntries,
  readHandoff,
  readLinkTaskSummary,
  renewalHint,
  saveHandoff,
  summarizeLinkTasks,
} from "../src/main/external-links/link-handoff";
import { createLinksToolExecutor } from "../src/main/external-links/links-channel";
import type { LedgerTask } from "../src/main/workbench/task-ledger";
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

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-handoff-"));
  dirs.push(dir);
  return dir;
}

const LINK = { id: "antigravity" as const, name: "Antigravity" };
let clock = 100_000;
const now = (): number => clock;

function task(over: Partial<LedgerTask>): LedgerTask {
  return {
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
  };
}

describe("待领取摘要（角标）", () => {
  it("没有派给外链的待领取：waiting 为 0，角标不显示", () => {
    const summary = summarizeLinkTasks(
      [task({ assignee: { windowId: "w1", title: "执行", role: "worker" } })],
      LINK,
      true,
      1000,
    );
    expect(summary).toMatchObject({ waiting: 0, inProgress: 0, stale: false });
    expect(summary.oldestWaitingSince).toBeUndefined();
  });

  it("数待领取（含返工）和在做的，记等得最久的那条", () => {
    const summary = summarizeLinkTasks(
      [
        task({ id: "a", status: "todo", updatedAt: 500 }),
        task({ id: "b", status: "rework", updatedAt: 300 }),
        task({ id: "c", status: "doing", updatedAt: 100 }),
        task({ id: "d", status: "submitted", updatedAt: 100 }),
      ],
      LINK,
      true,
      1000,
    );
    expect(summary).toMatchObject({
      waiting: 2,
      inProgress: 1,
      oldestWaitingSince: 300,
      stale: false,
    });
  });

  it("等了超过 10 分钟算久未被领取；开关状态原样带出", () => {
    const summary = summarizeLinkTasks([task({ updatedAt: 0 })], LINK, false, LINK_WAIT_STALE_MS);
    expect(summary.stale).toBe(true);
    expect(summary.allowTasks).toBe(false);
  });

  it("从真账本读：管理者派给外链后能数到", async () => {
    const root = tempDir();
    const deps: TaskToolDeps = {
      now,
      isManagerGranted: () => true,
      describe: async () => undefined,
    };
    const manager = { id: "m1", title: "管理者", role: "manager", projectRoot: root };
    const added = await executeTasksTool(
      manager,
      { action: "add", type: "FEAT", title: "修存档", acceptance: "能跑", force: true },
      deps,
    );
    const id = (JSON.parse(added.text) as { created: string }).created;
    expect((await readLinkTaskSummary(root, LINK, true, clock)).waiting).toBe(0);
    await executeTasksTool(manager, { action: "assign", taskId: id, link: "antigravity" }, deps);
    expect((await readLinkTaskSummary(root, LINK, true, clock)).waiting).toBe(1);
  });
});

describe("交接存储", () => {
  it("没有文件时是空的；计数累加；写交接后计数归零、内容限长、保留换行", async () => {
    const file = join(tempDir(), "sub", "antigravity-handoff.json");
    expect(await readHandoff(file)).toEqual({ v: 1, claimsSinceHandoff: 0 });
    expect(await countClaim(file)).toBe(1);
    expect(await countClaim(file)).toBe(2);
    const saved = await saveHandoff(file, `第一行\n第二行\u0007${"长".repeat(5000)}`, 42);
    expect(saved.claimsSinceHandoff).toBe(0);
    expect(saved.note?.startsWith("第一行\n第二行长")).toBe(true);
    expect(saved.note?.length).toBe(HANDOFF_NOTE_MAX);
    expect((await readHandoff(file)).savedAt).toBe(42);
  });

  it("同时领多个，计数不丢", async () => {
    const file = join(tempDir(), "h.json");
    await Promise.all(Array.from({ length: 5 }, () => countClaim(file)));
    expect((await readHandoff(file)).claimsSinceHandoff).toBe(5);
  });

  it("文件被手改坏了当空的", async () => {
    const file = join(tempDir(), "h.json");
    writeFileSync(file, "{坏的");
    expect((await readHandoff(file)).claimsSinceHandoff).toBe(0);
  });

  it("换新对话的建议：到 8 个才出现", () => {
    expect(renewalHint(HANDOFF_SUGGEST_AFTER_CLAIMS - 1)).toBeUndefined();
    expect(renewalHint(HANDOFF_SUGGEST_AFTER_CLAIMS)).toContain("handoff_save");
  });
});

describe("交接工具（handoff_read、handoff_save）和换新建议", () => {
  function setup(allowed = true) {
    const root = tempDir();
    const data = tempDir();
    const project = { id: "1", name: "游戏", rootPath: root };
    const handoffFile = join(data, "external-links", "antigravity-handoff.json");
    const exec = createLinksToolExecutor({
      listLinks: async () => [],
      listProjects: async () => [project],
      logEgress: () => {},
      now,
      link: LINK,
      tasksAllowed: async () => allowed,
      handoffFile,
    });
    const manager = { id: "m1", title: "管理者", role: "manager", projectRoot: root };
    const deps: TaskToolDeps = {
      now,
      isManagerGranted: () => true,
      describe: async () => undefined,
    };
    const dispatch = async (title: string): Promise<string> => {
      clock += 1;
      const added = await executeTasksTool(
        manager,
        { action: "add", type: "FEAT", title, acceptance: "能跑", force: true },
        deps,
      );
      const id = (JSON.parse(added.text) as { created: string }).created;
      clock += 1;
      await executeTasksTool(manager, { action: "assign", taskId: id, link: "antigravity" }, deps);
      return id;
    };
    return { exec, dispatch, handoffFile };
  }

  it("没打开开关：交接工具也拒绝", async () => {
    const { exec } = setup(false);
    expect((await exec("handoff_read", {})).isError).toBe(true);
    expect((await exec("handoff_save", { note: "x" })).isError).toBe(true);
  });

  it("新对话接上：看到上次交接和手上没回报的任务、待领几条", async () => {
    const { exec, dispatch } = setup();
    expect((await exec("handoff_read", {})).text).toContain("还没有写过交接");
    const first = await dispatch("修存档");
    await dispatch("改菜单");
    await exec("task_next", {});
    clock += 1;
    await exec("task_report", { taskId: first, status: "progress", summary: "改了一半" });
    expect((await exec("handoff_save", { note: "  " })).isError).toBe(true);
    expect((await exec("handoff_save", { note: "存档修到读取部分" })).text).toContain("已保存");

    const read = await exec("handoff_read", {});
    expect(read.text).toContain("存档修到读取部分");
    expect(read.text).toContain(first);
    expect(read.text).toContain("改了一半");
    expect(read.text).toContain("还有 1 个任务等你领");
  });

  it("领够 8 个后，领任务和交检查的结果里建议换新对话；写交接后清零", async () => {
    const { exec, dispatch, handoffFile } = setup();
    let lastNext = "";
    let lastId = "";
    for (let i = 0; i < HANDOFF_SUGGEST_AFTER_CLAIMS; i += 1) {
      lastId = await dispatch(`任务${i}`);
      lastNext = (await exec("task_next", {})).text;
      if (i < HANDOFF_SUGGEST_AFTER_CLAIMS - 1) {
        expect(lastNext).not.toContain("handoff_save");
        clock += 1;
        await exec("task_report", { taskId: lastId, status: "done", summary: "好了" });
      }
    }
    expect(lastNext).toContain("handoff_save");
    clock += 1;
    const done = await exec("task_report", { taskId: lastId, status: "done", summary: "好了" });
    expect(done.text).toContain("handoff_save");
    await exec("handoff_save", { note: "交接" });
    expect((await readHandoff(handoffFile)).claimsSinceHandoff).toBe(0);
    await dispatch("新的");
    expect((await exec("task_next", {})).text).not.toContain("handoff_save");
  });
});

describe("出口日志读取", () => {
  it("新的在前，坏行跳过，限条数；清空连旧文件一起删", async () => {
    const dir = tempDir();
    const file = join(dir, "external-links-egress.log");
    const lines = [
      JSON.stringify({ at: 1, tool: "plan_read", project: "游戏", path: "a.md", bytes: 10 }),
      "不是 JSON",
      JSON.stringify({ at: 2, tool: "task_next", taskId: "t-1", bytes: 20 }),
      JSON.stringify({ tool: "缺时间" }),
      JSON.stringify({ at: 3, tool: "task_report", bytes: 5, error: "没有这个任务" }),
      "",
    ];
    writeFileSync(file, lines.join("\n"));
    writeFileSync(`${file}.1`, "旧的");
    const entries = await readEgressEntries(file);
    expect(entries.map((e) => e.at)).toEqual([3, 2, 1]);
    expect(entries[0]).toEqual({ at: 3, tool: "task_report", bytes: 5, error: "没有这个任务" });
    expect(entries[2]).toMatchObject({ project: "游戏", path: "a.md" });
    expect(await readEgressEntries(file, 2)).toHaveLength(2);

    await clearEgressLog(file);
    expect(await readEgressEntries(file)).toEqual([]);
    await expect(readFile(`${file}.1`, "utf8")).rejects.toThrow();
  });

  it("没有日志文件是空的", async () => {
    expect(await readEgressEntries(join(tempDir(), "none.log"))).toEqual([]);
  });
});
