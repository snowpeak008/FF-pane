/**
 * 七-3 第 3 步（docs/远程多平台与联机方式计划.md §18）：自动选路。
 * - 候选地址按局域网 → Tailscale → 公网 → 中转分层；
 * - 同一层一起试、谁先通用谁；钥匙不对的地址跳过；对方不认这台电脑就不往下试；
 * - 真的走一遍：局域网那条路断了换公网，换路途中的命令只执行一次；局域网通了再换回来。
 */

import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RemoteConnectError } from "../src/main/remote/client";
import type { KnownDevice } from "../src/main/remote/client-config";
import { type RemoteShell, remoteShellsFor } from "../src/main/remote/host-config";
import type { KeyVault } from "../src/main/remote/identity";
import { networkSignature, watchNetwork } from "../src/main/remote/network-watch";
import { RemoteService } from "../src/main/remote/remote-service";
import {
  pickRoute,
  type RouteCandidate,
  RouteConnectError,
  routeKindOfHost,
  routeTiers,
} from "../src/main/remote/route-picker";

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
  const dir = mkdtempSync(join(tmpdir(), "ffpane-route-"));
  dirs.push(dir);
  return dir;
}

const DEVICE: KnownDevice = {
  deviceId: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb",
  name: "B",
  hostKey: "ssh-ed25519 AAAA",
  fingerprint: "f",
  host: "192.168.1.20",
  port: 47210,
  addedAt: 1,
};

describe("候选地址分层", () => {
  it("配对地址、B 报的地址、中转按局域网 → Tailscale → 公网 → 中转排好，重复的只要一个", () => {
    const tiers = routeTiers(
      {
        ...DEVICE,
        relayPort: 41234,
        addresses: [
          { host: "192.168.1.20", port: 47210, kind: "lan", source: "nic" },
          { host: "10.0.0.5", port: 47210, kind: "lan", source: "nic" },
          { host: "100.88.1.2", port: 47210, kind: "vpn", source: "nic" },
          { host: "b.example.com", port: 443, kind: "public", source: "manual" },
          { host: "2408:8000::20", port: 47210, kind: "public", source: "nic" },
        ],
      },
      { canRelay: true, relayOnlyHost: "relay" },
    );
    expect(tiers.map((tier) => tier.map((c) => `${c.kind} ${c.host}:${c.port}`))).toEqual([
      ["lan 192.168.1.20:47210", "lan 10.0.0.5:47210"],
      ["vpn 100.88.1.2:47210"],
      ["public b.example.com:443", "public 2408:8000::20:47210"],
      ["relay relay:41234"],
    ]);
    expect(tiers[0]?.[0]?.primary).toBe(true);
  });

  it("只经中转配对的没有直连地址；本机没配中转就没有中转那层；配对填的域名当公网", () => {
    expect(
      routeTiers(
        { ...DEVICE, host: "relay", port: 41234, relayPort: 41234 },
        { canRelay: false, relayOnlyHost: "relay" },
      ),
    ).toEqual([]);
    expect(routeKindOfHost("b.example.com")).toBe("public");
    expect(routeKindOfHost("100.100.1.1")).toBe("vpn");
    expect(routeKindOfHost("127.0.0.1")).toBe("lan");
  });
});

const cand = (kind: RouteCandidate["kind"], host: string, primary = false): RouteCandidate => ({
  kind,
  host,
  port: 1,
  ...(primary ? { primary } : {}),
});

function fakeConnect(
  table: Record<string, { readonly ms: number; readonly fail?: RemoteConnectError }>,
) {
  const tried: string[] = [];
  const closed: string[] = [];
  const connect = (c: RouteCandidate): Promise<string> => {
    tried.push(c.host);
    const entry = table[c.host] ?? {
      ms: 1,
      fail: new RemoteConnectError("unreachable", `连不上 ${c.host}`),
    };
    return new Promise((resolve, reject) => {
      setTimeout(() => (entry.fail !== undefined ? reject(entry.fail) : resolve(c.host)), entry.ms);
    });
  };
  return { connect, close: (client: string) => closed.push(client), tried, closed };
}

