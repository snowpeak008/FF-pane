/**
 * 十二：截窗口给 AI 看（docs/远程多平台与联机方式计划.md §9.4、§23）。
 * - 挑窗口：标题里包含做法写的字、不是 FF-pane 自己的窗口、正好一个；好几个对得上不截、不报别的标题；
 * - 截图压到 3 MB 以内；MCP 的结果里带 image；
 * - 真的走一遍：两个 RemoteService 连上，执行者按做法截窗口：任务里要允许、要「可改+跑命令」、做法里要写了截哪个窗口、
 *   暂停时不行；B 没有 screen.window（旧版本）时没有这项操作。
 */

import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] },
  desktopCapturer: { getSources: async () => [] },
  nativeImage: {},
  systemPreferences: {},
}));

import { readAuditEntries } from "../src/main/remote/audit";
import { type RemoteShell, remoteShellsFor } from "../src/main/remote/host-config";
import type { KeyVault } from "../src/main/remote/identity";
import { DEFAULT_LOCAL_FEATURES } from "../src/main/remote/protocol";
import {
  coerceRecipe,
  type Recipe,
  recipeError,
  recipeTemplates,
} from "../src/main/remote/recipes";
import { RemoteService } from "../src/main/remote/remote-service";
import {
  executeRemoteTool,
  REMOTE_TOOL_NAME,
  REMOTE_VIEW_TOOL_NAME,
} from "../src/main/remote/remote-tool";
import {
  type CaptureWindow,
  encodeWithinLimit,
  FAKE_WINDOWS,
  pickWindow,
} from "../src/main/remote/window-capture";
import { handleMcpMessage } from "../src/mcp/protocol";

/** 本机能开的命令行（Windows 上 PowerShell，Mac、Linux 上 zsh / bash）：B 只让选本机有的。 */
const TEST_SHELL = remoteShellsFor(process.platform)[0] as RemoteShell;

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // Windows 上偶尔还占着，不影响结果
    }
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-shot-"));
  dirs.push(dir);
  return dir;
}

describe("挑窗口", () => {
  const windows = [
    { id: "w1", name: "SampleScene - Sea - Windows, Mac, Linux - Unity 2022.3.10f1 <DX11>" },
    { id: "w2", name: "Unity Hub 3.8.0" },
    { id: "w3", name: "Sea - FF-pane - Unity 工作台" },
  ];

  it("标题里包含就算，不分大小写；FF-pane 自己的窗口不算", () => {
    expect(pickWindow(windows, "- unity", new Set(["w3"]))).toEqual({
      ok: true,
      source: windows[0],
    });
  });

  it("好几个对得上不截，只回个数；没有对得上的回 0；空的不截", () => {
    expect(pickWindow(windows, "Unity", new Set())).toEqual({ ok: false, matches: 3 });
    expect(pickWindow(windows, "Blender", new Set())).toEqual({ ok: false, matches: 0 });
    expect(pickWindow(windows, "  ", new Set())).toEqual({ ok: false, matches: 0 });
  });

  it("Unity 有界面拍图的模板写的是「- Unity」：对得上编辑器、对不上 Unity Hub", () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      const capture = recipeTemplates(platform).find((t) => t.template === "unity-capture");
      expect(capture?.captureWindow).toBe("- Unity");
    }
    const picked = pickWindow(FAKE_WINDOWS, "- Unity", new Set());
    expect(picked.ok && picked.source.name).toContain("Unity 2022");
  });

  it("做法里的截窗口：去掉两头的空格；至少 2 个字、最多 200 个字", () => {
    const base = coerceRecipe({
      id: "r-shot-1",
      name: "拍图",
      program: process.execPath,
      args: [],
      params: [],
      maxMinutes: 10,
      protectedDirs: [],
      captureWindow: "  - Unity ",
    }) as Recipe;
    expect(base.captureWindow).toBe("- Unity");
    expect(recipeError(base)).toBeUndefined();
    expect(recipeError({ ...base, captureWindow: "x" })).toContain("截窗口");
    expect(recipeError({ ...base, captureWindow: "x".repeat(201) })).toContain("截窗口");
    expect(coerceRecipe({ ...base, captureWindow: "   " })?.captureWindow).toBeUndefined();
  });
});

