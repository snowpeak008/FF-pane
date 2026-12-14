/**
 * 沙盒外命令（Tony 2026-12-12 定，docs/音乐音效现场问题修复计划.md §7A）。
 *
 * 可改可跑档的命令都在沙盒账户里跑（Claude 的 srt-sandbox、Codex 的沙盒账户），有的事在沙盒里做不了：
 * MuseScore 要用 Tony 账户下的 Muse Sounds，asyncio 的测试要本机回环。Tony 不让整个窗口出沙盒
 * （出了沙盒 AI 会自己乱做），要**写清楚哪些能出去**：用户在项目卡片里登记程序，只有这些程序
 * 由 FF-pane 以用户本人的账户替窗口跑（`ffpane_run_outside`），别的照旧在沙盒里。
 *
 * 为什么不用 Claude 自己的 `sandbox.excludedCommands`：实测（2.1.330）在不弹确认（dontAsk）模式下，
 * 除了只看不改的命令，Claude 一律不让命令出沙盒，钩子放行也不行。
 *
 * 不经 shell：程序 + 参数数组直接起，参数里的 `;`、`&&` 没有拼命令的作用。
 */

import { type ChildProcess, spawn } from "node:child_process";
import { resolveSpawnTarget } from "@ff-pane/adapters";

/** 一次最多等这么久就先返回（Claude 的工具调用有硬超时）。没跑完的给任务号，之后接着等。 */
export const OUTSIDE_RUN_WAIT_MAX_MS = 10 * 60 * 1000;
/** 一个任务最长跑这么久，到时结束进程树。 */
export const OUTSIDE_RUN_MAX_MS = 3 * 60 * 60 * 1000;
/** 每个窗口同时最多跑几个。 */
export const OUTSIDE_RUN_PER_WINDOW = 2;
/** 输出只留最后这么多字（标准输出和错误输出合在一起）。 */
export const OUTSIDE_RUN_OUTPUT_KEEP = 64 * 1024;
/** 返回给 AI 的输出最多这么多字。 */
export const OUTSIDE_RUN_OUTPUT_RETURN = 12 * 1024;
/** 跑完的任务留多久供查。 */
const FINISHED_KEEP_MS = 60 * 60 * 1000;

export interface OutsideRunResult {
  readonly jobId: string;
  readonly status: "running" | "exited" | "failed-to-start" | "killed";
  readonly exitCode?: number;
  readonly elapsedMs: number;
  /** 输出的最后一段。 */
  readonly output: string;
  /** 前面还有输出被截掉了。 */
  readonly truncated: boolean;
  readonly error?: string;
}

interface Job {
  readonly id: string;
  readonly windowId: string;
  readonly startedAt: number;
  child?: ChildProcess;
  output: string;
  truncated: boolean;
  status: OutsideRunResult["status"];
  exitCode?: number;
  error?: string;
  finishedAt?: number;
  readonly done: Promise<void>;
  cancelLimit?: () => void;
}

export interface OutsideRunner {
  start(input: {
    readonly windowId: string;
    readonly program: string;
    readonly args: readonly string[];
    readonly cwd: string;
  }):
    | { readonly ok: true; readonly jobId: string }
    | { readonly ok: false; readonly error: string };
  /** 等任务结束，最多 waitMs。别的窗口的任务查不到。 */
  wait(windowId: string, jobId: string, waitMs: number): Promise<OutsideRunResult | undefined>;
  /** 窗口关了：结束它还在跑的。 */
  killWindow(windowId: string): void;
  dispose(): void;
}

export interface OutsideRunnerDeps {
  readonly now: () => number;
  readonly env: () => NodeJS.ProcessEnv;
  /** 结束进程树（Windows 用 taskkill /T）。 */
  readonly killTree: (pid: number) => void;
  readonly spawnProcess?: typeof spawn;
}

