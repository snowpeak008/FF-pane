/**
 * 七-3 第 1 步（docs/远程多平台与联机方式计划.md §18）：来源分三种、公网开关、按来源防乱试。
 * 真 ssh2 服务端 + 客户端走 127.0.0.1，用 classify 把 127.0.0.1 当成公网。
 */

import { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { classifySource, isAllowedLanSource } from "../src/main/remote/addresses";
import {
  openConnection,
  pairWithDevice,
  probeHostKey,
  sendRequest,
} from "../src/main/remote/client";
import {
  EMPTY_HOST_CONFIG,
  type HostConfig,
  parseHostConfig,
  publicEnabled,
  withPeer,
  withPublicAccess,
  withShare,
} from "../src/main/remote/host-config";
import { createHostHandler } from "../src/main/remote/host-handler";
import { type HostServerHandle, startHostServer } from "../src/main/remote/host-server";
import { PairingCodes } from "../src/main/remote/pairing";
import {
  GUARD_BAN_MS,
  GUARD_FAIL_MAX,
  GUARD_OPEN_MAX,
  GUARD_PENDING_MAX,
  SourceGuard,
} from "../src/main/remote/source-guard";
import { generateEd25519KeyPair } from "../src/main/remote/ssh2-lib";

describe("来源分三种", () => {
  it("局域网、本机、Tailscale、公网分得对", () => {
    expect(classifySource("127.0.0.1")).toBe("loopback");
    expect(classifySource("::1")).toBe("loopback");
    expect(classifySource("192.168.1.5")).toBe("lan");
    expect(classifySource("::ffff:10.0.0.2")).toBe("lan");
    expect(classifySource("172.16.0.1")).toBe("lan");
    expect(classifySource("172.32.0.1")).toBe("public");
    expect(classifySource("169.254.3.4")).toBe("lan");
    expect(classifySource("fe80::1%12")).toBe("lan");
    expect(classifySource("fd7a:115c:a1e0::1")).toBe("lan");
    expect(classifySource("100.64.0.1")).toBe("vpn");
    expect(classifySource("100.127.255.254")).toBe("vpn");
    expect(classifySource("100.128.0.1")).toBe("public");
    expect(classifySource("8.8.8.8")).toBe("public");
    expect(classifySource("::ffff:1.2.3.4")).toBe("public");
    expect(classifySource("2001:db8::5")).toBe("public");
    // 保留段：代理软件的虚拟网卡常用 198.18/15，文档用的 TEST-NET
    expect(classifySource("198.18.0.1")).toBeUndefined();
    expect(classifySource("198.19.255.1")).toBeUndefined();
    expect(classifySource("203.0.113.5")).toBeUndefined();
    expect(classifySource("198.20.0.1")).toBe("public");
    expect(classifySource("0.0.0.0")).toBeUndefined();
    expect(classifySource("239.255.255.250")).toBeUndefined();
    expect(classifySource("ff02::1")).toBeUndefined();
    expect(classifySource("not-an-ip")).toBeUndefined();
    expect(classifySource(undefined)).toBeUndefined();
  });

  it("局域网发现认局域网和 Tailscale，不认公网", () => {
    expect(isAllowedLanSource("192.168.1.5")).toBe(true);
    expect(isAllowedLanSource("100.100.1.1")).toBe(true);
    expect(isAllowedLanSource("8.8.8.8")).toBe(false);
  });
});

describe("公网设置", () => {
  it("默认关；开、填地址和对外端口；不给的不动，空的清掉", () => {
    expect(publicEnabled(EMPTY_HOST_CONFIG)).toBe(false);
    let c = withPublicAccess(EMPTY_HOST_CONFIG, {
      enabled: true,
      host: "b.example.com",
      port: 443,
    });
    expect(c.publicAccess).toEqual({ enabled: true, host: "b.example.com", port: 443 });
    c = withPublicAccess(c, { enabled: false });
    expect(c.publicAccess).toEqual({ enabled: false, host: "b.example.com", port: 443 });
    c = withPublicAccess(c, { enabled: true, host: "", port: null });
    expect(c.publicAccess).toEqual({ enabled: true });
    expect(() => withPublicAccess(c, { enabled: true, host: "a b" })).toThrow();
    expect(() => withPublicAccess(c, { enabled: true, port: 70000 })).toThrow();
    const round = parseHostConfig(
      JSON.stringify(withPublicAccess(c, { enabled: true, host: "1.2.3.4", port: 8022 })),
    );
    expect(round.publicAccess).toEqual({ enabled: true, host: "1.2.3.4", port: 8022 });
    expect(parseHostConfig(JSON.stringify({ enabled: true })).publicAccess).toBeUndefined();
  });
});

describe("按来源防乱试", () => {
  it("10 分钟里失败 10 次封 30 分钟；登录上了清零；只拿钥匙的不算失败", () => {
    let now = 0;
    const guard = new SourceGuard(() => now);
    for (let i = 0; i < GUARD_FAIL_MAX - 1; i += 1) {
      expect(guard.admit("8.8.8.8").ok).toBe(true);
      guard.settle("8.8.8.8", "failed");
    }
    expect(guard.admit("8.8.8.8").ok).toBe(true);
    guard.settle("8.8.8.8", "ok");
    for (let i = 0; i < GUARD_FAIL_MAX * 2; i += 1) {
      expect(guard.admit("8.8.8.8").ok).toBe(true);
      guard.settle("8.8.8.8", "none");
      now += 5000;
    }
    for (let i = 0; i < GUARD_FAIL_MAX; i += 1) {
      expect(guard.admit("8.8.8.8").ok).toBe(true);
      guard.settle("8.8.8.8", "failed");
    }
    expect(guard.admit("8.8.8.8")).toEqual({ ok: false, reason: "banned" });
    expect(guard.admit("8.8.4.4").ok).toBe(true);
    expect(guard.blocked()).toEqual([
      { address: "8.8.8.8", until: now + GUARD_BAN_MS, fails: GUARD_FAIL_MAX },
    ]);
    now += GUARD_BAN_MS;
    expect(guard.admit("8.8.8.8").ok).toBe(true);
    expect(guard.blocked()).toEqual([]);
  });

  it("失败隔太久不累计", () => {
    let now = 0;
    const guard = new SourceGuard(() => now);
    for (let i = 0; i < GUARD_FAIL_MAX * 2; i += 1) {
      guard.admit("8.8.8.8");
      guard.settle("8.8.8.8", "failed");
      now += 2 * 60 * 1000;
    }
    expect(guard.admit("8.8.8.8").ok).toBe(true);
  });

  it("没登录好的连接最多 4 条；一分钟最多新连 30 次", () => {
    let now = 0;
    const guard = new SourceGuard(() => now);
    for (let i = 0; i < GUARD_PENDING_MAX; i += 1) {
      expect(guard.admit("1.1.1.1").ok).toBe(true);
    }
    expect(guard.admit("1.1.1.1")).toEqual({ ok: false, reason: "too-many" });
    guard.settle("1.1.1.1", "ok");
    expect(guard.admit("1.1.1.1").ok).toBe(true);
    for (let i = 0; i < GUARD_PENDING_MAX + 1; i += 1) {
      guard.settle("1.1.1.1", "ok");
    }
    let admitted = GUARD_PENDING_MAX + 1;
    while (admitted < GUARD_OPEN_MAX) {
      expect(guard.admit("1.1.1.1").ok).toBe(true);
      guard.settle("1.1.1.1", "ok");
      admitted += 1;
    }
    expect(guard.admit("1.1.1.1")).toEqual({ ok: false, reason: "too-fast" });
    now += 60 * 1000;
    expect(guard.admit("1.1.1.1").ok).toBe(true);
  });

  it("B 的主人能解封", () => {
    const guard = new SourceGuard(() => 0);
    for (let i = 0; i < GUARD_FAIL_MAX; i += 1) {
      guard.admit("8.8.8.8");
      guard.settle("8.8.8.8", "failed");
    }
    expect(guard.unblock("8.8.8.8")).toBe(true);
    expect(guard.unblock("8.8.8.8")).toBe(false);
    expect(guard.admit("8.8.8.8").ok).toBe(true);
  });
});

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!check() && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const servers: HostServerHandle[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
});

