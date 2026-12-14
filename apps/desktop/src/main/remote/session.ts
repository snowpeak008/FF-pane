/**
 * 远程主机：B 端的一个常驻命令会话（R2.2、R2.3）。
 *
 * 会话脚本 session-host.ps1 从收件目录按序号取命令，输出按行回来（@@FF 种类 base64）。
 * 一次只跑一条命令；跑着的时候再来一条回「还在跑」。
 * 停止：结束整个会话进程（沙盒里结束不了单条命令），再起一个，回到原来的目录。
 * 会话记录（谁敲了什么、输出了什么）留一段在内存里，给 B 的主人看、给 A 的人看。
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** 一条命令最多返回多少字（多的截掉中间，留头尾）。 */
export const OUTPUT_RETURN_MAX = 30_000;
const TRANSCRIPT_MAX_EVENTS = 3000;
const START_TIMEOUT_MS = 60_000;

export type SessionEventKind = "cmd" | "out" | "err" | "done" | "info";

export interface SessionEvent {
  readonly seq: number;
  readonly at: number;
  readonly kind: SessionEventKind;
  readonly text: string;
  /** cmd 事件：谁敲的。 */
  readonly by?: "remote" | "owner";
  readonly who?: string;
}

export interface ExecResult {
  readonly status: "done" | "running";
  readonly output: string;
  readonly truncated: boolean;
  readonly exitCode?: number;
  readonly cwd: string;
  /** 下次从第几行接着取（§7：回复丢了，按同一个行号再取一次，输出不丢）。 */
  readonly next: number;
}

/** 怎么起会话进程（沙盒还是直接起，由会话管理决定）。 */
export type SessionLauncher = (input: {
  readonly inbox: string;
  readonly startDir: string;
}) => ChildProcess;

interface Running {
  readonly startSeq: number;
  readonly lines: string[];
  size: number;
  /** poll 已经给过的行数。 */
  given: number;
  exitCode?: number;
  ok?: boolean;
  waiters: (() => void)[];
}

/** 输出太长时留头尾。 */
export function clipOutput(
  text: string,
  max = OUTPUT_RETURN_MAX,
): { text: string; truncated: boolean } {
  if (text.length <= max) {
    return { text, truncated: false };
  }
  const head = Math.floor(max / 3);
  const tail = max - head;
  return {
    text: `${text.slice(0, head)}\n…（中间省略 ${text.length - max} 字）…\n${text.slice(-tail)}`,
    truncated: true,
  };
}

/**
 * 解析会话脚本的一行输出。`outr` 是 zsh / bash 版的原样输出（不编码，八），当成 out；
 * 别的种类后面是 base64。
 */
export function parseHostLine(line: string): { kind: string; text: string } | undefined {
  const match = /^@@FF (\w+) ?(.*)$/.exec(line.replace(/\r$/, ""));
  if (match?.[1] === undefined) {
    return undefined;
  }
  if (match[1] === "outr") {
    return { kind: "out", text: match[2] ?? "" };
  }
  return { kind: match[1], text: Buffer.from((match[2] ?? "").trim(), "base64").toString("utf8") };
}

/**
 * 连同子进程一起结束。Windows 用 taskkill /T；Mac、Linux 上会话进程起的时候自成一个进程组（detached），
 * 结束整个进程组（八）。
 *
 * Windows 上一定要等 taskkill 走完再 kill 自己这个：taskkill /T 是按 PID 找子进程的，
 * 先把会话进程结束了，taskkill 就找不到它、子进程一个也不结束（Git Bash 的 bin\bash.exe 只是个启动器，
 * 真正跑脚本的 usr\bin\bash.exe 是它的子进程，以前就这样漏下了几百个一直在转的会话脚本）。
 */
export function killProcessGroup(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform,
): void {
  const pid = child.pid;
  if (pid !== undefined && platform === "win32") {
    // 沙盒里的命令由 srt-win 的 --held-by 跟着结束
    const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    const finish = (): void => {
      child.kill("SIGKILL");
    };
    killer.once("exit", finish);
    killer.once("error", finish);
    return;
  }
  if (pid !== undefined) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // 进程组已经没了
    }
  }
  child.kill("SIGKILL");
}

export class RemoteSession {
  private child: ChildProcess | undefined;
  private ready: Promise<void> | undefined;
  private seq = 0;
  private cmdSeq = 0;
  private running: Running | undefined;
  private readonly events: SessionEvent[] = [];
  private buffer = "";
  private listeners = new Set<() => void>();
  cwd: string;
  dead = false;
  fatal: string | undefined;
  lastActiveAt: number;

  constructor(
    readonly id: string,
    private readonly inbox: string,
    startDir: string,
    private readonly launch: SessionLauncher,
    private readonly now: () => number,
    private readonly eventSeq: () => number,
  ) {
    this.cwd = startDir;
    this.lastActiveAt = now();
  }

  /** 记录变了（给界面）。 */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private push(kind: SessionEventKind, text: string, extra: Partial<SessionEvent> = {}): void {
    this.events.push({ seq: this.eventSeq(), at: this.now(), kind, text, ...extra });
    if (this.events.length > TRANSCRIPT_MAX_EVENTS) {
      this.events.splice(0, this.events.length - TRANSCRIPT_MAX_EVENTS);
    }
    for (const listener of this.listeners) {
      listener();
    }
  }

  /** seq 之后的记录。 */
  eventsAfter(after: number): readonly SessionEvent[] {
    return this.events.filter((e) => e.seq > after);
  }

  get busy(): boolean {
    return this.running !== undefined && this.running.exitCode === undefined;
  }

