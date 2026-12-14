/**
 * 八第 1 步（docs/远程多平台与联机方式计划.md §19）：zsh / bash 会话（session-host.sh）。
 * Windows 上用 Git 带的 bash 真跑（和 Mac、Linux 上同一个脚本）；Mac、Linux 上用系统的 bash，有 zsh 也用 zsh 跑一遍。
 * 另外：B 按系统给命令行、旧版 A 不能跑 zsh / bash、沙盒小进程的启动参数。
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultRemoteShell,
  EMPTY_HOST_CONFIG,
  type HostConfig,
  isPosixShell,
  type PairedPeer,
  type RemoteShare,
  remoteShellsFor,
  withPeer,
  withShare,
} from "../src/main/remote/host-config";
import { type ApprovedRequest, createHostHandler } from "../src/main/remote/host-handler";
import {
  HostSessions,
  posixSessionArgv,
  resolvePosixShell,
} from "../src/main/remote/host-sessions";
import {
  DEFAULT_LOCAL_FEATURES,
  encodeFeatureVersions,
  localSystemInfo,
  parseRemoteRequest,
  parseSystemInfo,
  REMOTE_FEATURE_VERSIONS,
  type RemoteCaller,
} from "../src/main/remote/protocol";
import { recipeError, recipeTemplates, unityProgramFor } from "../src/main/remote/recipes";
import {
  posixSandboxCommand,
  type SandboxSessionSpec,
  sandboxConfigFor,
  shellQuote,
} from "../src/main/remote/sandbox-session-entry";
import { killProcessGroup, parseHostLine, RemoteSession } from "../src/main/remote/session";

const HOST_SCRIPT_SH = resolve(__dirname, "../resources/remote/session-host.sh");
const onWindows = process.platform === "win32";

/** Windows 上找 Git 带的 bash（不用 System32 里的 WSL 启动器）；Mac、Linux 上用系统的。 */
function findBash(): string | undefined {
  if (!onWindows) {
    return ["/bin/bash", "/usr/bin/bash"].find((p) => existsSync(p));
  }
  const fromEnv = process.env["FF_PANE_TEST_BASH"];
  if (fromEnv !== undefined && existsSync(fromEnv)) {
    return fromEnv;
  }
  // git.exe 可能在 <Git>/cmd、<Git>/bin 或 <Git>/mingw64/bin 下：往上找 <Git>/bin/bash.exe
  const gits = (spawnSync("where.exe", ["git"], { encoding: "utf8" }).stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  for (const git of gits) {
    let dir = dirname(git);
    for (let i = 0; i < 3; i += 1) {
      const found = [join(dir, "bin", "bash.exe"), join(dir, "usr", "bin", "bash.exe")].find((p) =>
        existsSync(p),
      );
      if (found !== undefined) {
        return found;
      }
      dir = dirname(dir);
    }
  }
  return undefined;
}

const BASH = findBash();
const caller: RemoteCaller = { permission: "yolo", windowTitle: "执行者" };
const ZSH = onWindows ? undefined : ["/bin/zsh", "/usr/bin/zsh"].find((p) => existsSync(p));

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      // Windows 上停会话的 taskkill 是异步的，Git Bash 可能还占着目录一会儿：多试几次，删不掉也不算失败
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch {
        // 临时目录，系统会清
      }
    }
  }
});

