/**
 * 远程会话的沙盒小进程（docs/远程主机开发计划.md R2.1；八加了 Mac、Linux）：主进程以 ELECTRON_RUN_AS_NODE 拉起，一个会话一个。
 *
 * 为什么单独一个进程：sandbox-runtime 的配置（可写目录、可联网域名）是整个进程一份，
 * 每个开放项目要各是各的沙盒，就各起一个进程，各自 initialize。
 * - Windows：用 srt-win 以沙盒账户起会话脚本（session-host.ps1），把它的输出原样转给主进程；
 *   主进程结束这个进程时，srt-win 按 --held-by 连同会话和它起的一切一起结束。
 * - Mac、Linux：sandbox-runtime 用系统自带的 sandbox-exec（Mac）或 bubblewrap（Linux）包住 zsh / bash 会话脚本
 *   （session-host.sh）；主进程按进程组结束这个进程和它起的一切。沙盒起不来就报错，不退成用主人的身份跑。
 *
 * 参数：argv[2] 是 base64 的 JSON（SandboxSessionSpec）。
 */

import { spawn } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";

export interface SandboxSessionSpec {
  /** B 是哪个系统（主进程填的；没有就是 Windows，2.5.0 及以前只有 Windows）。 */
  readonly platform?: NodeJS.Platform;
  readonly srtWin: string;
  readonly powershell: string;
  /** 会话脚本：Windows 是 session-host.ps1，Mac、Linux 是 session-host.sh。 */
  readonly hostScript: string;
  /** zsh / bash 在哪（Mac、Linux）。 */
  readonly shellPath?: string;
  /** Linux：sandbox-runtime 的 apply-seccomp 在哪（安装版解包出来的，九）。 */
  readonly seccompApplyPath?: string;
  readonly inbox: string;
  readonly projectRoot: string;
  readonly startDir: string;
  readonly shell: "powershell" | "cmd" | "zsh" | "bash";
  readonly allowedDomains: readonly string[];
}

/** 给 shell 的单引号字符串（里面的单引号写成 '\''）。 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Mac、Linux：沙盒里跑的那一行命令（登录 shell 起会话脚本）。 */
export function posixSandboxCommand(spec: SandboxSessionSpec): string {
  return [
    "exec",
    shellQuote(spec.shellPath ?? "/bin/bash"),
    "-l",
    shellQuote(spec.hostScript),
    shellQuote(spec.inbox),
    shellQuote(spec.startDir),
  ].join(" ");
}

/** 沙盒的规矩：只能写项目和收件目录；能连的域名照项目设置。 */
export function sandboxConfigFor(spec: SandboxSessionSpec): Record<string, unknown> {
  const windows = (spec.platform ?? "win32") === "win32";
  return {
    network: { allowedDomains: [...spec.allowedDomains], deniedDomains: [] },
    filesystem: {
      denyRead: [],
      ...(windows ? { allowRead: [spec.hostScript.replace(/[\\/][^\\/]+$/, "")] } : {}),
      allowWrite: [spec.projectRoot, spec.inbox],
      denyWrite: [],
    },
    ...(windows ? { windows: { srtWin: { path: spec.srtWin } } } : {}),
    ...(spec.platform === "linux" && spec.seccompApplyPath !== undefined
      ? { seccomp: { applyPath: spec.seccompApplyPath } }
      : {}),
  };
}

/** 换成真实路径；不存在、读不出来就照原样。 */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function fail(message: string, code: number): never {
  process.stdout.write(`@@FF fatal ${Buffer.from(message, "utf8").toString("base64")}\n`);
  process.exit(code);
}

async function main(): Promise<void> {
  const raw = process.argv[2];
  if (raw === undefined) {
    fail("缺参数", 2);
  }
  const given = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as SandboxSessionSpec;
  // Linux 的 bwrap 只给已经存在的目录开写：收件目录先建好，不然会话在里面建不了命名管道
  mkdirSync(given.inbox, { recursive: true });
  // 沙盒按真实路径放行：Windows 上项目在 8.3 短名（RUNNER~1）、subst 盘符下时，按原写法给的可写目录不算数，
  // 会话起不来，A 那边只看到「控制通道超时」（2026-12-16 本机复现）。Mac 上 /tmp 其实是 /private/tmp，同理。
  const spec: SandboxSessionSpec = {
    ...given,
    projectRoot: realPath(given.projectRoot),
    startDir: realPath(given.startDir),
    inbox: realPath(given.inbox),
    hostScript: realPath(given.hostScript),
  };
  const windows = (spec.platform ?? "win32") === "win32";
  const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
  if (!windows) {
    const deps = SandboxManager.checkDependencies();
    if (deps.errors.length > 0) {
      fail(`沙盒起不来，缺：${deps.errors.join("；")}`, 3);
    }
  }
  try {
    await SandboxManager.initialize(sandboxConfigFor(spec) as never);
  } catch (error) {
    fail(`沙盒起不来：${error instanceof Error ? error.message : String(error)}`, 3);
  }
  const wrapped = windows
    ? await SandboxManager.wrapWithSandboxArgv(
        spec.startDir,
        {
          exe: spec.powershell.replace(/\\/g, "/"),
          args: [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            spec.hostScript,
            "-Inbox",
            spec.inbox,
            "-Shell",
            spec.shell,
            "-StartDir",
          ],
        },
        undefined,
        undefined,
        spec.projectRoot,
      )
    : await SandboxManager.wrapWithSandboxArgv(
        posixSandboxCommand(spec),
        spec.shellPath ?? "/bin/bash",
        undefined,
        undefined,
        spec.projectRoot,
      );
  const [exe, ...args] = wrapped.argv;
  if (exe === undefined) {
    fail("沙盒没给出启动命令", 4);
  }
  const child = spawn(exe, args, {
    cwd: spec.projectRoot,
    env: wrapped.env,
    stdio: ["ignore", "inherit", "pipe"],
    windowsHide: true,
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    process.stdout.write(`@@FF err ${chunk.toString("base64")}\n`);
  });
  child.on("exit", (code) => {
    void SandboxManager.reset()
      .catch(() => undefined)
      .finally(() => process.exit(code ?? 0));
  });
}

// 只在被当成入口跑的时候起（测试里 import 这个文件只拿上面的函数）
if (
  process.argv[1] !== undefined &&
  /remote-sandbox-session|sandbox-session-entry/.test(process.argv[1])
) {
  void main().catch((error: unknown) => {
    fail(error instanceof Error ? error.message : String(error), 5);
  });
}
