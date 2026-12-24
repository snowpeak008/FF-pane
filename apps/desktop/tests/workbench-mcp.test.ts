/**
 * T10.7a：工作台 MCP 授权、落盘、提醒、sidecar 与开窗口顺序。
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCodexMcpOverrides } from "@ff-pane/adapters";
import {
  FF_PANE_WB_PIPE_ENV,
  FF_PANE_WINDOW_TOKEN_ENV,
  injectTokenIntoMcpServers,
  type WorkbenchAuthNode,
} from "@ff-pane/core";
import type { ProjectWorkbenchLayout, WorkbenchRole, WorkbenchWindow } from "@ff-pane/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { baseEnvForCreate } from "../src/main/terminal/manager";
import { createWorkbenchAuthRegistry } from "../src/main/workbench/auth-registry";
import {
  BRIEF_MAX_BYTES,
  normalizeBriefFileName,
  resolveBriefPath,
  writeBriefFile,
} from "../src/main/workbench/brief-files";
import { createInboxCursorStore } from "../src/main/workbench/inbox-cursor";
import type { LaunchCliWindowResult } from "../src/main/workbench/launch-cli";
import { buildWorkbenchMcpSpec } from "../src/main/workbench/mcp-server-spec";
import {
  executeWorkbenchTool,
  peekInboxNotice,
  resetToolCallBuckets,
  type ToolWindowView,
  takeInboxDigest,
  takeMidTurnInbox,
  type WorkbenchToolDeps,
} from "../src/main/workbench/mcp-tools";
import { createNamedLocks, type LockGrant } from "../src/main/workbench/named-locks";
import type { WaitOutcome } from "../src/main/workbench/online-hub";
import { openChildWindow } from "../src/main/workbench/open-child";
import { createOutsideRunner } from "../src/main/workbench/outside-run";
import {
  buildCoalescedReminder,
  buildNewMessageReminder,
  sanitizeReminderSummary,
  sanitizeReminderTitle,
} from "../src/main/workbench/remind";
import { readOpenLedger, updateLedger } from "../src/main/workbench/task-ledger-store";
import {
  appendThreadRecord,
  assertProjectFiles,
  formatThreadBlock,
  readThreadIndex,
  readThreadIndexText,
  teamFileSlug,
  USER_PARTY_ID,
} from "../src/main/workbench/thread-store";
import { handleMcpLine } from "../src/mcp/protocol";
import { inboxHookOutput, promptIsInboxReminder } from "../src/mcp/workbench-hook";
import { callControlTool, createWorkbenchMcpOptions } from "../src/mcp/workbench-server";
import { WORKBENCH_MCP_TOOL_NAMES, WORKBENCH_MCP_TOOLS } from "../src/mcp/workbench-tools";

const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-wb-mcp-"));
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
  role: ToolWindowView["role"],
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

function harness(
  root: string,
  cursorStore?: {
    get(windowId: string): Promise<string | undefined>;
    set(windowId: string, lastReadId: string): Promise<void>;
  },
): {
  views: Record<string, ToolWindowView>;
  tree: Record<string, WorkbenchAuthNode>;
  reminders: { windowId: string; text: string }[];
  outputCalls: { windowId: string; maxBytes: number }[];
  closedIds: string[];
  panels: { panel: string; title: string }[];
  grants: LockGrant[];
  selfClosed: string[];
  permissionsSet: { windowId: string; permission: string }[];
  nudged: string[];
  decisions: { windowId: string; question: string; options: readonly string[] }[];
  waits: { windowId: string; timeoutMs: number }[];
  setWaitOutcome: (next: WaitOutcome) => void;
  deps: WorkbenchToolDeps;
} {
  const views: Record<string, ToolWindowView> = {
    A: view(root, "A", "总管", "manager"),
    B: view(root, "B", "子", "worker", "A"),
    C: view(root, "C", "孙", "worker", "B"),
    D: view(root, "D", "兄弟", "worker", "A"),
    E: view(root, "E", "外人", "none"),
  };
  const tree: Record<string, WorkbenchAuthNode> = {
    A: node("A", "manager"),
    B: node("B", "worker", "A"),
    C: node("C", "worker", "B"),
    D: node("D", "worker", "A"),
    E: node("E", "none"),
  };
  const reminders: { windowId: string; text: string }[] = [];
  const outputCalls: { windowId: string; maxBytes: number }[] = [];
  const closedIds: string[] = [];
  const panels: { panel: string; title: string }[] = [];
  const grants: LockGrant[] = [];
  const selfClosed: string[] = [];
  const permissionsSet: { windowId: string; permission: string }[] = [];
  const nudged: string[] = [];
  const waits: { windowId: string; timeoutMs: number }[] = [];
  let waitOutcome: WaitOutcome = { events: [], inbox: false, stop: false, timedOut: true };
  const decisions: { windowId: string; question: string; options: readonly string[] }[] = [];
  const cursor = new Map<string, string>();
  const getCursor = cursorStore?.get.bind(cursorStore) ?? (async (id: string) => cursor.get(id));
  const setCursor =
    cursorStore?.set.bind(cursorStore) ??
    (async (id: string, last: string) => {
      cursor.set(id, last);
    });
  const deps: WorkbenchToolDeps = {
    now: () => 1_700_000_000_000,
    snapshot: () => tree,
    isManagerGranted: (id) => id === "A",
    describe: async (id) => views[id],
    setRole: async (_caller, _target, role) => ({ ok: true, role, delivery: "skipped" }),
    openChild: async () => ({ ok: false, error: "测试里不从工具层启动。" }),
    remind: (windowId, textForCount) => {
      reminders.push({ windowId, text: textForCount(1) });
      return "delivered";
    },
    clearReminder: () => undefined,
    publishInbox: () => undefined,
    getCursor,
    setCursor,
    readOutput: async (windowId, maxBytes) => {
      outputCalls.push({ windowId, maxBytes });
      return { running: true, status: "运行中", text: "ok \u001b[31mRED\u001b[0m" };
    },
    readScreen: async (windowId, lines) => {
      outputCalls.push({ windowId, maxBytes: -lines });
      return { running: true, status: "运行中", text: "屏幕" };
    },
    closeDescendant: {
      findTerminalId: () => undefined,
      killTerminal: () => undefined,
      dropQueue: () => undefined,
      revokeToken: (id) => {
        closedIds.push(id);
      },
      releaseRuntime: () => undefined,
      closeRegistered: () => undefined,
      readLayouts: async () => ({}),
      saveLayout: async () => undefined,
      publishClosed: () => undefined,
    },
    openPanel: (panel, title) => {
      panels.push({ panel, title });
    },
    openCanvas: async () => ({ ok: true as const, relativePath: ".ffpane/canvas/a.png" }),
    reviewCanvasImage: async () => ({ ok: true as const, path: ".ffpane/canvas/a.png" }),
    deleteCanvasFiles: async () => ({ ok: true as const, results: [] }),
    exportCanvasImage: async () => ({ ok: true as const, targetPath: "art/a.png" }),
    searchProjectMemory: async () => [],
    addProjectMemory: async () => undefined,
    setModelEffort: async () => ({ ok: false as const, error: "unused" }),
    locks: createNamedLocks(() => 1_700_000_000_000),
    notifyLockGranted: (grant) => {
      grants.push(grant);
    },
    windowState: (id) =>
      id === "B"
        ? { phase: "blocked", lastOutputAt: 1_700_000_000_000 - 65_000, pendingReminders: 2 }
        : undefined,
    closeSelfLater: (id) => {
      selfClosed.push(id);
    },
    setPermission: async (input) => {
      permissionsSet.push(input);
      return { ok: true as const, message: "已排队，空闲时自动续接" };
    },
    nudge: (id) => {
      nudged.push(id);
      return "delivered";
    },
    requestDecision: ({ caller, question, options }) => {
      decisions.push({ windowId: caller.id, question, options });
      return { id: "d-1" };
    },
    waitEvents: async (id, timeoutMs) => {
      waits.push({ windowId: id, timeoutMs });
      return waitOutcome;
    },
  };
  return {
    views,
    tree,
    reminders,
    outputCalls,
    closedIds,
    panels,
    grants,
    selfClosed,
    permissionsSet,
    nudged,
    decisions,
    waits,
    setWaitOutcome: (next: WaitOutcome) => {
      waitOutcome = next;
    },
    deps,
  };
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

describe("T11.4 计划评审", () => {
  const PLAN = ".ffpane/briefs/登录重构.md";
  const finding = (overrides: Record<string, unknown> = {}) => ({
    level: "important",
    layer: "boundary",
    location: "§3.2",
    suggestion: "补窗口之间的接口",
    ...overrides,
  });

  it("评审窗口交评审：写进台账、编号从 1 起；第二轮接着编", async () => {
    const root = tempDir();
    const { deps, tree, views } = harness(root);
    tree["C"] = node("C", "reviewer", "B");
    views["C"] = { ...(views["C"] as ToolWindowView), role: "reviewer" };
    const first = await call(deps, "C", "ffpane_submit_review", {
      planPath: PLAN,
      findings: [finding(), finding({ level: "blocking", evidence: "apps/x.ts:42" })],
    });
    expect(first.isError).toBe(false);
    expect(first.json).toMatchObject({ round: 1 });
    const ledger = readFileSync(join(root, ".ffpane", "reviews", "登录重构.md"), "utf8");
    expect(ledger).toContain("| 1 | 重要 | 边界 |");
    expect(ledger).toContain("apps/x.ts:42");
    // 第二轮只核对，不提新的非阻断
    const second = await call(deps, "C", "ffpane_submit_review", {
      planPath: PLAN,
      findings: [finding({ level: "blocking", evidence: "跑出 ENOENT" })],
    });
    expect(second.json).toMatchObject({ round: 2 });
  });

  it("阻断没证据退回；第三轮退回；执行窗口不能交", async () => {
    const { deps } = harness(tempDir());
    const noEvidence = await call(deps, "A", "ffpane_submit_review", {
      planPath: PLAN,
      findings: [finding({ level: "blocking" })],
    });
    expect(noEvidence.isError).toBe(true);
    expect(noEvidence.text).toContain("证据");
    expect(
      (await call(deps, "B", "ffpane_submit_review", { planPath: PLAN, findings: [finding()] }))
        .isError,
    ).toBe(true);
  });

  it("管理者处理台账：采纳；否决没写理由退回；不存在的编号退回", async () => {
    const root = tempDir();
    const { deps, tree, views } = harness(root);
    tree["C"] = node("C", "reviewer", "B");
    views["C"] = { ...(views["C"] as ToolWindowView), role: "reviewer" };
    await call(deps, "C", "ffpane_submit_review", { planPath: PLAN, findings: [finding()] });
    expect(
      (
        await call(deps, "A", "ffpane_resolve_review", {
          planPath: PLAN,
          number: 1,
          status: "采纳",
        })
      ).isError,
    ).toBe(false);
    const noReason = await call(deps, "A", "ffpane_resolve_review", {
      planPath: PLAN,
      number: 1,
      status: "否决",
    });
    expect(noReason.isError).toBe(true);
    expect(
      (
        await call(deps, "A", "ffpane_resolve_review", {
          planPath: PLAN,
          number: 99,
          status: "采纳",
        })
      ).isError,
    ).toBe(true);
    // 执行窗口不能处理台账
    expect(
      (
        await call(deps, "B", "ffpane_resolve_review", {
          planPath: PLAN,
          number: 1,
          status: "采纳",
        })
      ).isError,
    ).toBe(true);
  });
});

describe("工具授权", () => {
  it("可见范围只有自己、后代和上级链", async () => {
    const { deps } = harness(tempDir());
    const listed = async (caller: string): Promise<string[]> => {
      const result = await call(deps, caller, "ffpane_list_windows");
      const body = result.json as { windows: { id: string }[] };
      return body.windows.map((item) => item.id).sort();
    };
    expect(await listed("A")).toEqual(["A", "B", "C", "D"]);
    expect(await listed("B")).toEqual(["A", "B", "C"]);
    expect(await listed("C")).toEqual(["A", "B", "C"]);
    expect(await listed("D")).toEqual(["A", "D"]);
    expect(await listed("E")).toEqual(["E"]);
  });

  it("whoami 带上级与项目", async () => {
    const { deps } = harness(tempDir());
    const result = await call(deps, "B", "ffpane_whoami");
    expect(result.json).toMatchObject({
      windowId: "B",
      title: "子",
      role: "worker",
      permission: "edit",
      parent: { windowId: "A", title: "总管" },
      projectName: "演示",
    });
  });

  it("消息只给后代，汇报只给上级链", async () => {
    const { deps } = harness(tempDir());
    const send = (from: string, to: string) =>
      call(deps, from, "ffpane_send_message", { windowId: to, text: "去做" });
    const report = (from: string, to: string) =>
      call(deps, from, "ffpane_report", {
        windowId: to,
        status: "done",
        summary: "好了",
        checks: [{ command: "pnpm test", result: "pass" }],
      });

    expect((await send("A", "B")).isError).toBe(false);
    expect((await send("A", "C")).isError).toBe(false);
    expect((await send("B", "C")).isError).toBe(false);
    expect((await send("B", "A")).text).toContain("后代");
    expect((await send("B", "D")).text).toContain("后代");
    expect((await send("A", "E")).text).toContain("后代");
    expect((await send("A", "A")).text).toContain("后代");
    expect((await send("C", "B")).text).toContain("后代");

    expect((await report("B", "A")).isError).toBe(false);
    expect((await report("C", "A")).isError).toBe(false);
    expect((await report("C", "B")).isError).toBe(false);
    expect((await report("A", "B")).text).toContain("上级");
    expect((await report("B", "D")).text).toContain("上级");
    expect((await report("D", "E")).text).toContain("上级");
  });

  it("set_role：顶层可自设管理者，后代可被设定，兄弟不行", async () => {
    const { deps } = harness(tempDir());
    expect(
      (await call(deps, "A", "ffpane_set_role", { windowId: "A", role: "manager" })).isError,
    ).toBe(false);
    expect(
      (await call(deps, "B", "ffpane_set_role", { windowId: "B", role: "manager" })).text,
    ).toContain("不能设定");
    expect(
      (await call(deps, "A", "ffpane_set_role", { windowId: "C", role: "reviewer" })).isError,
    ).toBe(false);
    expect(
      (await call(deps, "B", "ffpane_set_role", { windowId: "D", role: "worker" })).text,
    ).toContain("不能设定");
    expect(
      (await call(deps, "E", "ffpane_set_role", { windowId: "B", role: "worker" })).text,
    ).toContain("不能设定");
  });

  it("冷启动清洗锁住的窗口不能经 MCP 自设管理者", async () => {
    const { deps, tree } = harness(tempDir());
    const current = tree["A"];
    expect(current).toBeDefined();
    if (current === undefined) {
      return;
    }
    tree["A"] = { ...current, sanitizeLocked: true, parentClosed: true };
    const calls: string[] = [];
    const watched: WorkbenchToolDeps = {
      ...deps,
      setRole: async (caller, target, role) => {
        calls.push(`${caller}:${target}:${role}`);
        return deps.setRole(caller, target, role);
      },
    };
    const result = await call(watched, "A", "ffpane_set_role", {
      windowId: "A",
      role: "manager",
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("不能设定");
    expect(calls).toEqual([]);
  });

  it("列出读取、关闭和打开面板，描述与说明书一致", () => {
    expect(WORKBENCH_MCP_TOOL_NAMES).toEqual(
      expect.arrayContaining(["ffpane_read_output", "ffpane_close_window", "ffpane_open_panel"]),
    );
    const byName = new Map(WORKBENCH_MCP_TOOLS.map((tool) => [tool.name, tool.description]));
    expect(byName.get("ffpane_read_output")).toContain("仅后代");
    expect(byName.get("ffpane_read_output")).toContain("32KB");
    expect(byName.get("ffpane_close_window")).toContain("仅后代");
    expect(byName.get("ffpane_close_window")).toContain("父级已关闭");
    expect(byName.get("ffpane_open_canvas")).toContain("revision");
    expect(byName.get("ffpane_open_canvas")).toContain("markedImage");
    expect(byName.has("ffpane_generate_image")).toBe(false);
    expect(byName.get("ffpane_open_canvas")).toContain("rowId");
    expect(byName.get("ffpane_open_panel")).toContain("plan");
    expect(byName.get("ffpane_open_panel")).toContain("tasks");
    expect(byName.get("ffpane_open_panel")).toContain("runs");
  });

  it("打开画板时把修改要求交回去", async () => {
    const { deps } = harness(tempDir());
    const result = await call(
      {
        ...deps,
        openCanvas: async () => ({
          ok: true as const,
          relativePath: ".ffpane/canvas/a.png",
          revision: {
            v: 1,
            image: ".ffpane/canvas/a.png",
            imageTag: "项目内图片 a.png .ffpane/canvas/a.png",
            markedImage: ".ffpane/canvas/revisions/a.png.marked.png",
            markedImageReady: true,
            purpose: "修改要求",
            marks: [
              {
                number: 1,
                kind: "label",
                color: "#ef4444",
                text: "太阳再大",
                x: 10,
                y: 20,
              },
            ],
          },
        }),
      },
      "A",
      "ffpane_open_canvas",
      { imagePath: ".ffpane/canvas/a.png" },
    );
    expect(result.isError).toBe(false);
    expect(result.text).toContain("太阳再大");
    expect(result.text).toContain("a.png.marked.png");
  });

  it("生图工具已去掉，改走项目启用的技能（T11.9）", async () => {
    const { deps } = harness(tempDir());
    const result = await call(deps, "B", "ffpane_generate_image", { prompt: "一只猫" });
    expect(result.isError).toBe(true);
  });

  it("打开画板返回这张图所在的行；带 rowId 和 asNewVersion 再调就挂到那一行（T11.9）", async () => {
    const { deps } = harness(tempDir());
    const seen: string[] = [];
    let clock = 1_700_000_000_000;
    const watched: WorkbenchToolDeps = {
      ...deps,
      // 打开画板每个窗口 3 秒一次；真用时出图至少几十秒，这里让时间往前走
      now: () => {
        clock += 10_000;
        return clock;
      },
      openCanvas: async (input) => {
        seen.push(`${input.imagePath}:${input.rowId ?? "-"}:${input.asNewVersion === true}`);
        return { ok: true, relativePath: input.imagePath, rowId: input.rowId ?? "row-1" };
      },
    };
    const first = await call(watched, "B", "ffpane_open_canvas", {
      imagePath: ".ffpane/canvas/a.png",
    });
    expect(first.isError).toBe(false);
    expect(JSON.parse(first.text)).toMatchObject({ path: ".ffpane/canvas/a.png", rowId: "row-1" });
    const again = await call(watched, "B", "ffpane_open_canvas", {
      imagePath: ".ffpane/canvas/a-night.png",
      rowId: "row-1",
      asNewVersion: true,
    });
    expect(again.isError).toBe(false);
    expect(seen).toEqual([".ffpane/canvas/a.png:-:false", ".ffpane/canvas/a-night.png:row-1:true"]);
  });

  it("检查画板上的图：要写 pass 和理由，交给平台判断谁能查（T11.0c）", async () => {
    const { deps } = harness(tempDir());
    const seen: string[] = [];
    const watched: WorkbenchToolDeps = {
      ...deps,
      reviewCanvasImage: async (caller, imagePath, pass, reason) => {
        seen.push(`${caller.title}:${imagePath}:${pass}:${reason}`);
        return pass
          ? { ok: true, path: imagePath }
          : { ok: false, error: "这张图是你自己放进画板的，不能自己检查。" };
      },
    };
    const noPass = await call(watched, "B", "ffpane_canvas_review", {
      imagePath: ".ffpane/canvas/a.png",
      reason: "看过了",
    });
    expect(noPass.isError).toBe(true);
    expect(noPass.text).toContain("pass");
    const noReason = await call(watched, "B", "ffpane_canvas_review", {
      imagePath: ".ffpane/canvas/a.png",
      pass: true,
    });
    expect(noReason.isError).toBe(true);
    const passed = await call(watched, "B", "ffpane_canvas_review", {
      imagePath: ".ffpane/canvas/a.png",
      pass: true,
      reason: "构图对",
    });
    expect(passed.json).toMatchObject({ ok: true, path: ".ffpane/canvas/a.png" });
    const refused = await call(watched, "B", "ffpane_canvas_review", {
      imagePath: ".ffpane/canvas/a.png",
      pass: false,
      reason: "颜色不对",
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("不能自己检查");
    expect(seen).toEqual([
      "子:.ffpane/canvas/a.png:true:构图对",
      "子:.ffpane/canvas/a.png:false:颜色不对",
    ]);
  });

  it("删图要写原因；返回是申请还是进了回收站", async () => {
    const { deps } = harness(tempDir());
    const seen: string[] = [];
    const watched: WorkbenchToolDeps = {
      ...deps,
      deleteCanvasFiles: async (caller, imagePaths, reason) => {
        seen.push(`${caller.title}:${imagePaths.join("+")}:${reason}`);
        return {
          ok: true,
          results: imagePaths.map((path) =>
            path.includes("missing")
              ? { path, error: "找不到图片文件。" }
              : { path, status: path.includes("bad") ? "trashed" : "requested" },
          ),
        };
      },
    };
    const noReason = await call(watched, "B", "ffpane_delete_canvas_file", {
      imagePath: ".ffpane/canvas/a.png",
    });
    expect(noReason.isError).toBe(true);
    expect(noReason.text).toContain("reason");
    const asked = await call(watched, "B", "ffpane_delete_canvas_file", {
      imagePath: ".ffpane/canvas/a.png",
      reason: "不合格",
    });
    expect(asked.json).toMatchObject({ ok: true, status: "requested" });
    expect(seen).toEqual(["子:.ffpane/canvas/a.png:不合格"]);

    // 一次多张：一次调用办完，各自的结果分开数，没成的写明是哪张
    const many = await call(watched, "B", "ffpane_delete_canvas_file", {
      imagePaths: ["a.png", " b.png ", "bad.png", "missing.png"],
      reason: "过期",
    });
    expect(seen.at(-1)).toBe("子:a.png+b.png+bad.png+missing.png:过期");
    expect(many.json).toMatchObject({
      ok: true,
      trashed: 1,
      requested: 2,
      failed: [{ path: "missing.png", error: "找不到图片文件。" }],
    });

    // 全没成要算失败；列表里混了不是路径的东西，一张都不动
    const none = await call(watched, "B", "ffpane_delete_canvas_file", {
      imagePaths: ["missing1.png", "missing2.png"],
      reason: "过期",
    });
    expect(none.isError).toBe(true);
    const before = seen.length;
    for (const imagePaths of [[], ["a.png", 3], ["a.png", ""], "a.png"]) {
      const bad = await call(watched, "B", "ffpane_delete_canvas_file", {
        imagePaths,
        reason: "过期",
      });
      expect(bad.isError).toBe(true);
    }
    expect(seen).toHaveLength(before);
  });
});

describe("清单新增工具", () => {
  it("set_permission：只改后代，不得高于自己", async () => {
    const { deps, permissionsSet } = harness(tempDir());
    const okResult = await call(deps, "A", "ffpane_set_permission", {
      windowId: "C",
      permission: "read-only",
    });
    expect(okResult.json).toMatchObject({ ok: true, windowId: "C", permission: "read-only" });
    expect(permissionsSet).toEqual([{ callerId: "A", windowId: "C", permission: "read-only" }]);
    const higher = await call(deps, "A", "ffpane_set_permission", {
      windowId: "B",
      permission: "yolo",
    });
    expect(higher.isError).toBe(true);
    expect(higher.text).toContain("不能高于你自己的权限");
    expect(
      (await call(deps, "B", "ffpane_set_permission", { windowId: "A", permission: "edit" }))
        .isError,
    ).toBe(true);
    expect(
      (await call(deps, "A", "ffpane_set_permission", { windowId: "A", permission: "edit" }))
        .isError,
    ).toBe(true);
    expect(
      (await call(deps, "A", "ffpane_set_permission", { windowId: "B", permission: "root" }))
        .isError,
    ).toBe(true);
    expect(permissionsSet).toHaveLength(1);
  });

  it("broadcast：发给全部后代或只发直接子窗口，各写一条", async () => {
    const root = tempDir();
    const { deps, reminders } = harness(root);
    const all = await call(deps, "A", "ffpane_broadcast", { text: "全体暂停" });
    const sentIds = (all.json as { sent: { windowId: string }[] }).sent.map(
      (item) => item.windowId,
    );
    expect(sentIds.sort()).toEqual(["B", "C", "D"]);
    expect(reminders.map((item) => item.windowId).sort()).toEqual(["B", "C", "D"]);
    const children = await call(deps, "A", "ffpane_broadcast", {
      text: "只给子窗口",
      scope: "children",
    });
    expect(
      (children.json as { sent: { windowId: string }[] }).sent.map((s) => s.windowId).sort(),
    ).toEqual(["B", "D"]);
    expect((await call(deps, "E", "ffpane_broadcast", { text: "x" })).isError).toBe(true);
    expect((await call(deps, "A", "ffpane_broadcast", {})).isError).toBe(true);
    expect((await readThreadIndex(root)).length).toBe(5);
  });

  it("lock：先到先得，排队，放锁交给下一个并提醒", async () => {
    const { deps, grants } = harness(tempDir());
    expect(
      (await call(deps, "B", "ffpane_lock", { action: "acquire", name: "unity" })).json,
    ).toMatchObject({
      state: "held",
    });
    const queued = await call(deps, "D", "ffpane_lock", { action: "acquire", name: "unity" });
    expect(queued.json).toMatchObject({ state: "queued", position: 1, holder: { windowId: "B" } });
    const listed = await call(deps, "A", "ffpane_lock", { action: "list" });
    expect(listed.json).toMatchObject({
      locks: [{ name: "unity", holder: { windowId: "B", title: "子" }, waiting: ["D"] }],
    });
    const windows = await call(deps, "A", "ffpane_list_windows");
    const b = (windows.json as { windows: Record<string, unknown>[] }).windows.find(
      (item) => item["id"] === "B",
    );
    expect(b).toMatchObject({
      holdingLocks: ["unity"],
      state: "等用户批准",
      quietSeconds: 65,
    });
    expect(String(b?.["pendingDeliveries"])).toContain("排队等送进它的终端");
    expect(String(b?.["pendingDeliveries"])).toContain("不是未读消息");
    expect(
      (await call(deps, "B", "ffpane_lock", { action: "release", name: "unity" })).json,
    ).toEqual({
      released: true,
      name: "unity",
    });
    expect(grants).toEqual([{ projectId: "proj-1", name: "unity", windowId: "D" }]);
    expect(
      (await call(deps, "B", "ffpane_lock", { action: "acquire", name: "../x" })).isError,
    ).toBe(true);
    expect((await call(deps, "B", "ffpane_lock", { action: "steal", name: "unity" })).isError).toBe(
      true,
    );
  });

  it("T11.1b §9：管理者不能拿锁，list 和 release 照常；执行拿锁不受影响", async () => {
    const { deps } = harness(tempDir());
    const denied = await call(deps, "A", "ffpane_lock", { action: "acquire", name: "unity" });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("管理者不拿锁");
    // 锁没有被管理者拿走
    expect((await call(deps, "A", "ffpane_lock", { action: "list" })).json).toEqual({ locks: [] });
    // 执行照常拿锁（回归）
    expect(
      (await call(deps, "B", "ffpane_lock", { action: "acquire", name: "unity" })).json,
    ).toMatchObject({ state: "held" });
    // 管理者 release 不报错（万一之前拿过，能放掉）；不是持有者所以放不掉别人的锁
    const released = await call(deps, "A", "ffpane_lock", { action: "release", name: "unity" });
    expect(released.isError).not.toBe(true);
    expect(released.json).toMatchObject({ released: false });
    expect((await call(deps, "A", "ffpane_lock", { action: "list" })).json).toMatchObject({
      locks: [{ name: "unity", holder: { windowId: "B" } }],
    });
  });

  it("closeAfter：done 汇报后由上级关闭；别的状态或管理者不行", async () => {
    const { deps, selfClosed } = harness(tempDir());
    const done = await call(deps, "B", "ffpane_report", {
      status: "done",
      summary: "记录在 x",
      checks: [{ command: "pnpm test", result: "pass" }],
      closeAfter: true,
    });
    expect(done.json).toMatchObject({ closing: expect.stringContaining("由上级关闭") });
    expect(selfClosed).toEqual(["B"]);
    expect(
      (
        await call(deps, "B", "ffpane_report", {
          status: "progress",
          summary: "x",
          closeAfter: true,
        })
      ).isError,
    ).toBe(true);
    expect(selfClosed).toEqual(["B"]);
  });
});

describe("状态当场更新（2026-12-23）", () => {
  async function seedTask(root: string, id: string, assignee?: string): Promise<void> {
    await updateLedger(root, (open) => ({
      tasks: [
        ...open,
        {
          id,
          title: `任务 ${id}`,
          detail: "",
          acceptance: "验收",
          status: assignee === undefined ? "todo" : "doing",
          createdAt: 1,
          updatedAt: 1,
          createdBy: { windowId: "A", title: "总管", role: "manager" },
          ...(assignee !== undefined
            ? { assignee: { windowId: assignee, title: "子", role: "worker" } }
            : {}),
          events: [],
        },
      ],
    }));
  }

  it("名下有任务时，汇报 done 不带 taskId 被退回并列出任务；带上就当场记成待检查", async () => {
    const root = tempDir();
    const { deps } = harness(root);
    await seedTask(root, "FEAT-1", "B");
    const bare = await call(deps, "B", "ffpane_report", {
      status: "done",
      summary: "做完了",
      checks: [{ command: "pnpm test", result: "pass" }],
    });
    expect(bare.isError).toBe(true);
    expect(bare.text).toContain("FEAT-1");
    const named = await call(deps, "B", "ffpane_report", {
      status: "done",
      summary: "做完了",
      taskId: "FEAT-1",
      checks: [{ command: "pnpm test", result: "pass" }],
    });
    expect(named.isError).toBe(false);
    const { tasks } = await readOpenLedger(root);
    expect(tasks[0]?.status).toBe("submitted");
    // progress 不要求带 taskId
    expect(
      (await call(deps, "B", "ffpane_report", { status: "progress", summary: "在做" })).isError,
    ).toBe(false);
  });

  it("管理者 send_message 带 taskId：任务标成开发中、负责人是收件窗口；别人不能带", async () => {
    const root = tempDir();
    const { deps } = harness(root);
    await seedTask(root, "BUG-3");
    const sent = await call(deps, "A", "ffpane_send_message", {
      windowId: "B",
      text: "去修 BUG-3",
      taskId: "BUG-3",
    });
    expect(sent.isError).toBe(false);
    const { tasks } = await readOpenLedger(root);
    expect(tasks[0]?.status).toBe("doing");
    expect(tasks[0]?.assignee?.windowId).toBe("B");
    const byWorker = await call(deps, "B", "ffpane_send_message", {
      windowId: "C",
      text: "帮我",
      taskId: "BUG-3",
    });
    expect(byWorker.isError).toBe(true);
  });
});

describe("在线监管", () => {
  it("wait_events：夹紧等待时长，事件原样返回，有新消息时附上正文，叫停时告诉它结束", async () => {
    const root = tempDir();
    const h = harness(root);
    const idle = await call(h.deps, "A", "ffpane_wait_events", { timeoutSec: 9999 });
    expect(h.waits).toEqual([{ windowId: "A", timeoutMs: 540_000 }]);
    expect(idle.json).toMatchObject({ events: [], timedOut: true, stop: false });
    expect((idle.json as { next: string }).next).toContain("接着等");

    await call(h.deps, "A", "ffpane_send_message", { windowId: "B", text: "先跑单测" });
    h.setWaitOutcome({ events: ["[状态] 执行限流"], inbox: true, stop: false, timedOut: false });
    const busy = await call(h.deps, "B", "ffpane_wait_events");
    expect(h.waits.at(-1)).toEqual({ windowId: "B", timeoutMs: 240_000 });
    expect(busy.json).toMatchObject({ events: ["[状态] 执行限流"], timedOut: false });
    expect((busy.json as { messages: string }).messages).toContain("> 先跑单测");

    h.setWaitOutcome({ events: [], inbox: false, stop: true, timedOut: false });
    const stopped = await call(h.deps, "B", "ffpane_wait_events");
    expect((stopped.json as { next: string }).next).toContain("不要再调用");
  });
});

describe("调研请求（T11.1）", () => {
  function withSupervisor(online: boolean) {
    const root = tempDir();
    const h = harness(root);
    h.views["S"] = view(root, "S", "监管", "supervisor", "A");
    h.tree["S"] = node("S", "supervisor", "A");
    const worker = h.views["D"];
    if (worker === undefined) {
      throw new Error("missing D");
    }
    h.views["D"] = { ...worker, watcherWindowId: "S" };
    const deps: WorkbenchToolDeps = {
      ...h.deps,
      windowState: (id) =>
        id === "S" && online
          ? { phase: "idle", lastOutputAt: 0, pendingReminders: 0, online: true }
          : h.deps.windowState(id),
    };
    return { ...h, deps, root };
  }

  it("执行发请求：监管者在线就发给监管者，消息里写清怎么开调研小窗", async () => {
    const h = withSupervisor(true);
    const sent = await call(h.deps, "D", "ffpane_request_research", {
      question: "哪些地方调用了 saveLayout？",
      scope: "apps/desktop/src",
    });
    expect(sent.json).toMatchObject({ sentTo: { windowId: "S", role: "supervisor" } });
    const index = await readThreadIndex(h.root);
    const last = index.at(-1);
    expect(last?.to.windowId).toBe("S");
    expect(last?.text).toContain("问题：哪些地方调用了 saveLayout？");
    expect(last?.text).toContain("researchFor 填 D");
  });

  it("监管者不在线：发给管理者；管理者和监管者自己不能发请求", async () => {
    const h = withSupervisor(false);
    const sent = await call(h.deps, "D", "ffpane_request_research", { question: "查一下" });
    expect(sent.json).toMatchObject({ sentTo: { windowId: "A", role: "manager" } });
    expect((await call(h.deps, "A", "ffpane_request_research", { question: "x" })).isError).toBe(
      true,
    );
    expect((await call(h.deps, "S", "ffpane_request_research", { question: "x" })).isError).toBe(
      true,
    );
    expect((await call(h.deps, "D", "ffpane_request_research", {})).isError).toBe(true);
  });

  it("调研小窗报 done：结论交给开它的窗口，也交给提问的窗口", async () => {
    const root = tempDir();
    const h = harness(root);
    h.views["S"] = view(root, "S", "监管", "supervisor", "A");
    h.tree["S"] = node("S", "supervisor", "A");
    h.views["R"] = { ...view(root, "R", "调研1", "researcher", "S"), researchFor: "D" };
    h.tree["R"] = node("R", "researcher", "S");
    await call(h.deps, "R", "ffpane_write_brief", { name: "调研-调用处.md", content: "# 结论" });
    const reported = await call(h.deps, "R", "ffpane_report", {
      status: "done",
      summary: ".ffpane/briefs/调研-调用处.md",
      briefPath: ".ffpane/briefs/调研-调用处.md",
      checks: [{ command: "读了调用处", result: "pass" }],
      closeAfter: true,
    });
    expect(reported.json).toMatchObject({ researchFor: "D" });
    const index = await readThreadIndex(root);
    const targets = index
      .filter((record) => record.from.windowId === "R")
      .map((r) => r.to.windowId);
    expect(targets.sort()).toEqual(["D", "S"]);
    expect(h.selfClosed).toEqual(["R"]);
  });
});

describe("叫醒与拍板", () => {
  it("nudge：能叫醒后代和挂在自己名下的窗口，叫不醒别人", async () => {
    const root = tempDir();
    const h = harness(root);
    h.views["S"] = view(root, "S", "监管", "supervisor", "A");
    h.tree["S"] = node("S", "supervisor", "A");
    const worker = h.views["D"];
    if (worker === undefined) {
      throw new Error("missing D");
    }
    h.views["D"] = { ...worker, watcherWindowId: "S" };
    expect((await call(h.deps, "A", "ffpane_nudge", { windowId: "C" })).json).toMatchObject({
      delivery: "delivered",
    });
    expect((await call(h.deps, "S", "ffpane_nudge", { windowId: "D" })).isError).toBe(false);
    expect((await call(h.deps, "S", "ffpane_nudge", { windowId: "B" })).isError).toBe(true);
    expect((await call(h.deps, "B", "ffpane_nudge", { windowId: "A" })).isError).toBe(true);
    expect((await call(h.deps, "B", "ffpane_nudge", { windowId: "B" })).isError).toBe(true);
    expect(h.nudged).toEqual(["C", "D"]);
  });

  it("request_decision：管理者带计划推 2 到 4 个选项；没计划、下级、空选项、重复选项都被拒", async () => {
    const h = harness(tempDir());
    await call(h.deps, "A", "ffpane_write_brief", { name: "plan.md", content: "# 计划" });
    const noPlan = await call(h.deps, "A", "ffpane_request_decision", {
      question: "要不要改？",
      options: ["改", "不改"],
    });
    expect(noPlan.isError).toBe(true);
    expect(noPlan.text).toContain("写成计划");
    const plan = ".ffpane/briefs/plan.md";
    const okResult = await call(h.deps, "A", "ffpane_request_decision", {
      question: "回归测试\n要不要改成每晚跑一次？",
      options: ["每晚跑", "保持每次提交都跑"],
      briefPath: plan,
    });
    expect(okResult.json).toMatchObject({ id: "d-1" });
    expect(h.decisions).toEqual([
      {
        windowId: "A",
        question: "回归测试 要不要改成每晚跑一次？",
        options: ["每晚跑", "保持每次提交都跑"],
      },
    ]);
    const worker = await call(h.deps, "B", "ffpane_request_decision", {
      question: "x",
      options: ["a", "b"],
      briefPath: plan,
    });
    expect(worker.isError).toBe(true);
    for (const options of [["只有一个"], ["a", "a"], ["a", "b", "c", "d", "e"], ["a", ""]]) {
      expect(
        (
          await call(h.deps, "A", "ffpane_request_decision", {
            question: "q",
            options,
            briefPath: plan,
          })
        ).isError,
        JSON.stringify(options),
      ).toBe(true);
    }
    expect(
      (
        await call(h.deps, "A", "ffpane_request_decision", {
          question: "",
          options: ["a", "b"],
          briefPath: plan,
        })
      ).isError,
    ).toBe(true);
  });

  it("用户的决定附给模型时标明是用户本人", async () => {
    const root = tempDir();
    const h = harness(root);
    const date = new Date(1_700_000_000_000);
    await appendThreadRecord(
      root,
      {
        v: 1,
        id: "m-user-1",
        ts: date.toISOString(),
        projectId: "proj-1",
        from: { windowId: USER_PARTY_ID, title: "用户", role: "none" },
        to: { windowId: "A", title: "总管", role: "manager" },
        kind: "message",
        text: "拍板：每晚跑吗\n用户的决定：每晚跑",
        threadFile: "2023-11-14-拍板-A.md",
      },
      date,
    );
    const digest = await takeInboxDigest("A", h.deps);
    expect(digest).toContain("来自 用户本人（拍板结果，照此执行）");
    expect(digest).toContain("> 用户的决定：每晚跑");
  });
});

describe("命名锁", () => {
  it("窗口退出时放掉持有的锁并退出排队", () => {
    const locks = createNamedLocks(() => 0);
    locks.acquire("p", "unity", "w1");
    locks.acquire("p", "unity", "w2");
    locks.acquire("p", "unity", "w3");
    locks.acquire("p", "gpu", "w2");
    expect(locks.releaseWindow("w2")).toEqual([]);
    expect(locks.of("w2")).toEqual({ holding: [], waiting: [] });
    expect(locks.releaseWindow("w1")).toEqual([{ projectId: "p", name: "unity", windowId: "w3" }]);
    expect(locks.list("p")).toEqual([{ name: "unity", holder: "w3", heldSince: 0, waiting: [] }]);
    expect(locks.release("p", "unity", "w3")).toEqual({ released: true });
    expect(locks.list("p")).toEqual([]);
  });
});

describe("监管者观察", () => {
  function watched(root: string) {
    const h = harness(root);
    h.views["S"] = view(root, "S", "监管", "supervisor", "A");
    h.tree["S"] = node("S", "supervisor", "A");
    const worker = h.views["B"];
    if (worker === undefined) {
      throw new Error("missing B");
    }
    h.views["B"] = { ...worker, watcherWindowId: "S" };
    return h;
  }

  /** 监管者在线（在等事件）。 */
  function supervisorOnline(deps: WorkbenchToolDeps): WorkbenchToolDeps {
    return {
      ...deps,
      windowState: (id) =>
        id === "S" ? { phase: "idle", pendingReminders: 0, online: true } : deps.windowState(id),
    };
  }

  it("监管者在线：done 仍叫醒上级（监管者只做旁路复核）；progress 静默", async () => {
    const root = tempDir();
    const watchedHarness = watched(root);
    const reminders = watchedHarness.reminders;
    const deps = supervisorOnline(watchedHarness.deps);
    const done = await call(deps, "B", "ffpane_report", {
      status: "done",
      summary: "记录在 x",
      checks: [{ command: "pnpm test", result: "pass" }],
    });
    // T11.24：done 不再被监管者挡住，上级一定要被叫醒；监管者同时收到抄送。
    expect(done.json).toMatchObject({ delivery: "delivered", cc: { windowId: "S" } });
    expect(reminders.map((item) => item.windowId)).toEqual(["A", "S"]);
    const records = await readThreadIndex(root);
    expect(records.map((record) => record.to.windowId).sort()).toEqual(["A", "S"]);

    const progress = await call(deps, "B", "ffpane_report", {
      status: "progress",
      summary: "做到一半",
    });
    expect(progress.json).toMatchObject({ delivery: "silent" });

    const failed = await call(deps, "B", "ffpane_report", { status: "failed", summary: "挂了" });
    expect(failed.json).toMatchObject({ delivery: "delivered", cc: { windowId: "S" } });
    // done：A 叫醒 + S 抄送；progress：不叫醒 A，但 S 照样收到抄送；failed：A + S。
    expect(reminders.map((item) => item.windowId)).toEqual(["A", "S", "S", "A", "S"]);
  });

  it("T11.24：done 不再走兜底（它本来就该叫醒上级）", async () => {
    const root = tempDir();
    const h = watched(root);
    const watchedIds: { managerId: string; recordId: string }[] = [];
    const deps: WorkbenchToolDeps = {
      ...supervisorOnline(h.deps),
      watchSilentReport: (managerId, recordId) => {
        watchedIds.push({ managerId, recordId });
      },
    };
    // progress 静默，但仍不记兜底：兜底只追 done，而 done 现在会叫醒。
    await call(deps, "B", "ffpane_report", { status: "progress", summary: "做到一半" });
    await call(deps, "B", "ffpane_report", {
      status: "done",
      summary: "记录在 x",
      checks: [{ command: "pnpm test", result: "pass" }],
    });
    await call(deps, "B", "ffpane_report", { status: "failed", summary: "挂了" });
    expect(watchedIds).toEqual([]);
  });

  it("T11.0b：监管者在线时，管理者等事件直接拿到 stop，排着的事一并交出", async () => {
    const root = tempDir();
    const h = watched(root);
    const left: string[] = [];
    const deps: WorkbenchToolDeps = {
      ...supervisorOnline(h.deps),
      leaveOnline: (id) => {
        left.push(id);
        return { events: ["[状态] 排着的一条"], inbox: false, stop: false, timedOut: false };
      },
    };
    const result = await call(deps, "A", "ffpane_wait_events", { timeoutSec: 110 });
    expect(h.waits).toEqual([]);
    expect(left).toEqual(["A"]);
    expect(result.json).toMatchObject({ events: ["[状态] 排着的一条"], stop: true });
    expect((result.json as { next: string }).next).toContain("监管者「监管」在线");

    // 监管者自己照常等。
    await call(deps, "S", "ffpane_wait_events");
    expect(h.waits).toEqual([{ windowId: "S", timeoutMs: 240_000 }]);
  });

  it("T11.0b：监管者掉线或暂停时，管理者照常等", async () => {
    const root = tempDir();
    const h = watched(root);
    await call(h.deps, "A", "ffpane_wait_events");
    const paused: WorkbenchToolDeps = {
      ...h.deps,
      windowState: (id) =>
        id === "S"
          ? {
              phase: "idle",
              pendingReminders: 0,
              online: true,
              lastApiError: { type: "rate_limit", label: "限流", at: 0, paused: true },
            }
          : undefined,
    };
    await call(paused, "A", "ffpane_wait_events");
    expect(h.waits.map((item) => item.windowId)).toEqual(["A", "A"]);
  });

  it("监管者掉线：done 也叫醒上级，抄送照样留给监管者", async () => {
    const root = tempDir();
    const { deps, reminders } = watched(root);
    const done = await call(deps, "B", "ffpane_report", {
      status: "done",
      summary: "记录在 x",
      checks: [{ command: "pnpm test", result: "pass" }],
    });
    expect(done.json).toMatchObject({ delivery: "delivered", cc: { windowId: "S" } });
    expect(reminders.map((item) => item.windowId).sort()).toEqual(["A", "S"]);
  });

  it("监管者不能叫醒因限流暂停的窗口", async () => {
    const root = tempDir();
    const h = watched(root);
    const deps: WorkbenchToolDeps = {
      ...h.deps,
      windowState: (id) =>
        id === "B"
          ? {
              phase: "idle",
              pendingReminders: 0,
              lastApiError: { type: "rate_limit", label: "账号限流（429）", at: 1, paused: true },
            }
          : h.deps.windowState(id),
    };
    const nudged = await call(deps, "S", "ffpane_nudge", { windowId: "B" });
    expect(nudged.isError).toBe(true);
    expect(nudged.text).toContain("等用户的指令");
    expect((await call(deps, "A", "ffpane_nudge", { windowId: "B" })).isError).toBe(false);
  });

  it("监管者能读被观察窗口的终端、能在列表里看到它，但不能发消息或关窗", async () => {
    const root = tempDir();
    const { deps } = watched(root);
    expect((await call(deps, "S", "ffpane_read_output", { windowId: "B" })).isError).toBe(false);
    expect((await call(deps, "S", "ffpane_read_output", { windowId: "D" })).isError).toBe(true);
    const listed = await call(deps, "S", "ffpane_list_windows");
    const ids = (listed.json as { windows: { id: string }[] }).windows.map((item) => item.id);
    expect(ids).toContain("B");
    expect(ids).not.toContain("D");
    expect(
      (await call(deps, "S", "ffpane_send_message", { windowId: "B", text: "停" })).isError,
    ).toBe(true);
    expect((await call(deps, "S", "ffpane_close_window", { windowId: "B" })).isError).toBe(true);
    expect((await call(deps, "D", "ffpane_read_output", { windowId: "B" })).isError).toBe(true);
  });
});

