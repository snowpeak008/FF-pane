/**
 * 七-1 第 9 步：人手动停了 AI 起的命令以后的来回确认（docs/远程多平台与联机方式计划.md §15）。
 * - 规则：没确认的拦改东西、读的放行但写上；用户定之前不能跑命令；重跑解锁；
 * - 真的走一遍：两个 RemoteService（A、B）在本机连上，A 的执行者窗口用远程工具起一条命令，
 *   A 的人在会话窗口停掉：停之前看得到是哪个任务；停了以后任务记成被中断、管理者收到、请用户决定；
 *   执行者下一次调工具先看到被停了、要先确认；确认后跑命令还被拦，用户选「重跑」才行。
 */

import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type RemoteShell, remoteShellsFor } from "../src/main/remote/host-config";
import type { KeyVault } from "../src/main/remote/identity";
import {
  checkInterruptions,
  decisionOf,
  type Interruption,
  InterruptionBook,
} from "../src/main/remote/interruptions";
import { RemoteService } from "../src/main/remote/remote-service";
import {
  executeRemoteTool,
  REMOTE_TOOL_NAME,
  REMOTE_VIEW_TOOL_NAME,
} from "../src/main/remote/remote-tool";

/** 本机能开的命令行（Windows 上 PowerShell，Mac、Linux 上 zsh / bash）：B 只让选本机有的。 */
const TEST_SHELL = remoteShellsFor(process.platform)[0] as RemoteShell;

const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-interrupt-"));
  dirs.push(dir);
  return dir;
}

const item = (over: Partial<Interruption> = {}): Interruption => ({
  id: "i-1",
  at: 0,
  projectId: "ap",
  windowId: "w1",
  windowTitle: "执行者 1",
  deviceName: "B",
  command: "npm test",
  taskId: "t1",
  taskTitle: "跑测试",
  acked: false,
  decision: "pending",
  ...over,
});