function tempDir(prefix = "ffpane-posix-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function launcher(shellPath: string) {
  return ({ inbox, startDir }: { inbox: string; startDir: string }) => {
    const [exe = "", ...args] = posixSessionArgv(shellPath, HOST_SCRIPT_SH, inbox, startDir);
    return spawn(exe, args, {
      detached: !onWindows,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  };
}

/** 命令行里带 tag 的会话脚本进程（Windows 上是 Git Bash 的 bash.exe，含启动器和读取子进程）。 */
function scriptPids(tag: string): number[] {
  if (onWindows) {
    const out =
      spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "Name='bash.exe'" | Where-Object { $_.CommandLine -like '*${tag}*' }).ProcessId`,
        ],
        { encoding: "utf8", windowsHide: true },
      ).stdout ?? "";
    return out
      .split(/\s+/)
      .filter((x) => x !== "")
      .map(Number);
  }
  const out = spawnSync("ps", ["-axo", "pid=,args="], { encoding: "utf8" }).stdout ?? "";
  return out
    .split("\n")
    .filter((line) => line.includes(tag) && line.includes("session-host"))
    .map((line) => Number.parseInt(line.trim(), 10));
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return check();
}

function newSession(shellPath: string): { session: RemoteSession; project: string; tag: string } {
  const project = tempDir();
  const inboxParent = tempDir("ffpane-inbox-");
  let seq = 0;
  const session = new RemoteSession(
    "s1",
    join(inboxParent, "box"),
    project,
    launcher(shellPath),
    () => Date.now(),
    () => ++seq,
  );
  cleanups.push(() => session.close());
  return { session, project, tag: basename(inboxParent) };
}

describe("会话脚本的输出行", () => {
  it("outr 原样不解码、保留空格；别的种类照旧 base64", () => {
    expect(parseHostLine("@@FF outr   两个空格开头 \r")).toEqual({
      kind: "out",
      text: "  两个空格开头 ",
    });
    expect(parseHostLine("@@FF outr ")).toEqual({ kind: "out", text: "" });
    expect(parseHostLine(`@@FF done ${Buffer.from("0 True /tmp").toString("base64")}`)).toEqual({
      kind: "done",
      text: "0 True /tmp",
    });
  });
});

const shells: [string, string | undefined][] = [
  ["bash", BASH],
  ["zsh", ZSH],
];

for (const [name, shellPath] of shells) {
  describe.skipIf(shellPath === undefined)(`真 ${name} 会话`, () => {
    const sh = shellPath as string;

    it("变量、当前目录在命令之间保留；退出码；不抢输入；没换行结尾的输出", async () => {
      const { session, project } = newSession(sh);
      expect((await session.run("x=20", "remote", "t", 20_000)).status).toBe("done");
      const twice = await session.run("echo $((x * 2 + 2))", "remote", "t", 20_000);
      expect(twice).toMatchObject({ status: "done", output: "42", exitCode: 0 });
      await session.run("mkdir sub && cd sub", "remote", "t", 20_000);
      expect(basename(session.cwd)).toBe("sub");
      expect(session.cwd).not.toBe(project);
      expect((await session.run("(exit 3)", "remote", "t", 20_000)).exitCode).toBe(3);
      // 读标准输入的命令读到空，不会卡住、不会吃掉后面的命令
      const stdin = await session.run('read v; echo "got[$v]"', "remote", "t", 20_000);
      expect(stdin).toMatchObject({ status: "done", output: "got[]" });
      const partial = await session.run('printf "a\\nno-newline"', "remote", "t", 20_000);
      expect(partial.output).toBe("a\nno-newline");
      // 输出里有和协议很像的字、中文，原样出来
      const tricky = await session.run('echo "中文 @@FF done x"', "remote", "t", 20_000);
      expect(tricky.output).toBe("中文 @@FF done x");
      // 标准错误和标准输出合在一起
      expect((await session.run("echo oops 1>&2", "remote", "t", 20_000)).output).toBe("oops");
    }, 60_000);

    it("长命令先返回 running，poll 取后来的输出；后台程序不卡住命令结束", async () => {
      const { session } = newSession(sh);
      const first = await session.run(
        "for i in 1 2 3; do echo line$i; sleep 1; done",
        "remote",
        "t",
        300,
      );
      expect(first.status).toBe("running");
      await expect(session.run("echo no", "remote", "t", 0)).rejects.toThrow("还在跑");
      let done = await session.poll(10_000);
      while (done !== undefined && done.status !== "done") {
        done = await session.poll(10_000, 0);
      }
      expect(done?.exitCode).toBe(0);
      const all = await session.poll(0, 0);
      expect(all?.output).toBe("line1\nline2\nline3");
      const started = Date.now();
      const bg = await session.run("(sleep 8; echo late) & echo started", "remote", "t", 15_000);
      expect(bg).toMatchObject({ status: "done", output: "started" });
      expect(Date.now() - started).toBeLessThan(6000);
    }, 60_000);

    it("停止：整组结束、会话重启回到原目录，变量没了", async () => {
      const { session } = newSession(sh);
      await session.run("mkdir keep && cd keep; y=7", "remote", "t", 20_000);
      const long = await session.run("sleep 60", "remote", "t", 300);
      expect(long.status).toBe("running");
      const cwd = await session.interrupt();
      expect(basename(cwd)).toBe("keep");
      const after = await session.run('echo "y=[$y]"; pwd', "remote", "t", 20_000);
      expect(after.output.split("\n")[0]).toBe("y=[]");
      expect(basename(after.cwd)).toBe("keep");
    }, 60_000);

    it("停止、关会话都不漏进程；收件目录被删，脚本自己退出", async () => {
      // 停止：旧会话的进程（Windows 上包括 Git Bash 启动器下面真跑脚本的 bash）都要结束
      const { session, tag } = newSession(sh);
      await session.run("echo hi", "remote", "t", 20_000);
      const before = scriptPids(tag);
      expect(before.length).toBeGreaterThan(0);
      await session.interrupt();
      const alive = (): number[] => scriptPids(tag).filter((pid) => before.includes(pid));
      expect(await until(() => alive().length === 0, 10_000)).toBe(true);
      // 关会话：一个都不留
      await session.close();
      expect(await until(() => scriptPids(tag).length === 0, 10_000)).toBe(true);

      // 收件目录被删（没人发 stop）：脚本自己退出，不一直空转
      const parent = tempDir("ffpane-inbox-");
      const box = join(parent, "box");
      mkdirSync(box);
      const child = launcher(sh)({ inbox: box, startDir: tempDir() });
      cleanups.push(async () => {
        killProcessGroup(child);
      });
      await new Promise<void>((ready) => {
        child.stdout?.on("data", (chunk: Buffer) => {
          if (chunk.toString("utf8").includes("@@FF ready")) {
            ready();
          }
        });
      });
      const exited = new Promise((r) => child.once("exit", r));
      rmSync(box, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      await exited;
      expect(await until(() => scriptPids(basename(parent)).length === 0, 10_000)).toBe(true);
    }, 60_000);
  });
}

describe("B 按系统给命令行", () => {
  it("Windows：PowerShell、cmd；Mac：zsh、bash；Linux：bash、zsh。第一个是默认的", () => {
    expect(remoteShellsFor("win32")).toEqual(["powershell", "cmd"]);
    expect(remoteShellsFor("darwin")).toEqual(["zsh", "bash"]);
    expect(remoteShellsFor("linux")).toEqual(["bash", "zsh"]);
    expect(defaultRemoteShell("darwin")).toBe("zsh");
    expect(isPosixShell("zsh")).toBe(true);
    expect(isPosixShell("cmd")).toBe(false);
  });

  it("zsh、bash 只认系统里固定的位置，没有就说清楚", () => {
    expect(resolvePosixShell("zsh", (p) => p === "/usr/bin/zsh")).toBe("/usr/bin/zsh");
    expect(() => resolvePosixShell("bash", () => false)).toThrow("这台电脑上没有 bash");
  });

  const peer: PairedPeer = {
    deviceId: "aaaaaaaa-1111",
    name: "A",
    publicKey: "k",
    fingerprint: "f",
    pairedAt: 1,
    projectIds: ["p1"],
  };
  const approved = (share: RemoteShare, root: string): ApprovedRequest => ({
    peer,
    share,
    project: { id: "p1", name: "后端", rootPath: root },
    permission: "yolo",
    origin: "lan",
  });
  const sessionsFor = (platform: NodeJS.Platform) => {
    const sessions = new HostSessions({
      globalRoot: tempDir("ffpane-root-"),
      hostScript: resolve(__dirname, "../resources/remote/session-host.ps1"),
      sandboxEntry: "",
      execPath: process.execPath,
      srtWinPath: () => "",
      allowedDomains: async () => [],
      audit: async () => {},
      addNote: () => {},
      now: () => Date.now(),
      platform,
      ...(BASH !== undefined ? { posixShellPath: () => BASH } : {}),
    });
    cleanups.push(() => sessions.close());
    return sessions;
  };

  it("系统上没有的命令行不起会话：Windows 上的 bash、Mac 上的 PowerShell", async () => {
    const exec = {
      op: "shell.exec" as const,
      projectId: "p1",
      command: "echo x",
      waitSec: 5,
      caller,
    };
    const win = await sessionsFor("win32").execute(
      approved({ projectId: "p1", maxPermission: "yolo", shell: "bash" }, tempDir()),
      exec,
    );
    expect(win).toMatchObject({ ok: false, code: "failed" });
    expect(win.ok ? "" : win.error).toContain("Windows）上没有 bash 会话");
    const mac = await sessionsFor("darwin").execute(
      approved({ projectId: "p1", maxPermission: "yolo", shell: "powershell" }, tempDir()),
      exec,
    );
    expect(mac.ok ? "" : mac.error).toContain("macOS）上没有 powershell 会话");
  });

  it.skipIf(BASH === undefined)(
    "全放开的 bash 项目：用 B 主人的身份起 bash 会话，命令照跑",
    async () => {
      const root = tempDir();
      writeFileSync(join(root, "hello.txt"), "hi");
      const result = await sessionsFor("linux").execute(
        approved({ projectId: "p1", maxPermission: "yolo", shell: "bash" }, root),
        { op: "shell.exec", projectId: "p1", command: "cat hello.txt", waitSec: 20, caller },
      );
      expect(result).toMatchObject({ ok: true, status: "done", output: "hi", mode: "full" });
    },
    60_000,
  );
});

describe("旧版 A 不能在 zsh / bash 里跑命令", () => {
  const share: RemoteShare = { projectId: "p1", maxPermission: "yolo", shell: "zsh" };
  function handlerFor(features: readonly string[]) {
    const versions = Object.fromEntries(
      Object.entries(REMOTE_FEATURE_VERSIONS).filter(([name]) => features.includes(name)),
    );
    let config: HostConfig = withShare(EMPTY_HOST_CONFIG, share);
    config = withPeer(config, {
      deviceId: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
      name: "A",
      publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
      fingerprint: "f",
      pairedAt: 1,
      projectIds: ["p1"],
      features,
      featureVersions: encodeFeatureVersions(versions),
    });
    const peer = config.peers[0] as PairedPeer;
    const executed: string[] = [];
    const handle = createHostHandler({
      readConfig: async () => config,
      updatePeerName: async () => {},
      listProjects: async () => [{ id: "p1", name: "后端", rootPath: "/b/p1" }],
      self: () => ({ deviceId: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb", name: "B" }),
      isPaused: () => false,
      now: () => 1,
      execute: async (_approved, request) => {
        executed.push(request.op);
        return { ok: true };
      },
    });
    return { peer, handle, executed };
  }

  it("A 不会 shell.posix：跑命令被拒、写清楚要更新 A；看文件照常", async () => {
    const old = DEFAULT_LOCAL_FEATURES.features.filter((f) => f !== "shell.posix");
    const { peer, handle, executed } = handlerFor(old);
    const denied = await handle(
      peer,
      { op: "shell.exec", projectId: "p1", command: "ls", waitSec: 1, caller },
      "lan",
    );
    expect(denied).toMatchObject({ ok: false, code: "unsupported" });
    expect(denied.ok ? "" : denied.error).toContain("用 zsh 跑命令，本机（A）的 FF-pane 太旧");
    const read = await handle(peer, { op: "fs.list", projectId: "p1", path: ".", caller }, "lan");
    expect(read.ok).toBe(true);
    expect(executed).toEqual(["fs.list"]);
  });

  it("A 会 shell.posix：照常跑", async () => {
    const { peer, handle, executed } = handlerFor(DEFAULT_LOCAL_FEATURES.features);
    const ok = await handle(
      peer,
      { op: "shell.exec", projectId: "p1", command: "ls", waitSec: 1, caller },
      "lan",
    );
    expect(ok.ok).toBe(true);
    expect(executed).toEqual(["shell.exec"]);
  });
});

describe("Mac、Linux 的沙盒小进程", () => {
  const spec: SandboxSessionSpec = {
    platform: "darwin",
    srtWin: "",
    powershell: "",
    hostScript: "/Applications/FF-pane.app/Contents/Resources/remote/session-host.sh",
    shellPath: "/bin/zsh",
    inbox: "/Users/b/.aiworkbench/remote/sessions/ab'c",
    projectRoot: "/Users/b/My Game",
    startDir: "/Users/b/My Game",
    shell: "zsh",
    allowedDomains: ["registry.npmjs.org"],
  };

  it("沙盒里跑的那一行：登录 shell 起会话脚本，路径都加引号（含单引号的也对）", () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(posixSandboxCommand(spec)).toBe(
      `exec '/bin/zsh' -l '/Applications/FF-pane.app/Contents/Resources/remote/session-host.sh' '/Users/b/.aiworkbench/remote/sessions/ab'\\''c' '/Users/b/My Game'`,
    );
  });

  it("沙盒规矩：只能写项目和收件目录；Mac、Linux 不带 Windows 的设置", () => {
    expect(sandboxConfigFor(spec)).toEqual({
      network: { allowedDomains: ["registry.npmjs.org"], deniedDomains: [] },
      filesystem: {
        denyRead: [],
        allowWrite: ["/Users/b/My Game", "/Users/b/.aiworkbench/remote/sessions/ab'c"],
        denyWrite: [],
      },
    });
    const win = sandboxConfigFor({
      ...spec,
      platform: "win32",
      srtWin: "C:/srt-win.exe",
      hostScript: "C:/res/remote/session-host.ps1",
    });
    expect(win["windows"]).toEqual({ srtWin: { path: "C:/srt-win.exe" } });
    expect((win["filesystem"] as { allowRead: string[] }).allowRead).toEqual(["C:/res/remote"]);
  });
});

