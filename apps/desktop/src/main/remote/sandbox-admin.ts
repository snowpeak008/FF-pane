/**
 * 远程主机：B 上的沙盒装没装、装一次（R2.8）。
 *
 * 用的是 Anthropic 的 sandbox-runtime（和 Claude 窗口的沙盒是同一套，装一次两边都能用）。
 * 状态：跑 `srt-win user status`（不用管理员）；安装：库里的 installWindowsSandboxAsync（弹一次 UAC），
 * 装完会让沙盒能读本机用户目录里的工具（凭据存放处除外），第一次可能要几分钟。
 */

import { execFile } from "node:child_process";

/** 这一版 sandbox-runtime 要的安装版本（0.0.83 是 3）。 */
export const EXPECTED_SETUP_VERSION = 3;

export type RemoteSandboxState =
  | "installed"
  | "not-installed"
  | "outdated"
  | "unsupported"
  | "unknown";

export interface RemoteSandboxStatus {
  readonly state: RemoteSandboxState;
  readonly detail?: string;
}

export function parseUserStatus(text: string): RemoteSandboxStatus {
  try {
    const raw = JSON.parse(text) as {
      setup_version?: number;
      user?: { exists?: boolean };
    };
    if (raw.user?.exists !== true) {
      return { state: "not-installed" };
    }
    if (raw.setup_version !== EXPECTED_SETUP_VERSION) {
      return {
        state: "outdated",
        detail: `装的是第 ${String(raw.setup_version)} 版，要第 ${EXPECTED_SETUP_VERSION} 版`,
      };
    }
    return { state: "installed" };
  } catch {
    return { state: "unknown", detail: "读不出沙盒状态" };
  }
}

export function readSandboxStatus(srtWin: string): Promise<RemoteSandboxStatus> {
  if (process.platform !== "win32") {
    return Promise.resolve({ state: "unsupported" });
  }
  return new Promise((resolve) => {
    execFile(
      srtWin,
      ["user", "status"],
      { windowsHide: true, timeout: 20_000, encoding: "utf8" },
      (error, stdout) => {
        if (stdout !== undefined && stdout.trim() !== "") {
          resolve(parseUserStatus(stdout));
          return;
        }
        resolve({ state: "unknown", detail: error?.message ?? "srt-win 没有输出" });
      },
    );
  });
}

/** 安装（弹一次 UAC）。返回是否装好；用户点了「否」返回 cancelled。 */
export async function installSandbox(
  srtWin: string,
): Promise<{ readonly ok: boolean; readonly cancelled?: boolean; readonly error?: string }> {
  try {
    const lib = await import("@anthropic-ai/sandbox-runtime");
    const result = await lib.installWindowsSandboxAsync({
      srtWin: lib.resolveSrtWin({ path: srtWin }),
    });
    if (result.cancelled === true) {
      return { ok: false, cancelled: true };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