const A_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const B_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

async function setupPublicHost(options: { readonly authDeadlineMs?: number } = {}) {
  const hostKeys = generateEd25519KeyPair();
  let config: HostConfig = withShare(EMPTY_HOST_CONFIG, {
    projectId: "p1",
    maxPermission: "edit-exec",
    shell: "powershell",
  });
  let allowPublic = false;
  const pairing = new PairingCodes(() => 1000);
  const guard = new SourceGuard();
  const origins: string[] = [];
  const handle = createHostHandler({
    readConfig: async () => config,
    updatePeerName: async () => {},
    listProjects: async () => [{ id: "p1", name: "后端", rootPath: "C:/b/p1" }],
    self: () => ({ deviceId: B_ID, name: "B 电脑" }),
    isPaused: () => false,
    now: () => 1000,
  });
  const server = await startHostServer(
    {
      port: 0,
      host: "127.0.0.1",
      classify: () => "public",
      ...(options.authDeadlineMs !== undefined ? { authDeadlineMs: options.authDeadlineMs } : {}),
    },
    {
      hostKey: hostKeys.privateKey,
      readConfig: async () => config,
      pairing,
      onPaired: async (event) => {
        config = withPeer(config, { ...event, name: "?", pairedAt: 1000 });
        return config.peers.find((p) => p.deviceId === event.deviceId);
      },
      handle: (peer, request, origin) => {
        origins.push(origin);
        return handle(peer, request, origin);
      },
      allowPublic: () => allowPublic,
      guard,
    },
  );
  servers.push(server);
  return {
    server,
    hostKey: hostKeys.publicKey,
    pairing,
    guard,
    origins,
    setPublic: (on: boolean) => {
      allowPublic = on;
    },
    target: { host: "127.0.0.1", port: server.port },
  };
}

