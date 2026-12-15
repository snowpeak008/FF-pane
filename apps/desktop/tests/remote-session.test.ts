/**
 * 远程主机第二期：常驻命令会话（真 PowerShell）、B 端按有效档执行、路径限制、手动接管，
 * 以及（本机装了 Claude 那份 Windows 沙盒时）真沙盒里往项目外写被拒。
 */

import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRemotePath } from "../src/main/remote/fs-ops";
import type { PairedPeer, RemoteShare } from "../src/main/remote/host-config";
import type { ApprovedRequest } from "../src/main/remote/host-handler";
import { HostSessions } from "../src/main/remote/host-sessions";
import type { RemoteCaller } from "../src/main/remote/protocol";
import { clipOutput, parseHostLine, RemoteSession } from "../src/main/remote/session";

const HOST_SCRIPT = resolve(__dirname, "../resources/remote/session-host.ps1");
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const onWindows = process.platform === "win32";

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function tempDir(prefix = "ffpane-session-"): string {
  // 换成长名：GitHub 的 Windows 机器上临时目录是 8.3 短名（RUNNER~1），PowerShell 报的当前目录是长名。
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function launchFull(shell: "powershell" | "cmd" = "powershell") {
  return ({ inbox, startDir }: { inbox: string; startDir: string }) =>
    spawn(
      POWERSHELL,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        HOST_SCRIPT,
        "-Inbox",
        inbox,
        "-Shell",
        shell,
        "-StartDir",
        startDir,
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
}

function newSession(shell: "powershell" | "cmd" = "powershell"): {
  session: RemoteSession;
  project: string;
} {
  const project = tempDir();
  let seq = 0;
  const session = new RemoteSession(
    "s1",
    join(tempDir("ffpane-inbox-"), "box"),
    project,
    launchFull(shell),
    () => Date.now(),
    () => ++seq,
  );
  cleanups.push(() => session.close());
  return { session, project };
}

describe("会话输出的小工具", () => {
  it("太长留头尾，并说明省略了多少", () => {
    const clipped = clipOutput("a".repeat(100) + "b".repeat(100), 60);
    expect(clipped.truncated).toBe(true);
    expect(clipped.text.startsWith("a".repeat(20))).toBe(true);
    expect(clipped.text.endsWith("b".repeat(40))).toBe(true);
    expect(clipped.text).toContain("省略 140 字");
    expect(clipOutput("短").truncated).toBe(false);
  });

  it("解析会话脚本的行", () => {
    expect(parseHostLine(`@@FF out ${Buffer.from("中文").toString("base64")}`)).toEqual({
      kind: "out",
      text: "中文",
    });
    expect(parseHostLine("别的")).toBeUndefined();
  });
});

describe.skipIf(!onWindows)("真 PowerShell 会话", () => {
  it("变量、当前目录在命令之间保留；退出码；不抢输入", async () => {
    const { session, project } = newSession();
    expect((await session.run("$x = 20", "remote", "t", 20_000)).status).toBe("done");
    const twice = await session.run("$x * 2 + 2", "remote", "t", 20_000);
    expect(twice).toMatchObject({ status: "done", output: "42", exitCode: 0 });
    await session.run("New-Item -ItemType Directory sub | Out-Null; cd sub", "remote", "t", 20_000);
    expect(session.cwd).toBe(join(project, "sub"));
    expect((await session.run("cmd /c exit 3", "remote", "t", 20_000)).exitCode).toBe(3);
    // 读标准输入的程序读到空，不会卡住、不会吃掉后面的命令
    const stdin = await session.run('cmd /c "set /p X=? & echo got[%X%]"', "remote", "t", 20_000);
    expect(stdin.status).toBe("done");
    expect((await session.run("'still here'", "remote", "t", 20_000)).output).toBe("still here");
    const events = session.eventsAfter(0);
    expect(events.filter((e) => e.kind === "cmd").map((e) => e.by)).toContain("remote");
  }, 60_000);

  it("长命令：先返回 running，poll 取后来的输出；跑着时再来一条回「还在跑」", async () => {
    const { session } = newSession();
    const first = await session.run(
      '1..3 | % { "line $_"; Start-Sleep -Milliseconds 600 }',
      "remote",
      "t",
      300,
    );
    expect(first.status).toBe("running");
    await expect(session.run("'x'", "remote", "t", 100)).rejects.toThrow("还在跑");
    let done = await session.poll(10_000);
    while (done !== undefined && done.status === "running") {
      done = await session.poll(10_000);
    }
    expect(done?.exitCode).toBe(0);
    expect(
      session
        .eventsAfter(0)
        .filter((e) => e.kind === "out")
        .map((e) => e.text),
    ).toEqual(["line 1", "line 2", "line 3"]);
  }, 60_000);

  it("按行号取输出（§7）：回复丢了用同一个 from 再取，拿到的一样；next 告诉下次从哪接着取", async () => {
    const { session } = newSession();
    const first = await session.run(
      '1..3 | % { "line $_"; Start-Sleep -Milliseconds 400 }',
      "remote",
      "t",
      100,
    );
    expect(first.status).toBe("running");
    let done = await session.poll(10_000, first.next);
    while (done !== undefined && done.status === "running") {
      done = await session.poll(10_000, done.next);
    }
    expect(done?.exitCode).toBe(0);
    // 假装最后一次回复丢了：用 0 再取一次，全部输出都还在；同一个 from 取两次结果一样
    const again = await session.poll(0, 0);
    const twice = await session.poll(0, 0);
    expect(again?.output).toContain("line 1");
    expect(again?.output).toContain("line 3");
    expect(twice?.output).toBe(again?.output);
    expect(again?.next).toBe(done?.next);
    // 从最后接着取：没有新的
    expect((await session.poll(0, done?.next))?.output).toBe("");
  }, 60_000);

  it("停止：会话重启、回到原目录，变量没了", async () => {
    const { session, project } = newSession();
    await session.run(
      "$keep = 1; New-Item -ItemType Directory d | Out-Null; cd d",
      "remote",
      "t",
      20_000,
    );
    const long = await session.run("Start-Sleep -Seconds 30", "remote", "t", 200);
    expect(long.status).toBe("running");
    const cwd = await session.interrupt();
    expect(cwd).toBe(join(project, "d"));
    const after = await session.run(
      "[string]($keep -eq $null); (Get-Location).Path",
      "remote",
      "t",
      20_000,
    );
    expect(after.output).toContain("True");
    expect(after.output).toContain(join(project, "d"));
  }, 60_000);

  it("cmd 模式：每条命令交给 cmd 在当前目录跑", async () => {
    const { session } = newSession("cmd");
    const result = await session.run("echo hello& ver", "remote", "t", 20_000);
    expect(result.output).toContain("hello");
    expect(result.exitCode).toBe(0);
  }, 60_000);

  it("收件目录被删（没人发 stop）：脚本自己退出，不一直空转", async () => {
    const box = join(tempDir("ffpane-inbox-"), "box");
    mkdirSync(box);
    const child = launchFull()({ inbox: box, startDir: tempDir() });
    cleanups.push(async () => {
      child.kill();
    });
    await new Promise<void>((ready) => {
      child.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("@@FF ready")) {
          ready();
        }
      });
    });
    const exited = new Promise<number | null>((r) => child.once("exit", r));
    rmSync(box, { recursive: true, force: true });
    expect(await exited).toBe(0);
  }, 60_000);
});

