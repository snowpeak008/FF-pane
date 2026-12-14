/**
 * 远程桌面 B 端的键鼠注入：接口、按系统挑一个（十、十一，docs/远程多平台与联机方式计划.md §14.3、§22）。
 *
 * 只给远程桌面的键鼠通道用（人在 A 上操作）；AI 的工具碰不到这里（§14.1）。
 * - Windows：SendInput（desktop-inject-win.ts）；
 * - Mac：CoreGraphics 的 CGEvent（desktop-inject-mac.ts），要「辅助功能」权限；
 * - Linux X11：XTest（desktop-inject-x11.ts）；Wayland 没有通用的办法，只能看。
 * 哪个都起不来（koffi 加载不了、库没装）就是 undefined：只能看，A 上写清楚。
 */

import { createMacInjector } from "./desktop-inject-mac";
import { createWindowsInjector } from "./desktop-inject-win";
import { createX11Injector } from "./desktop-inject-x11";

export interface DesktopInjector {
  /** 鼠标移到本机桌面上的一点（Windows、X11 是物理像素，Mac 是点）。 */
  move(x: number, y: number): void;
  button(button: 0 | 1 | 2, down: boolean, x: number, y: number): void;
  /** 滚轮（120 一格，dy 正数往下，和浏览器一样）。 */
  wheel(dx: number, dy: number): void;
  /** 按键（KeyboardEvent.code，键的位置）；这个系统没有的键不管。 */
  key(code: string, down: boolean): void;
  /** 系统记的最后一次输入时间（毫秒，和 tick 同一个钟）。 */
  lastInputTick(): number;
  tick(): number;
}

/** 按系统挑注入的；起不来回 undefined（只能看）。 */
export function createInjectorFor(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): DesktopInjector | undefined {
  if (platform === "win32") {
    return createWindowsInjector();
  }
  if (platform === "darwin") {
    return createMacInjector();
  }
  if (platform === "linux") {
    // Wayland 不让普通程序往别的窗口里注入键鼠：只能看
    if (env["XDG_SESSION_TYPE"] === "wayland" || env["DISPLAY"] === undefined) {
      return undefined;
    }
    return createX11Injector();
  }
  return undefined;
}

/** Linux 是不是 Wayland（只能看、开远程桌面时系统会问共享哪块屏）。 */
export function isWayland(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return platform === "linux" && env["XDG_SESSION_TYPE"] === "wayland";
}

/** e2e 用：只记下来，不动真鼠标（开发机正被人用着）。 */
export function createRecordingInjector(log: string[]): DesktopInjector {
  const started = Date.now();
  return {
    move: (x, y) => log.push(`move ${x} ${y}`),
    button: (button, down, x, y) => log.push(`button ${button} ${down ? "down" : "up"} ${x} ${y}`),
    wheel: (dx, dy) => log.push(`wheel ${dx} ${dy}`),
    key: (code, down) => log.push(`key ${code} ${down ? "down" : "up"}`),
    lastInputTick: () => 0,
    tick: () => Date.now() - started,
  };
}