describe("按层试", () => {
  it("局域网不通试公网；同一层一起试、快的赢，慢的连上了也关掉", async () => {
    const fake = fakeConnect({ "b.example.com": { ms: 30 }, "1.2.3.4": { ms: 5 } });
    const picked = await pickRoute(
      [
        [cand("lan", "192.168.1.20", true)],
        [cand("public", "b.example.com"), cand("public", "1.2.3.4")],
      ],
      fake.connect,
      fake.close,
    );
    expect(picked.candidate.host).toBe("1.2.3.4");
    expect(picked.attempts.map((a) => `${a.candidate.host} ${a.ok}`)).toEqual([
      "192.168.1.20 false",
      "1.2.3.4 true",
    ]);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fake.closed).toEqual(["b.example.com"]);
  });

  it("对方不认这台电脑：不再往下试", async () => {
    const fake = fakeConnect({
      "192.168.1.20": { ms: 1, fail: new RemoteConnectError("denied", "对方不认这台电脑") },
      "1.2.3.4": { ms: 1 },
    });
    await expect(
      pickRoute(
        [[cand("lan", "192.168.1.20", true)], [cand("public", "1.2.3.4")]],
        fake.connect,
        fake.close,
      ),
    ).rejects.toMatchObject({ kind: "denied" });
    expect(fake.tried).toEqual(["192.168.1.20"]);
  });

  it("别的地址钥匙不对就跳过；都不通时不拿它当理由；配对的地址钥匙不对才说可能有人冒充", async () => {
    const mismatch = new RemoteConnectError("key-mismatch", "钥匙不对，可能有人冒充");
    const skip = fakeConnect({ "10.0.0.5": { ms: 1, fail: mismatch }, "1.2.3.4": { ms: 1 } });
    expect(
      (
        await pickRoute(
          [[cand("lan", "10.0.0.5")], [cand("public", "1.2.3.4")]],
          skip.connect,
          skip.close,
        )
      ).candidate.host,
    ).toBe("1.2.3.4");

    const none = fakeConnect({ "10.0.0.5": { ms: 1, fail: mismatch } });
    const error = await pickRoute(
      [[cand("lan", "192.168.1.20", true), cand("lan", "10.0.0.5")]],
      none.connect,
      none.close,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RouteConnectError);
    expect(error).toMatchObject({ kind: "unreachable" });
    expect((error as Error).message).toContain("试了 2 个地址都不通");
    expect((error as Error).message).not.toContain("冒充");
    expect((error as RouteConnectError).attempts).toHaveLength(2);

    const primary = fakeConnect({ "192.168.1.20": { ms: 1, fail: mismatch } });
    await expect(
      pickRoute(
        [[cand("lan", "192.168.1.20", true)], [cand("public", "9.9.9.9")]],
        primary.connect,
        primary.close,
      ),
    ).rejects.toMatchObject({ kind: "key-mismatch" });
  });

  it("都超时算超时；只有一个地址时照原样说", async () => {
    const timeout = new RemoteConnectError("timeout", "连 192.168.1.20:47210 超时");
    const fake = fakeConnect({ "192.168.1.20": { ms: 1, fail: timeout } });
    await expect(
      pickRoute([[cand("lan", "192.168.1.20", true)]], fake.connect, fake.close),
    ).rejects.toMatchObject({ kind: "timeout", message: "连 192.168.1.20:47210 超时" });
  });
});

describe("本机网络变了", () => {
  it("网卡地址变了才通知，回环不算", async () => {
    let nics: Record<string, { address: string; internal: boolean }[]> = {
      lo: [{ address: "127.0.0.1", internal: true }],
      wifi: [{ address: "192.168.1.5", internal: false }],
    };
    const read = () => nics as never;
    expect(networkSignature(read())).toBe("wifi|192.168.1.5");
    let changes = 0;
    const watch = watchNetwork(() => (changes += 1), { intervalMs: 10, read });
    closers.push(() => watch.stop());
    await new Promise((resolve) => setTimeout(resolve, 40));
    nics = { ...nics, lo: [{ address: "::1", internal: true }] };
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(changes).toBe(0);
    nics = { lo: nics["lo"] ?? [], hotspot: [{ address: "172.20.10.3", internal: false }] };
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(changes).toBe(1);
  });
});

// ---------- 真的走一遍 ----------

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

