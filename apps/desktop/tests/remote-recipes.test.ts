/**
 * 七-2 第 2 步：做法（docs/远程多平台与联机方式计划.md §9.2、§9.4）。
 * - 核对做法、按做法拼参数（AI 只能填登记过的、格式对的；值里的 ; & 只是普通字符）；
 * - 跑：锁（同名一次一个）、内存不够不跑、超时结束、碰了保护的目录马上停并要 B 的主人看过、B 断开时停；
 * - 真的走一遍：两个 RemoteService 连上，AI 用工具看做法、按做法跑、查结果；没登记的跑不了；只读档不行。
 * 「程序」用一个小的 Node 脚本代替 Unity。
 */

import { createSocket } from "node:dgram";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type RemoteShell, remoteShellsFor } from "../src/main/remote/host-config";
import type { KeyVault } from "../src/main/remote/identity";
import { RecipeRunner } from "../src/main/remote/recipe-runner";
import {
  buildRecipeArgs,
  findRecipe,
  RECIPE_TEMPLATES,
  type Recipe,
  recipeError,
} from "../src/main/remote/recipes";
import { RemoteService } from "../src/main/remote/remote-service";
import {
  executeRemoteTool,
  REMOTE_TOOL_NAME,
  REMOTE_VIEW_TOOL_NAME,
} from "../src/main/remote/remote-tool";
import { readOpenLedger } from "../src/main/workbench/task-ledger-store";
import { executeTasksTool, type TaskToolDeps } from "../src/main/workbench/task-tools";

/** 本机能开的命令行（Windows 上 PowerShell，Mac、Linux 上 zsh / bash）：B 只让选本机有的。 */
const TEST_SHELL = remoteShellsFor(process.platform)[0] as RemoteShell;

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-recipe-"));
  dirs.push(dir);
  return dir;
}

/** 假的「Unity」：把收到的参数写进任务目录，按参数睡一会儿、写保护的目录、退出码。 */
function fakeProgram(): string {
  const file = join(tempDir(), "fake-unity.js");
  writeFileSync(
    file,
    [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const args = process.argv.slice(2);",
      "const task = args[0];",
      "fs.mkdirSync(task, { recursive: true });",
      "fs.writeFileSync(path.join(task, 'args.json'), JSON.stringify(args));",
      "const get = (flag) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };",
      "const sleep = Number(get('-sleepMs') ?? 0);",
      "const touch = get('-touch');",
      "console.log('FAKE_UNITY_START');",
      "setTimeout(() => {",
      "  if (touch) fs.writeFileSync(path.join(touch, 'save.dat'), 'overwritten');",
      "  setTimeout(() => { console.log('FAKE_UNITY_DONE'); process.exit(Number(get('-exit') ?? 0)); }, touch ? 3000 : 0);",
      "}, sleep);",
    ].join("\n"),
  );
  return file;
}

function recipe(over: Partial<Recipe> = {}): Recipe {
  return {
    id: "r-test-1",
    name: "Unity 跑 EditMode 测试",
    program: process.execPath,
    args: [fakeProgram(), "{任务目录}", "-projectPath", "{项目}"],
    params: [
      { name: "testFilter", flag: "-testFilter", pattern: "[A-Za-z0-9._]{1,200}" },
      { name: "sleepMs", flag: "-sleepMs", pattern: "[0-9]{1,6}" },
      { name: "touch", flag: "-touch", pattern: ".+" },
    ],
    lock: "unity",
    maxMinutes: 60,
    protectedDirs: [],
    ...over,
  };
}

/** 本机认得的完整路径（Mac、Linux 上 C:\\ 开头的不算完整路径）。 */
const FULL_PROGRAM =
  process.platform === "win32" ? "C:\\Unity\\Editor\\Unity.exe" : "/opt/Unity/Editor/Unity";

