/**
 * 远程桌面 B 端：在 Windows 上注入键鼠（十第 4 步，§14.3）。用 koffi 调 user32 的 SendInput。
 *
 * 只给远程桌面的键鼠通道用（人在 A 上操作）；AI 的工具碰不到这里（§14.1）。
 * 加载不了 koffi、不是 Windows：回 undefined，远程桌面只能看不能操作，A 上写清楚。
 */

import { createRequire } from "node:module";
import type { Rect } from "./desktop-input";

/** 注入用的那几样（测试和 e2e 换成只记下来的）。 */
export interface DesktopInjector {
  /** 鼠标移到虚拟桌面上的绝对位置（0 到 65535）。 */
  move(dx: number, dy: number): void;
  button(button: 0 | 1 | 2, down: boolean, dx: number, dy: number): void;
  /** 滚轮（120 是一格）。 */
  wheel(dx: number, dy: number): void;
  key(vk: number, extended: boolean, down: boolean): void;
  /** 系统记的最后一次输入时间（毫秒，和 tick 同一个钟）。 */
  lastInputTick(): number;
  tick(): number;
  /** 整个虚拟桌面（物理像素）。 */
  virtualDesk(): Rect;
}

const INPUT_MOUSE = 0;
const INPUT_KEYBOARD = 1;
const INPUT_SIZE = 40;
const MOUSEEVENTF_MOVE = 0x0001;
const MOUSEEVENTF_LEFTDOWN = 0x0002;
const MOUSEEVENTF_LEFTUP = 0x0004;
const MOUSEEVENTF_RIGHTDOWN = 0x0008;
const MOUSEEVENTF_RIGHTUP = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN = 0x0020;
const MOUSEEVENTF_MIDDLEUP = 0x0040;
const MOUSEEVENTF_WHEEL = 0x0800;
const MOUSEEVENTF_HWHEEL = 0x1000;
const MOUSEEVENTF_VIRTUALDESK = 0x4000;
const MOUSEEVENTF_ABSOLUTE = 0x8000;
const KEYEVENTF_EXTENDEDKEY = 0x0001;
const KEYEVENTF_KEYUP = 0x0002;
const SM_XVIRTUALSCREEN = 76;
const SM_YVIRTUALSCREEN = 77;
const SM_CXVIRTUALSCREEN = 78;
const SM_CYVIRTUALSCREEN = 79;

/** 一条鼠标 INPUT（x64 上 40 字节：类型 4、对齐 4、MOUSEINPUT 32）。 */
export function mouseInput(dx: number, dy: number, data: number, flags: number): Buffer {
  const buffer = Buffer.alloc(INPUT_SIZE);
  buffer.writeUInt32LE(INPUT_MOUSE, 0);
  buffer.writeInt32LE(dx, 8);
  buffer.writeInt32LE(dy, 12);
  buffer.writeInt32LE(data, 16);
  buffer.writeUInt32LE(flags, 20);
  return buffer;
}

/** 一条键盘 INPUT（KEYBDINPUT：虚拟键码 2、扫描码 2、标记 4……）。 */
export function keyInput(vk: number, flags: number): Buffer {
  const buffer = Buffer.alloc(INPUT_SIZE);
  buffer.writeUInt32LE(INPUT_KEYBOARD, 0);
  buffer.writeUInt16LE(vk, 8);
  buffer.writeUInt32LE(flags, 12);
  return buffer;
}

const BUTTON_FLAGS: Readonly<Record<0 | 1 | 2, readonly [number, number]>> = {
  0: [MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP],
  1: [MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP],
  2: [MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP],
};

interface User32 {
  SendInput(count: number, inputs: Buffer, size: number): number;
  GetLastInputInfo(info: Buffer): boolean;
  GetSystemMetrics(index: number): number;
}

interface Kernel32 {
  GetTickCount(): number;
}

export function createWindowsInjector(): DesktopInjector | undefined {
  if (process.platform !== "win32" || process.arch !== "x64") {
    return undefined;
  }
  let user32: User32;
  let kernel32: Kernel32;
  try {
    const koffi = createRequire(import.meta.url)("koffi") as {
      load: (lib: string) => { func: (proto: string) => never };
    };
    const u = koffi.load("user32.dll");
    const k = koffi.load("kernel32.dll");
    user32 = {
      SendInput: u.func("uint32_t SendInput(uint32_t n, void* inputs, int size)"),
      GetLastInputInfo: u.func("bool GetLastInputInfo(void* info)"),
      GetSystemMetrics: u.func("int GetSystemMetrics(int index)"),
    } as unknown as User32;
    kernel32 = { GetTickCount: k.func("uint32_t GetTickCount()") } as unknown as Kernel32;
  } catch {
    return undefined;
  }
  const send = (...inputs: Buffer[]): void => {
    user32.SendInput(inputs.length, Buffer.concat(inputs), INPUT_SIZE);
  };
  const absolute = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
  return {
    move: (dx, dy) => send(mouseInput(dx, dy, 0, absolute)),
    button: (button, down, dx, dy) => {
      const [pressFlag, releaseFlag] = BUTTON_FLAGS[button];
      send(mouseInput(dx, dy, 0, absolute | (down ? pressFlag : releaseFlag)));
    },
    wheel: (dx, dy) => {
      if (dy !== 0) {
        send(mouseInput(0, 0, Math.round(-dy), MOUSEEVENTF_WHEEL));
      }
      if (dx !== 0) {
        send(mouseInput(0, 0, Math.round(dx), MOUSEEVENTF_HWHEEL));
      }
    },
    key: (vk, extended, down) =>
      send(keyInput(vk, (extended ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP))),
    lastInputTick: () => {
      const info = Buffer.alloc(8);
      info.writeUInt32LE(8, 0);
      return user32.GetLastInputInfo(info) ? info.readUInt32LE(4) : 0;
    },
    tick: () => kernel32.GetTickCount(),
    virtualDesk: () => ({
      x: user32.GetSystemMetrics(SM_XVIRTUALSCREEN),
      y: user32.GetSystemMetrics(SM_YVIRTUALSCREEN),
      width: user32.GetSystemMetrics(SM_CXVIRTUALSCREEN),
      height: user32.GetSystemMetrics(SM_CYVIRTUALSCREEN),
    }),
  };
}

/** e2e 用：只记下来，不动真鼠标（开发机正被人用着）。 */
export function createRecordingInjector(
  log: string[],
  virtual: Rect = { x: 0, y: 0, width: 1920, height: 1080 },
): DesktopInjector {
  const started = Date.now();
  return {
    move: (dx, dy) => log.push(`move ${dx} ${dy}`),
    button: (button, down, dx, dy) =>
      log.push(`button ${button} ${down ? "down" : "up"} ${dx} ${dy}`),
    wheel: (dx, dy) => log.push(`wheel ${dx} ${dy}`),
    key: (vk, extended, down) =>
      log.push(`key ${vk}${extended ? " ext" : ""} ${down ? "down" : "up"}`),
    lastInputTick: () => 0,
    tick: () => Date.now() - started,
    virtualDesk: () => virtual,
  };
}
