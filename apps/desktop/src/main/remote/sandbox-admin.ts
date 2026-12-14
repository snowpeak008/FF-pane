/**
 * 远程主机：B 上的沙盒装没装、装一次（R2.8；八、九加了 Mac、Linux）。
 *
 * 用的是 Anthropic 的 sandbox-runtime（和 Claude 窗口的沙盒是同一套，装一次两边都能用）。
 * - Windows：状态跑 `srt-win user status`（不用管理员）；安装用库里的 installWindowsSandboxAsync（弹一次 UAC），
 *   装完会让沙盒能读本机用户目录里的工具（凭据存放处除外），第一次可能要几分钟。
 * - Mac：用系统自带的 sandbox-exec，不用装。
 * - Linux：要 bubblewrap、socat、ripgrep（sandbox-runtime 查得出缺哪个）。FF-pane 不替人装（要 sudo），
 *   给出各发行版的安装命令；没装好就不跑命令，不退成用主人的身份跑。
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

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
  /** 能不能在 FF-pane 里点一下装（只有 Windows 能）。 */
  readonly canInstall?: boolean;
  /** 要人自己在终端里跑的安装命令（Linux）。 */
  readonly installCommands?: readonly string[];
}

/** Linux 上装沙盒要的东西：各发行版一行。 */
export const LINUX_INSTALL_COMMANDS: readonly string[] = [
  "Debian / Ubuntu：sudo apt install bubblewrap socat ripgrep",
  "Fedora：sudo dnf install bubblewrap socat ripgrep",
  "Arch：sudo pacman -S bubblewrap socat ripgrep",
  "openSUSE：sudo zypper install bubblewrap socat ripgrep",
];

/**
 * Ubuntu 23.10 起默认不让普通程序建用户命名空间（AppArmor），bubblewrap 装了也起不来。
 * 推荐只给 bwrap 放行（下面三行），不推荐整个关掉这层保护（最后一行，写明了）。
 */
export const LINUX_USERNS_COMMANDS: readonly string[] = [
  "只给 bwrap 放行（推荐）：",
  "printf 'abi <abi/4.0>,\\ninclude <tunables/global>\\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\\n  userns,\\n}\\n' | sudo tee /etc/apparmor.d/bwrap",
  "sudo systemctl reload apparmor",
  "或者整个关掉这层保护（不推荐）：sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0",
];

/** 真起一次 bubblewrap 的结果。 */
export interface BwrapProbe {
  readonly ok: boolean;
  readonly stderr: string;
}

/** Mac 自带的 sandbox-exec。 */
export const MAC_SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** Linux：sandbox-runtime 查出来缺的东西、真起一次 bubblewrap 的结果 → 状态。 */
export function linuxSandboxStatus(
  errors: readonly string[],
  probe?: BwrapProbe,
): RemoteSandboxStatus {
  if (errors.length > 0) {
    return {
      state: "not-installed",
      detail: `缺：${errors.join("；")}`,
      installCommands: LINUX_INSTALL_COMMANDS,
    };
  }
  if (probe !== undefined && !probe.ok) {
    const userns = /uid map|user namespace|Permission denied|Operation not permitted/i.test(
      probe.stderr,
    );
    return {
      state: "not-installed",
      detail: userns
        ? "装了 bubblewrap 但起不来：系统不让普通程序建用户命名空间（Ubuntu 23.10 起默认这样）"
        : `装了 bubblewrap 但起不来：${probe.stderr.trim().slice(0, 300)}`,
      ...(userns ? { installCommands: LINUX_USERNS_COMMANDS } : {}),
    };
  }
  return { state: "installed" };
}

/** Linux：真起一次 bubblewrap（和沙盒一样建用户命名空间），看系统让不让。 */
export function probeBwrap(): Promise<BwrapProbe> {
  return new Promise((resolve) => {
    execFile(
      "bwrap",
      ["--unshare-user", "--ro-bind", "/", "/", "--dev", "/dev", "true"],
      { timeout: 10_000, encoding: "utf8" },
      (error, _stdout, stderr) => {
        resolve({ ok: error === null, stderr: stderr ?? error?.message ?? "" });
      },
    );
  });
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

export async function readSandboxStatus(
  srtWin: string,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): Promise<RemoteSandboxStatus> {
  if (platform === "darwin") {
    return exists(MAC_SANDBOX_EXEC)
      ? { state: "installed", detail: "macOS 自带，不用装" }
      : { state: "unsupported", detail: `这台 Mac 上没有 ${MAC_SANDBOX_EXEC}` };
  }
  if (platform === "linux") {
    try {
      const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
      const errors = SandboxManager.checkDependencies().errors;
      return linuxSandboxStatus(errors, errors.length === 0 ? await probeBwrap() : undefined);
    } catch (error) {
      return { state: "unknown", detail: error instanceof Error ? error.message : String(error) };
    }
  }
  if (platform !== "win32") {
    return { state: "unsupported" };
  }
  const windows = await readWindowsStatus(srtWin);
  return windows.state === "not-installed" || windows.state === "outdated"
    ? { ...windows, canInstall: true }
    : windows;
}

function readWindowsStatus(srtWin: string): Promise<RemoteSandboxStatus> {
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
  platform: NodeJS.Platform = process.platform,
): Promise<{ readonly ok: boolean; readonly cancelled?: boolean; readonly error?: string }> {
  if (platform !== "win32") {
    return {
      ok: false,
      error:
        platform === "darwin"
          ? "Mac 用系统自带的沙盒，不用装"
          : "Linux 上要自己在终端里装（要 sudo）：照设置里写的命令装好，再回来刷新",
    };
  }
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