describe("做法的规则", () => {
  it("模板填好路径才算数；参数名、格式、锁名、最长时间都核对", () => {
    for (const template of RECIPE_TEMPLATES) {
      const { template: _name, ...rest } = template;
      expect(recipeError({ ...rest, id: "r-tpl-1" })).toContain("完整路径");
      expect(recipeError({ ...rest, id: "r-tpl-1", program: FULL_PROGRAM })).toBeUndefined();
    }
    const ok = recipe();
    expect(recipeError(ok)).toBeUndefined();
    expect(recipeError({ ...ok, program: "unity.exe" })).toContain("完整路径");
    expect(recipeError({ ...ok, params: [{ name: "a b", flag: "", pattern: "x" }] })).toBeDefined();
    expect(recipeError({ ...ok, params: [{ name: "a", flag: "", pattern: "(" }] })).toContain(
      "正则",
    );
    expect(recipeError({ ...ok, lock: "Unity!" })).toBeDefined();
    expect(recipeError({ ...ok, maxMinutes: 0 })).toBeDefined();
    expect(recipeError({ ...ok, protectedDirs: ["saves"] })).toContain("完整路径");
  });

  it("拼参数：固定参数原样、换掉 {项目} {任务目录}；AI 只能填登记过的、格式对的；值里的 ; & 只是普通字符", () => {
    const r = recipe({
      args: ["-batchmode", "-projectPath", "{项目}", "-logFile", "{任务目录}\\unity.log"],
      params: [
        { name: "testFilter", flag: "-testFilter", pattern: "[A-Za-z0-9._]{1,200}" },
        { name: "note", flag: "", pattern: ".+" },
      ],
    });
    const places = { project: "D:\\Game", taskDir: "D:\\Game\\.ffpane\\runs\\run-1" };
    expect(buildRecipeArgs(r, { testFilter: "Sea.Tests" }, places)).toEqual({
      ok: true,
      args: [
        "-batchmode",
        "-projectPath",
        "D:\\Game",
        "-logFile",
        "D:\\Game\\.ffpane\\runs\\run-1\\unity.log",
        "-testFilter",
        "Sea.Tests",
      ],
    });
    expect(buildRecipeArgs(r, { testFilter: "a; rm -rf /" }, places)).toMatchObject({ ok: false });
    expect(buildRecipeArgs(r, { smokeUserDirectory: "x" }, places)).toMatchObject({
      ok: false,
      error: expect.stringContaining("没有这些参数"),
    });
    const loose = buildRecipeArgs(r, { note: "a & b; c" }, places);
    expect(loose).toMatchObject({ ok: true });
    expect(loose.ok && loose.args.at(-1)).toBe("a & b; c");
    expect(findRecipe([r], "unity 跑 editmode 测试")?.id).toBe("r-test-1");
  });
});

describe("管理者在任务里允许（§9.3）", () => {
  it("只有现任管理者能写；每次给完整的一份，给空的就收回；记一笔；扩展名整理成带点小写", async () => {
    const root = tempDir();
    const deps: TaskToolDeps = {
      now: () => 1000,
      isManagerGranted: () => true,
      describe: async () => undefined,
    };
    const manager = { id: "m1", title: "管理者", role: "manager", projectRoot: root };
    const worker = { id: "w1", title: "执行者 1", role: "worker", projectRoot: root };
    const added = await executeTasksTool(
      manager,
      { action: "add", type: "FEAT", title: "跑海面测试", acceptance: "测试全过", force: true },
      deps,
    );
    const id = (JSON.parse(added.text) as { created: string }).created;
    const denied = await executeTasksTool(
      worker,
      { action: "allow", taskId: id, recipes: ["Unity 跑 EditMode 测试"] },
      deps,
    );
    expect(denied.isError).toBe(true);
    const allowed = await executeTasksTool(
      manager,
      {
        action: "allow",
        taskId: id,
        recipes: ["Unity 跑 EditMode 测试"],
        fileTypes: ["DLL", ".exe"],
        downloads: "Unity 的测试包",
      },
      deps,
    );
    expect(allowed.isError).toBeUndefined();
    let task = (await readOpenLedger(root)).tasks.find((t) => t.id === id);
    expect(task?.allow).toEqual({
      recipes: ["Unity 跑 EditMode 测试"],
      fileTypes: [".dll", ".exe"],
      downloads: "Unity 的测试包",
    });
    expect(task?.events.at(-1)?.note).toContain("允许：做法 Unity 跑 EditMode 测试");
    const bad = await executeTasksTool(
      manager,
      { action: "allow", taskId: id, fileTypes: ["../x"] },
      deps,
    );
    expect(bad.isError).toBe(true);
    await executeTasksTool(manager, { action: "allow", taskId: id }, deps);
    task = (await readOpenLedger(root)).tasks.find((t) => t.id === id);
    expect(task?.allow).toBeUndefined();
    expect(task?.events.at(-1)?.note).toBe("收回了允许的事");
  });
});