/** 一条能掐断、能接回来的「局域网」路：本机端口转到 B。 */
async function cuttablePath(listenPort: number, targetPort: number) {
  let server: Server | undefined;
  const sockets = new Set<Socket>();
  const open = async (): Promise<void> => {
    server = createServer((client) => {
      const upstream = createConnection({ host: "127.0.0.1", port: targetPort });
      sockets.add(client);
      sockets.add(upstream);
      client.pipe(upstream);
      upstream.pipe(client);
      const end = (): void => {
        client.destroy();
        upstream.destroy();
        sockets.delete(client);
        sockets.delete(upstream);
      };
      client.on("close", end);
      upstream.on("close", end);
      client.on("error", () => {});
      upstream.on("error", () => {});
    });
    await new Promise<void>((resolve) => server?.listen(listenPort, "127.0.0.1", () => resolve()));
  };
  const cut = async (): Promise<void> => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  };
  await open();
  return { open, cut };
}

describe("真的走一遍：换路", () => {
  it("局域网断了换公网，命令只执行一次；局域网通了换回来，旧路上还在等的命令照样拿到结果", async () => {
    const discoveryPort = await freePort("udp");
    const executed: string[] = [];
    let execDelayMs = 0;
    const b = new RemoteService({
      globalRoot: tempDir(),
      vault: memoryVault(),
      listProjects: async () => [{ id: "bp", name: "B 项目", rootPath: tempDir() }],
      bindHost: "127.0.0.1",
      discoveryPort,
      log: () => {},
    });
    await b.start();
    closers.push(() => b.close());
    b.setExecutor(async (_approved, request) => {
      if (request.op === "shell.exec") {
        await new Promise((resolve) => setTimeout(resolve, execDelayMs));
        executed.push(request.command);
        return { ok: true, status: "done", output: `ran ${request.command}`, cwd: "C:/b", next: 1 };
      }
      return { ok: true };
    });
    await b.setPort(await freePort());
    await b.setEnabled(true);
    await b.setShare({ projectId: "bp", maxPermission: "edit-exec", shell: TEST_SHELL });
    const bPort = (await b.hostView()).listeningPort as number;
    // B 报一个「公网地址」：其实就是本机直连 B 的端口
    await b.setPublicAccess({ enabled: true, host: "127.0.0.1" });
    await b.createPairing(["bp"]);
    const code = (await b.hostView()).pairing?.code as string;

    // A 经一条能掐断的「局域网」路配对
    const lanPort = await freePort();
    const lan = await cuttablePath(lanPort, bPort);
    closers.push(() => lan.cut());
    const a = new RemoteService({
      globalRoot: tempDir(),
      vault: memoryVault(),
      listProjects: async () => [{ id: "ap", name: "A 项目", rootPath: tempDir() }],
      bindHost: "127.0.0.1",
      discoveryPort,
      log: () => {},
      retryDelays: [20, 50, 100, 200, 400],
      routeTimeouts: { lan: 800, vpn: 800, public: 3000 },
    });
    await a.start();
    closers.push(() => a.close());
    const probed = await a.probe("127.0.0.1", lanPort);
    const device = await a.pair({
      host: "127.0.0.1",
      port: lanPort,
      code,
      hostKey: probed.hostKey,
    });
    const routeOf = async () =>
      (await a.clientView()).devices.find((d) => d.deviceId === device.deviceId);
    expect((await routeOf())?.route).toBe("lan");
    expect((await routeOf())?.routePort).toBe(lanPort);
    expect((await routeOf())?.addresses?.some((x) => x.kind === "public")).toBe(true);
    expect((await routeOf())?.routeRttMs).toBeGreaterThanOrEqual(0);

    const caller = { permission: "edit-exec" as const };
    const exec = (command: string) =>
      a.request(device.deviceId, {
        op: "shell.exec",
        projectId: "bp",
        command,
        waitSec: 1,
        caller,
      });

    for (let i = 0; i < 3; i += 1) {
      expect(await exec(`cmd-${i}`)).toMatchObject({ ok: true });
    }
    // 命令在 B 上跑的时候掐断局域网：A 用同一个编号走公网重发
    execDelayMs = 300;
    const inFlight = exec("cmd-3");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await lan.cut();
    expect(await inFlight).toMatchObject({ ok: true, output: "ran cmd-3" });
    execDelayMs = 0;
    for (let i = 4; i < 8; i += 1) {
      expect(await exec(`cmd-${i}`)).toMatchObject({ ok: true });
    }
    expect((await routeOf())?.route).toBe("public");
    expect((await routeOf())?.routePort).toBe(bPort);

    // 局域网通了：换回局域网。换的时候公网那条上正在跑的命令照样拿到结果
    await lan.open();
    execDelayMs = 400;
    const onOldPath = exec("cmd-8");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await a.upgradeRoute(device.deviceId)).toBe(true);
    expect((await routeOf())?.route).toBe("lan");
    expect(await onOldPath).toMatchObject({ ok: true, output: "ran cmd-8" });
    execDelayMs = 0;
    expect(await exec("cmd-9")).toMatchObject({ ok: true });
    // 已经是局域网了，不再换
    expect(await a.upgradeRoute(device.deviceId)).toBe(false);

    // 每条命令正好执行一次，顺序不乱
    expect(executed).toEqual(Array.from({ length: 10 }, (_, i) => `cmd-${i}`));
    // 选路的记录看得到每个地址试的结果
    expect((await routeOf())?.routeAttempts?.attempts.some((x) => x.ok)).toBe(true);
  }, 60_000);

  it("本机网络变了、旧连接不通了：马上硬断重选，不等心跳", async () => {
    const discoveryPort = await freePort("udp");
    const b = new RemoteService({
      globalRoot: tempDir(),
      vault: memoryVault(),
      listProjects: async () => [{ id: "bp", name: "B 项目", rootPath: tempDir() }],
      bindHost: "127.0.0.1",
      discoveryPort,
      log: () => {},
    });
    await b.start();
    closers.push(() => b.close());
    await b.setPort(await freePort());
    await b.setEnabled(true);
    await b.setShare({ projectId: "bp", maxPermission: "edit-exec", shell: TEST_SHELL });
    const bPort = (await b.hostView()).listeningPort as number;
    await b.setPublicAccess({ enabled: true, host: "127.0.0.1" });
    await b.createPairing(["bp"]);
    const code = (await b.hostView()).pairing?.code as string;
    // 「局域网」路：转发进来的数据可以吞掉（模拟换了网络、旧连接半死不活）
    const lanPort = await freePort();
    let blackhole = false;
    const sockets = new Set<Socket>();
    const proxy = createServer((client) => {
      const upstream = createConnection({ host: "127.0.0.1", port: bPort });
      sockets.add(client);
      sockets.add(upstream);
      client.on("data", (d) => (blackhole ? undefined : upstream.write(d)));
      upstream.on("data", (d) => (blackhole ? undefined : client.write(d)));
      client.on("error", () => {});
      upstream.on("error", () => {});
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(lanPort, "127.0.0.1", () => resolve()));
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          for (const s of sockets) {
            s.destroy();
          }
          proxy.close(() => resolve());
        }),
    );
    const a = new RemoteService({
      globalRoot: tempDir(),
      vault: memoryVault(),
      listProjects: async () => [{ id: "ap", name: "A 项目", rootPath: tempDir() }],
      bindHost: "127.0.0.1",
      discoveryPort,
      log: () => {},
      routeTimeouts: { lan: 800, vpn: 800, public: 3000 },
    });
    await a.start();
    closers.push(() => a.close());
    const probed = await a.probe("127.0.0.1", lanPort);
    const device = await a.pair({
      host: "127.0.0.1",
      port: lanPort,
      code,
      hostKey: probed.hostKey,
    });
    const routeOf = async () =>
      (await a.clientView()).devices.find((d) => d.deviceId === device.deviceId);
    expect((await routeOf())?.route).toBe("lan");

    // 网变了：局域网那条路不通了（数据进去没回音），而且新连接也连不上它
    blackhole = true;
    proxy.close();
    const started = Date.now();
    await a.onNetworkChanged();
    expect(Date.now() - started).toBeLessThan(15_000);
    expect((await routeOf())?.state).not.toBe("online");
    // 下次用：重新选路走公网
    expect((await a.request(device.deviceId, { op: "hello", name: "A" })).ok).toBe(true);
    expect((await routeOf())?.route).toBe("public");
  }, 60_000);
});
