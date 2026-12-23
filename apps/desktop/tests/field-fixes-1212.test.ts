/**
 * 音乐音效现场问题（docs/音乐音效现场问题修复计划.md，2026-12-12）。
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanSandboxOutsideCommands,
  offersRunOutside,
  sandboxOutsideCommandsNote,
} from "@ff-pane/shared";
import { afterEach, describe, expect, it } from "vitest";
import { baseEnvForCreate, INHERITED_SESSION_ENV } from "../src/main/terminal/manager";
import { formatResetsIn } from "../src/main/workbench/api-error-tracker";
import { writeBriefFile } from "../src/main/workbench/brief-files";
import { createIdleDeliverQueue, RELAUNCH_HANDOVER_MS } from "../src/main/workbench/idle-deliver";
import {
  CODEX_WINDOWS_ENCODING_NOTE,
  withCodexEncodingNote,
} from "../src/main/workbench/launch-cli";
import { createOutsideRunner, matchRegisteredProgram } from "../src/main/workbench/outside-run";
import { inputHasText, readPromptScreen } from "../src/main/workbench/prompt-ready";
import { readOpenLedger } from "../src/main/workbench/task-ledger-store";
import {
  executeTasksTool,
  returnTasksOfClosedWindow,
  type TaskToolDeps,
} from "../src/main/workbench/task-tools";
import { apiErrorResetsIn, apiErrorTypeFromText } from "../src/mcp/api-error-type";
import { agyStopInfo } from "../src/mcp/workbench-hook";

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
  const dir = mkdtempSync(join(tmpdir(), "ffpane-1212-"));
  dirs.push(dir);
  return dir;
}

const RULE = "─".repeat(40);

describe("§0 Claude 输入框画成「>」也认得", () => {
  it("没有 TERM 时 Claude 画「>」：空闲、草稿都认得出", () => {
    const idle = ["Claude Code v2.1.330", "", RULE, ">  ", RULE, "  ⏵⏵ don't ask on"].join("\n");
    expect(readPromptScreen(idle, "claude-code").ready).toBe(true);
    expect(inputHasText(idle, "claude-code")).toBe(false);
    const typed = ["", RULE, "> 帮我看看", RULE].join("\n");
    expect(inputHasText(typed, "claude-code")).toBe(true);
  });

  it("回答里引用的「> 」行（上面没有横线）不算输入框；对话框选项也不算", () => {
    const quote = ["", "> 这是一段引用", "下一行", RULE].join("\n");
    expect(readPromptScreen(quote, "claude-code").ready).toBe(false);
    const dialog = ["Do you want to proceed?", "> 1. Yes", "  2. No"].join("\n");
    expect(readPromptScreen(dialog, "claude-code").ready).toBe(false);
  });

  it("开终端时没有 TERM 就补上 xterm-256color，用户自己设了不动", () => {
    const saved = process.env["TERM"];
    try {
      delete process.env["TERM"];
      expect(baseEnvForCreate({ direct: { file: "x" } } as never)["TERM"]).toBe("xterm-256color");
      process.env["TERM"] = "screen";
      expect(baseEnvForCreate({ direct: { file: "x" } } as never)["TERM"]).toBe("screen");
    } finally {
      if (saved === undefined) {
        delete process.env["TERM"];
      } else {
        process.env["TERM"] = saved;
      }
    }
  });
});

describe("第 2 条：重启时排着的提醒转到新终端", () => {
  function harness() {
    let now = 0;
    const alive = new Set<string>(["t-old"]);
    const writes: Array<{ id: string; data: string }> = [];
    const deferred: unknown[] = [];
    const handovers: Array<[string, string, number]> = [];
    const timers: { at: number; fn: () => void; cancelled: boolean }[] = [];
    const queue = createIdleDeliverQueue({
      isIdle: () => true,
      isAlive: (id) => alive.has(id),
      write: (id, data) => {
        writes.push({ id, data });
      },
      now: () => now,
      schedule: (delayMs, fn) => {
        const timer = { at: now + delayMs, fn, cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
      onDeferred: (outcome) => deferred.push(outcome),
      onHandOver: (from, to, count) => handovers.push([from, to, count]),
      outputQuietMs: 0,
      inputQuietMs: 0,
      pollMs: 100,
    });
    const advance = (ms: number): void => {
      const target = now + ms;
      while (true) {
        const next = timers
          .filter((timer) => !timer.cancelled && timer.at <= target)
          .sort((a, b) => a.at - b.at)[0];
        if (next === undefined) {
          break;
        }
        now = Math.max(now, next.at);
        next.cancelled = true;
        next.fn();
      }
      now = target;
    };
    return { queue, alive, writes, deferred, handovers, advance };
  }

  it("同一个窗口的新终端接上：提醒转过去送达，不报失败", () => {
    const h = harness();
    h.queue.attach("t-old", { windowId: "w1" });
    h.queue.noteHook("t-old", "user-prompt-submit");
    const queued = h.queue.enqueue({ terminalId: "t-old", text: "[新消息] 看收件箱", tag: "w1" });
    expect(queued.status).toBe("queued");
    h.alive.delete("t-old");
    h.queue.drop("t-old", { keepForRelaunch: true });
    expect(h.deferred).toEqual([]);
    h.alive.add("t-new");
    h.queue.attach("t-new", { windowId: "w1" });
    expect(h.handovers).toEqual([["t-old", "t-new", 1]]);
    h.queue.noteHook("t-new", "stop");
    h.advance(1000);
    expect(h.writes.some((write) => write.id === "t-new" && write.data.includes("看收件箱"))).toBe(
      true,
    );
    h.advance(RELAUNCH_HANDOVER_MS);
    expect(h.deferred.some((item) => (item as { status: string }).status === "dropped")).toBe(
      false,
    );
  });

  it("到时没接上才按投递失败结掉", () => {
    const h = harness();
    h.queue.attach("t-old", { windowId: "w1" });
    h.queue.noteHook("t-old", "user-prompt-submit");
    h.queue.enqueue({ terminalId: "t-old", text: "[新消息] 看收件箱", tag: "w1" });
    h.alive.delete("t-old");
    h.queue.drop("t-old", { keepForRelaunch: true });
    h.advance(RELAUNCH_HANDOVER_MS + 1);
    expect(h.deferred).toEqual([
      { terminalId: "t-old", status: "dropped", reason: "exited", tag: "w1" },
    ]);
  });
});

describe("第 5 条：agy 额度用完按限流停，不自动继续", () => {
  const raw = JSON.stringify({
    conversationId: "0073d43e-69e8-44c5-aca6-8a0f182cea5e",
    error:
      "generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 22h36m4s.: RESOURCE_EXHAUSTED (code 429): Individual quota reached.",
    hookEventName: "Stop",
    terminationReason: "ERROR",
  });

  it("Stop 的 error 认成 rate_limit，带上多久后恢复（2026-12-12 实测原文）", () => {
    expect(agyStopInfo(raw)).toEqual({
      event: "StopFailure",
      errorType: "rate_limit",
      resetsIn: "22h36m4s",
    });
    expect(formatResetsIn("22h36m4s")).toBe("22 小时 36 分");
  });

  it("没有 error 文字的出错仍是 unknown；正常结束是 Stop", () => {
    expect(agyStopInfo(JSON.stringify({ terminationReason: "ERROR" }))).toEqual({
      event: "StopFailure",
      errorType: "unknown",
    });
    expect(agyStopInfo(JSON.stringify({ terminationReason: "COMPLETED" }))).toEqual({
      event: "Stop",
    });
    expect(apiErrorTypeFromText("RESOURCE_EXHAUSTED")).toBe("rate_limit");
    expect(apiErrorResetsIn("no reset here")).toBeUndefined();
  });
});

describe("第 6 条：Codex 读中文说明不乱码", () => {
  it("FF-pane 写的说明开头带 BOM，追加不再加第二个", async () => {
    const root = tempDir();
    const first = await writeBriefFile({
      projectRoot: root,
      name: "a.md",
      content: "中文",
      mode: "overwrite",
    });
    expect(first.ok).toBe(true);
    await writeBriefFile({ projectRoot: root, name: "a.md", content: "追加", mode: "append" });
    const bytes = readFileSync(join(root, ".ffpane", "briefs", "a.md"));
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.toString("utf8")).toBe("\uFEFF中文追加");
  });

  it("Windows 上 Codex 的开发者说明加一句读文件用 UTF-8", () => {
    expect(withCodexEncodingNote("角色说明", "win32")).toBe(
      `角色说明\n\n${CODEX_WINDOWS_ENCODING_NOTE}`,
    );
    expect(withCodexEncodingNote(undefined, "win32")).toBe(CODEX_WINDOWS_ENCODING_NOTE);
    expect(withCodexEncodingNote("角色说明", "darwin")).toBe("角色说明");
  });
});

describe("7A：沙盒外能跑的程序", () => {
  it("一行一个程序：名字或绝对路径；带参数、拼命令、相对路径都不收", () => {
    const cleaned = cleanSandboxOutsideCommands([
      "MuseScore4",
      "C:\\Program Files\\MuseScore 4\\bin\\MuseScore4.exe",
      "museScore4",
      "python -m pytest",
      "a; b",
      "tools/run.exe",
      "",
    ]);
    expect(cleaned.commands).toEqual([
      "MuseScore4",
      "C:\\Program Files\\MuseScore 4\\bin\\MuseScore4.exe",
    ]);
    expect(cleaned.invalid).toEqual(["python -m pytest", "a; b", "tools/run.exe"]);
    expect(sandboxOutsideCommandsNote([])).toBeUndefined();
    expect(sandboxOutsideCommandsNote(["MuseScore4"])).toContain("ffpane_run_outside");
  });

  it("可改可跑和全放开都给沙盒外程序（Codex 全放开仍在沙盒里，2026-12-17 Unity 现场）", () => {
    expect(offersRunOutside("edit-exec")).toBe(true);
    expect(offersRunOutside("yolo")).toBe(true);
    expect(offersRunOutside("edit")).toBe(false);
    expect(offersRunOutside("read-only")).toBe(false);
    expect(offersRunOutside(undefined)).toBe(false);
  });

  it("只认登记的那一项（不分大小写、斜杠方向）", () => {
    const registered = ["C:\\Tools\\Render.exe"];
    expect(matchRegisteredProgram(registered, "c:/tools/render.exe")).toBe("C:\\Tools\\Render.exe");
    expect(matchRegisteredProgram(registered, "C:\\Tools\\Other.exe")).toBeUndefined();
  });

  it("以用户账户跑登记的程序，不经 shell，参数里的 ; 不起作用；拿得到退出码和输出", async () => {
    const root = tempDir();
    const runner = createOutsideRunner({
      now: () => Date.now(),
      env: () => ({ ...process.env }),
      killTree: () => undefined,
    });
    const started = runner.start({
      windowId: "w1",
      program: process.execPath,
      args: ["-e", "console.log(process.argv.slice(1).join('|'))", "a; echo hacked", "b"],
      cwd: root,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    const result = await runner.wait("w1", started.jobId, 20_000);
    expect(result?.status).toBe("exited");
    expect(result?.exitCode).toBe(0);
    expect(result?.output.trim()).toBe("a; echo hacked|b");
    expect(await runner.wait("w2", started.jobId, 0)).toBeUndefined();
    runner.dispose();
  });
});

describe("第 8 条：负责窗口关了的任务能改派", () => {
  let clock = 1000;
  const running = new Set<string>();
  const deps: TaskToolDeps = {
    now: () => clock,
    isManagerGranted: (id) => id === "m1",
    describe: async (id) => ({ id, title: `窗口 ${id}`, role: "worker" }),
    isWindowRunning: (id) => running.has(id),
  };
  const manager = (root: string) => ({
    id: "m1",
    title: "管理者",
    role: "manager",
    projectRoot: root,
  });
  const call = async (root: string, args: Record<string, unknown>) => {
    clock += 1;
    return executeTasksTool(manager(root), args, deps);
  };

  it("原负责窗口还在跑不能改派；关了能改派，记一笔", async () => {
    const root = tempDir();
    const added = JSON.parse(
      (await call(root, { action: "add", type: "FEAT", title: "甲", acceptance: "乙" })).text,
    );
    const taskId = added.created as string;
    running.add("w1");
    expect((await call(root, { action: "assign", taskId, windowId: "w1" })).isError).not.toBe(true);
    const busy = await call(root, { action: "assign", taskId, windowId: "w2" });
    expect(busy.isError).toBe(true);
    expect(busy.text).toContain("还在");
    running.delete("w1");
    const moved = await call(root, { action: "assign", taskId, windowId: "w2" });
    expect(moved.isError).not.toBe(true);
    const task = (await readOpenLedger(root)).tasks.find((item) => item.id === taskId);
    expect(task?.status).toBe("doing");
    expect(task?.assignee?.windowId).toBe("w2");
    expect(task?.events.at(-1)?.note).toContain("改派给");
  });

  it("关掉窗口：它手里执行中的任务退回待做", async () => {
    const root = tempDir();
    const added = JSON.parse(
      (await call(root, { action: "add", type: "FEAT", title: "丙", acceptance: "丁" })).text,
    );
    const taskId = added.created as string;
    await call(root, { action: "assign", taskId, windowId: "w3" });
    await returnTasksOfClosedWindow({
      projectRoot: root,
      windowId: "w3",
      windowTitle: "窗口 w3",
      byTitle: "管理者",
      now: () => clock,
    });
    const task = (await readOpenLedger(root)).tasks.find((item) => item.id === taskId);
    expect(task?.status).toBe("todo");
    expect(task?.events.at(-1)?.note).toContain("退回待做");
  });
});

describe("窗口不继承别的 Claude 会话的身份变量（docs/收尾五项计划.md §4）", () => {
  it("CLAUDECODE、会话编号、消息通道这些去掉；用户自己设的 CLAUDE_CODE_* 配置照传", () => {
    const keep = process.env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"];
    const saved = Object.fromEntries(
      INHERITED_SESSION_ENV.map((name) => [name, process.env[name]]),
    );
    try {
      process.env["CLAUDECODE"] = "1";
      process.env["CLAUDE_CODE_SESSION_ID"] = "parent-session";
      process.env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] = "32000";
      const env = baseEnvForCreate({ direct: { file: "x" } } as never);
      expect(env["CLAUDECODE"]).toBeUndefined();
      expect(env["CLAUDE_CODE_SESSION_ID"]).toBeUndefined();
      expect(env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"]).toBe("32000");
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
      if (keep === undefined) {
        delete process.env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"];
      } else {
        process.env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] = keep;
      }
    }
  });
});
