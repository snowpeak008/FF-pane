/**
 * 远程桌面在 B 上要的系统权限（十一，docs/远程多平台与联机方式计划.md §14.6、§22）。
 *
 * - Mac：「屏幕录制」（不然截到的是空的或只有桌面背景）和「辅助功能」（不然注入的键鼠被系统丢掉），
 *   只能 B 的人自己在系统设置里点。这里查开没开、直接打开对应的系统设置页。
 * - Linux Wayland：不能注入键鼠（只能看）；截屏走 PipeWire，每次开远程桌面系统会问共享哪块屏。
 * - Windows：不用权限。
 */

import { shell, systemPreferences } from "electron";
import { isWayland } from "./desktop-inject";

export interface DesktopPermissions {
  readonly platform: string;
  /** Mac：屏幕录制（granted、denied、not-determined……）。 */
  readonly screen?: string;
  /** Mac：辅助功能。 */
  readonly accessibility?: boolean;
  /** Linux：是不是 Wayland。 */
  readonly wayland?: boolean;
  /** 能不能注入键鼠（不能就只能看）。 */
  readonly canInject: boolean;
}

export function desktopPermissions(canInject: boolean): DesktopPermissions {
  if (process.platform === "darwin") {
    return {
      platform: "darwin",
      screen: systemPreferences.getMediaAccessStatus("screen"),
      accessibility: systemPreferences.isTrustedAccessibilityClient(false),
      canInject,
    };
  }
  if (process.platform === "linux") {
    return { platform: "linux", wayland: isWayland(), canInject };
  }
  return { platform: process.platform, canInject };
}

const MAC_PANES: Readonly<Record<"screen" | "accessibility", string>> = {
  screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
};

/** 打开 Mac 系统设置里对应的那一页（辅助功能顺带让系统弹一次请求）。别的系统不做什么。 */
export async function openDesktopPermission(kind: "screen" | "accessibility"): Promise<void> {
  if (process.platform !== "darwin") {
    return;
  }
  if (kind === "accessibility") {
    systemPreferences.isTrustedAccessibilityClient(true);
  }
  await shell.openExternal(MAC_PANES[kind]);
}
