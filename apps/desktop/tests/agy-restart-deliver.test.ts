/**
 * agy 重启、续接后消息卡在「等用户点立即发送」（2026-12-15 现场：额度用完换模型后，管理者发的三条都卡住）。
 * agy 启动、续接时都不发钩子，只能看屏幕判空闲。屏幕样例取自真机（Antigravity CLI 1.5.31，
 * xterm headless 渲染，2026-12-15，test-results/scratch/agy-idle-probe/）。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createIdleDeliverQueue } from "../src/main/workbench/idle-deliver";
import { renderTerminalText } from "../src/main/workbench/output-text";
import {
  createPromptWatch,
  inputHasText,
  inputStillHolds,
  readPromptScreen,
} from "../src/main/workbench/prompt-ready";

const RULE = "─".repeat(120);
const FOOTER_IDLE = `? for shortcuts${" ".repeat(81)}Gemini 4 Carbon · medium`;
const FOOTER_TYPED = `${" ".repeat(96)}Gemini 4 Carbon · medium`;

const BANNER = [
  "      ▄▀▀▄        Antigravity CLI 1.5.31",
  "     ▀▀▀▀▀▀       someone@example.com (Google AI Ultra)",
  "    ▀▀▀▀▀▀▀▀      Gemini 4 Carbon (Medium)",
  "   ▄▀▀    ▀▀▄     D:/proj",
  "  ▄▀▀      ▀▀▄",
  "",
  " ┃ Auto is now the default agent mode",
  " ┃ Press Shift+Tab to switch agent modes, or change Agent Mode in /config.",
  " ┃ esc to dismiss",
];

/** 新开、没说话：横线、空的「>」、横线、状态行，下面还有几行空屏。 */
const AGY_FRESH = [...BANNER, RULE, ">", RULE, FOOTER_IDLE, "", "", ""].join("\n");

/** 续接：历史里用户那句话也是「横线 + > 那句话」，后面跟着报错和横幅。 */
const AGY_RESUMED = [
  ...BANNER.slice(0, 5),
  RULE,
  "",
  "> say hi",
  "",
  "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 22h36m4s.",
  "Error ID: 44349057-1cfd-42bf-9e28-15f3b9c2350c-1",
  "",
  ...BANNER.slice(6),
  RULE,
  ">",
  RULE,
  FOOTER_IDLE,
].join("\n");

/** 用户在框里打了字没发：「? for shortcuts」没了，只剩模型。 */
const AGY_TYPED = [...BANNER, RULE, "> hello draft text", RULE, FOOTER_TYPED].join("\n");

/** 干活时：状态行开头是 esc to cancel，输入框照样画着。 */
const AGY_BUSY = [
  "> Call the probe_echo tool",
  "",
  "  Generating...",
  "",
  RULE,
  ">",
  RULE,
  `esc to cancel${" ".repeat(87)}accept-edits · Gemini 3.8 Flash · medium`,
].join("\n");

/** 权限确认：选项是「> 1. Yes」。 */
const AGY_PERMISSION = [
  RULE,
  "Requesting permission for:",
  "   Get-ChildItem -Path . Run this command?",
  "> 1. Yes, run command",
  "  2. Yes, and always allow in this conversation",
  "  4. No, cancel  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
  `esc to cancel${" ".repeat(87)}Gemini 3.8 Flash · medium`,
].join("\n");

/** 信任目录：没有横线框。 */
const AGY_TRUST = [
  "Do you trust the contents of this project?",
  "",
  "> Yes, I trust this folder",
  "  No, exit",
  "",
  "  ↑/↓ Navigate · enter Confirm",
  `${" ".repeat(96)}Gemini 4 Carbon · medium`,
].join("\n");

