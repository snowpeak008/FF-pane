/**
 * 远程主机：B 端按做法跑程序（七-2 第 2 步，docs/远程多平台与联机方式计划.md §9.2、§9.4）。
 *
 * - 在 B 上跑，用 B 主人的身份（这正是做法存在的原因：Unity 在沙盒账户里拿不到授权）。
 * - 不经 shell，程序 + 参数数组直接起；参数由 recipes.ts 按做法拼好（AI 只能填登记过的、格式对的）。
 * - 锁在 B 上：同名的锁（比如 unity）同一台 B 一次一个，不管哪条通道、哪个执行者。
 * - 内存前提不够不跑；每次一个新的任务目录（项目里的 .ffpane/runs/<编号>/），结果、日志都写在里面。
 * - 保护的目录：跑之前记下样子，跑的时候每隔几秒和跑完各核对一次，变了马上停、标「碰了保护的目录」，
 *   这个做法要 B 的主人点「我看过了」才能再用。
 * - 超时结束整个进程树；B 的主人断开这台电脑、移除它时，这台电脑起的都停掉。
 * - 断网不影响：跑在 B 上，A 重连后按编号取结果。
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, open, readdir, stat } from "node:fs/promises";
import { freemem } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { buildRecipeArgs, type DirShape, dirShape, type Recipe, shapeChanges } from "./recipes";

export type RecipeRunStatus =
  | "running"
  | "exited"
  | "failed-to-start"
  | "timeout"
  | "stopped"
  | "touched-protected"
  /** 程序退出了，但不是自己跑完的（没看到结束标记），§15.2。 */
  | "external-ended";

export interface RecipeRunView {
  /** 被外部结束时有人正在用远程桌面操作本机（十，§15.2）。 */
  readonly desktopInUse?: boolean;
  readonly runId: string;
  readonly projectId: string;
  readonly recipeId: string;
  readonly recipeName: string;
  readonly deviceId: string;
  readonly deviceName: string;
  /** 哪个窗口起的。 */
  readonly by: string;
  readonly args: readonly string[];
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly status: RecipeRunStatus;
  readonly exitCode?: number;
  readonly error?: string;
  /** 任务目录（相对项目根）。 */
  readonly taskDir: string;
  /** 输出的最后一段。 */
  readonly output: string;
  /** 碰了保护的目录时：变了哪些文件。 */
  readonly changed?: readonly string[];
  /** B 的主人在 FF-pane 里点停的（对 A 来说也算外部结束）。 */
  readonly byOwner?: true;
}

interface Run {
  view: RecipeRunView;
  child?: ChildProcess;
  readonly lock?: string;
  readonly done: Promise<void>;
  finish: () => void;
  /** 结果定下来了（结束标记、保护的目录都核对完了）。 */
  settled: boolean;
  timers: NodeJS.Timeout[];
  readonly shapes: ReadonlyMap<string, DirShape>;
  readonly projectRoot: string;
  readonly endMarker?: string;
  /** 「要 B 的主人看过」正在记；结果定下来前等它记完，免得 A 拿到「碰了」时做法还能再跑。 */
  reviewSaved?: Promise<void>;
}

export interface RecipeRunnerDeps {
  readonly now: () => number;
  readonly spawnProcess?: typeof spawn;
  /** 结束进程树。 */
  readonly killTree?: (pid: number) => void;
  /** 现在可用的内存（字节）。 */
  readonly freeMemory?: () => number;
  /** 多久核对一次保护的目录（毫秒）。 */
  readonly watchMs?: number;
  /** 一分钟多少毫秒（测试里调短）。 */
  readonly minuteMs?: number;
  /** 一个做法碰了保护的目录（记到做法上，要 B 的主人点「我看过了」）。 */
  readonly onProtectedTouched?: (input: {
    readonly projectId: string;
    readonly recipeId: string;
    readonly runId: string;
    readonly changed: readonly string[];
  }) => Promise<void> | void;
  readonly onChanged?: () => void;
  readonly log?: (message: string) => void;
  /** 现在有没有人在用远程桌面操作本机（十，§15.2：被外部结束时记上一句）。 */
  readonly desktopInUse?: () => boolean;
}

const OUTPUT_KEEP = 32 * 1024;
const KEEP_RUNS = 100;

