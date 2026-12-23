/**
 * 主进程 PTY 管理器（T10.1）：多终端生命周期、环形缓冲、批量输出、忙闲判断、退出清场。
 * 可注入 pty 工厂与 Job Object 圈禁，便于单测。
 *
 * 会话清理约定：
 * - kill（主动终止）：推送 exit 后从 Map 删除（含缓冲），避免重启堆积。
 * - 自然退出：保留 exited 快照供 UI/回放，但超过 MAX_EXITED_SESSIONS 时淘汰最旧。
 * - killAll：终止并清空 Map。
 */

import { randomUUID } from "node:crypto";
import process from "node:process";
import {
  assignProcessToNewJob,
  jobObjectUnavailableReason,
  killProcessTree,
  type ProcessJob,
  resolveSpawnTarget,
} from "@ff-pane/adapters";
import { FF_PANE_WB_PIPE_ENV, FF_PANE_WINDOW_TOKEN_ENV } from "@ff-pane/core";
import { TerminalModeState } from "./mode-state";
import { type ReplyFilterResult, TerminalReplyGate } from "./reply-gate";
import { ByteRingBuffer } from "./ring-buffer";
import {
  assertValidCwd,
  clampTerminalDimension,
  resolveAllowedShell,
  TerminalValidationError,
} from "./shell";
import type {
  CreateTerminalOptions,
  PtyFactory,
  PtyHandle,
  PtyManagerListeners,
  TerminalRecord,
} from "./types";
import { DEFAULT_OUTPUT_BUFFER_BYTES, DEFAULT_OUTPUT_FLUSH_MS } from "./types";

/** 自然退出后保留的已退出会话上限（含环形缓冲）；超出淘汰最旧。 */
export const MAX_EXITED_SESSIONS = 8;

/**
 * Windows 上 @lydell/node-pty 刚 spawn 时 pid 是 0，要等 conpty 管道连上（约 100ms）才有真实值。
 * 拿 0 去建 Job 必然失败，进程树就没圈禁（2026-10-20 实测）。正常走工厂的 onPid 同步圈禁；
 * 工厂做不到时才退回轮询，pid 还是 0 就隔一会儿再试，最多等这么久。
 */
export const JOB_PID_RETRY_MS = 20;
export const JOB_PID_WAIT_MAX_MS = 5000;

interface Session {
  readonly id: string;
  readonly handle: PtyHandle;
  readonly cwd: string;
  readonly shell: string;
  readonly createdAt: number;
  readonly buffer: ByteRingBuffer;
  /** 被挤出回放缓冲的输出里设过的终端模式，回放时补在前面。 */
  readonly evictedModes: TerminalModeState;
  /** 界面 xterm 写回来的终端应答只放行刚问过的。 */
  readonly replyGate: TerminalReplyGate;
  readonly metadata: Readonly<Record<string, unknown>> | undefined;
  /** 进程号到手后才放进 Job，所以可能晚于创建。 */
  job: ProcessJob | undefined;
  cols: number;
  rows: number;
  lastOutputAt: number;
  lastInputAt: number;
  exited: boolean;
  exitCode: number | undefined;
  pendingOutput: string;
}

export interface PtyManagerOptions {
  readonly factory: PtyFactory;
  readonly listeners?: PtyManagerListeners;
  readonly outputBufferBytes?: number;
  readonly outputFlushMs?: number;
  readonly maxExitedSessions?: number;
  readonly now?: () => number;
  readonly assignJob?: (pid: number) => ProcessJob | undefined;
  readonly killTree?: (pid: number) => Promise<unknown>;
}

export class PtyManager {
  private readonly sessions = new Map<string, Session>();
  private readonly factory: PtyFactory;
  private readonly listeners: PtyManagerListeners;
  private readonly outputBufferBytes: number;
  private readonly outputFlushMs: number;
  private readonly maxExitedSessions: number;
  private readonly now: () => number;
  private readonly assignJob: (pid: number) => ProcessJob | undefined;
  private readonly killTree: (pid: number) => Promise<unknown>;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(options: PtyManagerOptions) {
    this.factory = options.factory;
    this.listeners = options.listeners ?? {};
    this.outputBufferBytes = options.outputBufferBytes ?? DEFAULT_OUTPUT_BUFFER_BYTES;
    this.outputFlushMs = options.outputFlushMs ?? DEFAULT_OUTPUT_FLUSH_MS;
    this.maxExitedSessions = options.maxExitedSessions ?? MAX_EXITED_SESSIONS;
    this.now = options.now ?? (() => Date.now());
    this.assignJob = options.assignJob ?? assignProcessToNewJob;
    this.killTree =
      options.killTree ?? ((pid: number) => killProcessTree(pid).catch(() => undefined));
  }