describe("路径限制", () => {
  it("相对、..、绝对路径出不了项目；全放开可以", async () => {
    const project = tempDir();
    await expect(resolveRemotePath(project, "src/a.ts", false)).resolves.toBe(
      join(project, "src", "a.ts"),
    );
    await expect(resolveRemotePath(project, "../x", false)).rejects.toThrow("不在项目里");
    await expect(
      resolveRemotePath(project, onWindows ? "C:\\Windows\\win.ini" : "/etc/passwd", false),
    ).rejects.toThrow("不在项目里");
    await expect(resolveRemotePath(project, "../x", true)).resolves.toBe(resolve(project, "../x"));
  });
});

describe.skipIf(!onWindows)("B 端按有效档执行", () => {
  const share: RemoteShare = { projectId: "p1", maxPermission: "yolo", shell: "powershell" };
  const peer: PairedPeer = {
    deviceId: "aaaaaaaa-1111",
    name: "A",
    publicKey: "k",
    fingerprint: "f",
    pairedAt: 1,
    projectIds: ["p1"],
  };

  function setup() {
    const globalRoot = tempDir("ffpane-root-");
    const project = tempDir("ffpane-proj-");
    const notes: string[] = [];
    const audits: unknown[] = [];
    const sessions = new HostSessions({
      globalRoot,
      hostScript: HOST_SCRIPT,
      sandboxEntry: "",
      execPath: process.execPath,
      srtWinPath: () => "",
      allowedDomains: async () => [],
      audit: async (entry) => {
        audits.push(entry);
      },
      addNote: (_id, note) => notes.push(note),
      now: () => Date.now(),
      launcher: (_mode, spec) =>
        launchFull(spec.shell === "cmd" ? "cmd" : "powershell")({
          inbox: spec.inbox,
          startDir: spec.startDir,
        }),
    });
    cleanups.push(() => sessions.close());
    const approved = (permission: ApprovedRequest["permission"]): ApprovedRequest => ({
      peer,
      share,
      project: { id: "p1", name: "后端", rootPath: project },
      permission,
      origin: "lan",
    });
    const caller: RemoteCaller = { permission: "yolo", windowTitle: "执行者" };
    return { sessions, approved, caller, project, notes, audits };
  }

  it("只读只能读、列；可改文件能写不能跑；可改+跑命令能跑", async () => {
    const { sessions, approved, caller, project, audits } = setup();
    writeFileSync(join(project, "a.txt"), "你好");
    const read = await sessions.execute(approved("read-only"), {
      op: "fs.read",
      projectId: "p1",
      path: "a.txt",
      caller,
    });
    expect(read).toMatchObject({ ok: true, encoding: "utf8", content: "你好" });
    const list = await sessions.execute(approved("read-only"), {
      op: "fs.list",
      projectId: "p1",
      path: ".",
      caller,
    });
    expect(list).toMatchObject({ ok: true, entries: [{ name: "a.txt", type: "file" }] });
    const content = Buffer.from("写入").toString("base64");
    expect(
      await sessions.execute(approved("read-only"), {
        op: "fs.write",
        projectId: "p1",
        path: "b.txt",
        contentBase64: content,
        caller,
      }),
    ).toMatchObject({ ok: false, code: "denied" });
    expect(
      await sessions.execute(approved("edit"), {
        op: "fs.write",
        projectId: "p1",
        path: "sub/b.txt",
        contentBase64: content,
        caller,
      }),
    ).toMatchObject({ ok: true });
    expect(readFileSync(join(project, "sub", "b.txt"), "utf8")).toBe("写入");
    expect(
      await sessions.execute(approved("edit"), {
        op: "fs.write",
        projectId: "p1",
        path: "../out.txt",
        contentBase64: content,
        caller,
      }),
    ).toMatchObject({ ok: false, code: "denied" });
    // §15.2：写的时候带上读到的样子；读过以后被人改了就拒绝，不覆盖
    const readBack = await sessions.execute(approved("edit"), {
      op: "fs.read",
      projectId: "p1",
      path: "sub/b.txt",
      caller,
    });
    expect(readBack).toMatchObject({ ok: true, content: "写入" });
    const seen = readBack.ok ? String(readBack["sha256"]) : "";
    expect(seen).toMatch(/^[0-9a-f]{64}$/);
    const again = Buffer.from("改过一次").toString("base64");
    const written = await sessions.execute(approved("edit"), {
      op: "fs.write",
      projectId: "p1",
      path: "sub/b.txt",
      contentBase64: again,
      caller,
      expectSha256: seen,
    });
    expect(written).toMatchObject({ ok: true });
    // 有人（B 的主人）在这之后改了文件；拿旧的样子写：拒绝，文件不动
    writeFileSync(join(project, "sub", "b.txt"), "主人手改的");
    const stale = await sessions.execute(approved("edit"), {
      op: "fs.write",
      projectId: "p1",
      path: "sub/b.txt",
      contentBase64: content,
      caller,
      expectSha256: written.ok ? String(written["sha256"]) : "",
    });
    expect(stale).toMatchObject({ ok: false, code: "conflict" });
    expect(stale.ok ? "" : stale.error).toContain("先重新读一遍");
    expect(readFileSync(join(project, "sub", "b.txt"), "utf8")).toBe("主人手改的");
    // §6：.ffpane/remote/ 下是 A 同步来的管理记录副本，远程写文件不能改（大小写也拦）
    for (const path of [".ffpane/remote/A-1/tasks/active.json", ".FFPANE/Remote/x.txt"]) {
      expect(
        await sessions.execute(approved("yolo"), {
          op: "fs.write",
          projectId: "p1",
          path,
          contentBase64: content,
          caller,
        }),
      ).toMatchObject({ ok: false, code: "denied" });
    }
    expect(
      await sessions.execute(approved("edit"), {
        op: "shell.exec",
        projectId: "p1",
        command: "dir",
        waitSec: 5,
        caller,
      }),
    ).toMatchObject({ ok: false, code: "denied" });
    const ran = await sessions.execute(approved("edit-exec"), {
      op: "shell.exec",
      projectId: "p1",
      command: "'ok'",
      waitSec: 20,
      caller,
    });
    expect(ran).toMatchObject({
      ok: true,
      status: "done",
      output: "ok",
      exitCode: 0,
      mode: "sandbox",
    });
    expect(audits.length).toBeGreaterThan(5);
  }, 60_000);

  it("B 的主人接管：A 的执行和写被拦，主人敲的命令附给 A；交还后恢复", async () => {
    const { sessions, approved, caller, notes } = setup();
    await sessions.execute(approved("edit-exec"), {
      op: "shell.exec",
      projectId: "p1",
      command: "'first'",
      waitSec: 20,
      caller,
    });
    const [info] = sessions.list();
    expect(info?.manual).toBe(false);
    if (info === undefined) return;
    await expect(sessions.ownerRun(info.id, "'owner'")).rejects.toThrow("手动输入");
    sessions.setManual(info.id, true);
    expect(
      await sessions.execute(approved("edit-exec"), {
        op: "shell.exec",
        projectId: "p1",
        command: "'blocked'",
        waitSec: 5,
        caller,
      }),
    ).toMatchObject({ ok: false, code: "paused" });
    await sessions.ownerRun(info.id, "'owner typed'");
    expect(notes.some((n) => n.includes("owner typed"))).toBe(true);
    sessions.setManual(info.id, false);
    const read = await sessions.execute(approved("edit-exec"), {
      op: "session.read",
      projectId: "p1",
      after: 0,
      caller,
    });
    expect(read.ok).toBe(true);
    const events = (read as unknown as { events: { kind: string; by?: string; text: string }[] })
      .events;
    expect(events.some((e) => e.kind === "cmd" && e.by === "owner")).toBe(true);
  }, 60_000);
});