  private start(): Promise<void> {
    if (this.ready !== undefined) {
      return this.ready;
    }
    this.ready = (async () => {
      await rm(this.inbox, { recursive: true, force: true });
      await mkdir(this.inbox, { recursive: true });
      this.cmdSeq = 0;
      this.buffer = "";
      this.fatal = undefined;
      const child = this.launch({ inbox: this.inbox, startDir: this.cwd });
      this.child = child;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("会话没起来（超时）"));
        }, START_TIMEOUT_MS);
        let started = false;
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          this.buffer += chunk;
          let index = this.buffer.indexOf("\n");
          while (index >= 0) {
            const line = this.buffer.slice(0, index);
            this.buffer = this.buffer.slice(index + 1);
            const parsed = parseHostLine(line);
            if (parsed?.kind === "ready") {
              started = true;
              this.cwd = parsed.text.trim() || this.cwd;
              clearTimeout(timer);
              resolve();
            } else if (parsed?.kind === "fatal") {
              this.fatal = parsed.text;
              clearTimeout(timer);
              reject(new Error(parsed.text));
            } else if (parsed !== undefined) {
              this.onHostEvent(parsed.kind, parsed.text);
            }
            index = this.buffer.indexOf("\n");
          }
        });
        child.on("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          if (this.child === child) {
            this.child = undefined;
            this.ready = undefined;
            this.finishRunning(-1, false, "（会话结束了）");
          }
          if (!started) {
            reject(new Error(this.fatal ?? `会话没起来（退出码 ${String(code)}）`));
          }
        });
      });
    })().catch((error: unknown) => {
      this.ready = undefined;
      // 没起来（超时等）也要连子进程一起结束，只结束自己会把子进程漏下
      if (this.child !== undefined) {
        killProcessGroup(this.child);
      }
      this.child = undefined;
      throw error;
    });
    return this.ready;
  }

  private onHostEvent(kind: string, text: string): void {
    const running = this.running;
    if (kind === "out" || kind === "err") {
      this.push(kind, text);
      if (running !== undefined && running.exitCode === undefined) {
        running.lines.push(kind === "err" ? text : text);
        running.size += text.length;
      }
      return;
    }
    if (kind === "done") {
      const [codeText = "0", okText = "True", ...rest] = text.split(" ");
      const cwd = rest.join(" ").trim();
      if (cwd !== "") {
        this.cwd = cwd;
      }
      const exitCode = Number.parseInt(codeText, 10);
      this.finishRunning(Number.isFinite(exitCode) ? exitCode : 0, okText === "True");
    }
  }

  private finishRunning(exitCode: number, ok: boolean, note?: string): void {
    const running = this.running;
    if (running === undefined || running.exitCode !== undefined) {
      return;
    }
    if (note !== undefined) {
      running.lines.push(note);
    }
    running.exitCode = exitCode;
    running.ok = ok;
    this.push("done", `${exitCode}`);
    for (const wake of running.waiters.splice(0)) {
      wake();
    }
  }

  /** from：从第几行给起（不带就是上次给过以后的）。 */
  private result(running: Running, from: number | undefined): ExecResult {
    const start = Math.min(Math.max(0, from ?? running.given), running.lines.length);
    const lines = running.lines.slice(start);
    running.given = running.lines.length;
    const clipped = clipOutput(lines.join("\n"));
    return {
      status: running.exitCode === undefined ? "running" : "done",
      output: clipped.text,
      truncated: clipped.truncated,
      ...(running.exitCode !== undefined ? { exitCode: running.exitCode } : {}),
      cwd: this.cwd,
      next: running.lines.length,
    };
  }

  private wait(running: Running, waitMs: number): Promise<void> {
    if (running.exitCode !== undefined || waitMs <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      running.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** 执行一条命令，最多等 waitMs；没跑完返回 running。 */
  async run(
    command: string,
    by: "remote" | "owner",
    who: string,
    waitMs: number,
  ): Promise<ExecResult> {
    if (this.busy) {
      throw new Error("上一条命令还在跑：用 poll 取它的输出，或者用 interrupt 停掉");
    }
    await this.start();
    this.lastActiveAt = this.now();
    const running: Running = { startSeq: this.seq, lines: [], size: 0, given: 0, waiters: [] };
    this.running = running;
    this.push("cmd", command, { by, who });
    this.cmdSeq += 1;
    const tmp = join(this.inbox, `${this.cmdSeq}.tmp`);
    await writeFile(tmp, command, "utf8");
    await rename(tmp, join(this.inbox, `${this.cmdSeq}.cmd`));
    await this.wait(running, waitMs);
    return this.result(running, 0);
  }

  /** 取正在跑（或刚跑完）的命令后来的输出；from 是从第几行取（同一个 from 再取一次结果一样）。 */
  async poll(waitMs: number, from?: number): Promise<ExecResult | undefined> {
    const running = this.running;
    if (running === undefined) {
      return undefined;
    }
    this.lastActiveAt = this.now();
    await this.wait(running, waitMs);
    return this.result(running, from);
  }

  /** 停掉正在跑的：结束整个会话，再起一个回到原目录。 */
  async interrupt(): Promise<string> {
    const cwd = this.cwd;
    this.stopProcess();
    this.finishRunning(-1, false, "（被停止）");
    this.push("info", `会话已重启，目录回到 ${cwd}；之前在会话里设的变量没了`);
    await this.start();
    return cwd;
  }

  private stopProcess(): void {
    const child = this.child;
    this.child = undefined;
    this.ready = undefined;
    if (child !== undefined) {
      killProcessGroup(child);
    }
  }

  async close(): Promise<void> {
    this.dead = true;
    this.stopProcess();
    this.finishRunning(-1, false, "（会话关了）");
    await rm(this.inbox, { recursive: true, force: true }).catch(() => undefined);
  }
}