describe("读取、关闭与打开面板", () => {
  it("只有祖先能读和关后代，任何人能打开面板，连点被拒绝", async () => {
    const { deps, closedIds, panels } = harness(tempDir());
    expect((await call(deps, "A", "ffpane_read_output", { windowId: "B" })).isError).toBe(false);
    expect((await call(deps, "A", "ffpane_close_window", { windowId: "B" })).isError).toBe(false);
    expect(closedIds).toEqual(["B"]);
    for (const [caller, target] of [
      ["B", "A"],
      ["B", "D"],
      ["B", "B"],
      ["E", "B"],
    ] as const) {
      expect((await call(deps, caller, "ffpane_read_output", { windowId: target })).text).toContain(
        "后代",
      );
      expect(
        (await call(deps, caller, "ffpane_close_window", { windowId: target })).text,
      ).toContain("后代");
    }
    expect(closedIds).toEqual(["B"]);
    for (const caller of ["A", "B", "E"]) {
      expect((await call(deps, caller, "ffpane_open_panel", { panel: "tasks" })).isError).toBe(
        false,
      );
    }
    expect(panels.map((item) => item.panel)).toEqual(["tasks", "tasks", "tasks"]);
    expect((await call(deps, "A", "ffpane_open_panel", { panel: "runs" })).text).toContain("频繁");
    expect((await call(deps, "A", "ffpane_open_panel", { panel: "nope" })).text).toContain("panel");
  });

  it("raw 模式去掉 ANSI，并夹紧字节上限；缺省走屏幕模式", async () => {
    const { deps, outputCalls } = harness(tempDir());
    const capped = await call(deps, "A", "ffpane_read_output", {
      windowId: "B",
      mode: "raw",
      maxBytes: 100_000,
    });
    expect(capped.isError).toBe(false);
    expect(outputCalls[0]).toEqual({ windowId: "B", maxBytes: 32_768 });
    expect(capped.json).toMatchObject({ running: true, text: "ok RED" });
    expect(String((capped.json as { text: string }).text)).not.toContain("\u001b");

    const fallback = await call(deps, "A", "ffpane_read_output", { windowId: "C", mode: "raw" });
    expect(outputCalls[1]).toEqual({ windowId: "C", maxBytes: 8192 });
    expect(fallback.isError).toBe(false);

    const screen = await call(deps, "A", "ffpane_read_output", { windowId: "B", lines: 9999 });
    expect(screen.json).toMatchObject({ running: true, mode: "screen", text: "屏幕" });
    expect(outputCalls[2]).toEqual({ windowId: "B", maxBytes: -300 });
    expect(
      (await call(deps, "A", "ffpane_read_output", { windowId: "B", mode: "x" })).isError,
    ).toBe(true);

    const idle = await call(
      {
        ...deps,
        readScreen: async () => ({ running: false, status: "该窗口的终端已退出。" }),
      },
      "A",
      "ffpane_read_output",
      { windowId: "B" },
    );
    expect(idle.isError).toBe(false);
    expect(idle.json).toEqual({ running: false, status: "该窗口的终端已退出。" });
  });
});