function sandboxInstalled(): boolean {
  if (!onWindows) {
    return false;
  }
  const exe = resolve(
    __dirname,
    "../../../node_modules/@anthropic-ai/sandbox-runtime/vendor/srt-win/x64/srt-win.exe",
  );
  if (!existsSync(exe)) {
    return false;
  }
  const status = spawnSync(exe, ["user", "status"], { encoding: "utf8", timeout: 20_000 });
  return /"setup_version":3/.test(status.stdout ?? "") && /"exists":true/.test(status.stdout ?? "");
}

describe.skipIf(!sandboxInstalled() || process.env["FF_PANE_SKIP_SANDBOX_TESTS"] === "1")(
  "真沙盒会话",
  () => {
    it("命令以沙盒账户跑，项目里能写，项目外写不了", async () => {
      // 沙盒会给项目目录、收件目录留一条长期写授权（srt 的设计），所以用仓库里固定的目录，不每次新建临时目录。
      const base = resolve(__dirname, "../../../test-results/remote-sandbox-test");
      const project = join(base, "proj");
      const outside = join(base, "outside");
      const inboxRoot = join(base, "inbox");
      for (const dir of [project, outside, inboxRoot]) {
        mkdirSync(dir, { recursive: true });
      }
      rmSync(join(project, "in.txt"), { force: true });
      rmSync(join(outside, "out.txt"), { force: true });
      const entry = resolve(__dirname, "../src/main/remote/sandbox-session-entry.ts");
      const srtWin = resolve(
        __dirname,
        "../../../node_modules/@anthropic-ai/sandbox-runtime/vendor/srt-win/x64/srt-win.exe",
      );
      let seq = 0;
      const session = new RemoteSession(
        "sbx",
        join(inboxRoot, "box"),
        project,
        ({ inbox, startDir }) =>
          spawn(
            process.execPath,
            [
              entry,
              Buffer.from(
                JSON.stringify({
                  srtWin,
                  powershell: POWERSHELL,
                  hostScript: HOST_SCRIPT,
                  inbox,
                  projectRoot: project,
                  startDir,
                  shell: "powershell",
                  allowedDomains: [],
                }),
              ).toString("base64"),
            ],
            {
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
              cwd: resolve(__dirname, ".."),
            },
          ),
        () => Date.now(),
        () => ++seq,
      );
      cleanups.push(() => session.close());
      expect((await session.run("whoami", "remote", "t", 60_000)).output).toContain("srt-sandbox");
      const inside = join(project, "in.txt");
      await session.run(`Set-Content -LiteralPath '${inside}' -Value ok`, "remote", "t", 30_000);
      expect(existsSync(inside)).toBe(true);
      const out = join(outside, "out.txt");
      const denied = await session.run(
        `Set-Content -LiteralPath '${out}' -Value bad`,
        "remote",
        "t",
        30_000,
      );
      expect(denied.output).toMatch(/拒绝|denied/i);
      expect(existsSync(out)).toBe(false);
    }, 120_000);
  },
);