describe("看 agy 的屏幕", () => {
  it("新开、续接后停在空输入框上：算空闲", () => {
    expect(readPromptScreen(AGY_FRESH, "agy").ready).toBe(true);
    expect(readPromptScreen(AGY_RESUMED, "agy").ready).toBe(true);
  });

  it("框里有没发的字也算停在输入框上（有没有字另外看）", () => {
    expect(readPromptScreen(AGY_TYPED, "agy").ready).toBe(true);
    expect(inputHasText(AGY_TYPED, "agy")).toBe(true);
    expect(inputHasText(AGY_FRESH, "agy")).toBe(false);
    expect(inputHasText(AGY_RESUMED, "agy")).toBe(false);
  });

  it("干活、等批准、信任目录都不算空闲", () => {
    expect(readPromptScreen(AGY_BUSY, "agy")).toMatchObject({ ready: false, busy: true });
    expect(readPromptScreen(AGY_PERMISSION, "agy").ready).toBe(false);
    expect(readPromptScreen(AGY_TRUST, "agy").ready).toBe(false);
    expect(inputHasText(AGY_TRUST, "agy")).toBeUndefined();
  });

  it("历史里的「> 那句话」不当成输入框", () => {
    // 最下面那对横线被菜单顶开：横线下面不止一行，认不出输入框，不能退回去认历史那一行。
    const menu = [
      RULE,
      "> say hi",
      "⚠ quota",
      RULE,
      "> /mo",
      RULE,
      "  /model   Switch model",
      "  /mode    Switch agent mode",
    ].join("\n");
    expect(readPromptScreen(menu, "agy").ready).toBe(false);
    expect(inputStillHolds(AGY_RESUMED, "agy", "say hi")).toBe(false);
  });

  it("看输入框里是不是还留着没提交的那段", () => {
    expect(inputStillHolds(AGY_TYPED, "agy", "hello draft text")).toBe(true);
    expect(inputStillHolds(AGY_FRESH, "agy", "hello draft text")).toBe(false);
  });

  it("屏幕上的模型写法对不上启动参数，不读", () => {
    const screen = readPromptScreen(AGY_FRESH, "agy");
    expect(screen.model).toBeUndefined();
    expect(screen.effort).toBeUndefined();
  });
});

describe("真机 agy 原始输出经平台渲染", () => {
  // agy 1.5.31 启动后什么都不按（idle）、打了字没发（typed）时终端收到的原始字节；邮箱、路径已换掉。
  const raw = (name: string): string =>
    readFileSync(join(__dirname, "fixtures", "agy-screen", `${name}.raw`), "utf8");
  const render = (text: string, solidOnly: boolean): Promise<string> =>
    renderTerminalText(text, { cols: 120, rows: 40 }, 60, { solidOnly, keepRows: true });

  it("空输入框：算空闲，框里没字", async () => {
    const text = raw("idle");
    expect(readPromptScreen(await render(text, false), "agy")).toMatchObject({
      ready: true,
      busy: false,
    });
    expect(inputHasText(await render(text, true), "agy")).toBe(false);
  });

  it("打了字没发：仍停在输入框上，但框里有字（不往里投）", async () => {
    const text = raw("typed");
    expect(readPromptScreen(await render(text, false), "agy").ready).toBe(true);
    expect(inputHasText(await render(text, true), "agy")).toBe(true);
  });
});

describe("重启过的 agy：看到输入框就把排着的消息打出去", () => {
  it("状态未知时排着等手动的消息，监视器看到空输入框后自动投递", async () => {
    let now = 10_000;
    const writes: string[] = [];
    const queue = createIdleDeliverQueue({
      isIdle: () => true,
      isAlive: () => true,
      write: (_id, data) => {
        writes.push(data);
      },
      now: () => now,
      schedule: () => () => undefined,
      outputQuietMs: 0,
      inputQuietMs: 0,
    });
    queue.attach("t1", { windowId: "w1" });
    expect(queue.enqueue({ terminalId: "t1", text: "开工" })).toEqual({
      status: "queued",
      mode: "manual",
    });
    const ready: string[] = [];
    const watch = createPromptWatch({
      targets: () => [{ terminalId: "t1", windowId: "w1", runtime: "agy", lastOutputAt: 9_000 }],
      phaseOf: (id) => queue.phaseOf(id),
      render: async () => AGY_FRESH,
      notePromptReady: (id, opts) => queue.notePromptReady(id, opts),
      onReady: (windowId) => {
        ready.push(windowId);
      },
      now: () => now,
    });
    now = 10_500;
    await watch.tick();
    expect(ready).toEqual(["w1"]);
    expect(writes).toEqual(["开工", "\r"]);
    expect(queue.phaseOf("t1")).toBe("busy");
  });
});
