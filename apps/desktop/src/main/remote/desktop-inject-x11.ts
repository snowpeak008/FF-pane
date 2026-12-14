/**
 * 远程桌面 B 端：在 Linux（X11）上注入键鼠（十一，docs/远程多平台与联机方式计划.md §14.3、§22）。
 * 用 koffi 调 libX11、libXtst（XTest 扩展）。Wayland 不走这里（只能看，desktop-inject.ts）。
 *
 * - 位置是 X 的根窗口坐标（像素）。
 * - 按键：KeyboardEvent.code → keysym（desktop-keymaps.ts）→ 按本机键盘布局换成 keycode。
 * - 滚轮是按钮 4、5（上下）、6、7（左右），一格按一下放一下。
 * - 本机有没有人在动：XScreenSaver 扩展的空闲时间（libXss）；没装这个库就不管（不停远程输入）。
 * 开发机是 Windows，这里只有单测（keysym 表）；真机要在 Linux 上测。
 */

import { createRequire } from "node:module";
import type { DesktopInjector } from "./desktop-inject";
import { wheelNotches, X11_BUTTON, X11_KEYSYM_BY_CODE } from "./desktop-keymaps";

interface X11 {
  XOpenDisplay(name: null): unknown;
  XFlush(display: unknown): number;
  XKeysymToKeycode(display: unknown, keysym: number): number;
  XDefaultRootWindow(display: unknown): number | bigint;
}

interface XTest {
  XTestFakeMotionEvent(
    display: unknown,
    screen: number,
    x: number,
    y: number,
    delay: number,
  ): number;
  XTestFakeButtonEvent(display: unknown, button: number, press: number, delay: number): number;
  XTestFakeKeyEvent(display: unknown, keycode: number, press: number, delay: number): number;
}

interface XScreenSaver {
  XScreenSaverQueryInfo(display: unknown, drawable: number | bigint, info: Buffer): number;
}

/** XScreenSaverInfo 里 idle（毫秒）的位置：64 位上 window 8、state 4、kind 4、til_or_since 8 之后。 */
export const XSS_IDLE_OFFSET = 24;

export function createX11Injector(): DesktopInjector | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  let x11: X11;
  let xtst: XTest;
  let xss: XScreenSaver | undefined;
  let display: unknown;
  try {
    const koffi = createRequire(import.meta.url)("koffi") as {
      load: (lib: string) => { func: (proto: string) => never };
    };
    const lib = koffi.load("libX11.so.6");
    const test = koffi.load("libXtst.so.6");
    x11 = {
      XOpenDisplay: lib.func("void* XOpenDisplay(const char* name)"),
      XFlush: lib.func("int XFlush(void* display)"),
      XKeysymToKeycode: lib.func("uint8_t XKeysymToKeycode(void* display, unsigned long keysym)"),
      XDefaultRootWindow: lib.func("unsigned long XDefaultRootWindow(void* display)"),
    } as unknown as X11;
    xtst = {
      XTestFakeMotionEvent: test.func(
        "int XTestFakeMotionEvent(void* display, int screen, int x, int y, unsigned long delay)",
      ),
      XTestFakeButtonEvent: test.func(
        "int XTestFakeButtonEvent(void* display, unsigned int button, int press, unsigned long delay)",
      ),
      XTestFakeKeyEvent: test.func(
        "int XTestFakeKeyEvent(void* display, unsigned int keycode, int press, unsigned long delay)",
      ),
    } as unknown as XTest;
    try {
      const ss = koffi.load("libXss.so.1");
      xss = {
        XScreenSaverQueryInfo: ss.func(
          "int XScreenSaverQueryInfo(void* display, unsigned long drawable, void* info)",
        ),
      } as unknown as XScreenSaver;
    } catch {
      xss = undefined;
    }
    display = x11.XOpenDisplay(null);
    if (display === null || display === undefined) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  const root = x11.XDefaultRootWindow(display);
  const flush = (): void => {
    x11.XFlush(display);
  };
  const click = (button: number): void => {
    xtst.XTestFakeButtonEvent(display, button, 1, 0);
    xtst.XTestFakeButtonEvent(display, button, 0, 0);
  };
  return {
    move: (x, y) => {
      xtst.XTestFakeMotionEvent(display, -1, Math.round(x), Math.round(y), 0);
      flush();
    },
    button: (button, down, x, y) => {
      xtst.XTestFakeMotionEvent(display, -1, Math.round(x), Math.round(y), 0);
      xtst.XTestFakeButtonEvent(display, X11_BUTTON[button], down ? 1 : 0, 0);
      flush();
    },
    wheel: (dx, dy) => {
      const vertical = wheelNotches(dy);
      const horizontal = wheelNotches(dx);
      for (let i = 0; i < Math.abs(vertical); i += 1) {
        click(vertical > 0 ? 5 : 4);
      }
      for (let i = 0; i < Math.abs(horizontal); i += 1) {
        click(horizontal > 0 ? 7 : 6);
      }
      flush();
    },
    key: (code, down) => {
      const keysym = X11_KEYSYM_BY_CODE.get(code);
      if (keysym === undefined) {
        return;
      }
      const keycode = x11.XKeysymToKeycode(display, keysym);
      if (keycode === 0) {
        return;
      }
      xtst.XTestFakeKeyEvent(display, keycode, down ? 1 : 0, 0);
      flush();
    },
    lastInputTick: () => {
      if (xss === undefined) {
        return 0;
      }
      const info = Buffer.alloc(64);
      if (xss.XScreenSaverQueryInfo(display, root, info) === 0) {
        return 0;
      }
      return Date.now() - Number(info.readBigUInt64LE(XSS_IDLE_OFFSET));
    },
    tick: () => Date.now(),
  };
}