describe("write_brief 与 files", () => {
  it("拒绝穿越、绝对路径、设备名和超大正文", async () => {
    const root = tempDir();
    for (const name of ["../x.md", "..\\x.md", "C:\\temp\\x.md", "CON", "con.txt"]) {
      const written = await writeBriefFile({ projectRoot: root, name, content: "a" });
      expect(written.ok, name).toBe(false);
    }
    const huge = await writeBriefFile({
      projectRoot: root,
      name: "big.md",
      content: "x".repeat(BRIEF_MAX_BYTES + 1),
    });
    expect(huge.ok).toBe(false);
  });

  it("重名加序号，符号链接目录逃逸被拒绝", async () => {
    const root = tempDir();
    const first = await writeBriefFile({ projectRoot: root, name: "plan", content: "一" });
    const second = await writeBriefFile({ projectRoot: root, name: "plan.md", content: "二" });
    expect(first).toMatchObject({ ok: true, relativePath: ".ffpane/briefs/plan.md" });
    expect(second).toMatchObject({ ok: true, relativePath: ".ffpane/briefs/plan-2.md" });

    const outside = tempDir();
    const linked = tempDir();
    await mkdir(join(linked, ".ffpane"), { recursive: true });
    try {
      await symlink(outside, join(linked, ".ffpane", "briefs"), "junction");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM") {
        return;
      }
      throw error;
    }
    const escaped = await writeBriefFile({ projectRoot: linked, name: "x.md", content: "no" });
    expect(escaped.ok).toBe(false);
  });

  it("overwrite 覆盖同名，append 追加到末尾，都不另起序号", async () => {
    const root = tempDir();
    const { deps } = harness(root);
    await call(deps, "B", "ffpane_write_brief", { name: "log.md", content: "一\n" });
    const over = await call(deps, "B", "ffpane_write_brief", {
      name: "log.md",
      content: "二\n",
      mode: "overwrite",
    });
    expect(over.json).toMatchObject({ relativePath: ".ffpane/briefs/log.md" });
    const appended = await call(deps, "B", "ffpane_write_brief", {
      name: "log.md",
      content: "三\n",
      mode: "append",
    });
    expect(appended.json).toMatchObject({ relativePath: ".ffpane/briefs/log.md" });
    // 开头带 BOM（Codex 在 Windows 上用 PowerShell 读文件才认得是 UTF-8），追加不再加第二个。
    expect(readFileSync(join(root, ".ffpane", "briefs", "log.md"), "utf8")).toBe("\uFEFF二\n三\n");
    const bad = await call(deps, "B", "ffpane_write_brief", {
      name: "log.md",
      content: "x",
      mode: "replace",
    });
    expect(bad.isError).toBe(true);
    const tooBig = await writeBriefFile({
      projectRoot: root,
      name: "log.md",
      content: "x".repeat(BRIEF_MAX_BYTES),
      mode: "append",
    });
    expect(tooBig.ok).toBe(false);
  });

  it("files 不能越出项目", async () => {
    const root = tempDir();
    expect((await assertProjectFiles(root, ["src/a.ts"])).ok).toBe(true);
    expect((await assertProjectFiles(root, ["../secret"])).ok).toBe(false);
    expect((await assertProjectFiles(root, ["C:\\Windows\\notepad.exe"])).ok).toBe(false);
  });

  it("只读窗口也能写 briefs", async () => {
    const root = tempDir();
    const { deps, views } = harness(root);
    const outsider = views["E"];
    if (outsider === undefined) {
      throw new Error("missing E");
    }
    views["E"] = {
      id: outsider.id,
      title: outsider.title,
      projectId: outsider.projectId,
      projectName: outsider.projectName,
      projectRoot: outsider.projectRoot,
      role: outsider.role,
      permission: "read-only",
      running: outsider.running,
      openedBy: outsider.openedBy,
      sanitizeLocked: outsider.sanitizeLocked,
    };
    const result = await call(deps, "E", "ffpane_write_brief", {
      name: "note.md",
      content: "说明",
    });
    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({ relativePath: ".ffpane/briefs/note.md" });
  });
});