export function createOutsideRunner(deps: OutsideRunnerDeps): OutsideRunner {
  const jobs = new Map<string, Job>();
  let counter = 0;
  const spawnProcess = deps.spawnProcess ?? spawn;

  const prune = (): void => {
    const now = deps.now();
    for (const [id, job] of jobs) {
      if (job.finishedAt !== undefined && now - job.finishedAt > FINISHED_KEEP_MS) {
        jobs.delete(id);
      }
    }
  };

  const view = (job: Job): OutsideRunResult => {
    const tail = job.output.length > OUTSIDE_RUN_OUTPUT_RETURN;
    return {
      jobId: job.id,
      status: job.status,
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
      elapsedMs: (job.finishedAt ?? deps.now()) - job.startedAt,
      output: tail ? job.output.slice(job.output.length - OUTSIDE_RUN_OUTPUT_RETURN) : job.output,
      truncated: job.truncated || tail,
      ...(job.error !== undefined ? { error: job.error } : {}),
    };
  };

  const kill = (job: Job): void => {
    const pid = job.child?.pid;
    if (job.status === "running" && pid !== undefined) {
      job.status = "killed";
      deps.killTree(pid);
    }
  };

  return {
    start(input) {
      prune();
      const running = [...jobs.values()].filter(
        (job) => job.windowId === input.windowId && job.status === "running",
      ).length;
      if (running >= OUTSIDE_RUN_PER_WINDOW) {
        return {
          ok: false,
          error: `这个窗口已经有 ${running} 个沙盒外命令在跑，先等它们结束（用 jobId 查）。`,
        };
      }
      const env = deps.env();
      const target = resolveSpawnTarget(input.program, input.args, env);
      if (target === undefined) {
        return {
          ok: false,
          error: `找不到程序 ${input.program}。请用户在项目卡片里登记完整路径。`,
        };
      }
      counter += 1;
      const id = `run-${deps.now().toString(36)}-${counter}`;
      let finish: () => void = () => undefined;
      const job: Job = {
        id,
        windowId: input.windowId,
        startedAt: deps.now(),
        output: "",
        truncated: false,
        status: "running",
        done: new Promise<void>((resolveDone) => {
          finish = resolveDone;
        }),
      };
      jobs.set(id, job);
      const settle = (status: Job["status"], exitCode?: number, error?: string): void => {
        if (job.finishedAt !== undefined) {
          return;
        }
        if (job.status === "running") {
          job.status = status;
        }
        if (exitCode !== undefined) {
          job.exitCode = exitCode;
        }
        if (error !== undefined) {
          job.error = error;
        }
        job.finishedAt = deps.now();
        job.cancelLimit?.();
        finish();
      };
      const append = (chunk: Buffer): void => {
        job.output += chunk.toString("utf8");
        if (job.output.length > OUTSIDE_RUN_OUTPUT_KEEP) {
          job.output = job.output.slice(job.output.length - OUTSIDE_RUN_OUTPUT_KEEP);
          job.truncated = true;
        }
      };
      try {
        const child = spawnProcess(target.file, [...target.args], {
          cwd: input.cwd,
          env,
          windowsHide: true,
          windowsVerbatimArguments: target.windowsVerbatimArguments,
          // Mac、Linux：自成进程组，停的时候连孙进程一起结束（八）
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });
        job.child = child;
        child.stdout?.on("data", append);
        child.stderr?.on("data", append);
        child.on("error", (error) => {
          settle("failed-to-start", undefined, error.message);
        });
        child.on("close", (code) => {
          settle("exited", code ?? undefined);
        });
        const timer = setTimeout(() => {
          job.error = `超过 ${Math.round(OUTSIDE_RUN_MAX_MS / 3_600_000)} 小时，已结束。`;
          kill(job);
        }, OUTSIDE_RUN_MAX_MS);
        job.cancelLimit = () => clearTimeout(timer);
      } catch (thrown) {
        settle(
          "failed-to-start",
          undefined,
          thrown instanceof Error ? thrown.message : String(thrown),
        );
      }
      return { ok: true, jobId: id };
    },
    async wait(windowId, jobId, waitMs) {
      const job = jobs.get(jobId);
      if (job === undefined || job.windowId !== windowId) {
        return undefined;
      }
      if (job.finishedAt === undefined) {
        let cancel: () => void = () => undefined;
        await Promise.race([
          job.done,
          new Promise<void>((resolveWait) => {
            const timer = setTimeout(
              resolveWait,
              Math.max(0, Math.min(waitMs, OUTSIDE_RUN_WAIT_MAX_MS)),
            );
            cancel = () => clearTimeout(timer);
          }),
        ]);
        cancel();
      }
      return view(job);
    },
    killWindow(windowId) {
      for (const job of jobs.values()) {
        if (job.windowId === windowId) {
          kill(job);
        }
      }
    },
    dispose() {
      for (const job of jobs.values()) {
        kill(job);
        job.cancelLimit?.();
      }
    },
  };
}

/** 和登记的程序比：不分大小写，斜杠方向不论。 */
export function matchRegisteredProgram(
  registered: readonly string[],
  wanted: string,
): string | undefined {
  const norm = (value: string): string => value.trim().replace(/\\/g, "/").toLowerCase();
  const key = norm(wanted);
  return registered.find((entry) => norm(entry) === key);
}