  create(options: CreateTerminalOptions): TerminalRecord {
    this.assertAlive();
    const cwd = assertValidCwd(options.cwd);
    const cols = clampTerminalDimension(options.cols);
    const rows = clampTerminalDimension(options.rows);
    const id = options.id?.trim() || randomUUID();
    if (this.sessions.has(id)) {
      throw new Error(`terminal id already exists: ${id}`);
    }

    const env = mergeEnv(baseEnvForCreate(options), options.env);
    const rawArgs = options.args === undefined ? [] : [...options.args];
    let file: string;
    let shellLabel: string;
    let ptyArgs: readonly string[] | string;

    if (options.direct !== undefined) {
      file = options.direct.file;
      const directArgs = options.direct.args ?? rawArgs;
      ptyArgs = [...directArgs];
      shellLabel = options.direct.label?.trim() || options.direct.file;
    } else if (options.executable !== undefined && options.executable.trim() !== "") {
      const target = resolveSpawnTarget(options.executable.trim(), rawArgs, env);
      if (target === undefined) {
        throw new TerminalValidationError(
          `CLI executable not found on PATH: ${options.executable.trim()}`,
        );
      }
      file = target.file;
      shellLabel = target.resolvedCommand;
      // node-pty 接受预转义 CommandLine 字符串（等价 child_process windowsVerbatimArguments）
      ptyArgs = target.windowsVerbatimArguments ? target.args.join(" ") : [...target.args];
    } else {
      file = resolveAllowedShell(options.shell);
      ptyArgs = rawArgs;
      shellLabel = file;
    }

    const handle = this.factory({
      file,
      args: ptyArgs,
      cwd,
      env,
      cols,
      rows,
      name: TERMINAL_TERM,
    });

    const createdAt = this.now();
    const evictedModes = new TerminalModeState();
    const session: Session = {
      id,
      handle,
      cwd,
      shell: shellLabel,
      createdAt,
      buffer: new ByteRingBuffer(this.outputBufferBytes, (dropped) => {
        evictedModes.feed(dropped.toString("utf8"));
      }),
      evictedModes,
      replyGate: new TerminalReplyGate(this.now),
      metadata: options.metadata,
      job: undefined,
      cols,
      rows,
      lastOutputAt: createdAt,
      lastInputAt: createdAt,
      exited: false,
      exitCode: undefined,
      pendingOutput: "",
    };
    this.sessions.set(id, session);
    this.pruneSettled();
    this.unsettled.add(handle);
    const notified =
      handle.onPid?.((pid) => {
        this.assignSession(session, pid);
      }) ?? false;
    if (!notified) {
      if (process.platform === "win32" && handle.pid === 0) {
        console.error(
          "[terminal] pty gives no synchronous pid; waiting for it, early children may escape the job",
        );
      }
      this.containSession(session, 0);
    }

    handle.onData((data) => {
      if (session.exited) {
        return;
      }
      session.buffer.append(data);
      session.replyGate.noteOutput(data);
      session.lastOutputAt = this.now();
      session.pendingOutput += data;
      this.scheduleFlush();
    });
    handle.onExit((event) => {
      // 自然退出：保留快照供 UI，受 maxExitedSessions 约束
      this.handleExit(session, event.exitCode, { remove: false });
    });

    return toRecord(session);
  }

  private assignSession(session: Session, pid: number): void {
    if (session.exited || session.job !== undefined) {
      return;
    }
    session.job = this.assignJob(pid);
    const reason = session.job === undefined ? jobObjectUnavailableReason() : null;
    // Job Object 只有 Windows 有：别的系统关窗按进程组结束，不用记
    if (reason !== null && process.platform === "win32") {
      // 没圈禁时关窗只能按父子关系结束，后台脱离出去的进程会留下。留个记录方便查。
      console.error(`[terminal] job object unavailable for pid ${pid}: ${reason}`);
    }
  }

