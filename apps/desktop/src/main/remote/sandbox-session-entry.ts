/**
 * 远程会话的沙盒小进程（docs/远程主机开发计划.md R2.1）：主进程以 ELECTRON_RUN_AS_NODE 拉起，一个会话一个。
 *
 * 为什么单独一个进程：sandbox-runtime 的配置（可写目录、可联网域名）是整个进程一份，
 * 每个开放项目要各是各的沙盒，就各起一个进程，各自 initialize。
 * 这个进程用 srt-win 以沙盒账户起会话脚本（session-host.ps1），把它的输出原样转给主进程；
 * 主进程结束这个进程时，srt-win 按 --held-by 连同会话和它起的一切一起结束。
 *
 * 参数：argv[2] 是 base64 的 JSON（SandboxSessionSpec）。
 */

import { spawn } from "node:child_process";

export interface SandboxSessionSpec {
  readonly srtWin: string;
  readonly powershell: string;
  readonly hostScript: string;
  readonly inbox: string;
  readonly projectRoot: string;
  readonly startDir: string;
  readonly shell: "powershell" | "cmd";
  readonly allowedDomains: readonly string[];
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
  const spec = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as SandboxSessionSpec;
  const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
  try {
    await SandboxManager.initialize({
      network: { allowedDomains: [...spec.allowedDomains], deniedDomains: [] },
      filesystem: {
        denyRead: [],
        allowRead: [spec.hostScript.replace(/[\\/][^\\/]+$/, "")],
        allowWrite: [spec.projectRoot, spec.inbox],
        denyWrite: [],
      },
      windows: { srtWin: { path: spec.srtWin } },
    } as never);
  } catch (error) {
    fail(`沙盒起不来：${error instanceof Error ? error.message : String(error)}`, 3);
  }
  const wrapped = await SandboxManager.wrapWithSandboxArgv(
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

void main().catch((error: unknown) => {
  fail(error instanceof Error ? error.message : String(error), 5);
});