describe("中断的规则", () => {
  const stuck = { id: "t1", status: "blocked" };
  it("没确认：跑命令、写文件、停命令都拦，读的放行但最前面写上", () => {
    for (const action of ["shell", "write", "interrupt"]) {
      expect(checkInterruptions([item()], action, stuck).block).toContain("被用户手动停了");
    }
    const read = checkInterruptions([item()], "read", stuck);
    expect(read.block).toBeUndefined();
    expect(read.prefix).toContain("interruption=i-1");
  });

  it("确认了：任务还卡在被中断那里才锁跑命令，写文件放行；任务被接着派了、换了任务、重跑、取消都不锁", () => {
    const acked = item({ acked: true });
    expect(checkInterruptions([acked], "shell", stuck).block).toContain("等用户决定");
    expect(checkInterruptions([acked], "write", stuck).block).toBeUndefined();
    expect(
      checkInterruptions([item({ acked: true, decision: "hold" })], "shell", stuck).block,
    ).toBeDefined();
    // 管理者按用户的意思把任务接着派了（不再卡住）：解锁，不会因为决定丢了一直锁着
    expect(
      checkInterruptions([acked], "shell", { id: "t1", status: "doing" }).block,
    ).toBeUndefined();
    expect(
      checkInterruptions([acked], "shell", { id: "t2", status: "doing" }).block,
    ).toBeUndefined();
    expect(checkInterruptions([acked], "shell", undefined).block).toBeUndefined();
    expect(
      checkInterruptions([item({ acked: true, decision: "rerun" })], "shell", stuck).block,
    ).toBeUndefined();
    expect(
      checkInterruptions([item({ acked: true, decision: "cancel" })], "shell", stuck).block,
    ).toBeUndefined();
  });

  it("没有任务的：只在真的在等用户决定时锁（请不了用户决定、或者先放着的，不锁死）", () => {
    const noTask = (over: Partial<Interruption> = {}): Interruption => {
      const { taskId: _id, taskTitle: _title, ...rest } = item({ acked: true, ...over });
      return rest;
    };
    expect(
      checkInterruptions([noTask({ decisionId: "d-1" })], "shell", undefined).block,
    ).toBeDefined();
    expect(checkInterruptions([noTask()], "shell", undefined).block).toBeUndefined();
    expect(
      checkInterruptions([noTask({ decisionId: "d-1", decision: "hold" })], "shell", undefined)
        .block,
    ).toBeUndefined();
  });

  it("用户选的话 → 怎么办：只认原样的选项，写了别的当先放着", () => {
    expect(decisionOf("重跑")).toBe("rerun");
    expect(decisionOf(" 重跑 ")).toBe("rerun");
    expect(decisionOf("取消这个任务")).toBe("cancel");
    expect(decisionOf("先放着")).toBe("hold");
    expect(decisionOf("先不要重跑")).toBe("hold");
    expect(decisionOf("我等会儿再说")).toBe("hold");
  });

  it("记在磁盘上，重启后还在；别人的编号确认不了；确认过、用户也定了的不留", async () => {
    const file = join(tempDir(), "interruptions.json");
    const book = new InterruptionBook(file);
    await book.add(item());
    const reopened = new InterruptionBook(file);
    expect(await reopened.forWindow("ap", "w1")).toHaveLength(1);
    expect(await reopened.ack("i-1", "w2")).toBeUndefined();
    expect(await reopened.ack("i-1", "w1")).toMatchObject({ acked: true });
    await reopened.decide("i-1", "rerun");
    expect(await new InterruptionBook(file).forWindow("ap", "w1")).toEqual([]);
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

describe("真的走一遍：A 的人停了执行者在 B 上跑的命令", () => {
  it("停之前看得到是哪个任务；停了以后任务转给用户定、管理者收到；执行者先确认，用户选重跑才能再跑命令", async () => {
    const discoveryPort = await freePort("udp");
    const bRoot = tempDir();
    const executed: string[] = [];
    const b = new RemoteService({
      globalRoot: tempDir(),
      vault: memoryVault(),
      listProjects: async () => [{ id: "bp", name: "B 项目", rootPath: bRoot }],
      bindHost: "127.0.0.1",
      discoveryPort,
      log: () => {},
      retryDelays: [5, 10],
    });
    await b.start();
    closers.push(() => b.close());
    // B 的执行者是假的：命令一直「还在跑」，停了就停了
    b.setExecutor(async (_approved, request) => {
      if (request.op === "shell.exec") {
        executed.push(request.command);
        return { ok: true, status: "running", output: "", truncated: false, cwd: "C:/b", next: 0 };
      }
      if (request.op === "shell.interrupt") {
        return { ok: true, restarted: true };
      }
      if (request.op === "fs.read") {
        return {
          ok: true,
          path: "a.txt",
          size: 1,
          encoding: "utf8",
          content: "x",
          sha256: "0".repeat(64),
        };
      }
      return { ok: true };
    });
    await b.setPort(await freePort());
    await b.setEnabled(true);
    await b.setShare({ projectId: "bp", maxPermission: "edit-exec", shell: TEST_SHELL });
    await b.createPairing(["bp"]);
    const host = await b.hostView();
    const port = host.listeningPort as number;
    const code = host.pairing?.code as string;

    const a = new RemoteService({
      globalRoot: tempDir(),
      vault: memoryVault(),
      listProjects: async () => [{ id: "ap", name: "A 项目", rootPath: tempDir() }],
      bindHost: "127.0.0.1",
      discoveryPort,
      log: () => {},
      retryDelays: [5, 10],
    });
    await a.start();
    closers.push(() => a.close());
    // 工作台那边是假的：记下中断、管理者的消息、请用户决定
    const marked: string[] = [];
    let taskStatus = "doing";
    const toManager: string[] = [];
    const decisions: { question: string; onAnswer: (choice: string) => void }[] = [];
    a.setInterruptBridge({
      taskOfWindow: async ({ windowId }) =>
        windowId === "w-exec" ? { id: "t-sea", title: "重做海面", status: taskStatus } : undefined,
      markTaskInterrupted: async ({ taskId, note }) => {
        marked.push(`${taskId}：${note}`);
        taskStatus = "blocked";
      },
      notifyManager: async ({ text }) => {
        toManager.push(text);
        return true;
      },
      requestDecision: async ({ question, onAnswer }) => {
        decisions.push({ question, onAnswer });
        return "d-1";
      },
    });
    const probed = await a.probe("127.0.0.1", port);
    const device = await a.pair({ host: "127.0.0.1", port, code, hostKey: probed.hostKey });
    await a.addWorkspace({
      projectId: "ap",
      deviceId: device.deviceId,
      remoteProjectId: "bp",
      label: "b",
    });
    const workspaceId = (await a.clientView()).workspaces[0]?.id as string;

    const deps = a.toolDeps();
    const executor = {
      id: "w-exec",
      title: "执行者 1",
      projectId: "ap",
      permission: "edit-exec" as const,
    };
    const shell = (command: string) =>
      executeRemoteTool(REMOTE_TOOL_NAME, executor, { action: "shell", command, waitSec: 0 }, deps);

    // 执行者起了一条长命令
    expect((await shell("npm run build")).isError).not.toBe(true);
    expect(executed).toEqual(["npm run build"]);

    // A 的人要停：先看到是哪个任务、哪个执行者
    expect(await a.clientInterruptPreview(workspaceId)).toMatchObject({
      ai: { windowTitle: "执行者 1", command: "npm run build", taskTitle: "重做海面" },
    });
    expect((await a.clientInterrupt(workspaceId)).ok).toBe(true);
    expect(marked[0]).toContain("t-sea：被用户中断");
    expect(toManager[0]).toContain("被用户手动停了");
    expect(decisions[0]?.question).toContain("重做海面");

    // 执行者下一次调：跑命令被拦，最前面写着被停了、要先确认
    const blocked = await shell("npm run build");
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("被用户手动停了");
    const id = /interruption=(\S+?)，/.exec(blocked.text)?.[1] ?? "";
    expect(id).toMatch(/^i-/);
    expect(executed).toHaveLength(1);
    // 读文件不受影响，但最前面也写着
    const read = await executeRemoteTool(
      REMOTE_VIEW_TOOL_NAME,
      executor,
      { action: "read", path: "a.txt" },
      deps,
    );
    expect(read.isError).not.toBe(true);
    expect(read.text).toContain("被用户手动停了");
    // 别的窗口不受影响
    const other = { ...executor, id: "w-other", title: "执行者 2" };
    expect(
      (
        await executeRemoteTool(
          REMOTE_TOOL_NAME,
          other,
          { action: "shell", command: "dir", waitSec: 0 },
          deps,
        )
      ).isError,
    ).not.toBe(true);

    // 确认「知道了」：写文件可以了，跑命令还要等用户决定
    const acked = await executeRemoteTool(
      REMOTE_TOOL_NAME,
      executor,
      { action: "ack", interruption: id },
      deps,
    );
    expect(acked.text).toContain("知道了");
    const stillLocked = await shell("npm run build");
    expect(stillLocked.isError).toBe(true);
    expect(stillLocked.text).toContain("等用户决定");

    // 用户选了重跑：解锁
    decisions[0]?.onAnswer("重跑");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await shell("npm run build")).isError).not.toBe(true);
    expect(executed.filter((c) => c === "npm run build")).toHaveLength(2);
  }, 60_000);
});