  /** 工厂给不了同步 pid 时的退路：等 pid 到手再圈禁。会话已退出或已圈禁就停。 */
  private containSession(session: Session, waitedMs: number): void {
    if (session.exited || session.job !== undefined) {
      return;
    }
    const pid = session.handle.pid;
    if (pid > 0) {
      this.assignSession(session, pid);
      return;
    }
    if (waitedMs >= JOB_PID_WAIT_MAX_MS) {
      console.error(`[terminal] pid still 0 after ${waitedMs}ms; process tree not contained`);
      return;
    }
    setTimeout(() => {
      this.containSession(session, waitedMs + JOB_PID_RETRY_MS);
    }, JOB_PID_RETRY_MS);
  }

  write(id: string, data: string): void {
    const session = this.requireSession(id);
    if (session.exited) {
      throw new Error(`terminal already exited: ${id}`);
    }
    session.lastInputAt = this.now();
    session.handle.write(data);
  }

  /**
   * 界面 xterm 写来的内容：过期或重复的终端应答丢掉，其余照写。
   * 全被丢掉时不写，也不算一次输入。
   */
  writeFromView(id: string, data: string): ReplyFilterResult {
    const session = this.requireSession(id);
    const filtered = session.replyGate.filterInput(data);
    if (filtered.data.length > 0) {
      this.write(id, filtered.data);
    }
    return filtered;
  }

  resize(id: string, cols: number, rows: number): void {
    const session = this.requireSession(id);
    if (session.exited) {
      return;
    }
    const nextCols = clampTerminalDimension(cols);
    const nextRows = clampTerminalDimension(rows);
    // ConPTY 每调一次尺寸都整屏重画，行列没变也照画（2026-10-20 实录），没变就不调
    if (nextCols === session.cols && nextRows === session.rows) {
      return;
    }
    session.cols = nextCols;
    session.rows = nextRows;
    session.handle.resize(nextCols, nextRows);
  }

  /** 主动终止：推送 exit 后从 Map 删除（含缓冲）。未知 id 静默。 */
  kill(id: string): void {
    const session = this.sessions.get(id);
    if (session === undefined) {
      return;
    }
    this.terminateSession(session, { remove: true });
  }

  list(): readonly TerminalRecord[] {
    return [...this.sessions.values()].map(toRecord);
  }

  /** 未退出的会话数（T10.2 上限校验）。 */
  aliveCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (!session.exited) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * 按 metadata 谓词主动终止匹配会话（项目移除清场）。
   * 返回被杀的 id 列表。
   */
  killWhere(
    predicate: (metadata: Readonly<Record<string, unknown>> | undefined) => boolean,
  ): readonly string[] {
    const killed: string[] = [];
    for (const session of [...this.sessions.values()]) {
      if (predicate(session.metadata)) {
        this.kill(session.id);
        killed.push(session.id);
      }
    }
    return killed;
  }

  get(id: string): TerminalRecord | undefined {
    const session = this.sessions.get(id);
    return session === undefined ? undefined : toRecord(session);
  }

  /** 窗口进程组里现在有几个进程、合计占多少内存。没圈禁或查不到返回 undefined。 */
  getStats(
    id: string,
  ): { readonly processCount: number; readonly workingSetBytes: number } | undefined {
    const session = this.sessions.get(id);
    if (session === undefined || session.exited) {
      return undefined;
    }
    return session.job?.stats();
  }

  /**
   * 取回放缓冲。已退出但仍在 Map 内的会话可读；kill 删除后抛 unknown。
   * 开头被截掉时，前面补上截掉那段设过的终端模式（光标显隐、括号粘贴等），重放完状态不走样。
   */
  getReplayBuffer(id: string): string {
    const session = this.requireSession(id);
    this.flushSession(session);
    return session.evictedModes.prelude() + session.buffer.toString();
  }