describe("按做法跑", () => {
  const project = () => ({ id: "bp", rootPath: tempDir() });
  const device = { deviceId: "aaaa-1111", name: "A" };

  it("跑完拿到结果；参数原样到程序；任务目录在项目的 .ffpane/runs/ 下", async () => {
    const runner = new RecipeRunner({ now: () => Date.now() });
    closers.push(() => runner.dispose());
    const p = project();
    const started = await runner.start({
      recipe: recipe(),
      project: p,
      device,
      by: "执行者 1",
      values: { testFilter: "Sea.Tests" },
    });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    const done = await runner.wait(started.run.runId, 20_000);
    expect(done?.status).toBe("exited");
    expect(done?.exitCode).toBe(0);
    expect(done?.output).toContain("FAKE_UNITY_DONE");
    expect(done?.taskDir).toBe(`.ffpane/runs/${started.run.runId}`);
    const args = JSON.parse(
      readFileSync(join(p.rootPath, ".ffpane", "runs", started.run.runId, "args.json"), "utf8"),
    ) as string[];
    expect(args).toContain("Sea.Tests");
    expect(args).toContain(p.rootPath);
    expect((await runner.taskFiles(started.run.runId)).map((f) => f.path)).toContain("args.json");
  });

  it("同名的锁一次一个；内存不够不跑；参数格式不对不跑", async () => {
    const runner = new RecipeRunner({ now: () => Date.now(), freeMemory: () => 4 * 1024 ** 3 });
    closers.push(() => runner.dispose());
    const first = await runner.start({
      recipe: recipe(),
      project: project(),
      device,
      by: "执行者 1",
      values: { sleepMs: "3000" },
    });
    expect(first.ok).toBe(true);
    const second = await runner.start({
      recipe: recipe({ id: "r-test-2", name: "Unity 出包" }),
      project: project(),
      device,
      by: "执行者 2",
      values: {},
    });
    expect(second).toMatchObject({
      ok: false,
      code: "busy",
      error: expect.stringContaining("unity"),
    });
    const memory = await runner.start({
      recipe: recipe({ lock: "other", minFreeMemoryGb: 8 }),
      project: project(),
      device,
      by: "执行者 2",
      values: {},
    });
    expect(memory).toMatchObject({
      ok: false,
      code: "busy",
      error: expect.stringContaining("内存"),
    });
    const bad = await runner.start({
      recipe: recipe({ lock: "other" }),
      project: project(),
      device,
      by: "执行者 2",
      values: { testFilter: "a;b" },
    });
    expect(bad).toMatchObject({ ok: false, code: "bad-request" });
  });

  it("超时结束整个进程树；B 断开这台电脑时它起的停掉", async () => {
    const runner = new RecipeRunner({ now: () => Date.now(), minuteMs: 300 });
    closers.push(() => runner.dispose());
    const slow = await runner.start({
      recipe: recipe({ maxMinutes: 1 }),
      project: project(),
      device,
      by: "执行者 1",
      values: { sleepMs: "60000" },
    });
    expect(slow.ok).toBe(true);
    if (slow.ok) {
      const done = await runner.wait(slow.run.runId, 20_000);
      expect(done?.status).toBe("timeout");
      expect(done?.error).toContain("最长时间");
    }
    const again = await runner.start({
      recipe: recipe({ lock: "other" }),
      project: project(),
      device,
      by: "执行者 1",
      values: { sleepMs: "60000" },
    });
    expect(again.ok).toBe(true);
    runner.stopDevice(device.deviceId, "B 的主人断开了这台电脑");
    if (again.ok) {
      const done = await runner.wait(again.run.runId, 20_000);
      expect(done?.status).toBe("stopped");
      expect(done?.finishedAt).toBeDefined();
    }
  });

  it("被外部结束时有人正在用远程桌面操作本机（十，§15.2）：记上一笔", async () => {
    const runner = new RecipeRunner({ now: () => Date.now(), desktopInUse: () => true });
    closers.push(() => runner.dispose());
    const killed = await runner.start({
      recipe: recipe({ lock: "desk", endMarker: "NEVER_PRINTED" }),
      project: project(),
      device,
      by: "执行者 1",
      values: {},
    });
    expect(killed.ok).toBe(true);
    if (killed.ok) {
      const ext = await runner.wait(killed.run.runId, 20_000);
      expect(ext?.status).toBe("external-ended");
      expect(ext?.desktopInUse).toBe(true);
    }
  });

  it("结束标记（§15.2）：退出了却没看到它，认成被外部结束；看到了就是跑完了", async () => {
    const runner = new RecipeRunner({ now: () => Date.now() });
    closers.push(() => runner.dispose());
    const normal = await runner.start({
      recipe: recipe({ endMarker: "FAKE_UNITY_DONE" }),
      project: project(),
      device,
      by: "执行者 1",
      values: {},
    });
    const killed = await runner.start({
      recipe: recipe({ lock: "other", endMarker: "NEVER_PRINTED" }),
      project: project(),
      device,
      by: "执行者 1",
      values: {},
    });
    expect(normal.ok && killed.ok).toBe(true);
    if (normal.ok && killed.ok) {
      expect((await runner.wait(normal.run.runId, 20_000))?.status).toBe("exited");
      const ext = await runner.wait(killed.run.runId, 20_000);
      expect(ext?.status).toBe("external-ended");
      expect(ext?.error).toContain("NEVER_PRINTED");
    }
    // B 的主人在 FF-pane 里点停：记成主人停的
    const owner = await runner.start({
      recipe: recipe({ lock: "third" }),
      project: project(),
      device,
      by: "执行者 1",
      values: { sleepMs: "60000" },
    });
    if (owner.ok) {
      runner.stop(owner.run.runId, "B 的主人停了", true);
      const done = await runner.wait(owner.run.runId, 20_000);
      expect(done?.status).toBe("stopped");
      expect(done?.byOwner).toBe(true);
    }
  });

  it("碰了保护的目录：马上停、标出来、记到做法上", async () => {
    const saves = tempDir();
    writeFileSync(join(saves, "save.dat"), "real save");
    const touched: string[] = [];
    const runner = new RecipeRunner({
      now: () => Date.now(),
      watchMs: 200,
      onProtectedTouched: ({ changed }) => {
        touched.push(...changed);
      },
    });
    closers.push(() => runner.dispose());
    const started = await runner.start({
      recipe: recipe({ protectedDirs: [saves] }),
      project: project(),
      device,
      by: "执行者 1",
      values: { touch: saves },
    });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    const done = await runner.wait(started.run.runId, 20_000);
    expect(done?.status).toBe("touched-protected");
    // 程序写完存档后还要睡 3 秒才退出：是被停的，不是自己跑完的
    expect(done?.output).not.toContain("FAKE_UNITY_DONE");
    expect(done?.changed?.[0]).toContain("save.dat");
    expect(touched[0]).toContain("save.dat");
    const blocked = await runner.start({
      recipe: recipe({
        protectedDirs: [saves],
        needsReview: { at: 1, runId: started.run.runId, changed: touched },
      }),
      project: project(),
      device,
      by: "执行者 1",
      values: {},
    });
    expect(blocked).toMatchObject({
      ok: false,
      code: "denied",
      error: expect.stringContaining("我看过了"),
    });
  });
});

