/**
 * 十第 4 步（docs/远程多平台与联机方式计划.md §14.4、§21）：远程桌面的键鼠。
 * 换算、按键表、本机的人优先、操作权；B 端用只记下来的注入（不动开发机的真鼠标）。
 */

import { describe, expect, it } from "vitest";
import type { StreamChannel } from "../src/main/remote/desktop-host";
import {
  createRecordingInjector,
  type DesktopInjector,
  keyInput,
  mouseInput,
} from "../src/main/remote/desktop-inject-win";
import {
  absoluteOnVirtualDesk,
  CONTROL_IDLE_MS,
  ControlArbiter,
  keyOf,
  LOCAL_PRIORITY_MS,
  LocalPriority,
  parseInputEvent,
  pointOnScreen,
} from "../src/main/remote/desktop-input";
import { DesktopInputHost } from "../src/main/remote/desktop-input-host";

describe("A 发来的键鼠", () => {
  it("位置夹在 0 到 1；按键只认表里有的；认不出的丢掉", () => {
    expect(parseInputEvent({ t: "move", x: 1.5, y: -2 })).toEqual({ t: "move", x: 1, y: 0 });
    expect(parseInputEvent({ t: "button", b: 2, down: true, x: 0.5, y: 0.5 })).toEqual({
      t: "button",
      b: 2,
      down: true,
      x: 0.5,
      y: 0.5,
    });
    expect(parseInputEvent({ t: "button", b: 7, x: 0, y: 0 })).toBeUndefined();
    expect(parseInputEvent({ t: "key", code: "KeyA", down: true })).toEqual({
      t: "key",
      code: "KeyA",
      down: true,
    });
    expect(parseInputEvent({ t: "key", code: "FakeKey", down: true })).toBeUndefined();
    expect(parseInputEvent({ t: "wheel", dy: 1e9 })).toEqual({ t: "wheel", dx: 0, dy: 5000 });
    expect(parseInputEvent({ t: "shutdown" })).toBeUndefined();
  });

  it("按键表：字母、数字、方向键带扩展标记、右 Ctrl、小键盘回车", () => {
    expect(keyOf("KeyA")).toEqual({ vk: 0x41, extended: false });
    expect(keyOf("Digit7")).toEqual({ vk: 0x37, extended: false });
    expect(keyOf("F12")).toEqual({ vk: 0x7b, extended: false });
    expect(keyOf("ArrowLeft")).toEqual({ vk: 0x25, extended: true });
    expect(keyOf("ControlRight")).toEqual({ vk: 0xa3, extended: true });
    expect(keyOf("NumpadEnter")).toEqual({ vk: 0x0d, extended: true });
    expect(keyOf("Enter")).toEqual({ vk: 0x0d, extended: false });
  });

  it("画面里的比例 → 那块屏上的位置 → 虚拟桌面上的 0 到 65535（第二块屏在右边）", () => {
    const second = { x: 1920, y: 0, width: 2560, height: 1440 };
    const point = pointOnScreen(second, 0.5, 1);
    expect(point).toEqual({ x: 1920 + Math.round(0.5 * 2559), y: 1439 });
    const virtual = { x: 0, y: 0, width: 1920 + 2560, height: 1440 };
    const abs = absoluteOnVirtualDesk(virtual, point);
    expect(abs.dy).toBe(65535);
    expect(abs.dx).toBeGreaterThan(65535 / 2);
    expect(absoluteOnVirtualDesk(virtual, { x: 0, y: 0 })).toEqual({ dx: 0, dy: 0 });
  });

  it("SendInput 的结构（x64：40 字节，鼠标、键盘的字段位置）", () => {
    const mouse = mouseInput(100, 200, -120, 0x8001);
    expect(mouse.length).toBe(40);
    expect(mouse.readUInt32LE(0)).toBe(0);
    expect(mouse.readInt32LE(8)).toBe(100);
    expect(mouse.readInt32LE(12)).toBe(200);
    expect(mouse.readInt32LE(16)).toBe(-120);
    expect(mouse.readUInt32LE(20)).toBe(0x8001);
    const key = keyInput(0x41, 0x2);
    expect(key.readUInt32LE(0)).toBe(1);
    expect(key.readUInt16LE(8)).toBe(0x41);
    expect(key.readUInt32LE(12)).toBe(0x2);
  });
});