function defaultKillTree(pid: number): void {
  if (process.platform === "win32") {
    spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }).on(
      "error",
      () => undefined,
    );
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 已经没了
      }
    }
  }
}

export type RecipeStart =
  | { readonly ok: true; readonly run: RecipeRunView }
  | {
      readonly ok: false;
      readonly code: "busy" | "denied" | "bad-request" | "failed";
      readonly error: string;
    };

export class RecipeRunner {
  private readonly runs = new Map<string, Run>();
  private readonly locks = new Map<string, string>();
  private counter = 0;

  constructor(private readonly deps: RecipeRunnerDeps) {}

  list(projectId?: string): readonly RecipeRunView[] {
    return [...this.runs.values()]
      .map((r) => r.view)
      .filter((v) => projectId === undefined || v.projectId === projectId)
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  get(runId: string): RecipeRunView | undefined {
    return this.runs.get(runId)?.view;
  }

  /** 按做法起一次。不等它跑完。 */
  async start(input: {
    readonly recipe: Recipe;
    readonly project: { readonly id: string; readonly rootPath: string };
    readonly device: { readonly deviceId: string; readonly name: string };
    readonly by: string;
    readonly values: Readonly<Record<string, unknown>>;
  }): Promise<RecipeStart> {
    const { recipe } = input;
    if (recipe.needsReview !== undefined) {
      return {
        ok: false,
        code: "denied",
        error: `做法「${recipe.name}」上次碰了保护的目录，B 的主人在远程设置里点「我看过了」之前不能再用。告诉管理者或用户，不要换着法子绕过`,
      };
    }
    if (recipe.lock !== undefined) {
      const holder = this.locks.get(recipe.lock);
      const other = holder === undefined ? undefined : this.runs.get(holder)?.view;
      if (other !== undefined && other.status === "running") {
        return {
          ok: false,
          code: "busy",
          error: `「${recipe.lock}」锁被占着：${other.deviceName} 的「${other.by}」在跑「${other.recipeName}」（${Math.max(1, Math.round((this.deps.now() - other.startedAt) / 60_000))} 分钟前开始，编号 ${other.runId}）。同一台电脑一次只跑一个，等它跑完再来`,
        };
      }
    }
    if (recipe.minFreeMemoryGb !== undefined && recipe.minFreeMemoryGb > 0) {
      const free = (this.deps.freeMemory ?? freemem)();
      if (free < recipe.minFreeMemoryGb * 1024 ** 3) {
        return {
          ok: false,
          code: "busy",
          error: `对方现在可用内存 ${(free / 1024 ** 3).toFixed(1)} GB，这个做法要至少 ${recipe.minFreeMemoryGb} GB，等一会儿再试`,
        };
      }
    }
    this.counter += 1;
    const now = this.deps.now();
    const runId = `run-${now.toString(36)}-${this.counter}`;
    const root = resolve(input.project.rootPath);
    const taskDir = join(root, ".ffpane", "runs", runId);
    const built = buildRecipeArgs(recipe, input.values, { project: root, taskDir });
    if (!built.ok) {
      return { ok: false, code: "bad-request", error: built.error };
    }
    await mkdir(taskDir, { recursive: true });
    const shapes = new Map<string, DirShape>();
    for (const dir of recipe.protectedDirs) {
      shapes.set(dir, await dirShape(dir));
    }
    let finish: () => void = () => undefined;
    const run: Run = {
      view: {
        runId,
        projectId: input.project.id,
        recipeId: recipe.id,
        recipeName: recipe.name,
        deviceId: input.device.deviceId,
        deviceName: input.device.name,
        by: input.by,
        args: built.args,
        startedAt: now,
        status: "running",
        taskDir: relative(root, taskDir).split(sep).join("/"),
        output: "",
      },
      ...(recipe.lock !== undefined ? { lock: recipe.lock } : {}),
      done: new Promise<void>((resolveDone) => {
        finish = resolveDone;
      }),
      finish: () => finish(),
      settled: false,
      timers: [],
      shapes,
      projectRoot: root,
      ...(recipe.endMarker !== undefined ? { endMarker: recipe.endMarker } : {}),
    };
    this.runs.set(runId, run);
    if (recipe.lock !== undefined) {
      this.locks.set(recipe.lock, runId);
    }
    this.prune();
    const append = (chunk: Buffer): void => {
      const text = run.view.output + chunk.toString("utf8");
      run.view = {
        ...run.view,
        output: text.length > OUTPUT_KEEP ? text.slice(text.length - OUTPUT_KEEP) : text,
      };
    };
    try {
      const child = (this.deps.spawnProcess ?? spawn)(recipe.program, [...built.args], {
        cwd: root,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
      run.child = child;
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      child.on("error", (error) => {
        void this.settle(run, "failed-to-start", undefined, error.message);
      });
      child.on("close", (code) => {
        void this.settle(run, "exited", code ?? undefined);
      });
    } catch (error) {
      await this.settle(
        run,
        "failed-to-start",
        undefined,
        error instanceof Error ? error.message : String(error),
      );
      return { ok: true, run: run.view };
    }
    run.timers.push(
      setTimeout(
        () => {
          this.kill(run, "timeout", `超过最长时间 ${recipe.maxMinutes} 分钟，已结束整个进程树`);
        },
        recipe.maxMinutes * (this.deps.minuteMs ?? 60_000),
      ),
    );
    if (shapes.size > 0) {
      const watch = setInterval(() => {
        void this.checkProtected(run, recipe);
      }, this.deps.watchMs ?? 5000);
      run.timers.push(watch);
    }
    for (const timer of run.timers) {
      timer.unref?.();
    }
    this.deps.onChanged?.();
    return { ok: true, run: run.view };
  }

  /** 核对保护的目录；变了就停、记到做法上。 */
  private async checkProtected(run: Run, recipe: Recipe): Promise<boolean> {
    const changed: string[] = [];
    for (const [dir, before] of run.shapes) {
      const after = await dirShape(dir);
      for (const path of shapeChanges(before, after)) {
        changed.push(join(dir, path));
      }
    }
    if (changed.length === 0 || run.view.changed !== undefined) {
      return false;
    }
    run.view = { ...run.view, changed: changed.slice(0, 50) };
    // 先开始记、再停：进程退出后结果要等记完才定下来（settle 里等）
    const saved = Promise.resolve(
      this.deps.onProtectedTouched?.({
        projectId: run.view.projectId,
        recipeId: recipe.id,
        runId: run.view.runId,
        changed: changed.slice(0, 50),
      }),
    ).catch((error: unknown) => {
      this.deps.log?.(`记「要看过」失败：${String(error)}`);
    });
    run.reviewSaved = saved;
    this.kill(
      run,
      "touched-protected",
      `碰了保护的目录（${changed.length} 个文件变了），已经停了；这个做法要 B 的主人看过才能再用`,
    );
    await saved;
    return true;
  }

  private kill(run: Run, status: RecipeRunStatus, error: string): void {
    if (run.view.status !== "running") {
      return;
    }
    run.view = { ...run.view, status, error };
    const pid = run.child?.pid;
    if (pid !== undefined) {
      (this.deps.killTree ?? defaultKillTree)(pid);
    } else {
      void this.settle(run, status);
    }
    this.deps.onChanged?.();
  }

  private async settle(
    run: Run,
    status: RecipeRunStatus,
    exitCode?: number,
    error?: string,
  ): Promise<void> {
    if (run.view.finishedAt !== undefined) {
      return;
    }
    for (const timer of run.timers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    run.timers = [];
    if (run.lock !== undefined && this.locks.get(run.lock) === run.view.runId) {
      this.locks.delete(run.lock);
    }
    run.view = {
      ...run.view,
      status: run.view.status === "running" ? status : run.view.status,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(error !== undefined && run.view.error === undefined ? { error } : {}),
      finishedAt: this.deps.now(),
    };
    // §15.2：自己退出的，看有没有结束标记；没有就是被外部结束了（比如 B 的主人在任务管理器里关了它）
    if (
      run.view.status === "exited" &&
      run.endMarker !== undefined &&
      !(await this.sawEndMarker(run, run.endMarker))
    ) {
      run.view = {
        ...run.view,
        ...(this.deps.desktopInUse?.() === true ? { desktopInUse: true } : {}),
        status: "external-ended",
        error: `程序退出了，但没看到结束标记「${run.endMarker}」：不是自己跑完的，可能被人在 FF-pane 外面关了`,
      };
    }
    // 跑完再核对一次保护的目录（跑得快的，中间的核对可能还没轮到）
    if (run.shapes.size > 0 && run.view.changed === undefined) {
      const changed: string[] = [];
      for (const [dir, before] of run.shapes) {
        for (const path of shapeChanges(before, await dirShape(dir))) {
          changed.push(join(dir, path));
        }
      }
      if (changed.length > 0) {
        run.view = {
          ...run.view,
          status: "touched-protected",
          changed: changed.slice(0, 50),
          error: `碰了保护的目录（${changed.length} 个文件变了）；这个做法要 B 的主人看过才能再用`,
        };
        await this.deps.onProtectedTouched?.({
          projectId: run.view.projectId,
          recipeId: run.view.recipeId,
          runId: run.view.runId,
          changed: changed.slice(0, 50),
        });
      }
    }
    await run.reviewSaved;
    run.settled = true;
    run.finish();
    this.deps.onChanged?.();
  }

  /** 等它跑完，最多 waitMs。 */
  async wait(runId: string, waitMs: number): Promise<RecipeRunView | undefined> {
    const run = this.runs.get(runId);
    if (run === undefined) {
      return undefined;
    }
    if (!run.settled && waitMs > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        run.done,
        new Promise<void>((resolveWait) => {
          timer = setTimeout(resolveWait, waitMs);
        }),
      ]);
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
    return run.view;
  }

  stop(runId: string, reason: string, byOwner = false): RecipeRunView | undefined {
    const run = this.runs.get(runId);
    if (run !== undefined) {
      if (byOwner && run.view.status === "running") {
        run.view = { ...run.view, byOwner: true };
      }
      this.kill(run, "stopped", reason);
    }
    return run?.view;
  }

  /** 输出或任务目录里的日志（每个看最后 256 KB）里有没有结束标记。 */
  private async sawEndMarker(run: Run, marker: string): Promise<boolean> {
    if (run.view.output.includes(marker)) {
      return true;
    }
    for (const file of await this.taskFiles(run.view.runId)) {
      if (!/\.(log|txt|xml|json)$/i.test(file.path)) {
        continue;
      }
      const full = join(run.projectRoot, ...run.view.taskDir.split("/"), ...file.path.split("/"));
      const start = Math.max(0, file.size - 256 * 1024);
      const handle = await open(full, "r").catch(() => undefined);
      if (handle === undefined) {
        continue;
      }
      try {
        const buffer = Buffer.alloc(file.size - start);
        await handle.read(buffer, 0, buffer.length, start);
        if (buffer.toString("utf8").includes(marker)) {
          return true;
        }
      } finally {
        await handle.close();
      }
    }
    return false;
  }

  /** B 的主人断开、移除了这台电脑：它起的都停掉（§9.4）。 */
  stopDevice(deviceId: string, reason: string): void {
    for (const run of this.runs.values()) {
      if (run.view.deviceId === deviceId) {
        this.kill(run, "stopped", reason);
      }
    }
  }

  /** 关的时候：停掉还在跑的，等它们真的退出（最多 5 秒）。 */
  async dispose(): Promise<void> {
    const running = [...this.runs.values()].filter((r) => !r.settled);
    for (const run of running) {
      this.kill(run, "stopped", "FF-pane 关了");
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(running.map((r) => r.done)),
      new Promise<void>((resolveWait) => {
        timer = setTimeout(resolveWait, 5000);
      }),
    ]);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  private prune(): void {
    const finished = [...this.runs.values()]
      .filter((r) => r.view.finishedAt !== undefined)
      .sort((a, b) => a.view.startedAt - b.view.startedAt);
    while (this.runs.size > KEEP_RUNS && finished.length > 0) {
      const oldest = finished.shift();
      if (oldest !== undefined) {
        this.runs.delete(oldest.view.runId);
      }
    }
  }

  /** 任务目录里有哪些文件（给 AI 看结果在哪）。 */
  async taskFiles(runId: string): Promise<readonly { path: string; size: number }[]> {
    const run = this.runs.get(runId);
    if (run === undefined) {
      return [];
    }
    const base = join(run.projectRoot, ...run.view.taskDir.split("/"));
    const out: { path: string; size: number }[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        if (out.length >= 100) {
          return;
        }
        const full = join(dir, name);
        const info = await stat(full).catch(() => undefined);
        if (info?.isDirectory() === true) {
          await walk(full);
        } else if (info !== undefined) {
          out.push({ path: relative(base, full).split(sep).join("/"), size: info.size });
        }
      }
    };
    await walk(base);
    return out;
  }
}
