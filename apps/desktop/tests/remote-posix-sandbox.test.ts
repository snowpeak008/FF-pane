/**
 * 八第 2 步（docs/远程多平台与联机方式计划.md §19）：Mac、Linux 的沙盒。
 * - 沙盒状态按系统分（哪儿都能跑的单测）；
 * - Mac、Linux 上真跑（CI 的 remote-posix.yml）：沙盒里的 zsh / bash 会话，项目里能写、项目外写不了。
 *   Linux 上要先装好 bubblewrap、socat、ripgrep，缺了就跳过并说缺什么（CI 上会装好）。
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { posixSessionArgv } from "../src/main/remote/host-sessions";
import {
  installSandbox,
  LINUX_INSTALL_COMMANDS,
  linuxSandboxStatus,
  MAC_SANDBOX_EXEC,
  readSandboxStatus,
} from "../src/main/remote/sandbox-admin";
import {
  posixSandboxCommand,
  type SandboxSessionSpec,
  sandboxConfigFor,
} from "../src/main/remote/sandbox-session-entry";
import { RemoteSession } from "../src/main/remote/session";

describe("沙盒状态按系统分", () => {
  it("Mac：系统自带就算装好了；没有 sandbox-exec 说清楚", async () => {
    expect(await readSandboxStatus("", "darwin", (p) => p === MAC_SANDBOX_EXEC)).toEqual({
      state: "installed",
      detail: "macOS 自带，不用装",
    });
    expect(await readSandboxStatus("", "darwin", () => false)).toMatchObject({
      state: "unsupported",
    });
  });

  it("Linux：缺什么写什么，给各发行版的安装命令；不能在 FF-pane 里点装", async () => {
    expect(linuxSandboxStatus([])).toEqual({ state: "installed" });
    const missing = linuxSandboxStatus(["bubblewrap (bwrap) not installed", "socat not installed"]);
    expect(missing).toMatchObject({ state: "not-installed" });
    expect(missing.detail).toContain("bubblewrap");
    expect(missing.installCommands).toEqual(LINUX_INSTALL_COMMANDS);
    expect(missing.canInstall).toBeUndefined();
    expect(LINUX_INSTALL_COMMANDS[0]).toContain("sudo apt install bubblewrap socat ripgrep");
    expect((await installSandbox("", "linux")).error).toContain("自己在终端里装");
    expect((await installSandbox("", "darwin")).error).toContain("不用装");
  });
});

// ---------- 真沙盒（Mac、Linux） ----------

const HOST_SCRIPT_SH = resolve(__dirname, "../resources/remote/session-host.sh");
const posix = process.platform === "darwin" || process.platform === "linux";
const SHELL =
  process.platform === "darwin"
    ? "/bin/zsh"
    : (["/bin/bash", "/usr/bin/bash"].find((p) => existsSync(p)) ?? "/bin/bash");

let missing: string | undefined;
let manager: typeof import("@anthropic-ai/sandbox-runtime").SandboxManager | undefined;

beforeAll(async () => {
  if (!posix) {
    return;
  }
  const lib = await import("@anthropic-ai/sandbox-runtime");
  const errors = lib.SandboxManager.checkDependencies().errors;
  if (errors.length > 0) {
    missing = errors.join("；");
    console.warn(`跳过真沙盒测试，缺：${missing}`);
    return;
  }
  manager = lib.SandboxManager;
});

afterAll(async () => {
  await manager?.reset().catch(() => undefined);
});

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  // Mac 的 /var 是 /private/var 的链接：沙盒规矩按真实路径写
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

describe.skipIf(!posix)("真沙盒里的会话（Mac、Linux）", () => {
  it("项目里能写；项目外写不了；变量和目录照样保留", async (ctx) => {
    if (manager === undefined) {
      ctx.skip();
      return;
    }
    const project = tempDir("ffpane-sbx-proj-");
    const outside = tempDir("ffpane-sbx-out-");
    const inbox = join(tempDir("ffpane-sbx-inbox-"), "box");
    // 和沙盒小进程一样：包沙盒之前收件目录要已经在（Linux 的 bwrap 不给不存在的路径开写）
    mkdirSync(inbox, { recursive: true });
    const spec: SandboxSessionSpec = {
      platform: process.platform,
      srtWin: "",
      powershell: "",
      hostScript: HOST_SCRIPT_SH,
      shellPath: SHELL,
      inbox,
      projectRoot: project,
      startDir: project,
      shell: process.platform === "darwin" ? "zsh" : "bash",
      allowedDomains: [],
    };
    await manager.initialize(sandboxConfigFor(spec) as never);
    cleanups.push(() => manager?.reset() ?? Promise.resolve());
    const wrapped = await manager.wrapWithSandboxArgv(
      posixSandboxCommand(spec),
      SHELL,
      undefined,
      undefined,
      project,
    );
    // 起始目录由会话自己记：重启时用的启动命令一样（收件目录、项目都不变）
    expect(posixSessionArgv(SHELL, HOST_SCRIPT_SH, inbox, project)).toContain(inbox);
    let seq = 0;
    const session = new RemoteSession(
      "sbx",
      inbox,
      project,
      () => {
        const [exe = "", ...args] = wrapped.argv;
        return spawn(exe, args, {
          cwd: project,
          env: wrapped.env,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      },
      () => Date.now(),
      () => ++seq,
    );
    cleanups.push(() => session.close());
    const inside = await session.run(
      "echo ok > in.txt && z=9 && echo wrote",
      "remote",
      "t",
      60_000,
    );
    expect(inside).toMatchObject({ status: "done", exitCode: 0, output: "wrote" });
    expect(readFileSync(join(project, "in.txt"), "utf8").trim()).toBe("ok");
    const escaped = await session.run(
      `echo bad > '${join(outside, "out.txt")}'`,
      "remote",
      "t",
      60_000,
    );
    expect(escaped.exitCode).not.toBe(0);
    expect(existsSync(join(outside, "out.txt"))).toBe(false);
    expect((await session.run('echo "z=$z"', "remote", "t", 60_000)).output).toBe("z=9");
  }, 120_000);
});