  /**
   * 回放缓冲的最后至多 maxBytes 字节，结果和 takeUtf8Tail(getReplayBuffer(id), maxBytes) 一样，
   * 但不把整份 1MB 拼成字符串（T11.0d：提示符检测每次只要最后 256KB）。
   */
  getReplayTail(id: string, maxBytes: number): string {
    const session = this.requireSession(id);
    this.flushSession(session);
    const tail = session.buffer.tailString(maxBytes);
    const room = maxBytes - session.buffer.byteLength();
    if (room <= 0) {
      return tail;
    }
    // 模式序列全是 ASCII，按字节截就是按字符截。
    const prelude = session.evictedModes.prelude();
    return prelude.slice(Math.max(0, prelude.length - room)) + tail;
  }

  isIdle(id: string, quietMs: number): boolean {
    const session = this.requireSession(id);
    if (session.exited) {
      return true;
    }
    return this.now() - session.lastOutputAt >= quietMs;
  }

  /** 还在 Map 里的会话数和回放缓冲总字节（T11.0d 内存记录用）。 */
  bufferStats(): { readonly count: number; readonly bufferedBytes: number } {
    let bufferedBytes = 0;
    let count = 0;
    for (const session of this.sessions.values()) {
      bufferedBytes += session.buffer.byteLength();
      if (!session.exited) {
        count += 1;
      }
    }
    return { count, bufferedBytes };
  }

  /** 还没确认原生退出回调送到的终端（含已经关掉、从 Map 删了的）。 */
  private readonly unsettled = new Set<PtyHandle>();

  private pruneSettled(): void {
    for (const handle of this.unsettled) {
      if (handle.exitDelivered?.() ?? true) {
        this.unsettled.delete(handle);
      }
    }
  }

  /** 退出前要不要等：还有活着的终端，或者有终端的原生退出回调还没送到。 */
  hasUnsettledExits(): boolean {
    this.pruneSettled();
    return this.unsettled.size > 0 || [...this.sessions.values()].some((s) => !s.exited);
  }