describe.skipIf(onWindows)("按进程组停", () => {
  it("连同子进程一起结束", async () => {
    const child = spawn("/bin/sh", ["-c", "sleep 60 & sleep 60; wait"], {
      detached: true,
      stdio: "ignore",
    });
    await new Promise((r) => setTimeout(r, 300));
    const pid = child.pid as number;
    const exited = new Promise((r) => child.once("exit", r));
    killProcessGroup(child);
    await exited;
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(-pid, 0)).toThrow();
  });
});

describe("打招呼时互报系统和芯片", () => {
  it("本机的、对方报的：认得出的留下，怪的当没报", () => {
    expect(localSystemInfo("darwin", "arm64")).toEqual({ platform: "darwin", arch: "arm64" });
    expect(localSystemInfo("freebsd", "x64")).toEqual({ platform: "other", arch: "x64" });
    expect(parseSystemInfo({ platform: "linux", arch: "x64" })).toEqual({
      platform: "linux",
      arch: "x64",
    });
    expect(parseSystemInfo({ platform: "dos", arch: "x64" })).toBeUndefined();
    expect(parseSystemInfo({ platform: "linux", arch: "<script>" })).toBeUndefined();
    expect(parseSystemInfo(undefined)).toBeUndefined();
  });

  it("hello 请求里带系统；B 的回复里带本机系统，并记下 A 的", async () => {
    const parsed = parseRemoteRequest(
      JSON.stringify({
        v: 1,
        op: "hello",
        name: "A",
        system: { platform: "darwin", arch: "arm64" },
      }),
    );
    expect(parsed.ok && parsed.request.op === "hello" ? parsed.request.system : undefined).toEqual({
      platform: "darwin",
      arch: "arm64",
    });
    const seen: unknown[] = [];
    let config: HostConfig = withShare(EMPTY_HOST_CONFIG, {
      projectId: "p1",
      maxPermission: "yolo",
      shell: "bash",
    });
    config = withPeer(config, {
      deviceId: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
      name: "A",
      publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
      fingerprint: "f",
      pairedAt: 1,
      projectIds: ["p1"],
    });
    const handle = createHostHandler({
      readConfig: async () => config,
      updatePeerName: async () => {},
      updatePeerFeatures: async () => {},
      listProjects: async () => [{ id: "p1", name: "后端", rootPath: "/b/p1" }],
      self: () => ({ deviceId: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb", name: "B" }),
      isPaused: () => false,
      now: () => 1,
      notePeerSystem: (deviceId, system) => seen.push([deviceId, system]),
    });
    const reply = await handle(
      config.peers[0] as PairedPeer,
      { op: "hello", name: "A", system: { platform: "darwin", arch: "arm64" } },
      "lan",
    );
    expect(reply.ok ? reply["system"] : undefined).toEqual(localSystemInfo());
    expect(seen).toEqual([
      ["aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", { platform: "darwin", arch: "arm64" }],
    ]);
  });
});

describe("做法模板按系统给（Unity）", () => {
  it("Windows 照旧；Mac、Linux 换成各自的 Unity 路径、/ 分隔、出包平台", () => {
    const win = recipeTemplates("win32");
    expect(win[0]?.program).toBe(
      "C:\\Program Files\\Unity\\Hub\\Editor\\<版本>\\Editor\\Unity.exe",
    );
    expect(win[0]?.args).toContain("{任务目录}\\results.xml");
    expect(win[1]?.args).toContain("-buildWindows64Player");
    expect(win[1]?.args).toContain("{任务目录}\\build\\Game.exe");

    const mac = recipeTemplates("darwin");
    expect(mac[0]?.program).toBe(
      "/Applications/Unity/Hub/Editor/<版本>/Unity.app/Contents/MacOS/Unity",
    );
    expect(mac[0]?.args).toContain("{任务目录}/results.xml");
    expect(mac[1]?.args).toEqual(
      expect.arrayContaining(["-buildOSXUniversalPlayer", "{任务目录}/build/Game.app"]),
    );
    const linux = recipeTemplates("linux");
    expect(linux[0]?.program).toBe("/home/<用户名>/Unity/Hub/Editor/<版本>/Editor/Unity");
    expect(linux[1]?.args).toEqual(
      expect.arrayContaining(["-buildLinux64Player", "{任务目录}/build/Game.x86_64"]),
    );
    // 尖括号那段没换的不让存
    for (const t of [...mac, ...linux]) {
      expect(recipeError({ ...t, id: "r-test-1234" })).toContain("完整路径");
    }
    expect(
      recipeError({
        ...(mac[0] as (typeof mac)[number]),
        id: "r-test-1234",
        program: "/Applications/Unity/Hub/Editor/6000.0.1f1/Unity.app/Contents/MacOS/Unity",
      }),
    ).toBeUndefined();
    expect(unityProgramFor("darwin")).toContain("Unity.app");
  });
});