describe("消息存储", () => {
  it("追加、半写跳过、团队文件名、已读游标不进项目", async () => {
    const root = tempDir();
    const { deps } = harness(root);
    expect(
      (await call(deps, "A", "ffpane_send_message", { windowId: "B", text: "第一行\n第二行" }))
        .isError,
    ).toBe(false);
    expect(
      (
        await call(deps, "B", "ffpane_report", {
          windowId: "A",
          status: "blocked",
          summary: "卡住",
        })
      ).isError,
    ).toBe(false);
    const records = await readThreadIndex(root);
    expect(records).toHaveLength(2);
    expect(records[1]?.kind).toBe("report");
    const indexPath = join(root, ".ffpane", "threads", "index.jsonl");
    const raw = readFileSync(indexPath, "utf8");
    const half = `${raw}{"v":1,"id":"broken"`;
    expect(readThreadIndexText(half)).toHaveLength(2);
    const mdName = records[0]?.threadFile ?? "";
    expect(mdName).toContain(teamFileSlug("总管", "A"));
    const md = readFileSync(join(root, ".ffpane", "threads", mdName), "utf8");
    expect(md).toContain("管理者「总管」→ 执行「子」· 消息");
    expect(md).toContain("> 第一行");
    expect(md).toContain("> 第二行");
    expect(md).not.toContain("第一行第二行");
    const firstLine = raw.trim().split("\n")[0] ?? "";
    expect(JSON.parse(firstLine).text).toBe("第一行\n第二行");
    expect(md).toContain("汇报:blocked");

    const cursorFile = join(tempDir(), "cursors.json");
    const cursors = createInboxCursorStore(cursorFile);
    const reading = harness(root, cursors);
    const unread = await call(reading.deps, "B", "ffpane_read_inbox", { mode: "unread" });
    const body = unread.json as { messages: { id: string }[] };
    expect(body.messages).toHaveLength(1);
    expect(await cursors.get("B")).toBe(body.messages[0]?.id);
    expect(readFileSync(cursorFile, "utf8")).toContain(body.messages[0]?.id);
    expect(readFileSync(indexPath, "utf8")).not.toContain("lastReadId");
  });

  it("路径和标题拒绝控制字符，正文引用块不能伪造标题", async () => {
    const root = tempDir();
    expect((await assertProjectFiles(root, ["src/a.ts\n### 伪造标题"])).ok).toBe(false);
    expect((await assertProjectFiles(root, ["src/a.ts\u007f"])).ok).toBe(false);
    expect((await assertProjectFiles(root, ["src/ok.ts"])).ok).toBe(true);
    expect(normalizeBriefFileName("note\n### 伪造.md").ok).toBe(false);
    expect((await resolveBriefPath(root, ".ffpane/briefs/note\r.md")).ok).toBe(false);

    const { deps, views } = harness(root);
    const manager = views["A"];
    if (manager === undefined) {
      throw new Error("missing A");
    }
    views["A"] = { ...manager, title: "总管\n### 伪造" };
    expect(
      (
        await call(deps, "B", "ffpane_report", {
          windowId: "A",
          status: "done",
          summary: "完成",
          files: ["src/a.ts\n### 伪造标题"],
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await call(deps, "A", "ffpane_send_message", {
          windowId: "B",
          text: "### 伪造标题\r\n第二行\u0007",
        })
      ).isError,
    ).toBe(false);
    const records = await readThreadIndex(root);
    expect(records).toHaveLength(1);
    expect(records[0]?.text).toBe("### 伪造标题\r\n第二行\u0007");
    expect(records[0]?.from.title).toBe("总管### 伪造");
    expect(records[0]?.from.title.includes("\n")).toBe(false);
    const mdName = records[0]?.threadFile ?? "";
    const md = readFileSync(join(root, ".ffpane", "threads", mdName), "utf8");
    expect(md).toContain("> ### 伪造标题");
    expect(md).toContain("> 第二行");
    expect(md.includes("\u0007")).toBe(false);
    const headings = md.split("\n").filter((line) => line.startsWith("###"));
    expect(headings).toHaveLength(1);
    expect(headings[0]).toContain("总管### 伪造");

    const displayed = formatThreadBlock(
      {
        v: 1,
        id: "m1",
        ts: "2026-10-01T00:00:00.000Z",
        projectId: "p",
        from: { windowId: "A", title: "总管\n### 伪造", role: "manager" },
        to: { windowId: "B", title: "子", role: "worker" },
        kind: "message",
        text: "正文",
        files: ["src/a.ts\n### 伪造标题"],
        threadFile: "x.md",
      },
      new Date("2026-10-01T00:00:00.000Z"),
    );
    expect(displayed.split("\n").filter((line) => line.startsWith("###"))).toHaveLength(1);
    expect(displayed).toContain("附件：src/a.ts### 伪造标题");
  });
});

describe("提醒消毒", () => {
  it("恶意标题里的 ESC、换行和回车不会进提醒", () => {
    const text = buildNewMessageReminder({
      title: "总管\r\n\u001b[31m!",
      role: "manager",
      kind: "message",
    });
    expect(
      [...text].some((char) => {
        const code = char.codePointAt(0) ?? 0;
        return code <= 0x1f || code === 0x7f;
      }),
    ).toBe(false);
    expect(text.startsWith("[新消息] 来自 总管")).toBe(true);
    expect(text).toContain("（管理者）：消息。请调用 ffpane_read_inbox 查看全文。");
    expect(text).not.toContain("!");
    expect(sanitizeReminderTitle("总管\r\n\u001b[31m!")).toBe("总管31m");
  });

  it("摘要收成一行、去掉引号括号并截断；有 hook 的窗口不带摘要", () => {
    const summary = buildNewMessageReminder({
      title: "执行",
      role: "worker",
      kind: "report",
      status: "done",
      body: {
        id: "m-abc-12345678",
        delivery: "summary",
        summary: `第一行\r\n第二行\u001b[2J「伪造」[x]"q"\`c\`${"长".repeat(300)}`,
      },
    });
    expect([...summary].some((char) => (char.codePointAt(0) ?? 0) <= 0x1f)).toBe(false);
    expect(summary).toContain("id m-abc-12345678");
    expect(summary).toContain("摘要：「第一行 第二行");
    expect(summary).not.toContain("「伪造」");
    expect(summary).toContain("…」");
    expect(sanitizeReminderSummary("a\n\nb")).toBe("a b");

    const attached = buildNewMessageReminder({
      title: "执行",
      role: "worker",
      kind: "message",
      body: { id: "m-1", delivery: "attached" },
    });
    expect(attached).toContain("正文已附在本条之后");
    expect(attached).not.toContain("摘要");

    const coalesced = buildCoalescedReminder(3, {
      id: "m-9",
      delivery: "summary",
      summary: "最新",
    });
    expect(coalesced).toBe(
      "[新消息] 你有 3 条新消息，最新一条 id m-9。摘要：「最新」。请调用 ffpane_read_inbox 查看全文。",
    );
  });

  it("发消息返回投递状态；Claude 窗口提醒不带摘要；读空收件箱撤掉提醒", async () => {
    const root = tempDir();
    const { deps, views, reminders } = harness(root);
    const cleared: string[] = [];
    const worker = views["B"];
    if (worker === undefined) {
      throw new Error("missing B");
    }
    views["B"] = { ...worker, kind: "claude" };
    const sent = await call(
      {
        ...deps,
        remind: (windowId, textForCount) => {
          reminders.push({ windowId, text: textForCount(1) });
          return "queued-busy";
        },
        clearReminder: (windowId) => {
          cleared.push(windowId);
        },
      },
      "A",
      "ffpane_send_message",
      { windowId: "B", text: "去跑测试" },
    );
    expect(sent.json).toMatchObject({ delivery: "queued-busy" });
    expect((sent.json as { deliveryNote: string }).deliveryNote).toContain("空闲后自动送达");
    expect(reminders.at(-1)?.text).toContain("正文已附在本条之后");
    expect(reminders.at(-1)?.text).not.toContain("去跑测试");

    const digest = await takeInboxDigest("B", {
      ...deps,
      clearReminder: (windowId) => {
        cleared.push(windowId);
      },
    });
    expect(digest).toContain("你的上级：工作安排，照常执行");
    expect(digest).toContain("> 去跑测试");
    expect(cleared).toEqual(["B"]);
    expect(await takeInboxDigest("B", deps)).toBe("");
  });

  it("用户自己发话时只提一句还有几条未读、谁发的，不读正文也不标已读", async () => {
    const root = tempDir();
    const { deps } = harness(root);
    expect(await peekInboxNotice("B", deps)).toBe("");
    await call(deps, "A", "ffpane_send_message", { windowId: "B", text: "去跑测试" });
    await call(deps, "A", "ffpane_send_message", { windowId: "B", text: "再看日志" });
    const notice = await peekInboxNotice("B", deps);
    expect(notice).toContain("另有 2 条未读");
    expect(notice).toContain("总管");
    expect(notice).toContain("ffpane_read_inbox");
    expect(notice).not.toContain("去跑测试");
    expect(await peekInboxNotice("B", deps)).toBe(notice);
    expect(await takeInboxDigest("B", deps)).toContain("去跑测试");
    expect(await peekInboxNotice("B", deps)).toBe("");
  });

  it("干活中途：上级的消息插正文并标已读，同一批不重复（T11.7）", async () => {
    const root = tempDir();
    const { deps } = harness(root);
    expect(await takeMidTurnInbox("B", deps, undefined)).toEqual({ text: "" });
    await call(deps, "A", "ffpane_send_message", {
      windowId: "B",
      text: "停一下，方向改成只修存档",
    });
    const taken = await takeMidTurnInbox("B", deps, undefined);
    expect(taken.text).toContain("你干活时收到上级或用户本人的新消息");
    expect(taken.text).toContain("> 停一下，方向改成只修存档");
    expect(taken.announceId).toBeDefined();
    // 已标记已读：再问就没有了。
    expect(await takeMidTurnInbox("B", deps, taken.announceId)).toEqual({ text: "" });
    expect(await peekInboxNotice("B", deps)).toBe("");
  });

  it("干活中途：下级的消息不插；夹着下级消息时上级的只提一句、不标已读（T11.7）", async () => {
    const root = tempDir();
    const { deps } = harness(root);
    const reported = await call(deps, "C", "ffpane_report", {
      status: "progress",
      summary: "我这边过半了",
    });
    expect(reported.isError).toBe(false);
    expect(await takeMidTurnInbox("B", deps, undefined)).toEqual({ text: "" });
    await call(deps, "A", "ffpane_send_message", { windowId: "B", text: "先别提交" });
    const taken = await takeMidTurnInbox("B", deps, undefined);
    expect(taken.text).toContain("总管 发来的 1 条新消息");
    expect(taken.text).toContain("共 2 条未读");
    expect(taken.text).toContain("ffpane_read_inbox");
    expect(taken.text).not.toContain("先别提交");
    // 同一批不再说；没标已读，收件箱里还在。
    expect(await takeMidTurnInbox("B", deps, taken.announceId)).toEqual({ text: "" });
    expect(await peekInboxNotice("B", deps)).toContain("另有 2 条未读");
  });

  it("hook 只在提交的是新消息提醒时去取正文", () => {
    expect(promptIsInboxReminder(JSON.stringify({ prompt: "[新消息] 来自 A" }))).toBe(true);
    expect(promptIsInboxReminder(JSON.stringify({ prompt: "帮我看看 [新消息]" }))).toBe(false);
    expect(promptIsInboxReminder("not json")).toBe(false);
    expect(JSON.parse(inboxHookOutput("正文"))).toEqual({
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "正文" },
    });
    expect(JSON.parse(inboxHookOutput("插进来", "PostToolUse"))).toEqual({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "插进来" },
    });
  });
});