describe("B 的内置 SSH 服务：公网来源", () => {
  it("没开「允许从公网连接」时公网来源连不上；开了能配对、能用，B 知道是公网来的", async () => {
    const host = await setupPublicHost();
    await expect(probeHostKey(host.target, 2000)).rejects.toThrow();
    host.setPublic(true);
    expect((await probeHostKey(host.target)).hostKey).toBe(host.hostKey);
    const a = generateEd25519KeyPair();
    const { code } = host.pairing.create(["p1"]);
    const { response } = await pairWithDevice(
      host.target,
      { deviceId: A_ID, privateKey: a.privateKey },
      { expectedHostKey: host.hostKey, code, myName: "A 电脑" },
    );
    expect(response.ok).toBe(true);
    const client = await openConnection(
      host.target,
      { deviceId: A_ID, privateKey: a.privateKey },
      { expectedHostKey: host.hostKey },
    );
    expect((await sendRequest(client, { op: "hello", name: "A 电脑" })).ok).toBe(true);
    expect(host.origins).toContain("public");
    // 关掉：公网来的连接马上断
    const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
    host.setPublic(false);
    host.server.disconnectOrigin("public");
    await closed;
  });

  it("登录失败满 10 次这个地址被封，配对过的电脑也连不上；解封后能连", async () => {
    const host = await setupPublicHost();
    host.setPublic(true);
    const a = generateEd25519KeyPair();
    const { code } = host.pairing.create(["p1"]);
    await pairWithDevice(
      host.target,
      { deviceId: A_ID, privateKey: a.privateKey },
      { expectedHostKey: host.hostKey, code, myName: "A 电脑" },
    );
    for (let i = 0; i < GUARD_FAIL_MAX; i += 1) {
      const stranger = generateEd25519KeyPair();
      await expect(
        openConnection(
          host.target,
          { deviceId: "cccccccc-3333-4333-8333-cccccccccccc", privateKey: stranger.privateKey },
          { expectedHostKey: host.hostKey, timeoutMs: 3000 },
        ),
      ).rejects.toMatchObject({ kind: "denied" });
    }
    // B 那边的连接关得比 A 这边报错晚一点，等它记上
    await waitFor(() => host.guard.blocked().length > 0);
    expect(host.guard.blocked().map((b) => b.address)).toEqual(["127.0.0.1"]);
    await expect(
      openConnection(
        host.target,
        { deviceId: A_ID, privateKey: a.privateKey },
        { expectedHostKey: host.hostKey, timeoutMs: 3000 },
      ),
    ).rejects.toThrow();
    expect(host.guard.unblock("127.0.0.1")).toBe(true);
    const client = await openConnection(
      host.target,
      { deviceId: A_ID, privateKey: a.privateKey },
      { expectedHostKey: host.hostKey },
    );
    client.end();
  }, 30_000);

  it("连上了一直不登录的，到点被断开", async () => {
    const host = await setupPublicHost({ authDeadlineMs: 300 });
    host.setPublic(true);
    const closedAfter = await new Promise<number>((resolve, reject) => {
      const started = Date.now();
      const socket = connect(host.target.port, "127.0.0.1");
      socket.on("error", () => {});
      // 不读数据的话 socket 停着，收不到对方关的消息
      socket.resume();
      socket.on("close", () => resolve(Date.now() - started));
      setTimeout(() => {
        socket.destroy();
        reject(new Error("没被断开"));
      }, 4000);
    });
    expect(closedAfter).toBeLessThan(3000);
  }, 10_000);
});