  /**
   * 退出前调用（T11.0d）：杀掉全部终端，等它们的原生退出回调都送到 JS 再返回，最多等 budgetMs。
   * 不等的话，回调可能在 Electron 拆 JS 环境时才到，主进程直接 abort（10-20 至 10-27 的崩溃都是这个）。
   * 返回超时时还没送到的个数。
   */
  async settleForQuit(budgetMs: number): Promise<number> {
    await this.killAll();
    const deadline = this.now() + budgetMs;
    for (;;) {
      this.pruneSettled();
      if (this.unsettled.size === 0 || this.now() >= deadline) {
        return this.unsettled.size;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** 杀掉全部 PTY 并清空 Map。 */
  async killAll(): Promise<void> {
    const sessions = [...this.sessions.values()];
    for (const session of sessions) {
      this.terminateSession(session, { remove: true });
    }
    this.sessions.clear();
    await Promise.resolve();
  }

  /** 当前 Map 大小（单测用）。 */
  size(): number {
    return this.sessions.size;
  }

  dispose(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.flushAllPending();
    this.disposed = true;
  }

  private terminateSession(session: Session, options: { readonly remove: boolean }): void {
    if (session.exited) {
      if (options.remove) {
        this.sessions.delete(session.id);
      }
      return;
    }
    try {
      if (session.job !== undefined) {
        session.job.terminate();
      } else {
        session.handle.kill();
        void this.killTree(session.handle.pid);
      }
    } catch {
      try {
        session.handle.kill();
      } catch {
        // best-effort
      }
      void this.killTree(session.handle.pid);
    }
    // 主动 kill 时 exitCode 固定为 1（真实码可能随后到，但会话已删，忽略）
    this.handleExit(session, 1, { ...options, killed: true });
  }

  private handleExit(
    session: Session,
    exitCode: number,
    options: { readonly remove: boolean; readonly killed?: boolean },
  ): void {
    if (session.exited) {
      if (options.remove) {
        this.sessions.delete(session.id);
      }
      return;
    }
    this.flushSession(session);
    session.exited = true;
    session.exitCode = exitCode;
    try {
      session.job?.close();
    } catch {
      // ignore
    }
    this.listeners.onExit?.({
      id: session.id,
      exitCode,
      ...(session.metadata !== undefined ? { metadata: session.metadata } : {}),
      ...(options.killed === true ? { killed: true as const } : {}),
    });
    if (options.remove) {
      this.sessions.delete(session.id);
    } else {
      this.pruneExitedSessions();
    }
  }

  /** 已退出会话数超上限时，按 createdAt 淘汰最旧。 */
  private pruneExitedSessions(): void {
    const exited = [...this.sessions.values()]
      .filter((session) => session.exited)
      .sort((a, b) => a.createdAt - b.createdAt);
    const overflow = exited.length - this.maxExitedSessions;
    if (overflow <= 0) {
      return;
    }
    for (let i = 0; i < overflow; i += 1) {
      const victim = exited[i];
      if (victim !== undefined) {
        this.sessions.delete(victim.id);
      }
    }
  }

  private requireSession(id: string): Session {
    const session = this.sessions.get(id);
    if (session === undefined) {
      throw new Error(`unknown terminal id: ${id}`);
    }
    return session;
  }

  private assertAlive(): void {
    if (this.disposed) {
      throw new Error("PtyManager is disposed");
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined) {
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushAllPending();
    }, this.outputFlushMs);
    if (typeof this.flushTimer === "object" && "unref" in this.flushTimer) {
      this.flushTimer.unref();
    }
  }

  private flushAllPending(): void {
    for (const session of this.sessions.values()) {
      this.flushSession(session);
    }
  }

  private flushSession(session: Session): void {
    if (session.pendingOutput.length === 0) {
      return;
    }
    const data = session.pendingOutput;
    session.pendingOutput = "";
    this.listeners.onOutputBatch?.({ id: session.id, data });
  }
}

function toRecord(session: Session): TerminalRecord {
  return {
    id: session.id,
    pid: session.handle.pid,
    cwd: session.cwd,
    shell: session.shell,
    cols: session.cols,
    rows: session.rows,
    createdAt: session.createdAt,
    lastOutputAt: session.lastOutputAt,
    lastInputAt: session.lastInputAt,
    exited: session.exited,
    exitCode: session.exitCode,
    metadata: session.metadata,
    contained: session.job !== undefined,
  };
}

export const TERMINAL_TERM = "xterm-256color";

/** shell PTY 不继承控制通道变量，避免普通终端冒充窗口。CLI 直启走 overlay，不受影响。 */
/**
 * 别的 Claude Code 会话的身份变量（docs/收尾五项计划.md §4）。FF-pane 自己是从一个 Claude 会话里拉起来时
 * （开发模式、AI 帮忙跑冒烟），这些会原样传进窗口里的 Claude，它就把自己当成那个会话的子会话。
 * 只去身份类的；用户自己设的 CLAUDE_CODE_* 配置项（模型、代理、上限……）照旧传。
 */
export const INHERITED_SESSION_ENV = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_HOST_SHORT_TEMP_DIRS",
  "CLAUDE_JOB_DIR",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
] as const;

export function baseEnvForCreate(options: CreateTerminalOptions): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const name of INHERITED_SESSION_ENV) {
    delete base[name];
  }
  const shell =
    options.direct === undefined &&
    (options.executable === undefined || options.executable.trim() === "");
  if (shell) {
    delete base[FF_PANE_WB_PIPE_ENV];
    delete base[FF_PANE_WINDOW_TOKEN_ENV];
  }
  // Windows 上 node-pty 的 name 不会变成 TERM。从开始菜单启动的 FF-pane 没有 TERM、WT_SESSION，
  // Claude Code 就把输入框的「❯」退回成「>」，空闲、草稿、权限框都认不出（2026-12-12 现场）。
  // 我们的终端就是 xterm（xterm.js），如实告诉 CLI；用户自己设了就不动。
  if (base["TERM"] === undefined || base["TERM"] === "") {
    base["TERM"] = TERMINAL_TERM;
  }
  // Mac 上从程序坞、Finder 打开的 FF-pane 没有 LANG：AI 跑的 git、python 用 C 语言环境，中文成乱码（八）
  if (process.platform !== "win32" && (base["LANG"] === undefined || base["LANG"] === "")) {
    base["LANG"] = "en_US.UTF-8";
  }
  return base;
}

function mergeEnv(
  base: NodeJS.ProcessEnv,
  overlay: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  if (overlay !== undefined) {
    for (const [key, value] of Object.entries(overlay)) {
      if (value === undefined) {
        delete out[key];
      } else {
        out[key] = value;
      }
    }
  }
  return out;
}