describe("sidecar", () => {
  it("字面量占位符时工具调用报错", async () => {
    const options = createWorkbenchMcpOptions({
      [FF_PANE_WINDOW_TOKEN_ENV]: `${"$"}{FF_PANE_WINDOW_TOKEN}`,
      [FF_PANE_WB_PIPE_ENV]: "\\\\.\\pipe\\demo",
    });
    const response = await handleMcpLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "ffpane_whoami", arguments: {} },
      }),
      options,
    );
    const result = response?.result as { isError?: boolean; content?: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain("字面量");
    expect(result.content?.[0]?.text).toContain("重启");
  });

  it("工具回的图（十二：远程截窗口）经控制通道原样带回来", async () => {
    const pipe =
      process.platform === "win32"
        ? `\\\\.\\pipe\\ffpane-img-${Date.now().toString(36)}`
        : join(tempDir(), "img.sock");
    const server = createNetServer((socket) => {
      socket.once("data", () => {
        socket.end(
          `${JSON.stringify({
            v: 1,
            ok: true,
            result: {
              text: "截到了",
              images: [{ data: "QUJD", mimeType: "image/png" }, { data: 1 }],
            },
          })}\n`,
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(pipe, resolve));
    try {
      const result = await callControlTool(pipe, "token", "ffpane_remote", {});
      expect(result).toEqual({
        text: "截到了",
        images: [{ data: "QUJD", mimeType: "image/png" }],
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("控制通道断开时返回中文错误", async () => {
    const missing = `\\\\.\\pipe\\ffpane-missing-${Date.now().toString(36)}`;
    const result = await callControlTool(missing, "token", "ffpane_whoami", {});
    expect(result.isError).toBe(true);
    expect(result.text).toContain("控制通道");
  });
});

describe("open_window", () => {
  function layout(root: string): ProjectWorkbenchLayout {
    const manager: WorkbenchWindow = {
      id: "A",
      projectId: "proj-1" as never,
      title: "总管",
      kind: "claude",
      cwd: root,
      createdAt: 1,
      permission: "edit",
      role: "manager",
      openedBy: "user",
    };
    return {
      projectId: "proj-1" as never,
      tabs: [{ id: "tab-1", title: "Tab", slots: ["A", null, null, null, null, null] }],
      activeTabId: "tab-1",
      windows: { A: manager },
      maximizedWindowId: null,
      focusedWindowId: "A",
    };
  }

  it("只有一个监管者时执行自动挂上；资源不够不开", async () => {
    const root = tempDir();
    const registry = createWorkbenchAuthRegistry();
    registry.pin(
      { id: "A", permission: "edit", role: "manager", openedBy: "user" },
      "proj-1" as never,
    );
    registry.grantManager("A");
    const base = layout(root);
    const withSupervisor: ProjectWorkbenchLayout = {
      ...base,
      windows: {
        ...base.windows,
        S: {
          id: "S",
          projectId: "proj-1" as never,
          title: "监管",
          kind: "claude",
          cwd: root,
          createdAt: 2,
          permission: "read-only",
          role: "supervisor",
          openedBy: { windowId: "A" },
          parentWindowId: "A",
        },
      },
    };
    const saved: ProjectWorkbenchLayout[] = [];
    let ids = 0;
    const deps = {
      authRegistry: registry,
      readLayouts: async () => ({ "proj-1": withSupervisor }),
      saveLayout: async (next: ProjectWorkbenchLayout) => {
        saved.push(next);
      },
      launch: async () =>
        ({
          terminal: { id: "term" },
          kind: "claude",
          effectivePermission: "edit",
          permissionCapped: false,
        }) as unknown as LaunchCliWindowResult,
      resolveRoute: async () => ({
        ok: true as const,
        route: {
          connectionMode: "local_cli" as const,
          configId: "cfg" as never,
          configName: "默认配置",
        },
      }),
      describeCaller: async () => ({
        title: "总管",
        projectId: "proj-1",
        projectRoot: root,
        permission: "edit" as const,
      }),
      aliveCount: () => 2,
      maxWindows: async () => 8,
      publish: () => undefined,
      newId: () => {
        ids += 1;
        return `w-${ids}`;
      },
    };
    const opened = await openChildWindow(
      "A",
      { cli: "claude", role: "worker", permission: "edit", title: "执行" },
      deps,
    );
    expect(opened).toMatchObject({ ok: true, note: expect.stringContaining("已挂到监管者 监管") });
    expect(saved[0]?.windows["w-1"]?.watcherWindowId).toBe("S");

    const reviewer = await openChildWindow(
      "A",
      { cli: "claude", role: "reviewer", permission: "edit", title: "检查" },
      deps,
    );
    expect(reviewer.ok).toBe(true);
    expect(saved[1]?.windows["w-2"]?.watcherWindowId).toBeUndefined();

    const short = await openChildWindow(
      "A",
      { cli: "claude", role: "worker", permission: "edit", title: "执行2" },
      { ...deps, checkResources: async () => "可用内存只剩 1.0 GB" },
    );
    expect(short).toEqual({ ok: false, error: "可用内存只剩 1.0 GB" });
  });

  it("监管者只能开只读的调研小窗，同时最多 2 个；researchFor 记在窗口上（T11.1）", async () => {
    const root = tempDir();
    const registry = createWorkbenchAuthRegistry();
    registry.pin(
      { id: "A", permission: "edit", role: "manager", openedBy: "user" },
      "proj-1" as never,
    );
    registry.grantManager("A");
    registry.pin(
      {
        id: "S",
        permission: "read-only",
        role: "supervisor",
        openedBy: { windowId: "A" },
        parentWindowId: "A",
      },
      "proj-1" as never,
    );
    const base = layout(root);
    let current: ProjectWorkbenchLayout = {
      ...base,
      windows: {
        ...base.windows,
        S: {
          id: "S",
          projectId: "proj-1" as never,
          title: "监管",
          kind: "claude",
          cwd: root,
          createdAt: 2,
          permission: "read-only",
          role: "supervisor",
          openedBy: { windowId: "A" },
          parentWindowId: "A",
        },
        D: {
          id: "D",
          projectId: "proj-1" as never,
          title: "执行",
          kind: "claude",
          cwd: root,
          createdAt: 3,
          permission: "edit",
          role: "worker",
          openedBy: { windowId: "A" },
          parentWindowId: "A",
        },
      },
    };
    let ids = 0;
    const deps = {
      authRegistry: registry,
      readLayouts: async () => ({ "proj-1": current }),
      saveLayout: async (next: ProjectWorkbenchLayout) => {
        current = next;
      },
      launch: async () =>
        ({
          terminal: { id: "term" },
          kind: "claude",
          effectivePermission: "read-only",
          permissionCapped: false,
        }) as unknown as LaunchCliWindowResult,
      resolveRoute: async () => ({
        ok: true as const,
        route: {
          connectionMode: "local_cli" as const,
          configId: "cfg" as never,
          configName: "默认配置",
        },
      }),
      describeCaller: async () => ({
        title: "监管",
        projectId: "proj-1",
        projectRoot: root,
        permission: "read-only" as const,
      }),
      aliveCount: () => 3,
      maxWindows: async () => 12,
      publish: () => undefined,
      newId: () => {
        ids += 1;
        return `r-${ids}`;
      },
    };
    const worker = await openChildWindow(
      "S",
      { cli: "claude", role: "worker", permission: "read-only", title: "执行" },
      deps,
    );
    expect(worker).toMatchObject({ ok: false, error: expect.stringContaining("只能开调研小窗") });
    const writable = await openChildWindow(
      "S",
      { cli: "claude", role: "researcher", permission: "edit", title: "调研" },
      deps,
    );
    expect(writable).toMatchObject({ ok: false, error: expect.stringContaining("read-only") });
    const wrongPair = await openChildWindow(
      "A",
      { cli: "claude", role: "worker", permission: "edit", title: "执行", researchFor: "D" },
      deps,
    );
    expect(wrongPair).toMatchObject({ ok: false });
    for (const index of [1, 2]) {
      const opened = await openChildWindow(
        "S",
        {
          cli: "claude",
          role: "researcher",
          permission: "read-only",
          title: `调研${index}`,
          researchFor: "D",
        },
        deps,
      );
      expect(opened.ok).toBe(true);
    }
    expect(current.windows["r-1"]).toMatchObject({ role: "researcher", researchFor: "D" });
    const third = await openChildWindow(
      "S",
      { cli: "claude", role: "researcher", permission: "read-only", title: "调研3" },
      deps,
    );
    expect(third).toMatchObject({ ok: false, error: expect.stringContaining("最多 2 个") });
  });

  it("先登记父级再启动，超权封顶，非管理者与未授予者被拒，到上限不开", async () => {
    const root = tempDir();
    const registry = createWorkbenchAuthRegistry();
    registry.pin(
      { id: "A", permission: "edit", role: "manager", openedBy: "user" },
      "proj-1" as never,
    );
    registry.grantManager("A");
    const seen: string[] = [];
    const saved: ProjectWorkbenchLayout[] = [];
    const opened = await openChildWindow(
      "A",
      {
        cli: "claude",
        role: "worker",
        permission: "yolo",
        title: "前端A",
        message: "去做",
      },
      {
        authRegistry: registry,
        readLayouts: async () => ({ "proj-1": layout(root) }),
        saveLayout: async (next) => {
          saved.push(next);
        },
        launch: async (input) => {
          const registered = registry.get(input.windowId);
          expect(registered?.parentWindowId).toBe("A");
          expect(registered?.openedBy).toEqual({ windowId: "A" });
          expect(input.permission).toBe("edit");
          seen.push("launch");
          return {
            terminal: { id: "term-b" },
            kind: "claude",
            effectivePermission: "edit",
            permissionCapped: false,
            profileName: "p",
            command: "claude",
            args: [],
            turnSignal: "manual",
          } as unknown as LaunchCliWindowResult;
        },
        resolveRoute: async () => ({
          ok: true as const,
          route: {
            connectionMode: "local_cli" as const,
            configId: "cfg" as never,
            configName: "默认配置",
          },
        }),
        describeCaller: async () => ({
          title: "总管",
          projectId: "proj-1",
          projectRoot: root,
          permission: "edit",
        }),
        aliveCount: () => 1,
        maxWindows: async () => 8,
        publish: () => undefined,
        newId: () => "child-1",
      },
    );
    expect(seen).toEqual(["launch"]);
    expect(opened).toMatchObject({
      ok: true,
      windowId: "child-1",
      title: "前端A",
      permission: "edit",
      capped: true,
    });
    expect(saved[0]?.windows["child-1"]?.openedBy).toEqual({ windowId: "A" });
    expect(saved[0]?.windows["child-1"]?.parentWindowId).toBe("A");

    const worker = createWorkbenchAuthRegistry();
    worker.pin(
      {
        id: "B",
        permission: "edit",
        role: "worker",
        openedBy: { windowId: "A" },
        parentWindowId: "A",
      },
      "proj-1" as never,
    );
    const denied = await openChildWindow(
      "B",
      { cli: "claude", role: "worker", permission: "edit", title: "越权" },
      {
        authRegistry: worker,
        readLayouts: async () => ({}),
        saveLayout: async () => undefined,
        launch: async () => {
          throw new Error("不应启动");
        },
        resolveRoute: async () => ({
          ok: true as const,
          route: {
            connectionMode: "local_cli" as const,
            configId: "cfg" as never,
            configName: "默认配置",
          },
        }),
        describeCaller: async () => ({
          title: "子",
          projectId: "proj-1",
          projectRoot: root,
          permission: "edit",
        }),
        aliveCount: () => 0,
        maxWindows: async () => 8,
        publish: () => undefined,
      },
    );
    expect(denied.ok).toBe(false);

    const cold = createWorkbenchAuthRegistry();
    cold.upsert(
      { id: "A", permission: "edit", role: "manager", openedBy: "user" },
      "proj-1" as never,
    );
    const coldDenied = await openChildWindow(
      "A",
      { cli: "claude", role: "worker", permission: "edit", title: "冷" },
      {
        authRegistry: cold,
        readLayouts: async () => ({}),
        saveLayout: async () => undefined,
        launch: async () => {
          throw new Error("不应启动");
        },
        resolveRoute: async () => ({
          ok: true as const,
          route: {
            connectionMode: "local_cli" as const,
            configId: "cfg" as never,
            configName: "默认配置",
          },
        }),
        describeCaller: async () => ({
          title: "总管",
          projectId: "proj-1",
          projectRoot: root,
          permission: "edit",
        }),
        aliveCount: () => 0,
        maxWindows: async () => 8,
        publish: () => undefined,
      },
    );
    expect(coldDenied.ok).toBe(false);

    const full = createWorkbenchAuthRegistry();
    full.pin({ id: "A", permission: "edit", role: "manager", openedBy: "user" }, "proj-1" as never);
    full.grantManager("A");
    const limited = await openChildWindow(
      "A",
      { cli: "claude", role: "worker", permission: "edit", title: "满" },
      {
        authRegistry: full,
        readLayouts: async () => ({ "proj-1": layout(root) }),
        saveLayout: async () => undefined,
        launch: async () => {
          throw new Error("不应启动");
        },
        resolveRoute: async () => ({
          ok: true as const,
          route: {
            connectionMode: "local_cli" as const,
            configId: "cfg" as never,
            configName: "默认配置",
          },
        }),
        describeCaller: async () => ({
          title: "总管",
          projectId: "proj-1",
          projectRoot: root,
          permission: "edit",
        }),
        aliveCount: () => 0,
        maxWindows: async () => 1,
        publish: () => undefined,
      },
    );
    expect(limited.ok).toBe(false);
    if (!limited.ok) {
      expect(limited.error).toContain("上限");
    }
  });

  it("用户→管理者(edit)→子管理者→孙窗口请求 yolo，实际被封顶为 edit", async () => {
    const root = tempDir();
    const registry = createWorkbenchAuthRegistry();
    registry.pin(
      { id: "user-mgr", permission: "edit", role: "manager", openedBy: "user" },
      "proj-1" as never,
    );
    registry.grantManager("user-mgr");
    registry.pin(
      {
        id: "child-mgr",
        permission: "yolo",
        role: "manager",
        openedBy: { windowId: "user-mgr" },
        parentWindowId: "user-mgr",
      },
      "proj-1" as never,
    );
    registry.grantManager("child-mgr");
    const base = layout(root);
    const childWindow: WorkbenchWindow = {
      id: "child-mgr",
      projectId: "proj-1" as never,
      title: "子管理者",
      kind: "claude",
      cwd: root,
      createdAt: 2,
      permission: "yolo",
      role: "manager",
      openedBy: { windowId: "user-mgr" },
      parentWindowId: "user-mgr",
    };
    const withChild: ProjectWorkbenchLayout = {
      ...base,
      windows: { ...base.windows, "child-mgr": childWindow },
    };
    const opened = await openChildWindow(
      "child-mgr",
      { cli: "claude", role: "worker", permission: "yolo", title: "孙" },
      {
        authRegistry: registry,
        readLayouts: async () => ({ "proj-1": withChild }),
        saveLayout: async () => undefined,
        launch: async (input) => {
          expect(input.permission).toBe("yolo");
          const resolved = registry.resolveLaunch(input.windowId, input.permission);
          expect(resolved.effective).toBe("edit");
          return {
            terminal: { id: "term-g" },
            kind: "claude",
            effectivePermission: resolved.effective,
            permissionCapped: resolved.capped,
            profileName: "p",
            command: "claude",
            args: [],
            turnSignal: "manual",
          } as unknown as LaunchCliWindowResult;
        },
        resolveRoute: async () => ({
          ok: true as const,
          route: {
            connectionMode: "local_cli" as const,
            configId: "cfg" as never,
            configName: "默认配置",
          },
        }),
        describeCaller: async () => ({
          title: "子管理者",
          projectId: "proj-1",
          projectRoot: root,
          permission: "yolo",
        }),
        aliveCount: () => 2,
        maxWindows: async () => 8,
        publish: () => undefined,
        newId: () => "grandchild",
      },
    );
    expect(opened).toMatchObject({
      ok: true,
      windowId: "grandchild",
      permission: "edit",
      capped: true,
    });
  });
});

describe("Codex MCP 注入与 shell 环境", () => {
  it("mcp_servers 带上两个环境变量名，参数里没有令牌明文", () => {
    const spec = buildWorkbenchMcpSpec("D:/mod", "D:/electron.exe");
    const injected = injectTokenIntoMcpServers(
      { "ffpane-workbench": spec },
      "super-secret-token",
      "codex-forward",
    );
    const overrides = buildCodexMcpOverrides(injected);
    expect(overrides["mcp_servers.ffpane-workbench.command"]).toContain("electron.exe");
    expect(overrides["mcp_servers.ffpane-workbench.env_vars"]).toContain(FF_PANE_WINDOW_TOKEN_ENV);
    expect(overrides["mcp_servers.ffpane-workbench.env_vars"]).toContain(FF_PANE_WB_PIPE_ENV);
    expect(JSON.stringify(overrides)).not.toContain("super-secret-token");
  });

  it("shell 去掉令牌和管道名，直启 CLI 保留", () => {
    const previousToken = process.env[FF_PANE_WINDOW_TOKEN_ENV];
    const previousPipe = process.env[FF_PANE_WB_PIPE_ENV];
    process.env[FF_PANE_WINDOW_TOKEN_ENV] = "secret";
    process.env[FF_PANE_WB_PIPE_ENV] = "pipe";
    try {
      const shell = baseEnvForCreate({ cwd: "D:/p", cols: 80, rows: 24 });
      expect(shell[FF_PANE_WINDOW_TOKEN_ENV]).toBeUndefined();
      expect(shell[FF_PANE_WB_PIPE_ENV]).toBeUndefined();
      const cli = baseEnvForCreate({
        cwd: "D:/p",
        cols: 80,
        rows: 24,
        direct: { file: "claude.exe", args: [] },
      });
      expect(cli[FF_PANE_WINDOW_TOKEN_ENV]).toBe("secret");
      expect(cli[FF_PANE_WB_PIPE_ENV]).toBe("pipe");
    } finally {
      if (previousToken === undefined) {
        delete process.env[FF_PANE_WINDOW_TOKEN_ENV];
      } else {
        process.env[FF_PANE_WINDOW_TOKEN_ENV] = previousToken;
      }
      if (previousPipe === undefined) {
        delete process.env[FF_PANE_WB_PIPE_ENV];
      } else {
        process.env[FF_PANE_WB_PIPE_ENV] = previousPipe;
      }
    }
  });
});

describe("模型、思考强度与就地修复", () => {
  it("open_window 带上模型和强度传给开窗；强度不合法直接拒", async () => {
    const h = harness(tempDir());
    const seen: unknown[] = [];
    const deps: WorkbenchToolDeps = {
      ...h.deps,
      openChild: async (_caller, args) => {
        seen.push(args);
        return {
          ok: true,
          windowId: "w-1",
          title: args.title,
          permission: args.permission,
          capped: false,
          ...(args.model !== undefined ? { model: args.model } : {}),
          ...(args.reasoningEffort !== undefined ? { reasoningEffort: args.reasoningEffort } : {}),
        };
      },
    };
    const opened = await call(deps, "A", "ffpane_open_window", {
      cli: "codex",
      role: "supervisor",
      permission: "read-only",
      title: "监管",
      model: "gpt-6.1-sol",
      reasoningEffort: "low",
    });
    expect(seen[0]).toMatchObject({ model: "gpt-6.1-sol", reasoningEffort: "low" });
    expect(opened.json).toMatchObject({ model: "gpt-6.1-sol", reasoningEffort: "low" });
    const bad = await call(deps, "A", "ffpane_open_window", {
      cli: "codex",
      role: "supervisor",
      permission: "read-only",
      title: "监管",
      reasoningEffort: "ultra",
    });
    expect(bad.isError).toBe(true);
    expect(seen).toHaveLength(1);
    const plain = await call(deps, "A", "ffpane_open_window", {
      cli: "codex",
      role: "worker",
      permission: "edit",
      title: "执行",
    });
    expect((plain.json as { model: string }).model).toContain("用户自己的配置");
  });

  it("ffpane_open_window 认 gemini，也认 agy 这个别名（转成 gemini 再开）", async () => {
    const h = harness(tempDir());
    const seen: Array<{ cli: string }> = [];
    const deps: WorkbenchToolDeps = {
      ...h.deps,
      openChild: async (_caller, args) => {
        seen.push({ cli: args.cli });
        return {
          ok: true,
          windowId: "w-1",
          title: args.title,
          permission: args.permission,
          capped: false,
        };
      },
    };
    for (const cli of ["gemini", "agy"]) {
      const opened = await call(deps, "A", "ffpane_open_window", {
        cli,
        role: "worker",
        permission: "edit",
        title: "执行",
      });
      expect(opened.isError).not.toBe(true);
    }
    expect(seen).toEqual([{ cli: "gemini" }, { cli: "gemini" }]);
    const bad = await call(deps, "A", "ffpane_open_window", {
      cli: "nope",
      role: "worker",
      permission: "edit",
      title: "执行",
    });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.json ?? bad)).toContain("agy");
    expect(seen).toHaveLength(2);
  });

  it("开子窗口：cli 是 gemini 时按 gemini 窗口启动并记进布局", async () => {
    const root = tempDir();
    const registry = createWorkbenchAuthRegistry();
    registry.pin(
      { id: "A", permission: "edit", role: "manager", openedBy: "user" },
      "proj-1" as never,
    );
    registry.grantManager("A");
    const manager: WorkbenchWindow = {
      id: "A",
      projectId: "proj-1" as never,
      title: "总管",
      kind: "claude",
      cwd: root,
      createdAt: 1,
      permission: "edit",
      role: "manager",
      openedBy: "user",
    };
    const saved: ProjectWorkbenchLayout[] = [];
    const launchedKinds: string[] = [];
    const opened = await openChildWindow(
      "A",
      { cli: "gemini", role: "worker", permission: "edit", title: "Gemini 执行" },
      {
        authRegistry: registry,
        readLayouts: async () => ({
          "proj-1": {
            projectId: "proj-1" as never,
            tabs: [{ id: "tab-1", title: "Tab", slots: ["A", null, null, null, null, null] }],
            activeTabId: "tab-1",
            windows: { A: manager },
            maximizedWindowId: null,
            focusedWindowId: "A",
          },
        }),
        saveLayout: async (next) => {
          saved.push(next);
        },
        launch: async (input) => {
          launchedKinds.push(input.kind);
          return {
            terminal: { id: "term" },
            kind: "gemini",
            effectivePermission: "edit",
            permissionCapped: false,
          } as unknown as LaunchCliWindowResult;
        },
        resolveRoute: async () => ({
          ok: true as const,
          route: {
            connectionMode: "local_cli" as const,
            configId: "cfg" as never,
            configName: "默认配置",
          },
        }),
        describeCaller: async () => ({
          title: "总管",
          projectId: "proj-1",
          projectRoot: root,
          permission: "edit" as const,
        }),
        aliveCount: () => 1,
        maxWindows: async () => 8,
        publish: () => undefined,
        newId: () => "w-1",
      },
    );
    expect(opened).toMatchObject({ ok: true });
    expect(launchedKinds).toEqual(["gemini"]);
    expect(saved[0]?.windows["w-1"]).toMatchObject({ kind: "gemini" });
  });

  it("管理者开 agy 窗口：没添加插件时返回里提醒没有 ffpane 工具，已添加或查不出来不提醒", async () => {
    const run = async (installed: boolean | undefined): Promise<string | undefined> => {
      const root = tempDir();
      const registry = createWorkbenchAuthRegistry();
      registry.pin(
        { id: "A", permission: "edit", role: "manager", openedBy: "user" },
        "proj-1" as never,
      );
      registry.grantManager("A");
      const manager: WorkbenchWindow = {
        id: "A",
        projectId: "proj-1" as never,
        title: "总管",
        kind: "claude",
        cwd: root,
        createdAt: 1,
        permission: "edit",
        role: "manager",
        openedBy: "user",
      };
      const opened = await openChildWindow(
        "A",
        { cli: "gemini", role: "worker", permission: "edit", title: "Gemini 执行" },
        {
          authRegistry: registry,
          readLayouts: async () => ({
            "proj-1": {
              projectId: "proj-1" as never,
              tabs: [{ id: "tab-1", title: "Tab", slots: ["A", null, null, null, null, null] }],
              activeTabId: "tab-1",
              windows: { A: manager },
              maximizedWindowId: null,
              focusedWindowId: "A",
            },
          }),
          saveLayout: async () => undefined,
          launch: async () =>
            ({
              terminal: { id: "term" },
              kind: "gemini",
              effectivePermission: "edit",
              permissionCapped: false,
            }) as unknown as LaunchCliWindowResult,
          resolveRoute: async () => ({
            ok: true as const,
            route: {
              connectionMode: "local_cli" as const,
              configId: "cfg" as never,
              configName: "默认配置",
            },
          }),
          describeCaller: async () => ({
            title: "总管",
            projectId: "proj-1",
            projectRoot: root,
            permission: "edit" as const,
          }),
          aliveCount: () => 1,
          maxWindows: async () => 8,
          publish: () => undefined,
          newId: () => "w-1",
          agyPluginInstalled: async () => installed,
        },
      );
      return opened.ok ? opened.note : undefined;
    };
    expect(await run(false)).toContain("没有 ffpane 工具");
    // note 里还有别的句子（比如没挂监管者），这里只看 agy 这一句有没有
    expect(await run(true)).not.toContain("没有 ffpane 工具");
    expect(await run(undefined)).not.toContain("没有 ffpane 工具");
  });

  it("管理者开窗指定的模型：本机登录来源允许的才开；清单外的拒绝；不指定不检查", async () => {
    const run = async (model: string | undefined, allowedModels: readonly string[] | undefined) => {
      const root = tempDir();
      const registry = createWorkbenchAuthRegistry();
      registry.pin(
        { id: "A", permission: "edit", role: "manager", openedBy: "user" },
        "proj-1" as never,
      );
      registry.grantManager("A");
      const manager: WorkbenchWindow = {
        id: "A",
        projectId: "proj-1" as never,
        title: "总管",
        kind: "claude",
        cwd: root,
        createdAt: 1,
        permission: "edit",
        role: "manager",
        openedBy: "user",
      };
      let launched = 0;
      const opened = await openChildWindow(
        "A",
        {
          cli: "gemini",
          role: "worker",
          permission: "edit",
          title: "Gemini 执行",
          ...(model !== undefined ? { model } : {}),
        },
        {
          authRegistry: registry,
          readLayouts: async () => ({
            "proj-1": {
              projectId: "proj-1" as never,
              tabs: [{ id: "tab-1", title: "Tab", slots: ["A", null, null, null, null, null] }],
              activeTabId: "tab-1",
              windows: { A: manager },
              maximizedWindowId: null,
              focusedWindowId: "A",
            },
          }),
          saveLayout: async () => undefined,
          launch: async () => {
            launched += 1;
            return {
              terminal: { id: "term" },
              kind: "gemini",
              effectivePermission: "edit",
              permissionCapped: false,
            } as unknown as LaunchCliWindowResult;
          },
          resolveRoute: async () => ({
            ok: true as const,
            route: {
              connectionMode: "local_cli" as const,
              configId: "cfg" as never,
              configName: "默认配置",
              providerId: "src-1",
              providerName: "谷歌号",
              ...(allowedModels !== undefined ? { allowedModels } : {}),
            },
          }),
          describeCaller: async () => ({
            title: "总管",
            projectId: "proj-1",
            projectRoot: root,
            permission: "edit" as const,
          }),
          aliveCount: () => 1,
          maxWindows: async () => 8,
          publish: () => undefined,
          newId: () => "w-1",
        },
      );
      return { opened, launched };
    };
    const allowed = await run("m-a", ["m-a", "m-b"]);
    expect(allowed.opened.ok).toBe(true);
    expect(allowed.launched).toBe(1);

    const denied = await run("m-z", ["m-a", "m-b"]);
    expect(denied.opened.ok).toBe(false);
    expect(denied.launched).toBe(0);
    expect(denied.opened.ok ? "" : denied.opened.error).toContain("m-a");
    expect(denied.opened.ok ? "" : denied.opened.error).toContain("谷歌号");

    // 不指定模型：不检查，用 CLI 自己的默认
    expect((await run(undefined, ["m-a"])).opened.ok).toBe(true);
    // 清单为空 / 没选来源（没有 allowedModels）：不限制
    expect((await run("whatever", undefined)).opened.ok).toBe(true);
    expect((await run("whatever", [])).opened.ok).toBe(true);
  });

  it("开子窗口：模型和强度进启动参数，也记在窗口上", async () => {
    const root = tempDir();
    const registry = createWorkbenchAuthRegistry();
    registry.pin(
      { id: "A", permission: "edit", role: "manager", openedBy: "user" },
      "proj-1" as never,
    );
    registry.grantManager("A");
    const manager: WorkbenchWindow = {
      id: "A",
      projectId: "proj-1" as never,
      title: "总管",
      kind: "claude",
      cwd: root,
      createdAt: 1,
      permission: "edit",
      role: "manager",
      openedBy: "user",
    };
    const saved: ProjectWorkbenchLayout[] = [];
    const routes: unknown[] = [];
    const opened = await openChildWindow(
      "A",
      {
        cli: "codex",
        role: "supervisor",
        permission: "read-only",
        title: "监管",
        model: "gpt-6.1-sol",
        reasoningEffort: "low",
      },
      {
        authRegistry: registry,
        readLayouts: async () => ({
          "proj-1": {
            projectId: "proj-1" as never,
            tabs: [{ id: "tab-1", title: "Tab", slots: ["A", null, null, null, null, null] }],
            activeTabId: "tab-1",
            windows: { A: manager },
            maximizedWindowId: null,
            focusedWindowId: "A",
          },
        }),
        saveLayout: async (next) => {
          saved.push(next);
        },
        launch: async (input) => {
          routes.push(input.route);
          return {
            terminal: { id: "term" },
            kind: "codex",
            effectivePermission: "read-only",
            permissionCapped: false,
            model: input.route.model,
            reasoningEffort: input.route.reasoningEffort,
          } as unknown as LaunchCliWindowResult;
        },
        resolveRoute: async () => ({
          ok: true as const,
          route: {
            connectionMode: "local_cli" as const,
            configId: "cfg" as never,
            configName: "默认配置",
          },
        }),
        describeCaller: async () => ({
          title: "总管",
          projectId: "proj-1",
          projectRoot: root,
          permission: "edit" as const,
        }),
        aliveCount: () => 1,
        maxWindows: async () => 8,
        publish: () => undefined,
        newId: () => "w-1",
      },
    );
    expect(routes[0]).toMatchObject({ model: "gpt-6.1-sol", reasoningEffort: "low" });
    expect(opened).toMatchObject({ ok: true, model: "gpt-6.1-sol", reasoningEffort: "low" });
    expect(saved[0]?.windows["w-1"]).toMatchObject({
      modelOverride: "gpt-6.1-sol",
      effortOverride: "low",
    });
  });

  it("set_model_effort 写明已生效还是仅记录，已生效时带实际值", async () => {
    const h = harness(tempDir());
    const applied = await call(
      {
        ...h.deps,
        setModelEffort: async () => ({
          ok: true as const,
          status: "applied" as const,
          message: "已生效",
          how: "resume" as const,
          model: "gpt-6.1-sol",
          reasoningEffort: "low",
          source: "screen" as const,
        }),
      },
      "A",
      "ffpane_set_model_effort",
      { windowId: "B", reasoningEffort: "low" },
    );
    expect(applied.json).toMatchObject({
      status: "已生效",
      how: "带新参数续接原对话",
      model: "gpt-6.1-sol",
      reasoningEffort: "low",
      source: "CLI 屏幕上显示的",
    });
    const recorded = await call(
      {
        ...h.deps,
        setModelEffort: async () => ({
          ok: true as const,
          status: "recorded" as const,
          message: "仅记录：现在没法让它生效，下次启动时生效",
        }),
      },
      "A",
      "ffpane_set_model_effort",
      { windowId: "B", model: "x" },
    );
    expect(recorded.json).toMatchObject({ status: "仅记录" });
    expect(recorded.json).not.toHaveProperty("model");
  });

  it("list_windows 带上现在的模型、强度和没生效的设置", async () => {
    const h = harness(tempDir());
    const views = h.views;
    for (const id of Object.keys(views)) {
      const current = views[id];
      if (current !== undefined) {
        views[id] = { ...current, kind: "codex" };
      }
    }
    const listed = await call(
      {
        ...h.deps,
        modelInfo: async (id) =>
          id === "B"
            ? {
                model: "gpt-6.1-sol",
                reasoningEffort: "ultra",
                source: "config" as const,
                pendingReasoningEffort: "low",
              }
            : undefined,
      },
      "A",
      "ffpane_list_windows",
    );
    const b = (listed.json as { windows: Record<string, unknown>[] }).windows.find(
      (item) => item["id"] === "B",
    );
    expect(b).toMatchObject({
      model: "gpt-6.1-sol",
      reasoningEffort: "ultra",
      modelSource: "CLI 用户配置里的默认值",
      pendingModelEffort: expect.stringContaining("low"),
    });
  });

  it("send_message 当场打进去却没提交：直接返回 not-submitted", async () => {
    const h = harness(tempDir());
    const sent = await call(
      { ...h.deps, remind: async () => "not-submitted" as const },
      "A",
      "ffpane_send_message",
      { windowId: "B", text: "改一下" },
    );
    expect(sent.json).toMatchObject({ delivery: "not-submitted" });
  });

  it("restart_window 把结果和实际模型带回来", async () => {
    const h = harness(tempDir());
    const calls: unknown[] = [];
    const restarted = await call(
      {
        ...h.deps,
        restartWindow: async (input) => {
          calls.push(input);
          return {
            ok: true as const,
            how: "resume" as const,
            model: "gpt-6.1-sol",
            source: "screen" as const,
          };
        },
      },
      "A",
      "ffpane_restart_window",
      { windowId: "B" },
    );
    expect(calls).toEqual([{ callerId: "A", windowId: "B", fresh: false }]);
    expect(restarted.json).toMatchObject({ how: "续接原对话", model: "gpt-6.1-sol" });
    expect(
      (await call(h.deps, "A", "ffpane_restart_window", { windowId: "B", fresh: "yes" })).isError,
    ).toBe(true);
  });

  // 2026-12-15 现场：agy 额度用完换模型，换完再单独发消息，三条都卡在「等用户点立即发送」。
  it("restart_window 带 message：重启好后按 send_message 发出去，记进对话", async () => {
    const h = harness(tempDir());
    const order: string[] = [];
    const deps: WorkbenchToolDeps = {
      ...h.deps,
      restartWindow: async () => {
        order.push("restart");
        return { ok: true as const, how: "fresh" as const, source: "launch" as const };
      },
      remind: (windowId, textForCount) => {
        order.push("remind");
        h.reminders.push({ windowId, text: textForCount(1) });
        return "delivered";
      },
    };
    const restarted = await call(deps, "A", "ffpane_restart_window", {
      windowId: "B",
      fresh: true,
      message: "换好模型了，从头开工",
    });
    expect(order).toEqual(["restart", "remind"]);
    expect(restarted.json).toMatchObject({
      how: "开了新对话（原对话没有续接）",
      messageSent: { delivery: "delivered" },
    });
    expect(restarted.json).not.toHaveProperty("next");
    const inbox = await call(h.deps, "B", "ffpane_read_inbox");
    expect(JSON.stringify(inbox.json)).toContain("换好模型了，从头开工");
  });

  it("restart_window 的 message 不合格：不重启", async () => {
    const h = harness(tempDir());
    let restarts = 0;
    const deps: WorkbenchToolDeps = {
      ...h.deps,
      restartWindow: async () => {
        restarts += 1;
        return { ok: true as const, how: "fresh" as const };
      },
    };
    expect(
      (await call(deps, "A", "ffpane_restart_window", { windowId: "B", message: " " })).isError,
    ).toBe(true);
    expect(
      (
        await call(deps, "A", "ffpane_restart_window", {
          windowId: "B",
          message: "长".repeat(4000),
        })
      ).isError,
    ).toBe(true);
    expect(restarts).toBe(0);
  });

  it("set_model_effort 带 message：当场生效才发，排队时不发并写明", async () => {
    const h = harness(tempDir());
    const applied = await call(
      {
        ...h.deps,
        setModelEffort: async () => ({
          ok: true as const,
          status: "applied" as const,
          message: "已生效",
          how: "resume" as const,
          model: "gemini-4-neon-high",
          source: "launch" as const,
        }),
      },
      "A",
      "ffpane_set_model_effort",
      { windowId: "B", model: "gemini-4-neon-high", message: "额度问题解决了，接着做" },
    );
    expect(applied.json).toMatchObject({
      status: "已生效",
      messageSent: { delivery: "delivered" },
    });
    expect(h.reminders.map((item) => item.windowId)).toEqual(["B"]);
    const queued = await call(
      {
        ...h.deps,
        setModelEffort: async () => ({
          ok: true as const,
          status: "queued" as const,
          message: "排队中：窗口在忙，空闲后自动重启生效",
        }),
      },
      "A",
      "ffpane_set_model_effort",
      { windowId: "B", model: "gemini-4-neon-high", message: "接着做" },
    );
    expect(queued.json).toMatchObject({ status: "排队中" });
    expect(queued.json).toHaveProperty("messageNotSent");
    expect(h.reminders).toHaveLength(1);
  });
});

describe("ffpane_run_outside（沙盒外能跑的程序，2026-12-12）", () => {
  it("只给可改可跑档；只跑登记的程序；cwd 要在项目或项目外可写目录里", async () => {
    const root = tempDir();
    const h = harness(root);
    const runner = createOutsideRunner({
      now: () => Date.now(),
      env: () => ({ ...process.env }),
      killTree: () => undefined,
    });
    const withPermission = (permission: "edit" | "edit-exec"): WorkbenchToolDeps => ({
      ...h.deps,
      describe: async (id) => {
        const view = await h.deps.describe(id);
        return view === undefined ? undefined : { ...view, permission };
      },
      outsidePrograms: async () => ({ programs: [process.execPath], writeDirs: [] }),
      outsideRunner: runner,
    });
    const edit = await call(withPermission("edit"), "B", "ffpane_run_outside", {
      command: process.execPath,
    });
    expect(edit.isError).toBe(true);
    expect(edit.text).toContain("这一档不能跑命令");
    const unregistered = await call(withPermission("edit-exec"), "B", "ffpane_run_outside", {
      command: "cmd.exe",
    });
    expect(unregistered.isError).toBe(true);
    expect(unregistered.text).toContain("没有登记");
    const outside = await call(withPermission("edit-exec"), "B", "ffpane_run_outside", {
      command: process.execPath,
      cwd: tmpdir(),
    });
    expect(outside.isError).toBe(true);
    expect(outside.text).toContain("cwd");
    const ran = await call(withPermission("edit-exec"), "B", "ffpane_run_outside", {
      command: process.execPath,
      args: ["-e", "console.log(6*7)"],
      waitSeconds: 20,
    });
    expect(ran.isError).toBe(false);
    expect(ran.json).toMatchObject({ status: "exited", exitCode: 0 });
    expect(String((ran.json as { output: string }).output).trim()).toBe("42");
    runner.dispose();
  });
});