describe("本机的人优先", () => {
  it("最后输入时间比我们注入的晚：停 2 秒；是我们自己注入的不算", () => {
    const local = new LocalPriority();
    local.noteInjected(1000);
    expect(local.observe(1050, 1100)).toBeUndefined();
    expect(local.blocked(1100)).toBe(false);
    expect(local.observe(3000, 3010)).toBe(3000 + LOCAL_PRIORITY_MS);
    expect(local.blocked(4000)).toBe(true);
    expect(local.blocked(5001)).toBe(false);
  });
});

describe("谁在操作", () => {
  it("先动的拿到；别人请求就排队；放手交给排队的；拿着的 30 秒没动交出去", () => {
    let now = 0;
    const arbiter = new ControlArbiter(() => now);
    expect(arbiter.use("a1")).toBe(true);
    expect(arbiter.use("a2")).toBe(false);
    expect(arbiter.request("a2")).toBe(false);
    expect(arbiter.state()).toEqual({ controller: "a1", waiting: ["a2"] });
    arbiter.release("a1");
    expect(arbiter.state()).toEqual({ controller: "a2", waiting: [] });
    expect(arbiter.request("a1")).toBe(false);
    now += CONTROL_IDLE_MS - 1;
    expect(arbiter.use("a1")).toBe(false);
    now += 1;
    expect(arbiter.use("a1")).toBe(true);
    expect(arbiter.state().controller).toBe("a1");
  });
});

