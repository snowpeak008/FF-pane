/**
 * 看到字再回车（2026-12-23）：Codex 把一下子涌进来的字当粘贴，粘贴刚结束时的回车当换行。
 * 电脑卡时 Codex 晚读，固定等 0.8 秒也会和字挤在一起被吞（2026-12-22 晚现场）。
 * 改成输入框里出现这段字的结尾，再等 ECHO_SETTLE_MS 写回车。
 */

import { describe, expect, it } from "vitest";
import {
  CLEAR_INPUT_KEYS,
  createIdleDeliverQueue,
  ECHO_POLL_MS,
  ECHO_SETTLE_MS,
  ECHO_WAIT_MAX_MS,
  type SubmitResult,
} from "../src/main/workbench/idle-deliver";

const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

function harness(options: { echo?: boolean; shows?: boolean } = {}) {
  let now = 10_000;
  let lastOutput = 0;
  let shown: boolean | undefined = false;
  let looks = 0;
  const writes: string[] = [];
  const timers: { at: number; fn: () => void; cancelled: boolean }[] = [];
  const queue = createIdleDeliverQueue({
    isIdle: (_id, quietMs) => now - lastOutput >= quietMs,
    isAlive: () => true,
    write: (_id, data) => {
      writes.push(data);
    },
    lastOutputAt: () => lastOutput,
    ...(options.shows === false
      ? {}
      : {
          inputShowsAll: async () => {
            looks += 1;
            return shown;
          },
        }),
    now: () => now,
    schedule: (delayMs, fn) => {
      const timer = { at: now + delayMs, fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    outputQuietMs: 1000,
    inputQuietMs: 1000,
    pollMs: 200,
  });
  queue.attach("t1", {
    windowId: "w1",
    verifySubmit: true,
    turnStartSource: true,
    submitDelayMs: 800,
    echoBeforeEnter: options.echo ?? true,
    clearInput: CLEAR_INPUT_KEYS,
  });
  queue.noteHook("t1", "stop");
  const advance = async (ms: number): Promise<void> => {
    const target = now + ms;
    while (now < target) {
      const next = timers
        .filter((timer) => !timer.cancelled && timer.at > now && timer.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (next === undefined) {
        now = target;
        break;
      }
      now = next.at;
      next.cancelled = true;
      next.fn();
      await settle();
    }
  };
  return {
    queue,
    writes,
    advance,
    looks: () => looks,
    show(value: boolean | undefined) {
      shown = value;
      lastOutput = now;
    },
    output() {
      lastOutput = now;
    },
  };
}

describe("看到字再回车", () => {
  it("字还没显示就不写回车，一直等", async () => {
    const h = harness();
    h.queue.enqueue({ terminalId: "t1", text: "提醒" });
    expect(h.writes).toEqual(["提醒"]);
    await h.advance(3000);
    expect(h.writes).toEqual(["提醒"]);
  });

  it("显示出来后再等 ECHO_SETTLE_MS 才写回车", async () => {
    const h = harness();
    h.queue.enqueue({ terminalId: "t1", text: "提醒" });
    await h.advance(1500);
    h.show(true);
    await h.advance(ECHO_POLL_MS);
    expect(h.writes).toEqual(["提醒"]);
    await h.advance(ECHO_SETTLE_MS - 1);
    expect(h.writes).toEqual(["提醒"]);
    await h.advance(1);
    expect(h.writes).toEqual(["提醒", "\r"]);
  });

  it("终端没有新输出时不重看屏幕", async () => {
    const h = harness();
    h.queue.enqueue({ terminalId: "t1", text: "提醒" });
    await h.advance(ECHO_POLL_MS);
    const first = h.looks();
    await h.advance(ECHO_POLL_MS * 10);
    expect(h.looks()).toBe(first);
    h.output();
    await h.advance(ECHO_POLL_MS);
    expect(h.looks()).toBe(first + 1);
  });

  it("ECHO_WAIT_MAX_MS 还没看到：照常写回车，交给提交核对", async () => {
    const h = harness();
    const results: SubmitResult[] = [];
    h.queue.enqueue({ terminalId: "t1", text: "提醒", onSubmit: (r) => results.push(r) });
    await h.advance(ECHO_WAIT_MAX_MS - ECHO_POLL_MS);
    expect(h.writes).toEqual(["提醒"]);
    await h.advance(ECHO_POLL_MS * 2 + ECHO_SETTLE_MS);
    expect(h.writes).toEqual(["提醒", "\r"]);
    h.queue.noteTurnStarted("t1");
    await h.advance(5000);
    expect(results).toEqual(["submitted"]);
  });

  it("没接看屏幕时按 submitDelayMs 固定等", async () => {
    const h = harness({ shows: false });
    h.queue.enqueue({ terminalId: "t1", text: "提醒" });
    await h.advance(799);
    expect(h.writes).toEqual(["提醒"]);
    await h.advance(1);
    expect(h.writes).toEqual(["提醒", "\r"]);
  });

  it("没开 echoBeforeEnter 的终端照旧按 submitDelayMs", async () => {
    const h = harness({ echo: false });
    h.queue.enqueue({ terminalId: "t1", text: "提醒" });
    await h.advance(800);
    expect(h.writes).toEqual(["提醒", "\r"]);
    expect(h.looks()).toBe(0);
  });

  it("等的期间窗口退出：按 dropped 结掉，不再写回车", async () => {
    const h = harness();
    const results: SubmitResult[] = [];
    h.queue.enqueue({ terminalId: "t1", text: "提醒", onSubmit: (r) => results.push(r) });
    await h.advance(ECHO_POLL_MS);
    h.queue.drop("t1");
    h.show(true);
    await h.advance(2000);
    expect(h.writes).toEqual(["提醒"]);
    expect(results).toEqual(["dropped"]);
  });
});