describe("截图大小", () => {
  it("先 JPEG 85，太大降到 60，还太大缩一半再来；怎么都压不下来回 undefined", () => {
    // 「图」就是边长；编码后的大小 = 边长 × 质量
    const ops = {
      jpeg: (edge: number, quality: number) => Buffer.alloc(edge * quality),
      half: (edge: number) => Math.round(edge / 2),
    };
    expect(encodeWithinLimit(100, ops, 10_000)?.bytes.length).toBe(8500);
    expect(encodeWithinLimit(150, ops, 10_000)?.bytes.length).toBe(9000);
    expect(encodeWithinLimit(400, ops, 10_000)).toMatchObject({ image: 100 });
    expect(encodeWithinLimit(1_000_000, ops, 10_000)).toBeUndefined();
  });
});

describe("MCP 结果里带图", () => {
  it("文本后面跟 image 内容", async () => {
    const response = await handleMcpMessage(
      { id: 1, method: "tools/call", params: { name: "t", arguments: {} } },
      {
        name: "x",
        version: "1",
        tools: [{ name: "t", description: "", inputSchema: { type: "object" } }],
        execute: async () => ({
          text: "截到了",
          images: [{ data: "QUJD", mimeType: "image/png" }],
        }),
      },
    );
    expect(response?.result).toEqual({
      content: [
        { type: "text", text: "截到了" },
        { type: "image", data: "QUJD", mimeType: "image/png" },
      ],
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

function shotRecipe(over: Partial<Recipe> = {}): Recipe {
  return {
    id: "r-shot-1",
    name: "Unity 有界面拍图",
    program: process.execPath,
    args: ["-e", "0"],
    params: [],
    maxMinutes: 10,
    protectedDirs: [],
    captureWindow: "- Unity",
    ...over,
  };
}

async function connect(options: { readonly bWithoutScreen?: boolean } = {}) {
  const discoveryPort = await freePort("udp");
  const asked: string[] = [];
  const capture: CaptureWindow = async (pattern) => {
    asked.push(pattern);
    return {
      ok: true,
      shot: {
        data: Buffer.from("fake-jpeg").toString("base64"),
        mimeType: "image/jpeg",
        width: 1280,
        height: 720,
        title: "SampleScene - Sea - Unity 2022.3.10f1",
      },
    };
  };
  const b = new RemoteService({
    globalRoot: tempDir(),
    vault: memoryVault(),
    listProjects: async () => [{ id: "bp", name: "B 项目", rootPath: tempDir() }],
    bindHost: "127.0.0.1",
    discoveryPort,
    log: () => {},
    retryDelays: [5, 10],
    captureWindow: capture,
    ...(options.bWithoutScreen === true
      ? {
          features: {
            ...DEFAULT_LOCAL_FEATURES,
            features: DEFAULT_LOCAL_FEATURES.features.filter((f) => f !== "screen.window"),
          },
        }
      : {}),
  });
  await b.start();
  closers.push(() => b.close());
  await b.setPort(await freePort());
  await b.setEnabled(true);
  await b.setShare({ projectId: "bp", maxPermission: "edit-exec", shell: TEST_SHELL });
  await b.saveRecipe("bp", shotRecipe());
  // 第二个做法没写截哪个窗口
  const { captureWindow: _none, ...noCapture } = shotRecipe({ id: "r-shot-2", name: "跑测试" });
  await b.saveRecipe("bp", noCapture);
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
  });
  await a.start();
  closers.push(() => a.close());
  let allow: { recipes?: string[] } | undefined;
  a.setInterruptBridge({
    taskOfWindow: async ({ windowId }) =>
      windowId === "w-exec"
        ? {
            id: "t-shot",
            title: "看海面",
            status: "doing",
            ...(allow !== undefined ? { allow } : {}),
          }
        : undefined,
    markTaskInterrupted: async () => {},
    notifyManager: async () => true,
    requestDecision: async () => "d-1",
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
  return {
    a,
    b,
    asked,
    setAllow: (value: { recipes?: string[] } | undefined) => {
      allow = value;
    },
    tool: (name: string, args: Record<string, unknown>, caller = exec) =>
      executeRemoteTool(name, caller, args, deps),
  };
}

describe("真的走一遍：A 的执行者按做法截 B 上的窗口", () => {
  it("任务里允许了才行；要可改+跑命令；做法里要写截哪个窗口；暂停时不行；B 记一笔", async () => {
    const { b, asked, setAllow, tool } = await connect();

    const listed = await tool(REMOTE_VIEW_TOOL_NAME, { action: "recipes" });
    expect(listed.text).toContain("能截它的窗口");
    // 截哪个窗口不给 AI 看（只说能截）
    expect(listed.text).not.toContain("「- Unity」");

    const noTask = await tool(
      REMOTE_TOOL_NAME,
      { action: "screenshot", recipe: "Unity 有界面拍图" },
      { id: "w-other", title: "别的", projectId: "ap", permission: "edit-exec" },
    );
    expect(noTask.isError).toBe(true);
    expect(noTask.text).toContain("没有派给你的任务");
    const notAllowed = await tool(REMOTE_TOOL_NAME, {
      action: "screenshot",
      recipe: "Unity 有界面拍图",
    });
    expect(notAllowed.isError).toBe(true);
    expect(notAllowed.text).toContain("没有允许做法");
    expect(asked).toEqual([]);

    setAllow({ recipes: ["Unity 有界面拍图", "跑测试"] });
    const readOnly = await tool(
      REMOTE_TOOL_NAME,
      { action: "screenshot", recipe: "Unity 有界面拍图" },
      { id: "w-exec", title: "执行者 1", projectId: "ap", permission: "edit" as never },
    );
    expect(readOnly.isError).toBe(true);

    const shot = await tool(REMOTE_TOOL_NAME, { action: "screenshot", recipe: "Unity 有界面拍图" });
    expect(shot.isError).toBeUndefined();
    expect(shot.text).toContain("SampleScene - Sea");
    expect(shot.text).toContain("1280×720");
    expect(shot.images).toEqual([
      { data: Buffer.from("fake-jpeg").toString("base64"), mimeType: "image/jpeg" },
    ]);
    // B 只按做法里写死的去截，AI 改不了
    expect(asked).toEqual(["- Unity"]);

    const noWindow = await tool(REMOTE_TOOL_NAME, { action: "screenshot", recipe: "跑测试" });
    expect(noWindow.isError).toBe(true);
    expect(noWindow.text).toContain("没写要截哪个窗口");
    expect(asked).toHaveLength(1);

    const aId = (await b.hostView()).peers[0]?.deviceId as string;
    b.setPeerPaused(aId, true);
    const paused = await tool(REMOTE_TOOL_NAME, {
      action: "screenshot",
      recipe: "Unity 有界面拍图",
    });
    expect(paused.isError).toBe(true);
    expect(paused.text).toContain("暂停");
    expect(asked).toHaveLength(1);
    b.setPeerPaused(aId, false);

    const records = await readAuditEntries(b.auditLogFile, 200);
    expect(
      records.some((r) => r.op === "recipe.capture" && r.ok && r.command?.includes("SampleScene")),
    ).toBe(true);
  }, 60_000);

  it("B 没有 screen.window（旧版本）：没有这项操作，别的照常", async () => {
    const { setAllow, tool, asked } = await connect({ bWithoutScreen: true });
    setAllow({ recipes: ["Unity 有界面拍图"] });
    const shot = await tool(REMOTE_TOOL_NAME, { action: "screenshot", recipe: "Unity 有界面拍图" });
    expect(shot.isError).toBe(true);
    expect(shot.text).toContain("没有这项操作");
    expect(asked).toEqual([]);
    const listed = await tool(REMOTE_VIEW_TOOL_NAME, { action: "recipes" });
    expect(listed.text).toContain("Unity 有界面拍图");
  }, 60_000);
});