/** 假通道：记下写出去的每一行。 */
function fakeChannel(): StreamChannel & { lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  return {
    lines,
    write: (data) => {
      for (const line of String(data).split("\n")) {
        if (line.trim() !== "") {
          lines.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
      return true;
    },
    end: () => {},
    on: () => undefined,
    once: () => undefined,
    removeListener: () => undefined,
  };
}

function attach(host: DesktopInputHost, deviceId: string, name: string) {
  const channel = fakeChannel();
  let listener: (event: Record<string, unknown>) => void = () => {};
  const stop = host.attach({
    deviceId,
    deviceName: name,
    channel,
    onEvent: (fn) => {
      listener = fn;
    },
  });
  return { channel, send: (event: Record<string, unknown>) => listener(event), stop };
}

describe("B 端的键鼠", () => {
  const bounds = { x: 0, y: 0, width: 1920, height: 1080 };

  it("先动的那台的键鼠生效，另一台不生效；两台都知道谁在操作；走了把按着的键放开", () => {
    const log: string[] = [];
    const host = new DesktopInputHost({
      injector: createRecordingInjector(log),
      screenBounds: () => bounds,
      now: () => Date.now(),
      pollMs: 10_000,
    });
    const a1 = attach(host, "a1", "A 一号");
    const a2 = attach(host, "a2", "A 二号");
    a1.send({ t: "button", b: 0, down: true, x: 0, y: 0 });
    a1.send({ t: "key", code: "KeyA", down: true });
    a2.send({ t: "key", code: "KeyB", down: true });
    expect(log).toEqual(["button 0 down 0 0", "key 65 down"]);
    expect(a2.channel.lines.at(-1)).toMatchObject({
      type: "control",
      you: false,
      controller: "A 一号",
    });
    expect(a1.channel.lines.at(-1)).toMatchObject({ type: "control", you: true });
    // A 一号走了：它按着的 A 键放开；A 二号能操作了
    a1.stop();
    expect(log.at(-1)).toBe("key 65 up");
    a2.send({ t: "key", code: "KeyB", down: true });
    expect(log.at(-1)).toBe("key 66 down");
    host.closeAll();
    expect(log.at(-1)).toBe("key 66 up");
  });

  it("本机的人在动：远程输入停下（松开的键照样放），A 上写着对方本机有人在操作", async () => {
    const log: string[] = [];
    let tick = 10_000;
    let lastInput = 0;
    const base = createRecordingInjector(log);
    const injector: DesktopInjector = {
      ...base,
      tick: () => tick,
      lastInputTick: () => lastInput,
    };
    const host = new DesktopInputHost({
      injector,
      screenBounds: () => bounds,
      now: () => Date.now(),
      pollMs: 5,
    });
    const a1 = attach(host, "a1", "A");
    a1.send({ t: "key", code: "KeyA", down: true });
    // B 本机的人动了一下
    tick += 1000;
    lastInput = tick;
    await new Promise((r) => setTimeout(r, 40));
    expect(a1.channel.lines.at(-1)).toMatchObject({ type: "control", localBusy: true });
    a1.send({ t: "move", x: 0.5, y: 0.5 });
    a1.send({ t: "key", code: "KeyA", down: false });
    expect(log).toEqual(["key 65 down", "key 65 up"]);
    // 2 秒以后恢复
    tick += LOCAL_PRIORITY_MS + 10;
    await new Promise((r) => setTimeout(r, 40));
    expect(a1.channel.lines.at(-1)).toMatchObject({ type: "control", localBusy: false });
    a1.send({ t: "move", x: 0, y: 0 });
    expect(log.at(-1)).toBe("move 0 0");
    a1.stop();
  });

  it("不能注入（不是 Windows、koffi 加载不了）：告诉 A 只能看", () => {
    const host = new DesktopInputHost({
      injector: undefined,
      screenBounds: () => bounds,
      now: () => Date.now(),
    });
    const a1 = attach(host, "a1", "A");
    expect(a1.channel.lines[0]).toEqual({ type: "no-input" });
    a1.stop();
  });
});

describe("剪贴板文字（§14.5）", () => {
  it("B 的剪贴板变了发给在看的 A；在操作的 A 发来的写进 B 的剪贴板、不再原样发回；没在操作的不许改", async () => {
    let board = "开头";
    const writes: string[] = [];
    const host = new DesktopInputHost({
      injector: createRecordingInjector([]),
      screenBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
      now: () => Date.now(),
      pollMs: 10_000,
      clipboardPollMs: 10,
      clipboard: {
        read: async () => board,
        write: (text) => {
          writes.push(text);
          board = text;
        },
      },
    });
    const a1 = attach(host, "a1", "A 一号");
    const a2 = attach(host, "a2", "A 二号");
    await new Promise((r) => setTimeout(r, 30));
    board = "B 上复制的字";
    await new Promise((r) => setTimeout(r, 50));
    expect(a1.channel.lines).toContainEqual({ type: "clipboard", text: "B 上复制的字" });
    expect(a2.channel.lines).toContainEqual({ type: "clipboard", text: "B 上复制的字" });
    // A 一号先动，拿到操作权；它发来的写进 B 的剪贴板
    a1.send({ t: "move", x: 0, y: 0 });
    a1.send({ t: "clipboard", text: "A 上复制的字" });
    expect(writes).toEqual(["A 上复制的字"]);
    await new Promise((r) => setTimeout(r, 50));
    expect(a1.channel.lines.filter((l) => l["text"] === "A 上复制的字")).toEqual([]);
    // A 二号没在操作：不许改
    a2.send({ t: "clipboard", text: "不该写进去" });
    expect(writes).toEqual(["A 上复制的字"]);
    a1.stop();
    a2.stop();
  });

  it("太长的不收", () => {
    expect(parseInputEvent({ t: "clipboard", text: "x".repeat(20_000) })).toBeUndefined();
    expect(parseInputEvent({ t: "clipboard", text: "好" })).toEqual({ t: "clipboard", text: "好" });
  });
});
