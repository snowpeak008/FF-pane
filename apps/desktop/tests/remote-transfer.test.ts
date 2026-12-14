/**
 * 七-2 第 1 步：传文件（docs/远程多平台与联机方式计划.md §8、§4.5）。
 * - 收件区：路径检查、每块校验、位置接不上回现在收到哪、整个文件核对、放进项目；
 * - 每天总量：同一个编号只记一次、超了拒绝；
 * - A 端后台传：中途断网（假的）标「断网暂停」，过一会儿从断的那块接着传，校验对；
 * - 真的走一遍：两个 RemoteService 在本机连上，开关关着被拒、请求打开进 B 的面板、
 *   开了以后发一个目录、可执行文件被拒、收件区以外的项目文件不动、放进项目、从 B 取文件。
 */

import { createHash, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type RemoteShell, remoteShellsFor } from "../src/main/remote/host-config";
import type { ApprovedRequest } from "../src/main/remote/host-handler";
import { HostSessions } from "../src/main/remote/host-sessions";
import type { KeyVault } from "../src/main/remote/identity";
import type { RemoteRequest, RemoteResponse } from "../src/main/remote/protocol";
import { parseRemoteRequest } from "../src/main/remote/protocol";
import { RemoteService } from "../src/main/remote/remote-service";
import {
  executeRemoteTool,
  REMOTE_TOOL_NAME,
  REMOTE_VIEW_TOOL_NAME,
} from "../src/main/remote/remote-tool";
import { createTransferHost, placeTransfer, TransferQuota } from "../src/main/remote/transfer-host";
import { TransferRunner } from "../src/main/remote/transfer-runner";
import {
  beginInbox,
  checkIncoming,
  cleanTransferPath,
  finishInbox,
  inboxDir,
  inboxReceived,
  writeInboxChunk,
} from "../src/main/remote/transfer-store";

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
  const dir = mkdtempSync(join(tmpdir(), "ffpane-transfer-"));
  dirs.push(dir);
  return dir;
}
const sha = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

