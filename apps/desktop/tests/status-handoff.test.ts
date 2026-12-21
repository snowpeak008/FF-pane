/**
 * T10.19：近况覆盖、四行不齐不叫醒、消息不含详细记录全文、路径必须在 briefs 内。
 * T11.0b：四行不齐时报错，说清哪一行，附模板；监管者写近况时就检查。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkbenchAuthNode } from "@ff-pane/core";
import type { WorkbenchRole } from "@ff-pane/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeBriefFile, writeStatusFile } from "../src/main/workbench/brief-files";
import {
  executeWorkbenchTool,
  resetToolCallBuckets,
  type ToolWindowView,
  type WorkbenchToolDeps,
} from "../src/main/workbench/mcp-tools";
import { createNamedLocks } from "../src/main/workbench/named-locks";
import {
  buildSupervisorWake,
  parseStatusPage,
  STATUS_TEMPLATE,
} from "../src/main/workbench/status-handoff";
import { readThreadIndex } from "../src/main/workbench/thread-store";

const roots: string[] = [];

const FOUR = ["结论：做完。已跑 lint，通过。", "改了：src/a.ts", "还没做：无", "要决定：无"].join(
  "\n",
);

const DETAIL = "详细记录全文。命令输出 pnpm lint 的整段日志 MARKER-9f3a 不要出现在消息里。";

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-status-"));
  roots.push(dir);
  return dir;
}

beforeEach(() => {
  resetToolCallBuckets();
});

afterEach(() => {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function node(id: string, role: WorkbenchRole, parent?: string): WorkbenchAuthNode {
  return {
    id,
    permission: "edit",
    role,
    openedBy: parent === undefined ? "user" : { windowId: parent },
    ...(parent !== undefined ? { parentWindowId: parent } : {}),
  };
}

function view(
  root: string,
  id: string,
  title: string,
  role: WorkbenchRole,
  parent?: string,
): ToolWindowView {
  return {
    id,
    title,
    projectId: "proj-1",
    projectName: "演示",
    projectRoot: root,
    role,
    permission: "edit",
    running: true,
    openedBy: parent === undefined ? "user" : { windowId: parent },
    sanitizeLocked: false,
    ...(parent !== undefined ? { parentWindowId: parent, parentTitle: "总管" } : {}),
  };
}

function harness(root: string): {
  reminders: { windowId: string; text: string }[];
  deps: WorkbenchToolDeps;
} {
  const views: Record<string, ToolWindowView> = {
    A: view(root, "A", "总管", "manager"),
    S: view(root, "S", "监管", "supervisor", "A"),
    W: view(root, "W", "执行", "worker", "S"),
    M: view(root, "M", "下级管理", "manager", "S"),
  };
  const tree: Record<string, WorkbenchAuthNode> = {
    A: node("A", "manager"),
    S: node("S", "supervisor", "A"),
    W: node("W", "worker", "S"),
    M: node("M", "manager", "S"),
  };
  const reminders: { windowId: string; text: string }[] = [];
  const deps: WorkbenchToolDeps = {
    now: () => 1_700_000_000_000,
    snapshot: () => tree,
    isManagerGranted: (id) => id === "A",
    describe: async (id) => views[id],
    setRole: async () => ({ ok: true, role: "none", delivery: "skipped" }),
    openChild: async () => ({ ok: false, error: "测试里不启动。" }),
    remind: (windowId, textForCount) => {
      reminders.push({ windowId, text: textForCount(1) });
      return "delivered";
    },
    clearReminder: () => undefined,
    publishInbox: () => undefined,
    getCursor: async () => undefined,
    setCursor: async () => undefined,
    readOutput: async () => ({ running: true, status: "运行中", text: "" }),
    readScreen: async () => ({ running: true, status: "运行中", text: "" }),
    closeDescendant: {
      findTerminalId: () => undefined,
      killTerminal: () => undefined,
      dropQueue: () => undefined,
      revokeToken: () => undefined,
      releaseRuntime: () => undefined,
      closeRegistered: () => undefined,
      readLayouts: async () => ({}),
      saveLayout: async () => undefined,
      publishClosed: () => undefined,
    },
    openPanel: () => undefined,
    openCanvas: async () => ({ ok: true as const, relativePath: ".ffpane/canvas/a.png" }),
    reviewCanvasImage: async () => ({ ok: true as const, path: ".ffpane/canvas/a.png" }),
    deleteCanvasFile: async () => ({ ok: true as const, status: "requested" as const }),
    exportCanvasImage: async () => ({ ok: true as const, targetPath: "art/a.png" }),
    searchProjectMemory: async () => [],
    addProjectMemory: async () => undefined,
    setModelEffort: async () => ({ ok: false as const, error: "unused" }),
    locks: createNamedLocks(),
    notifyLockGranted: () => undefined,
    windowState: () => undefined,
    closeSelfLater: () => undefined,
    setPermission: async () => ({ ok: false as const, error: "unused" }),
    nudge: () => "delivered",
    requestDecision: () => ({ id: "d-1" }),
    waitEvents: async () => ({ events: [], inbox: false, stop: false, timedOut: true }),
  };
  return { reminders, deps };
}

async function call(
  deps: WorkbenchToolDeps,
  caller: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean; json?: unknown }> {
  const result = await executeWorkbenchTool(caller, name, args, deps);
  let json: unknown;
  if (result.isError !== true) {
    json = JSON.parse(result.text) as unknown;
  }
  return { text: result.text, isError: result.isError === true, json };
}

describe("监管者交接", () => {
  it("近况覆盖而不是追加", async () => {
    const root = tempDir();
    const first = await writeStatusFile({
      projectRoot: root,
      name: "near.md",
      content: "第一页近况\n",
    });
    const second = await writeStatusFile({
      projectRoot: root,
      name: "near.md",
      content: "第二页\r\n只有这一页",
    });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    const stored = readFileSync(second.absolutePath, "utf8");
    expect(stored).toBe("\uFEFF第二页\n只有这一页\n");
    expect(stored).not.toContain("第一页");
    expect(stored.includes("\r")).toBe(false);

    const { deps } = harness(root);
    const viaTool = await call(deps, "S", "ffpane_write_status", {
      name: "near.md",
      content: FOUR,
    });
    expect(viaTool.isError).toBe(false);
    expect(readFileSync(join(root, ".ffpane", "briefs", "near.md"), "utf8")).toBe(
      `\uFEFF${FOUR}\n`,
    );

    // 别的角色不套四行格式。
    const byManager = await call(deps, "A", "ffpane_write_status", {
      name: "plan.md",
      content: "第三页",
    });
    expect(byManager.isError).toBe(false);
    expect(readFileSync(join(root, ".ffpane", "briefs", "plan.md"), "utf8")).toBe("\uFEFF第三页\n");
  });

  it("换新对话的交接页：最多 4000 字，不套四行格式，写成后通知主进程", async () => {
    const root = tempDir();
    const { deps } = harness(root);
    const written: string[] = [];
    const withHook: WorkbenchToolDeps = {
      ...deps,
      onRotateHandoffWritten: (id) => {
        written.push(id);
      },
    };
    const tooLong = await call(withHook, "S", "ffpane_write_status", {
      name: "交接-S",
      content: "长".repeat(4001),
    });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.text).toContain("4000");
    expect(existsSync(join(root, ".ffpane", "briefs", "交接-S.md"))).toBe(false);
    // 监管者写自己的交接页不要求四行。
    const okay = await call(withHook, "S", "ffpane_write_status", {
      name: "交接-S.md",
      content: "我是监管。手上：盯执行。下一步：等汇报。",
    });
    expect(okay.isError).toBe(false);
    expect(written).toEqual(["S"]);
    // 写别人的交接页、别的页，不算。
    await call(withHook, "A", "ffpane_write_status", { name: "交接-S", content: "x" });
    await call(withHook, "A", "ffpane_write_status", { name: "管理者-近况", content: "x" });
    expect(written).toEqual(["S"]);
  });

  it("开场瘦身 S4：近况最多 2000 字，超了不写，交接页仍按 4000", async () => {
    const root = tempDir();
    const { deps } = harness(root);
    const tooLong = await call(deps, "A", "ffpane_write_status", {
      name: "管理者-近况",
      content: "长".repeat(2001),
    });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.text).toContain("2000");
    expect(tooLong.text).toContain("ffpane_write_brief");
    expect(existsSync(join(root, ".ffpane", "briefs", "管理者-近况.md"))).toBe(false);
    const fits = await call(deps, "A", "ffpane_write_status", {
      name: "管理者-近况",
      content: "长".repeat(2000),
    });
    expect(fits.isError).toBe(false);
    const handoff = await call(deps, "S", "ffpane_write_status", {
      name: "交接-S",
      content: "长".repeat(3000),
    });
    expect(handoff.isError).toBe(false);
  });

  it("T11.0b：监管者写不合格的近况，当场报错、带模板、不写文件", async () => {
    const root = tempDir();
    const { deps } = harness(root);
    const rejected = await call(deps, "S", "ffpane_write_status", {
      name: "near.md",
      content: "各窗口状态：都在忙\n锁/资源：空闲\n问题：无\n建议：继续",
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.text).toContain("第 1 行要以「结论：」开头");
    expect(rejected.text).toContain(STATUS_TEMPLATE);
    expect(existsSync(join(root, ".ffpane", "briefs", "near.md"))).toBe(false);
  });

  it("T11.0b：不合格时说清是哪一行", () => {
    const reasonOf = (text: string): string | undefined => {
      const parsed = parseStatusPage(text);
      return parsed.ok ? undefined : parsed.reason;
    };
    expect(reasonOf("结论：做完；已跑 lint，通过。\n改了：无")).toContain("现在是 2 行");
    expect(reasonOf("结论：已跑 lint，通过。\n改了：无\n还没做：无\n要决定：无")).toContain(
      "第 1 行「结论：」后面要紧跟",
    );
    expect(reasonOf("结论：做完；已跑 lint，通过。\n改动：无\n还没做：无\n要决定：无")).toBe(
      "第 2 行要以「改了：」开头",
    );
    expect(reasonOf("结论：做完。\n改了：无\n还没做：无\n要决定：无")).toContain("要写跑没跑");
    expect(reasonOf(FOUR)).toBeUndefined();
    // 模板自己要能通过。
    expect(parseStatusPage(STATUS_TEMPLATE).ok).toBe(true);
  });

  it("四行不齐不产生叫醒管理者的消息", async () => {
    const root = tempDir();
    const detail = await writeBriefFile({ projectRoot: root, name: "detail.md", content: DETAIL });
    expect(detail.ok).toBe(true);
    if (!detail.ok) {
      return;
    }
    const { deps, reminders } = harness(root);
    const incomplete = await call(deps, "S", "ffpane_report", {
      status: "done",
      summary: `结论：做完了\n改了：src/a.ts\n还没做：无\n要决定：无\n${DETAIL}`,
      briefPath: ".ffpane/briefs/near.md",
      detailPath: detail.relativePath,
    });
    // T11.0b：不再悄悄拦下，报错并说清哪里不对。
    expect(incomplete.isError).toBe(true);
    expect(incomplete.text).toContain("没有送出");
    expect(incomplete.text).toContain("现在是 5 行");
    expect(incomplete.text).toContain(STATUS_TEMPLATE);
    expect(incomplete.text).not.toContain("MARKER-9f3a");
    expect(reminders).toEqual([]);
    expect(await readThreadIndex(root)).toEqual([]);

    const missingRun = buildSupervisorWake({
      statusPath: ".ffpane/briefs/near.md",
      statusText: "结论：做完\n改了：无\n还没做：无\n要决定：无",
      detailText: DETAIL,
    });
    expect(missingRun).toMatchObject({ ok: true, wake: false });
    expect(missingRun).toHaveProperty("reason", expect.stringContaining("要写跑没跑"));
    expect(missingRun).not.toHaveProperty("text");
  });

  it("消息正文不含详细记录全文", async () => {
    const root = tempDir();
    const detail = await writeBriefFile({ projectRoot: root, name: "detail.md", content: DETAIL });
    const status = await writeStatusFile({ projectRoot: root, name: "near.md", content: FOUR });
    expect(detail.ok && status.ok).toBe(true);
    if (!detail.ok || !status.ok) {
      return;
    }
    const wake = buildSupervisorWake({
      statusPath: status.relativePath,
      detailPath: detail.relativePath,
      statusText: FOUR,
      detailText: DETAIL,
    });
    expect(wake.ok && wake.wake).toBe(true);
    if (!wake.ok || !wake.wake) {
      return;
    }
    expect(wake.text).toContain("近况：.ffpane/briefs/near.md");
    expect(wake.text).toContain("详细记录：.ffpane/briefs/detail.md");
    expect(wake.text).toContain("结论：做完。已跑 lint，通过。");
    expect(wake.text).not.toContain(DETAIL);
    expect(wake.text).not.toContain("MARKER-9f3a");

    const { deps, reminders } = harness(root);
    const reported = await call(deps, "S", "ffpane_report", {
      status: "progress",
      summary: FOUR,
      briefPath: status.relativePath,
      detailPath: detail.relativePath,
    });
    expect(reported.isError).toBe(false);
    expect(reported.json).toMatchObject({ status: "done" });
    const records = await readThreadIndex(root);
    expect(records).toHaveLength(1);
    expect(records[0]?.text).toBe(wake.text);
    expect(records[0]?.text).not.toContain(DETAIL);
    expect(JSON.stringify(records)).not.toContain("MARKER-9f3a");
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.text).not.toContain(DETAIL);
    expect(reminders[0]?.text).not.toContain("MARKER-9f3a");
    // 没有 hook 的窗口只带近况四行的摘要，不带详细记录。
    expect(reminders[0]?.text).toContain("摘要");
    expect(reminders[0]?.text).not.toContain("\n");
  });

  it("路径必须在 .ffpane/briefs/ 里", async () => {
    const root = tempDir();
    const outside = await writeStatusFile({
      projectRoot: root,
      name: "../outside.md",
      content: "越界",
    });
    expect(outside.ok).toBe(false);

    for (const statusPath of [
      "README.md",
      "../secret.md",
      ".ffpane/briefs/../x.md",
      "D:/outside/note.md",
    ]) {
      const wake = buildSupervisorWake({ statusPath, statusText: FOUR, detailText: DETAIL });
      expect(wake.ok, statusPath).toBe(false);
      expect(wake).not.toHaveProperty("text");
    }

    const absolute = buildSupervisorWake({
      statusPath: "D:/proj/.ffpane/briefs/near.md",
      statusText: FOUR,
    });
    expect(absolute.ok && absolute.wake).toBe(true);
    if (absolute.ok && absolute.wake) {
      expect(absolute.text.startsWith("近况：.ffpane/briefs/near.md")).toBe(true);
      expect(absolute.text).not.toContain("D:/proj");
    }

    const { deps, reminders } = harness(root);
    const rejected = await call(deps, "S", "ffpane_report", {
      status: "done",
      summary: FOUR,
      briefPath: "README.md",
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.text).toContain(".ffpane/briefs/");
    expect(reminders).toEqual([]);
    expect(await readThreadIndex(root)).toEqual([]);
  });
});
