/**
 * 远程主机：B 端执行 A 的命令和文件操作（R2.3–R2.5）。
 *
 * - 有效档（min（A 报的档，B 的上限））决定能做什么：
 *   只读 → 读、列；可改文件 → 加写；可改+跑命令 → 加命令（沙盒会话）；全放开 → 命令用 B 主人的身份、文件可出项目。
 * - 会话按（哪台电脑、哪个项目、沙盒还是全放开）各一个，用到才起，空闲 30 分钟关。
 * - B 的主人可以接管某个会话手动输入：期间这台电脑的执行和写一律回「暂停」，
 *   主人敲的命令记日志，并附在这台电脑下一次请求的结果里。
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { WORKBENCH_PERMISSION_RANK, type WorkbenchPermissionLevel } from "@ff-pane/shared";
import type { AuditLogger } from "./audit";
import {
  currentSha256,
  listRemoteDir,
  RemotePathError,
  readRemoteFile,
  resolveRemotePath,
  sha256Of,
  writeRemoteFile,
} from "./fs-ops";
import { isPosixShell, type PosixShell, type RemoteShell } from "./host-config";
import type { ApprovedRequest } from "./host-handler";
import { remoteDir } from "./identity";
import { type RemoteRequest, type RemoteResponse, remoteError } from "./protocol";
import type { SandboxSessionSpec } from "./sandbox-session-entry";
import { type ExecResult, RemoteSession, type SessionEvent } from "./session";
import { placeTransfer } from "./transfer-host";

const IDLE_CLOSE_MS = 30 * 60 * 1000;
const WINDOWS_POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const POWERSHELL_7 = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";

/** 装了 PowerShell 7 就用它（默认 UTF-8、更新），没装用系统自带的 Windows PowerShell。 */
export function resolvePowerShell(exists: (path: string) => boolean = existsSync): string {
  return exists(POWERSHELL_7) ? POWERSHELL_7 : WINDOWS_POWERSHELL;
}

/** zsh、bash 在哪（八）。系统自带的位置优先，不走 PATH（PATH 能被改）。 */
export function resolvePosixShell(
  shell: PosixShell,
  exists: (path: string) => boolean = existsSync,
): string {
  const candidates =
    shell === "zsh"
      ? ["/bin/zsh", "/usr/bin/zsh", "/usr/local/bin/zsh", "/opt/homebrew/bin/zsh"]
      : ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash", "/opt/homebrew/bin/bash"];
  const found = candidates.find((path) => exists(path));
  if (found === undefined) {
    throw new Error(`这台电脑上没有 ${shell}：在设置 → 远程的开放项目里换一个命令行`);
  }
  return found;
}

/**
 * zsh / bash 会话的启动参数：用登录 shell 起（读 .zprofile / .bash_profile，PATH 里才有 Homebrew 这类工具），
 * 参数是收件目录和起始目录。
 */
export function posixSessionArgv(
  shellPath: string,
  hostScriptSh: string,
  inbox: string,
  startDir: string,
): readonly string[] {
  return [shellPath, "-l", hostScriptSh, inbox, startDir];
}

export type SessionMode = "sandbox" | "full";

export interface HostSessionsDeps {
  readonly globalRoot: string;
  /** session-host.ps1 的完整路径。 */
  readonly hostScript: string;
  /** session-host.sh 的完整路径（zsh / bash 会话，八）。没给就是 session-host.ps1 旁边那个。 */
  readonly hostScriptSh?: string;
  /** 测试用：假装是哪个系统、zsh / bash 在哪。 */
  readonly platform?: NodeJS.Platform;
  readonly posixShellPath?: (shell: PosixShell) => string;
  /** 沙盒小进程脚本（remote-sandbox-session.js）。 */
  readonly sandboxEntry: string;
  /** 跑沙盒小进程的 Electron（以 node 身份）。 */
  readonly execPath: string;
  /** srt-win.exe 的路径（安装版在 app.asar.unpacked 里）。 */
  readonly srtWinPath: () => string;
  /** Linux 沙盒的 apply-seccomp 在哪（九）；没有就不给。 */
  readonly seccompPath?: () => string | undefined;
  /** 这个项目的沙盒能连哪些域名。 */
  readonly allowedDomains: (projectId: string) => Promise<readonly string[]>;
  readonly audit: AuditLogger;
  readonly addNote: (deviceId: string, note: string) => void;
  readonly now: () => number;
  readonly onChanged?: () => void;
  /** 测试替换「怎么起会话进程」。 */
  readonly launcher?: (
    mode: SessionMode,
    spec: {
      readonly inbox: string;
      readonly startDir: string;
      readonly projectRoot: string;
      readonly shell: RemoteShell;
      readonly projectId: string;
    },
  ) => ChildProcess;
}