function memoryVault(): KeyVault {
  const store = new Map<string, string>();
  let n = 0;
  return {
    storeSecret: async (plain) => {
      n += 1;
      store.set(`k${n}`, plain);
      return `k${n}`;
    },
    revealSecret: async (ref) => {
      const value = store.get(ref);
      if (value === undefined) {
        throw new Error("没有");
      }
      return value;
    },
    forgetSecret: async (ref) => {
      store.delete(ref);
    },
  };
}

async function freePort(kind: "tcp" | "udp" = "tcp"): Promise<number> {
  if (kind === "udp") {
    const socket = createSocket("udp4");
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
    const port = socket.address().port;
    await new Promise<void>((resolve) => socket.close(() => resolve()));
    return port;
  }
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("真的走一遍：A 的执行者按 B 登记的做法跑程序", () => {
  it("看做法、按做法跑、查结果；没登记的跑不了；只读档不行；碰了保护的目录要 B 的主人看过才能再用；B 断开时停", async () => {
    const discoveryPort = await freePort("udp");
    const bRoot = tempDir();
    const saves = tempDir();
    writeFileSync(join(saves, "save.dat"), "real save");
    const b = new RemoteService({
      globalRoot: tempDir(),
      vault: memoryVault(),
      listProjects: async () => [{ id: "bp", name: "B 项目", rootPath: bRoot }],
      bindHost: "127.0.0.1",
      discoveryPort,
      log: () => {},
      retryDelays: [5, 10],
      recipeRunner: { watchMs: 200 },
    });
    await b.start();
    closers.push(() => b.close());
    await b.setPort(await freePort());
    await b.setEnabled(true);
    await b.setShare({ projectId: "bp", maxPermission: "edit-exec", shell: TEST_SHELL });
    await b.saveRecipe("bp", recipe());
    await b.saveRecipe(
      "bp",
      recipe({ id: "r-test-2", name: "碰存档", lock: "other", protectedDirs: [saves] }),
    );
    // 改开放项目的上限不会把做法丢了
    await b.setShare({
      projectId: "bp",
      maxPermission: "edit-exec",
      shell: remoteShellsFor(process.platform)[1] as RemoteShell,
    });
    expect((await b.recipesView("bp")).recipes).toHaveLength(2);
    expect((await b.hostView()).shares[0]).toMatchObject({ recipeCount: 2, recipesNeedReview: 0 });
    await b.createPairing(["bp"]);
    const host = await b.hostView();
    const port = host.listeningPort as number;

    const a = new RemoteService({
      globalRoot: tempDir(),
      vault: memoryVault(),
      listProjects: async () => [{ id: "ap", name: "A 项目", rootPath: tempDir() }],
      bindHost: "127.0.0.1",
      discoveryPort,
      log: () => {},
      retryDelays: [5, 10],
      recipeWatchMs: 200,
    });
    await a.start();
    closers.push(() => a.close());
    // 工作台那边是假的：执行者 1 的当前任务，管理者在里面允许了哪些做法（§9.3）
    let allow: { recipes?: string[] } | undefined;
    let taskStatus = "doing";
    const marked: string[] = [];
    const toManager: string[] = [];
    const decisions: { question: string; onAnswer: (choice: string) => void }[] = [];
    a.setInterruptBridge({
      taskOfWindow: async ({ windowId }) =>
        windowId === "w-exec"
          ? {
              id: "t-sea",
              title: "跑海面测试",
              status: taskStatus,
              ...(allow !== undefined ? { allow } : {}),
            }
          : undefined,
      markTaskInterrupted: async ({ note }) => {
        marked.push(note);
        taskStatus = "blocked";
      },
      notifyManager: async ({ text }) => {
        toManager.push(text);
        return true;
      },
      requestDecision: async ({ question, onAnswer }) => {
        decisions.push({ question, onAnswer });
        return `d-${decisions.length}`;
      },
    });
    const probed = await a.probe("127.0.0.1", port);
    const device = await a.pair({
      host: "127.0.0.1",
      port,
      code: host.pairing?.code as string,
      hostKey: probed.hostKey,
    });
    await a.addWorkspace({
      projectId: "ap",
      deviceId: device.deviceId,
      remoteProjectId: "bp",
      label: "b",
    });
    const deps = a.toolDeps();
    const exec = {
      id: "w-exec",
      title: "执行者 1",
      projectId: "ap",
      permission: "edit-exec" as const,
    };
    const tool = (name: string, args: Record<string, unknown>, caller = exec) =>
      executeRemoteTool(name, caller, args, deps);

    const listed = await tool(REMOTE_VIEW_TOOL_NAME, { action: "recipes" });
    expect(listed.text).toContain("Unity 跑 EditMode 测试");
    expect(listed.text).toContain("testFilter");
    // 程序路径、固定参数不给 AI 看
    expect(listed.text).not.toContain("fake-unity");

    // §9.3：任务里没允许，不能跑，让它汇报
    const notAllowed = await tool(REMOTE_TOOL_NAME, {
      action: "recipe",
      recipe: "Unity 跑 EditMode 测试",
    });
    expect(notAllowed.isError).toBe(true);
    expect(notAllowed.text).toContain("没有允许做法");
    expect(notAllowed.text).toContain("汇报给管理者");
    const noTask = await tool(
      REMOTE_TOOL_NAME,
      { action: "recipe", recipe: "Unity 跑 EditMode 测试" },
      { ...exec, id: "w-other" },
    );
    expect(noTask.text).toContain("没有派给你的任务");
    allow = { recipes: ["Unity 跑 EditMode 测试", "碰存档", "随便跑个程序"] };
    const missing = await tool(REMOTE_TOOL_NAME, { action: "recipe", recipe: "随便跑个程序" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("没登记");

    const readOnly = await tool(
      REMOTE_TOOL_NAME,
      { action: "recipe", recipe: "Unity 跑 EditMode 测试" },
      { ...exec, permission: "edit" as never },
    );
    expect(readOnly.isError).toBe(true);

    const ran = await tool(REMOTE_TOOL_NAME, {
      action: "recipe",
      recipe: "Unity 跑 EditMode 测试",
      params: { testFilter: "Sea.Tests" },
      waitSec: 20,
    });
    expect(ran.isError).toBeUndefined();
    expect(ran.text).toContain("跑完了");
    expect(ran.text).toContain("args.json");
    const runId = /编号 (run-[a-z0-9-]+)/.exec(ran.text)?.[1] as string;
    const status = await tool(REMOTE_VIEW_TOOL_NAME, { action: "recipe_status", runId });
    expect(status.text).toContain("跑完了");
    // 任务目录里的结果能取回来（.ffpane/runs/ 是能取的）
    const runs = join(bRoot, ".ffpane", "runs", runId, "args.json");
    expect(existsSync(runs)).toBe(true);

    // 碰了保护的目录：停下、B 上标出来；再跑被拒，B 的主人点「我看过了」以后才行
    const touched = await tool(REMOTE_TOOL_NAME, {
      action: "recipe",
      recipe: "碰存档",
      params: { touch: saves },
      waitSec: 20,
    });
    expect(touched.text).toContain("碰了保护的目录");
    expect(touched.text).toContain("save.dat");
    expect((await b.hostView()).shares[0]?.recipesNeedReview).toBe(1);
    const blocked = await tool(REMOTE_TOOL_NAME, { action: "recipe", recipe: "碰存档" });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("我看过了");
    await b.recipeReviewed("bp", "r-test-2");
    expect((await b.hostView()).shares[0]?.recipesNeedReview).toBe(0);

    // §15.2：B 的主人在 FF-pane 里停了执行者起的做法 → A 认成被外部结束：任务转给用户定、管理者收到、
    // 执行者下一次调工具先看到、要先确认；用户选重跑之前不能再按做法跑
    const longOne = await tool(REMOTE_TOOL_NAME, {
      action: "recipe",
      recipe: "Unity 跑 EditMode 测试",
      params: { sleepMs: "60000" },
      waitSec: 0,
    });
    const longOneId = /编号 (run-[a-z0-9-]+)/.exec(longOne.text)?.[1] as string;
    expect(await a.windowBusy("ap", "w-exec")).toEqual([
      expect.objectContaining({ what: "做法「Unity 跑 EditMode 测试」", taskTitle: "跑海面测试" }),
    ]);
    b.recipeRunner.stop(longOneId, "B 的主人停了", true);
    await b.recipeRunner.wait(longOneId, 20_000);
    await expect
      .poll(() => toManager.length, { timeout: 20_000, interval: 100 })
      .toBeGreaterThan(0);
    expect(toManager[0]).toContain("被外部结束");
    expect(marked[0]).toContain("被外部结束");
    expect(decisions[0]?.question).toContain("被外部结束");
    const gated = await tool(REMOTE_TOOL_NAME, {
      action: "recipe",
      recipe: "Unity 跑 EditMode 测试",
    });
    expect(gated.isError).toBe(true);
    expect(gated.text).toContain("被外部结束");
    const interruption = /interruption=(i-[a-z0-9-]+)/.exec(gated.text)?.[1] as string;
    await tool(REMOTE_TOOL_NAME, { action: "ack", interruption });
    const locked = await tool(REMOTE_TOOL_NAME, {
      action: "recipe",
      recipe: "Unity 跑 EditMode 测试",
    });
    expect(locked.isError).toBe(true);
    expect(locked.text).toContain("等用户决定");
    decisions[0]?.onAnswer("重跑");
    taskStatus = "doing";

    // §15.2：人关掉执行者的窗口：它在 B 上跑着的做法停掉、任务转给用户定
    const third = await tool(REMOTE_TOOL_NAME, {
      action: "recipe",
      recipe: "Unity 跑 EditMode 测试",
      params: { sleepMs: "60000" },
      waitSec: 0,
    });
    const thirdId = /编号 (run-[a-z0-9-]+)/.exec(third.text)?.[1] as string;
    expect(thirdId).toBeDefined();
    await a.windowClosed("w-exec");
    const closed = await b.recipeRunner.wait(thirdId, 20_000);
    expect(closed?.status).toBe("stopped");
    await expect
      .poll(() => toManager.some((text) => text.includes("关掉了执行者的窗口")), {
        timeout: 20_000,
      })
      .toBe(true);
    expect(await a.windowBusy("ap", "w-exec")).toEqual([]);
    // 这一条也要先确认、等用户选重跑
    const again = await tool(REMOTE_TOOL_NAME, {
      action: "recipe",
      recipe: "Unity 跑 EditMode 测试",
    });
    expect(again.text).toContain("关掉了执行者的窗口");
    await tool(REMOTE_TOOL_NAME, {
      action: "ack",
      interruption: /interruption=(i-[a-z0-9-]+)/.exec(again.text)?.[1] as string,
    });
    decisions.at(-1)?.onAnswer("重跑");
    taskStatus = "doing";

    // 跑着的时候 B 点断开：马上停
    const long = await tool(REMOTE_TOOL_NAME, {
      action: "recipe",
      recipe: "Unity 跑 EditMode 测试",
      params: { sleepMs: "60000" },
      waitSec: 0,
    });
    expect(long.text).toContain("还在跑");
    const longId = /编号 (run-[a-z0-9-]+)/.exec(long.text)?.[1] as string;
    const aId = (await b.hostView()).peers[0]?.deviceId as string;
    await b.disconnectPeer(aId);
    const stopped = await b.recipeRunner.wait(longId, 20_000);
    expect(stopped?.status).toBe("stopped");
    expect(stopped?.error).toContain("断开");
  }, 60_000);
});
