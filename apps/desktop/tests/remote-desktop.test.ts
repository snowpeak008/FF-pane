/**
 * 十第 1 步（docs/远程多平台与联机方式计划.md §21）：远程桌面的开关、两条长通道、标记。
 * - 格式：二进制消息拆成几段收也拼得对；一行一条的 JSON；开通道那一行；看的状态 → 帧数；
 * - 两个 RemoteService 真连上：开关关着通道被拒（说清楚为什么）；开了能开；关开关、断开时通道断；
 *   B 知道谁在远控（标记）；操作记录记开始和结束；开着开关时屏幕不熄灭。
 */

import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAuditEntries } from "../src/main/remote/audit";
import {
  type DesktopMessage,
  DesktopMessageReader,
  encodeFrameMessage,
  encodeJsonMessage,
  encodeStreamHello,
  JsonLineReader,
  parseStreamHello,
  parseVideoControl,
  qualityFor,
  streamKindOf,
} from "../src/main/remote/desktop-protocol";
import { type RemoteShell, remoteShellsFor } from "../src/main/remote/host-config";
import type { KeyVault } from "../src/main/remote/identity";
import { RemoteService } from "../src/main/remote/remote-service";
import type { ClientChannel } from "../src/main/remote/ssh2-lib";

/** 本机能开的命令行（Windows 上 PowerShell，Mac、Linux 上 zsh / bash）：B 只让选本机有的。 */
const TEST_SHELL = remoteShellsFor(process.platform)[0] as RemoteShell;

describe("远程桌面的格式", () => {
  it("二进制消息：JSON 和画面，拆成很多段收也拼得对", () => {
    const data = new Uint8Array([1, 2, 3, 250, 251]);
    const all = Buffer.concat([
      encodeJsonMessage({ type: "ready", screens: [{ id: "s1", name: "屏幕 1" }] }),
      encodeFrameMessage({ key: true, timestamp: 123_456.5, data }),
      encodeFrameMessage({ key: false, timestamp: 2, data: new Uint8Array() }),
    ]);
    const reader = new DesktopMessageReader();
    const got: DesktopMessage[] = [];
    for (let i = 0; i < all.length; i += 3) {
      got.push(...reader.push(all.subarray(i, i + 3)));
    }
    expect(got).toEqual([
      { kind: "json", value: { type: "ready", screens: [{ id: "s1", name: "屏幕 1" }] } },
      { kind: "frame", frame: { key: true, timestamp: 123_456.5, data } },
      { kind: "frame", frame: { key: false, timestamp: 2, data: new Uint8Array() } },
    ]);
  });

  it("长度不对、种类不认识就报错（调用方断通道）", () => {
    const bad = Buffer.alloc(5);
    bad.writeUInt32BE(0, 0);
    expect(() => new DesktopMessageReader().push(bad)).toThrow("长度不对");
    const unknown = Buffer.from([0, 0, 0, 1, 9]);
    expect(() => new DesktopMessageReader().push(unknown)).toThrow("种类不认识");
  });

  it("一行一条的 JSON：拼行、坏行丢掉；开通道那一行；控制", () => {
    const reader = new JsonLineReader();
    expect(reader.push('{"type":"a"}\n{坏的\n{"type":')).toEqual([{ type: "a" }]);
    expect(reader.push('"b"}\n')).toEqual([{ type: "b" }]);
    const hello = encodeStreamHello({ auth: { ts: 5, key: "abcd" } as never, screen: "s2" });
    expect(hello.endsWith("\n")).toBe(true);
    expect(parseStreamHello(hello.trim())).toMatchObject({ screen: "s2" });
    expect(parseStreamHello("{}")).toBeUndefined();
    expect(parseVideoControl({ type: "view", state: "hidden" })).toEqual({
      type: "view",
      state: "hidden",
    });
    expect(parseVideoControl({ type: "view", state: "weird" })).toBeUndefined();
    expect(streamKindOf("ffpane-desktop-video")).toBe("video");
    expect(streamKindOf("ffpane")).toBeUndefined();
  });

  it("看的状态 → 帧数：正在操作满帧，看得见 2 帧，看不见停；网慢先降清晰度", () => {
    expect(qualityFor("focused")).toMatchObject({ fps: 30 });
    expect(qualityFor("focused", true).maxWidth).toBeLessThan(qualityFor("focused").maxWidth);
    expect(qualityFor("visible")).toMatchObject({ fps: 2 });
    expect(qualityFor("hidden")).toEqual({ fps: 0, maxWidth: 0, bitrate: 0 });
  });
});