export interface HostSessionInfo {
  readonly id: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly mode: SessionMode;
  readonly shell: RemoteShell;
  readonly busy: boolean;
  readonly manual: boolean;
  readonly cwd: string;
}

interface Entry {
  readonly session: RemoteSession;
  readonly info: Omit<HostSessionInfo, "busy" | "manual" | "cwd">;
  manual: boolean;
}

function rank(level: WorkbenchPermissionLevel): number {
  return WORKBENCH_PERMISSION_RANK[level];
}

function execResponse(result: ExecResult, extra: Record<string, unknown> = {}): RemoteResponse {
  return { ok: true, ...result, ...extra };
}

export class HostSessions {
  private readonly entries = new Map<string, Entry>();
  private eventSeq = 0;
  private readonly idleTimer: NodeJS.Timeout;

  constructor(private readonly deps: HostSessionsDeps) {
    this.idleTimer = setInterval(() => this.closeIdle(), 5 * 60 * 1000);
    this.idleTimer.unref();
  }

  private key(deviceId: string, projectId: string, mode: SessionMode): string {
    return createHash("sha256")
      .update(`${deviceId}|${projectId}|${mode}`)
      .digest("hex")
      .slice(0, 16);
  }

  private launcherFor(mode: SessionMode, approved: ApprovedRequest) {
    const shell = approved.share.shell;
    const projectRoot = approved.project.rootPath;
    return ({ inbox, startDir }: { inbox: string; startDir: string }): ChildProcess => {
      if (this.deps.launcher !== undefined) {
        return this.deps.launcher(mode, {
          inbox,
          startDir,
          projectRoot,
          shell,
          projectId: approved.project.id,
        });
      }
      if (mode === "full" && isPosixShell(shell)) {
        // Mac、Linux：用 B 主人的身份起 zsh / bash，自成一个进程组（停的时候整组结束）
        const [exe = "", ...args] = posixSessionArgv(
          this.posixShell(shell),
          this.hostScriptSh,
          inbox,
          startDir,
        );
        return spawn(exe, args, {
          cwd: projectRoot,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      }
      if (mode === "full") {
        return spawn(
          resolvePowerShell(),
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            this.deps.hostScript,
            "-Inbox",
            inbox,
            "-Shell",
            shell,
            "-StartDir",
            startDir,
          ],
          { cwd: projectRoot, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
        );
      }
      // 沙盒：配置在 spawn 前已经算好（见 sandboxSpec），这里只是占位，真正的在 ensureSession 里给。
      throw new Error("沙盒会话要先算配置");
    };
  }

  private get platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  /** 这个系统上能不能用这个命令行（Windows 上没有 zsh / bash 会话，Mac、Linux 上没有 PowerShell 会话）。 */
  private checkShell(shell: RemoteShell): void {
    const windows = this.platform === "win32";
    if (windows === isPosixShell(shell)) {
      throw new Error(
        `这台电脑（${windows ? "Windows" : this.platform === "darwin" ? "macOS" : "Linux"}）上没有 ${shell} 会话：请 B 的主人在设置 → 远程的开放项目里换一个命令行`,
      );
    }
  }

  private get hostScriptSh(): string {
    return this.deps.hostScriptSh ?? this.deps.hostScript.replace(/\.ps1$/i, ".sh");
  }

  private posixShell(shell: PosixShell): string {
    return (this.deps.posixShellPath ?? resolvePosixShell)(shell);
  }

  private async ensureSession(approved: ApprovedRequest, mode: SessionMode): Promise<Entry> {
    const id = this.key(approved.peer.deviceId, approved.project.id, mode);
    const existing = this.entries.get(id);
    if (existing !== undefined && !existing.session.dead) {
      return existing;
    }
    const inbox = join(remoteDir(this.deps.globalRoot), "sessions", id);
    if (this.deps.launcher === undefined) {
      this.checkShell(approved.share.shell);
    }
    let launch = this.launcherFor(mode, approved);
    if (mode === "sandbox" && this.deps.launcher === undefined) {
      const domains = await this.deps.allowedDomains(approved.project.id);
      const projectRoot = approved.project.rootPath;
      const shell = approved.share.shell;
      launch = ({ inbox: box, startDir }) => {
        const posix = isPosixShell(shell);
        const spec: SandboxSessionSpec = {
          platform: this.platform,
          srtWin: posix ? "" : this.deps.srtWinPath(),
          powershell: posix ? "" : resolvePowerShell(),
          hostScript: posix ? this.hostScriptSh : this.deps.hostScript,
          ...(posix ? { shellPath: this.posixShell(shell) } : {}),
          ...(this.deps.seccompPath?.() !== undefined
            ? { seccompApplyPath: this.deps.seccompPath() as string }
            : {}),
          inbox: box,
          projectRoot,
          startDir,
          shell,
          allowedDomains: domains,
        };
        return spawn(
          this.deps.execPath,
          [this.deps.sandboxEntry, Buffer.from(JSON.stringify(spec), "utf8").toString("base64")],
          {
            cwd: projectRoot,
            windowsHide: true,
            // Mac、Linux：沙盒小进程自成一个进程组，停的时候连同沙盒里的会话整组结束
            detached: posix,
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
          },
        );
      };
    }
    const session = new RemoteSession(
      id,
      inbox,
      approved.project.rootPath,
      launch,
      this.deps.now,
      () => {
        this.eventSeq += 1;
        return this.eventSeq;
      },
    );
    session.onChange(() => this.deps.onChanged?.());
    const entry: Entry = {
      session,
      manual: false,
      info: {
        id,
        deviceId: approved.peer.deviceId,
        deviceName: approved.peer.name,
        projectId: approved.project.id,
        projectName: approved.project.name,
        mode,
        shell: approved.share.shell,
      },
    };
    this.entries.set(id, entry);
    this.deps.onChanged?.();
    return entry;
  }

  /** 这台电脑这个项目现在的会话（读记录、停止时用；不新建）。 */
  private sessionsOf(deviceId: string, projectId: string): Entry[] {
    return [...this.entries.values()].filter(
      (e) => e.info.deviceId === deviceId && e.info.projectId === projectId && !e.session.dead,
    );
  }

  private isManual(deviceId: string, projectId: string): boolean {
    return this.sessionsOf(deviceId, projectId).some((e) => e.manual);
  }

  /** 交给 RemoteService.setExecutor。 */
  readonly execute = async (
    approved: ApprovedRequest,
    request: Exclude<RemoteRequest, { op: "hello" }>,
  ): Promise<RemoteResponse> => {
    const level = rank(approved.permission);
    const who = request.caller.windowTitle ?? request.caller.windowId ?? approved.peer.name;
    const audit = (
      ok: boolean,
      extra: { exitCode?: number; error?: string; bytes?: number } = {},
    ): void => {
      void this.deps.audit({
        at: this.deps.now(),
        side: "host",
        deviceId: approved.peer.deviceId,
        deviceName: approved.peer.name,
        ...(request.caller.windowId !== undefined ? { windowId: request.caller.windowId } : {}),
        windowTitle: who,
        by: "remote",
        projectId: approved.project.id,
        op: request.op,
        ...(request.op === "shell.exec" ? { command: request.command } : {}),
        ...("path" in request ? { path: request.path } : {}),
        ...extra,
        ok,
      });
    };
    const deny = (needed: string): RemoteResponse => {
      const error = `权限不够：这个操作要「${needed}」，你在对方这个项目上的有效档是「${approved.permission}」（取你窗口的档和对方给的上限里低的那个）`;
      audit(false, { error: "权限不够" });
      return remoteError("denied", error);
    };

    switch (request.op) {
      case "session.read": {
        const entries = this.sessionsOf(approved.peer.deviceId, approved.project.id);
        const events = entries
          .flatMap((e) => e.session.eventsAfter(request.after))
          .sort((a, b) => a.seq - b.seq)
          .slice(-1000);
        const first = entries[0];
        return {
          ok: true,
          events,
          busy: entries.some((e) => e.session.busy),
          manual: entries.some((e) => e.manual),
          ...(first !== undefined ? { cwd: first.session.cwd } : {}),
        };
      }
      case "fs.read":
      case "fs.list": {
        try {
          const path = await resolveRemotePath(
            approved.project.rootPath,
            request.path,
            level >= rank("yolo"),
          );
          if (request.op === "fs.read") {
            const result = await readRemoteFile(path);
            audit(true, { bytes: result.size });
            return { ok: true, ...result };
          }
          const listed = await listRemoteDir(path);
          audit(true);
          return { ok: true, path, ...listed };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          audit(false, { error: message });
          return remoteError(error instanceof RemotePathError ? "denied" : "not-found", message);
        }
      }
      case "fs.write": {
        if (level < rank("edit")) {
          return deny("可改文件");
        }
        if (this.isManual(approved.peer.deviceId, approved.project.id)) {
          audit(false, { error: "对方在手动操作" });
          return remoteError(
            "paused",
            "对方（B 的主人）正在这个项目里手动操作，A 这边暂停了，等对方交还",
          );
        }
        try {
          const path = await resolveRemotePath(
            approved.project.rootPath,
            request.path,
            level >= rank("yolo"),
          );
          // §6：.ffpane/remote/ 下是 A 同步来的管理记录副本，远程写文件不能改它。
          const inProject = relative(resolve(approved.project.rootPath), resolve(path))
            .split(/[\\/]/)
            .map((part) => part.toLowerCase());
          if (inProject[0] === ".ffpane" && inProject[1] === "remote") {
            audit(false, { error: "管理记录副本只读" });
            return remoteError("denied", "这里是管理记录的副本（.ffpane/remote/），只读，不能写");
          }
          // §15.2：读过以后被人改了（B 的主人、别的窗口），不覆盖，让它先重新读
          if (request.expectSha256 !== undefined) {
            const now = await currentSha256(path);
            if (now !== request.expectSha256) {
              audit(false, { error: "读过以后被改了" });
              return remoteError(
                "conflict",
                now === undefined
                  ? "这个文件在你读过以后被删了：先看看现在的样子再决定"
                  : "这个文件在你读过以后被别人改了（B 的主人或别的窗口）：先重新读一遍，在新内容上改，不要覆盖别人的修改",
              );
            }
          }
          const content = Buffer.from(request.contentBase64, "base64");
          const written = await writeRemoteFile(path, content);
          audit(true, { bytes: written.bytes });
          return { ok: true, path, bytes: written.bytes, sha256: sha256Of(content) };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          audit(false, { error: message });
          return remoteError(error instanceof RemotePathError ? "denied" : "failed", message);
        }
      }
      case "shell.exec":
      case "shell.poll":
      case "shell.interrupt": {
        if (level < rank("edit-exec")) {
          return deny("可改+跑命令");
        }
        if (
          this.isManual(approved.peer.deviceId, approved.project.id) &&
          request.op !== "shell.poll"
        ) {
          audit(false, { error: "对方在手动操作" });
          return remoteError(
            "paused",
            "对方（B 的主人）正在这个项目里手动操作，A 这边暂停了，等对方交还",
          );
        }
        const mode: SessionMode = level >= rank("yolo") ? "full" : "sandbox";
        if (request.op === "shell.exec") {
          let entry: Entry;
          try {
            entry = await this.ensureSession(approved, mode);
            const result = await entry.session.run(
              request.command,
              "remote",
              who,
              request.waitSec * 1000,
            );
            audit(true, result.exitCode !== undefined ? { exitCode: result.exitCode } : {});
            return execResponse(result, { mode });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            audit(false, { error: message });
            if (/沙盒/.test(message)) {
              return remoteError(
                "sandbox-unavailable",
                `对方的沙盒用不了：${message}。请对方在 FF-pane 的设置 → 远程里安装沙盒，或者把这个项目的上限改成全放开（不推荐）`,
              );
            }
            return remoteError(/还在跑/.test(message) ? "busy" : "failed", message);
          }
        }
        const entry = this.entries.get(this.key(approved.peer.deviceId, approved.project.id, mode));
        if (entry === undefined || entry.session.dead) {
          return remoteError("not-found", "这个项目现在没有会话（还没执行过命令，或者已经关了）");
        }
        if (request.op === "shell.poll") {
          const result = await entry.session.poll(request.waitSec * 1000, request.from);
          return result === undefined
            ? remoteError("not-found", "没有正在跑的命令")
            : execResponse(result, { mode });
        }
        const cwd = await entry.session.interrupt().catch((error: unknown) => {
          throw error;
        });
        audit(true);
        return {
          ok: true,
          restarted: true,
          cwd,
          note: `会话已重启，目录回到 ${cwd}；之前在会话里设的变量没了`,
        };
      }
      case "transfer.place": {
        // §8.2：从收件区放进项目是一次正常的写文件：按有效档、路径限制走，带编号只执行一次
        if (level < rank("edit")) {
          return deny("可改文件");
        }
        if (this.isManual(approved.peer.deviceId, approved.project.id)) {
          audit(false, { error: "对方在手动操作" });
          return remoteError(
            "paused",
            "对方（B 的主人）正在这个项目里手动操作，A 这边暂停了，等对方交还",
          );
        }
        try {
          const result = await placeTransfer({
            projectRoot: approved.project.rootPath,
            transferId: request.transferId,
            dest: request.dest,
            allowOutside: level >= rank("yolo"),
            now: this.deps.now(),
          });
          if (!result.ok) {
            audit(false, { error: result.error });
            return remoteError(result.denied === true ? "denied" : "failed", result.error);
          }
          audit(true);
          this.deps.onChanged?.();
          return { ok: true, placed: result.placed };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          audit(false, { error: message });
          return remoteError("failed", message);
        }
      }
      case "msg.status":
        // 由处理请求那一层按消息账回，走不到这里
        return remoteError("bad-request", "按编号查要由消息账回");
      default:
        return remoteError("bad-request", "不认识的操作");
    }
  };

  // ---------- B 的主人在界面上 ----------

  list(): readonly HostSessionInfo[] {
    return [...this.entries.values()]
      .filter((e) => !e.session.dead)
      .map((e) => ({ ...e.info, busy: e.session.busy, manual: e.manual, cwd: e.session.cwd }));
  }

  eventsAfter(after: number): readonly (SessionEvent & { readonly sessionId: string })[] {
    return [...this.entries.values()]
      .flatMap((e) => e.session.eventsAfter(after).map((ev) => ({ ...ev, sessionId: e.info.id })))
      .sort((a, b) => a.seq - b.seq)
      .slice(-2000);
  }

  setManual(sessionId: string, manual: boolean): void {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) {
      throw new Error("没有这个会话");
    }
    entry.manual = manual;
    if (!manual) {
      this.deps.addNote(
        entry.info.deviceId,
        `B 的主人在 ${new Date(this.deps.now()).toLocaleTimeString()} 交还了「${entry.info.projectName}」的会话，可以继续`,
      );
    }
    this.deps.onChanged?.();
  }

  async ownerRun(sessionId: string, command: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) {
      throw new Error("没有这个会话");
    }
    if (!entry.manual) {
      throw new Error("先点「我要手动输入」");
    }
    void this.deps.audit({
      at: this.deps.now(),
      side: "host",
      deviceId: entry.info.deviceId,
      deviceName: entry.info.deviceName,
      by: "owner",
      projectId: entry.info.projectId,
      op: "shell.exec",
      command,
      ok: true,
    });
    this.deps.addNote(
      entry.info.deviceId,
      `B 的主人在 ${new Date(this.deps.now()).toLocaleTimeString()} 手动执行了：${command.slice(0, 500)}`,
    );
    await entry.session.run(command, "owner", "B 的主人", 0);
  }

  async interruptSession(sessionId: string): Promise<void> {
    await this.entries.get(sessionId)?.session.interrupt();
  }

  async closePeer(deviceId: string): Promise<void> {
    for (const [id, entry] of this.entries) {
      if (entry.info.deviceId === deviceId) {
        this.entries.delete(id);
        await entry.session.close();
      }
    }
    this.deps.onChanged?.();
  }

  private closeIdle(): void {
    const now = this.deps.now();
    for (const [id, entry] of this.entries) {
      if (
        !entry.session.busy &&
        !entry.manual &&
        now - entry.session.lastActiveAt > IDLE_CLOSE_MS
      ) {
        this.entries.delete(id);
        void entry.session.close();
      }
    }
  }

  async close(): Promise<void> {
    clearInterval(this.idleTimer);
    for (const entry of this.entries.values()) {
      await entry.session.close();
    }
    this.entries.clear();
  }
}