async function until<T>(
  get: () => Promise<T>,
  ok: (value: T) => boolean,
  timeoutMs = 20_000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await get();
    if (ok(value)) {
      return value;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`等不到：${JSON.stringify(value).slice(0, 400)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("收件区", () => {
  it("路径：不许 ..、绝对路径、反斜杠、.part、空段", () => {
    expect(cleanTransferPath("a/b.txt")).toBe("a/b.txt");
    for (const bad of ["../a", "a/../b", "/a", "C:/a", "a\\b", "a//b", "a/b.part", "", "a/./b"]) {
      expect(cleanTransferPath(bad)).toBeUndefined();
    }
  });

  it("收之前查：可执行文件默认不收、单个太大、今天不够、路径重复", () => {
    const file = (path: string, size = 1) => ({ path, size, sha256: "a".repeat(64) });
    const limits = { fileMax: 100, dailyRemaining: 150, allowedTypes: [] as string[] };
    expect(checkIncoming([file("x.bin")], limits).ok).toBe(true);
    for (const exe of ["run.exe", "a/b.DLL", "go.bat", "x.ps1", "y.sh", "z.msi", "w.cmd"]) {
      expect(checkIncoming([file(exe)], limits)).toMatchObject({ ok: false, reason: "executable" });
    }
    expect(checkIncoming([file("run.exe")], { ...limits, allowedTypes: [".exe"] }).ok).toBe(true);
    expect(checkIncoming([file("run.bat")], { ...limits, allowedTypes: [".exe"] }).ok).toBe(false);
    expect(checkIncoming([file("big", 101)], limits)).toMatchObject({ reason: "too-large" });
    expect(checkIncoming([file("a", 100), file("b", 51)], limits)).toMatchObject({
      reason: "quota",
    });
    expect(checkIncoming([file("a"), file("A")], limits)).toMatchObject({ reason: "bad" });
  });

  it("每块带校验、位置要接上；重发同一块回现在收到哪；整个文件对不上就删了重传；对上了换成正式文件", async () => {
    const root = tempDir();
    const data = randomBytes(10_000);
    const from = { deviceId: "aaaa-1111", name: "A" };
    await beginInbox(root, {
      id: "t-test-1",
      from,
      files: [{ path: "d/x.bin", size: data.length, sha256: sha(data) }],
      now: 1,
    });
    const first = data.subarray(0, 4000);
    expect(
      await writeInboxChunk(root, {
        id: "t-test-1",
        fileIndex: 0,
        offset: 0,
        data: first,
        sha256: sha(Buffer.from("别的")),
      }),
    ).toMatchObject({ ok: false, reason: "bad" });
    expect(
      await writeInboxChunk(root, {
        id: "t-test-1",
        fileIndex: 0,
        offset: 0,
        data: first,
        sha256: sha(first),
      }),
    ).toEqual({ ok: true, received: 4000 });
    // 回复丢了，A 又发了一次同一块：B 不写两遍，告诉 A 收到 4000 了
    expect(
      await writeInboxChunk(root, {
        id: "t-test-1",
        fileIndex: 0,
        offset: 0,
        data: first,
        sha256: sha(first),
      }),
    ).toMatchObject({ ok: false, reason: "mismatch", received: 4000 });
    expect(await inboxReceived(root, "t-test-1")).toEqual([4000]);
    // 同一个编号再 begin：接着收
    expect(
      (
        await beginInbox(root, {
          id: "t-test-1",
          from,
          files: [{ path: "d/x.bin", size: data.length, sha256: sha(data) }],
          now: 2,
        })
      ).status,
    ).toBe("receiving");
    const rest = data.subarray(4000);
    await writeInboxChunk(root, {
      id: "t-test-1",
      fileIndex: 0,
      offset: 4000,
      data: rest,
      sha256: sha(rest),
    });
    const done = await finishInbox(root, "t-test-1", 3);
    expect(done.ok).toBe(true);
    expect(readFileSync(join(inboxDir(root, "t-test-1"), "files", "d", "x.bin"))).toEqual(data);

    // 整个文件对不上（每块都对，拼起来不是说好的样子）：删了，A 从头再传
    const other = randomBytes(100);
    await beginInbox(root, {
      id: "t-test-2",
      from,
      files: [{ path: "y.bin", size: 100, sha256: sha(randomBytes(100)) }],
      now: 1,
    });
    await writeInboxChunk(root, {
      id: "t-test-2",
      fileIndex: 0,
      offset: 0,
      data: other,
      sha256: sha(other),
    });
    expect(await finishInbox(root, "t-test-2", 2)).toMatchObject({ ok: false, bad: [0] });
    expect(await inboxReceived(root, "t-test-2")).toEqual([0]);
  });

  it("放进项目：照目录结构放、别的项目文件不动、不能放进 .ffpane、不许出项目、再放一次不出错", async () => {
    const root = tempDir();
    writeFileSync(join(root, "keep.txt"), "原来的");
    const data = Buffer.from("hello");
    await beginInbox(root, {
      id: "t-place-1",
      from: { deviceId: "aaaa-1111", name: "A" },
      files: [{ path: "pack/a.txt", size: 5, sha256: sha(data) }],
      now: 1,
    });
    await writeInboxChunk(root, {
      id: "t-place-1",
      fileIndex: 0,
      offset: 0,
      data,
      sha256: sha(data),
    });
    await finishInbox(root, "t-place-1", 2);
    const base = { projectRoot: root, transferId: "t-place-1", allowOutside: false, now: 3 };
    expect(await placeTransfer({ ...base, dest: ".ffpane/x" })).toMatchObject({ ok: false });
    expect(await placeTransfer({ ...base, dest: "../outside" })).toMatchObject({ ok: false });
    expect(await placeTransfer({ ...base, dest: "assets" })).toEqual({
      ok: true,
      placed: ["assets/pack/a.txt"],
    });
    expect(readFileSync(join(root, "assets", "pack", "a.txt"), "utf8")).toBe("hello");
    expect(readFileSync(join(root, "keep.txt"), "utf8")).toBe("原来的");
    expect(await placeTransfer({ ...base, dest: "assets" })).toEqual({
      ok: true,
      placed: ["assets/pack/a.txt"],
    });
  });
});

describe("每天总量", () => {
  it("同一个编号只记一次；超了拒绝；第二天重新算", async () => {
    let now = new Date(2026, 11, 12, 10).getTime();
    const quota = new TransferQuota(join(tempDir(), "q.json"), () => now);
    expect(await quota.reserve("d1", "t-a", 60, 100)).toBe(true);
    expect(await quota.reserve("d1", "t-a", 60, 100)).toBe(true);
    expect(await quota.remaining("d1", 100)).toBe(40);
    expect(await quota.reserve("d1", "t-b", 50, 100)).toBe(false);
    // 按电脑分开算
    expect(await quota.reserve("d2", "t-b", 50, 100)).toBe(true);
    now += 24 * 60 * 60 * 1000;
    expect(await quota.remaining("d1", 100)).toBe(100);
  });
});

/** A 端的后台传：请求直接交给 B 端的处理（不经 SSH），可以假装断网。 */
function fakeLink(bRoot: string) {
  const host = createTransferHost({
    quota: new TransferQuota(join(tempDir(), "q.json"), () => Date.now()),
    now: () => Date.now(),
  });
  const approved = {
    peer: { deviceId: "aaaa-1111", name: "A" },
    share: { projectId: "bp", maxPermission: "edit", shell: "powershell" },
    project: { id: "bp", name: "B", rootPath: bRoot },
    permission: "edit",
  } as unknown as ApprovedRequest;
  const state = { chunks: 0, cutAt: -1, cut: false, sent: [] as string[] };
  const request = async (_device: string, request: RemoteRequest): Promise<RemoteResponse> => {
    // 走一遍线上的编码、解析，和真的一样
    const parsed = parseRemoteRequest(JSON.stringify({ v: 1, ...request }));
    if (!parsed.ok) {
      return { ok: false, code: "bad-request", error: parsed.error };
    }
    const r = parsed.request;
    state.sent.push(r.op);
    if (state.cut) {
      return { ok: false, code: "transport", error: "断网了" };
    }
    if (r.op === "transfer.chunk") {
      state.chunks += 1;
      if (state.chunks === state.cutAt) {
        // 这一块 B 收到了、写了，但回复丢了，然后断网
        await host(approved, r);
        state.cut = true;
        return { ok: false, code: "transport", error: "断网了" };
      }
    }
    if (r.op === "transfer.place" || r.op === "hello" || !r.op.startsWith("transfer.")) {
      return { ok: false, code: "unsupported", error: "测试里没有" };
    }
    return host(approved, r as Parameters<typeof host>[1]);
  };
  return { request, state };
}

describe("A 端后台传", () => {
  it("传到一半断网：标断网暂停，连上后从断的那块接着传，整个文件校验对", async () => {
    const aRoot = tempDir();
    const bRoot = tempDir();
    mkdirSync(join(aRoot, "art"));
    const big = randomBytes(300_000);
    const small = Buffer.from("small file");
    writeFileSync(join(aRoot, "art", "big.bin"), big);
    writeFileSync(join(aRoot, "art", "note.txt"), small);
    writeFileSync(join(bRoot, "keep.txt"), "B 原来的");
    const link = fakeLink(bRoot);
    link.state.cutAt = 3;
    const runner = new TransferRunner({
      file: join(tempDir(), "transfers.json"),
      request: link.request,
      projectRoot: async () => aRoot,
      deviceName: async () => "B",
      now: () => Date.now(),
      retryMs: 30,
      chunkBytes: 64 * 1024,
    });
    closers.push(() => runner.close());
    const record = await runner.start({
      direction: "push",
      workspaceId: "w1",
      deviceId: "bbbb-2222",
      projectId: "ap",
      remoteProjectId: "bp",
      path: "art",
      caller: { permission: "edit", windowId: "w-exec", windowTitle: "执行者" },
    });
    expect(record.files.map((f) => f.path)).toEqual(["art/big.bin", "art/note.txt"]);
    const paused = await until(
      () => runner.find(record.id),
      (r) => r?.status === "waiting",
    );
    expect(paused?.error).toContain("断网");
    const before = link.state.chunks;
    link.state.cut = false;
    const arrived = await until(
      () => runner.find(record.id),
      (r) => r?.status === "arrived",
    );
    expect(arrived?.done).toBe(arrived?.total);
    // 接着传：断网前 B 已经收到的那块没再发（第 3 块写了、回复丢了，接着从第 4 块的位置发）
    const sentAfter = link.state.chunks - before;
    expect(sentAfter).toBe(Math.ceil(300_000 / 65_536) - 3 + 1);
    const files = join(inboxDir(bRoot, record.id), "files", "art");
    expect(sha(readFileSync(join(files, "big.bin")))).toBe(sha(big));
    expect(readFileSync(join(files, "note.txt"))).toEqual(small);
    // 收件区以外的项目文件不动
    expect(readdirSync(bRoot).sort()).toEqual([".ffpane", "keep.txt"]);
    expect(readFileSync(join(bRoot, "keep.txt"), "utf8")).toBe("B 原来的");
  });

  it("重启以后接着传：上次传到一半的接着传", async () => {
    const aRoot = tempDir();
    const bRoot = tempDir();
    const data = randomBytes(200_000);
    writeFileSync(join(aRoot, "x.bin"), data);
    const link = fakeLink(bRoot);
    link.state.cutAt = 2;
    const file = join(tempDir(), "transfers.json");
    const make = () =>
      new TransferRunner({
        file,
        request: link.request,
        projectRoot: async () => aRoot,
        deviceName: async () => "B",
        now: () => Date.now(),
        retryMs: 60_000,
        chunkBytes: 64 * 1024,
      });
    const first = make();
    const record = await first.start({
      direction: "push",
      workspaceId: "w1",
      deviceId: "bbbb-2222",
      projectId: "ap",
      remoteProjectId: "bp",
      path: "x.bin",
      caller: { permission: "edit" },
    });
    await until(
      () => first.find(record.id),
      (r) => r?.status === "waiting",
    );
    first.close();
    link.state.cut = false;
    const second = make();
    closers.push(() => second.close());
    await second.resume();
    await until(
      () => second.find(record.id),
      (r) => r?.status === "arrived",
    );
    expect(sha(readFileSync(join(inboxDir(bRoot, record.id), "files", "x.bin")))).toBe(sha(data));
  });

  it("可执行文件、项目外的路径、.ffpane：发起时就拒绝", async () => {
    const aRoot = tempDir();
    mkdirSync(join(aRoot, "tools"));
    writeFileSync(join(aRoot, "tools", "run.bat"), "echo hi");
    writeFileSync(join(aRoot, "tools", "a.txt"), "a");
    const runner = new TransferRunner({
      file: join(tempDir(), "transfers.json"),
      request: fakeLink(tempDir()).request,
      projectRoot: async () => aRoot,
      deviceName: async () => "B",
      now: () => Date.now(),
    });
    closers.push(() => runner.close());
    const start = (path: string) =>
      runner.start({
        direction: "push",
        workspaceId: "w1",
        deviceId: "bbbb-2222",
        projectId: "ap",
        remoteProjectId: "bp",
        path,
        caller: { permission: "edit" },
      });
    await expect(start("tools")).rejects.toThrow("可执行文件");
    await expect(start("../x")).rejects.toThrow("本项目里");
    await expect(start(".")).rejects.toThrow("整个项目");
  });

  it("管理者在任务里允许了的可执行文件类型：两边都收（只进收件区）；没允许的类型还是拒", async () => {
    const aRoot = tempDir();
    const bRoot = tempDir();
    mkdirSync(join(aRoot, "plugins"));
    writeFileSync(join(aRoot, "plugins", "native.dll"), "MZ fake dll");
    writeFileSync(join(aRoot, "plugins", "readme.txt"), "x");
    const runner = new TransferRunner({
      file: join(tempDir(), "transfers.json"),
      request: fakeLink(bRoot).request,
      projectRoot: async () => aRoot,
      deviceName: async () => "B",
      now: () => Date.now(),
    });
    closers.push(() => runner.close());
    const start = (allowTypes: string[]) =>
      runner.start({
        direction: "push",
        workspaceId: "w1",
        deviceId: "bbbb-2222",
        projectId: "ap",
        remoteProjectId: "bp",
        path: "plugins",
        caller: { permission: "edit" },
        allowTypes,
      });
    await expect(start([".exe"])).rejects.toThrow("可执行文件");
    const record = await start([".dll"]);
    await until(
      () => runner.find(record.id),
      (r) => r?.status === "arrived",
    );
    expect(
      readFileSync(join(inboxDir(bRoot, record.id), "files", "plugins", "native.dll"), "utf8"),
    ).toBe("MZ fake dll");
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

describe("真的走一遍：两台 FF-pane 传文件", () => {
  it("开关关着被拒、请求进 B 的面板；开了以后发目录、放进项目、从 B 取文件；关掉开关马上不能传", async () => {
    const discoveryPort = await freePort("udp");
    const aRoot = tempDir();
    const bRoot = tempDir();
    writeFileSync(join(bRoot, "keep.txt"), "B 原来的");
    mkdirSync(join(bRoot, "Builds"));
    const build = randomBytes(150_000);
    writeFileSync(join(bRoot, "Builds", "game.pak"), build);
    mkdirSync(join(aRoot, "art"));
    const tex = randomBytes(120_000);
    writeFileSync(join(aRoot, "art", "sea.png"), tex);
    writeFileSync(join(aRoot, "art", "sea.meta"), "meta");

    const bGlobal = tempDir();
    const b = new RemoteService({
      globalRoot: bGlobal,
      vault: memoryVault(),
      listProjects: async () => [{ id: "bp", name: "B 项目", rootPath: bRoot }],
      bindHost: "127.0.0.1",
      discoveryPort,
      log: () => {},
      retryDelays: [5, 10],
    });
    await b.start();
    closers.push(() => b.close());
    b.attachSessions(
      new HostSessions({
        globalRoot: bGlobal,
        hostScript: "none.ps1",
        sandboxEntry: "none.js",
        execPath: process.execPath,
        srtWinPath: () => "none.exe",
        allowedDomains: async () => [],
        audit: b.audit,
        addNote: () => {},
        now: () => Date.now(),
      }),
    );
    await b.setPort(await freePort());
    await b.setEnabled(true);
    await b.setShare({ projectId: "bp", maxPermission: "edit", shell: TEST_SHELL });
    await b.createPairing(["bp"]);
    const host = await b.hostView();
    const port = host.listeningPort as number;

    const a = new RemoteService({
      globalRoot: tempDir(),
      vault: memoryVault(),
      listProjects: async () => [{ id: "ap", name: "A 项目", rootPath: aRoot }],
      bindHost: "127.0.0.1",
      discoveryPort,
      log: () => {},
      retryDelays: [5, 10],
      transferRetryMs: 50,
      transferChunkBytes: 32 * 1024,
    });
    await a.start();
    closers.push(() => a.close());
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
    const aId = (await b.hostView()).peers[0]?.deviceId as string;

    const deps = a.toolDeps();
    const exec = { id: "w-exec", title: "执行者 1", projectId: "ap", permission: "edit" as const };
    const tool = (name: string, args: Record<string, unknown>, caller = exec) =>
      executeRemoteTool(name, caller, args, deps);

    // 开关默认关：发起就被拒，告诉它去请用户
    const refused = await tool(REMOTE_TOOL_NAME, { action: "send", path: "art" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("没给本机开「传文件」");
    expect((await a.clientView()).devices[0]?.switches).toEqual({
      transfer: false,
      mirror: false,
      desktop: false,
    });
    // 直接发 begin 也被 B 拒
    const direct = await a.request(device.deviceId, {
      op: "transfer.begin",
      projectId: "bp",
      transferId: "t-direct-1",
      files: [{ path: "a.bin", size: 1, sha256: "a".repeat(64) }],
      caller: { permission: "edit" },
    });
    expect(direct).toMatchObject({ ok: false, code: "denied" });

    // A 的人请求打开：进 B 的面板，不弹窗；B 的主人打开以后请求没了
    expect(await a.requestSwitch(device.deviceId, "transfer")).toEqual({ already: false });
    const asked = (await b.hostView()).peers[0];
    expect(asked?.switchRequests.map((r) => r.name)).toEqual(["transfer"]);
    expect(asked?.canTransfer).toBe(true);
    await b.setPeerSwitch(aId, "transfer", true);
    const opened = (await b.hostView()).peers[0];
    expect(opened?.switches.transfer).toBe(true);
    expect(opened?.switchRequests).toEqual([]);

    // 只读档不能传
    const readOnly = await tool(
      REMOTE_TOOL_NAME,
      { action: "send", path: "art" },
      { ...exec, permission: "read-only" as never },
    );
    expect(readOnly.isError).toBe(true);

    // 发一个目录：马上回编号，后台传，先进 B 的收件区
    const started = await tool(REMOTE_TOOL_NAME, { action: "send", path: "art" });
    expect(started.isError).toBeUndefined();
    const id = /(t-[a-z0-9-]+)/.exec(started.text)?.[1] as string;
    await until(
      () => a.transfers.find(id),
      (r) => r?.status === "arrived",
    );
    const inbox = join(inboxDir(bRoot, id), "files", "art");
    expect(readFileSync(join(inbox, "sea.png"))).toEqual(tex);
    expect(readdirSync(bRoot).sort()).toEqual([".ffpane", "Builds", "keep.txt"]);
    const status = await tool(REMOTE_VIEW_TOOL_NAME, { action: "transfers", id });
    expect(status.text).toContain("已到收件区");
    expect(status.text).toContain("action=place");
    // B 的传输栏看得到
    const bInbox = await b.inboxView();
    expect(bInbox[0]).toMatchObject({
      id,
      status: "arrived",
      fileCount: 2,
      fromName: expect.any(String),
    });

    // 放进项目：按执行者的档（B 的执行器核对路径）；.ffpane 不行
    const bad = await tool(REMOTE_TOOL_NAME, { action: "place", id, dest: ".ffpane/x" });
    expect(bad.isError).toBe(true);
    const placed = await tool(REMOTE_TOOL_NAME, { action: "place", id, dest: "Assets" });
    expect(placed.isError).toBeUndefined();
    expect(readFileSync(join(bRoot, "Assets", "art", "sea.png"))).toEqual(tex);
    expect(readFileSync(join(bRoot, "keep.txt"), "utf8")).toBe("B 原来的");
    expect((await a.transfers.find(id))?.status).toBe("placed");

    // 从 B 取文件：进本机项目的收件区，再放进本机项目
    const fetched = await tool(REMOTE_TOOL_NAME, { action: "fetch", path: "Builds/game.pak" });
    const pullId = /(t-[a-z0-9-]+)/.exec(fetched.text)?.[1] as string;
    await until(
      () => a.transfers.find(pullId),
      (r) => r?.status === "arrived",
    );
    expect(readFileSync(join(inboxDir(aRoot, pullId), "files", "game.pak"))).toEqual(build);
    const placedHere = await tool(REMOTE_TOOL_NAME, {
      action: "place",
      id: pullId,
      dest: "downloads",
    });
    expect(placedHere.text).toContain("本机项目");
    expect(readFileSync(join(aRoot, "downloads", "game.pak"))).toEqual(build);

    // B 的主人关掉开关：马上不能传
    await b.setPeerSwitch(aId, "transfer", false);
    const again = await tool(REMOTE_TOOL_NAME, { action: "fetch", path: "Builds/game.pak" });
    expect(again.isError).toBe(true);
    expect(again.text).toContain("没给本机开「传文件」");

    // 两边的记录里都有（B 的操作记录里有传进来、放进项目）
    const bAudit = readFileSync(join(bGlobal, "remote", "audit.log"), "utf8");
    expect(bAudit).toContain('"op":"transfer.begin"');
    expect(bAudit).toContain('"op":"transfer.place"');
  }, 60_000);
});