// ---------- 两个 RemoteService 真连上 ----------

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
  const dir = mkdtempSync(join(tmpdir(), "ffpane-desktop-"));
  dirs.push(dir);
  return dir;
}

function memoryVault(): KeyVault {
  const store = new Map<string, string>();
  let n = 0;
  return {
    storeSecret: async (plain) => {
      n += 1;
      store.set(`k${n}`, plain);
      return `k${n}`;
    },
    revealSecret: async (ref) => store.get(ref) ?? "",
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

/** 收画面通道上的消息，直到通道关了。 */
function collect(channel: ClientChannel) {
  const reader = new DesktopMessageReader();
  const messages: DesktopMessage[] = [];
  let closed = false;
  channel.on("data", (chunk: Buffer) => {
    messages.push(...reader.push(chunk));
  });
  channel.on("close", () => {
    closed = true;
  });
  return {
    messages,
    closed: () => closed,
    waitFor: async (check: () => boolean, ms = 5000) => {
      const until = Date.now() + ms;
      while (!check() && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
}

async function pairUp() {
  const discoveryPort = await freePort("udp");
  const blocks: string[] = [];
  let nextBlock = 0;
  const attached: string[] = [];
  const b = new RemoteService({
    globalRoot: tempDir(),
    vault: memoryVault(),
    listProjects: async () => [{ id: "bp", name: "B 项目", rootPath: tempDir() }],
    bindHost: "127.0.0.1",
    discoveryPort,
    log: () => {},
    powerBlocker: {
      start: () => {
        nextBlock += 1;
        blocks.push(`start ${nextBlock}`);
        return nextBlock;
      },
      stop: (id) => blocks.push(`stop ${id}`),
    },
    desktopDeps: {
      screens: async () => [{ id: "screen:1", name: "屏幕 1" }],
      attachVideo: (session) => {
        attached.push(`video ${session.screen ?? "-"}`);
        return () => attached.push("video stop");
      },
      attachInput: () => {
        attached.push("input");
        return () => attached.push("input stop");
      },
    },
  });
  await b.start();
  closers.push(() => b.close());
  await b.setPort(await freePort());
  await b.setEnabled(true);
  await b.setShare({ projectId: "bp", maxPermission: "edit-exec", shell: TEST_SHELL });
  await b.createPairing(["bp"]);
  const host = await b.hostView();
  const a = new RemoteService({
    globalRoot: tempDir(),
    vault: memoryVault(),
    listProjects: async () => [{ id: "ap", name: "A 项目", rootPath: tempDir() }],
    bindHost: "127.0.0.1",
    discoveryPort,
    log: () => {},
  });
  await a.start();
  closers.push(() => a.close());
  const port = host.listeningPort as number;
  const probed = await a.probe("127.0.0.1", port);
  const device = await a.pair({
    host: "127.0.0.1",
    port,
    code: host.pairing?.code as string,
    hostKey: probed.hostKey,
  });
  const aId = (await b.hostView()).peers[0]?.deviceId as string;
  return { a, b, device, aId, blocks, attached };
}

describe("真的走一遍：远程桌面的通道", () => {
  it("开关关着被拒、说清楚为什么；开了能开两条通道；B 知道谁在远控；关开关马上断", async () => {
    const { a, b, device, aId, blocks, attached } = await pairUp();
    // 开关关着
    const denied = collect(await a.openDesktopStream(device.deviceId, "video"));
    await denied.waitFor(() => denied.closed());
    expect(denied.messages[0]).toMatchObject({ kind: "json", value: { type: "error" } });
    expect(JSON.stringify(denied.messages[0])).toContain("没给这台电脑开「远控电脑」");
    expect(blocks).toEqual([]);

    // B 的主人打开开关：屏幕不熄灭
    await b.setPeerSwitch(aId, "desktop", true);
    await new Promise((r) => setTimeout(r, 50));
    expect(blocks).toEqual(["start 1"]);
    expect((await b.hostView()).screenAwake).toBe(true);
    const video = collect(await a.openDesktopStream(device.deviceId, "video", "screen:1"));
    await video.waitFor(() => video.messages.length > 0);
    expect(video.messages[0]).toEqual({
      kind: "json",
      value: { type: "ready", screens: [{ id: "screen:1", name: "屏幕 1" }] },
    });
    const input = await a.openDesktopStream(device.deviceId, "input");
    let inputText = "";
    input.on("data", (chunk: Buffer) => {
      inputText += chunk.toString("utf8");
    });
    await video.waitFor(() => inputText.includes("ready"));
    expect(attached).toEqual(["video screen:1", "input"]);
    // B 的标记
    const peer = (await b.hostView()).peers.find((p) => p.deviceId === aId);
    expect(peer?.desktopActive).toBe(true);
    expect(peer?.switches.desktop).toBe(true);
    expect(b.desktop.viewers().map((v) => v.deviceId)).toEqual([aId]);
    // A 刷新（重新打招呼）以后看得到对方开了开关
    await a.refresh();
    expect((await a.clientView()).devices[0]?.switches?.desktop).toBe(true);

    // 关开关：两条通道马上断，屏幕恢复
    await b.setPeerSwitch(aId, "desktop", false);
    await video.waitFor(() => video.closed());
    expect(video.closed()).toBe(true);
    await video.waitFor(() => b.desktop.viewers().length === 0);
    expect(b.desktop.viewers()).toEqual([]);
    expect(attached).toContain("video stop");
    expect(attached).toContain("input stop");
    await new Promise((r) => setTimeout(r, 50));
    expect(blocks).toEqual(["start 1", "stop 1"]);
    // 操作记录：开始、结束
    await new Promise((r) => setTimeout(r, 100));
    const ops = (await readAuditEntries(b.auditLogFile)).map((e) => e.op);
    expect(ops).toEqual(expect.arrayContaining(["desktop.start", "desktop.end"]));
  }, 60_000);

  it("同一台 A 再开一条画面通道，旧的关掉；B 点断开，通道断", async () => {
    const { a, b, device, aId } = await pairUp();
    await b.setPeerSwitch(aId, "desktop", true);
    const first = collect(await a.openDesktopStream(device.deviceId, "video"));
    await first.waitFor(() => first.messages.length > 0);
    const second = collect(await a.openDesktopStream(device.deviceId, "video"));
    await second.waitFor(() => second.messages.length > 0);
    await first.waitFor(() => first.closed());
    expect(first.closed()).toBe(true);
    expect(second.closed()).toBe(false);
    await b.disconnectPeer(aId);
    await second.waitFor(() => second.closed());
    expect(second.closed()).toBe(true);
  }, 60_000);
});

describe("§15.2：有人在远程桌面上操作时，带界面的做法先不开", () => {
  it("30 秒内有远程键鼠：带界面的做法回「用户正在操作」，不带界面的照常往下走", async () => {
    const { a, b, device } = await pairUp();
    const base = {
      id: "r-gui-1234",
      name: "有界面的拍图",
      program: process.execPath,
      args: [],
      params: [],
      maxMinutes: 5,
      protectedDirs: [],
      // 内存要求高到跑不起来：走到「开始跑」那一步就停，不真的起程序
      minFreeMemoryGb: 1024,
    };
    await b.saveRecipe("bp", { ...base, gui: true });
    await b.saveRecipe("bp", { ...base, id: "r-cli-1234", name: "命令行的" });
    let last = Date.now();
    b.setDesktopInputActivity(() => last);
    const caller = { permission: "edit-exec" as const, windowTitle: "执行者" };
    const run = (recipe: string) =>
      a.request(device.deviceId, {
        op: "recipe.run",
        projectId: "bp",
        recipe,
        params: {},
        waitSec: 0,
        caller,
      });
    const gui = await run("有界面的拍图");
    expect(gui).toMatchObject({ ok: false, code: "busy" });
    expect(gui.ok ? "" : gui.error).toContain("用户正在用远程桌面操作这台电脑");
    const cli = await run("命令行的");
    expect(cli.ok ? "" : cli.error).not.toContain("远程桌面");
    // 30 秒没操作了：带界面的也往下走（这里卡在内存要求上）
    last = Date.now() - 31_000;
    const later = await run("有界面的拍图");
    expect(later.ok ? "" : later.error).not.toContain("远程桌面");
  }, 60_000);
});
