/**
 * 远程主机第一期的纯逻辑：来源过滤、配对码、B 端和 A 端配置、请求格式、设备身份。
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isAllowedLanSource } from "../src/main/remote/addresses";
import {
  addWorkspace,
  EMPTY_CLIENT_CONFIG,
  parseClientConfig,
  withDevice,
  withoutDevice,
} from "../src/main/remote/client-config";
import {
  defaultRemoteShell,
  EMPTY_HOST_CONFIG,
  parseHostConfig,
  peerShares,
  projectOwner,
  withoutShare,
  withPeer,
  withPeerProjects,
  withPort,
  withShare,
} from "../src/main/remote/host-config";
import {
  cleanDeviceName,
  fingerprintOf,
  type KeyVault,
  loadOrCreateIdentity,
} from "../src/main/remote/identity";
import {
  PAIRING_GLOBAL_MAX_PER_MIN,
  PAIRING_GLOBAL_PAUSE_MS,
  PAIRING_ROTATE_MS,
  PAIRING_SESSION_MS,
  PAIRING_SOURCE_BLOCK_MS,
  PAIRING_SOURCE_MAX_WRONG,
  PairingCodes,
} from "../src/main/remote/pairing";
import { encodeRemoteRequest, parseRemoteRequest } from "../src/main/remote/protocol";
import { generateEd25519KeyPair } from "../src/main/remote/ssh2-lib";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-remote-"));
  dirs.push(dir);
  return dir;
}

function memoryVault(): KeyVault & { readonly items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    storeSecret: async (plaintext) => {
      const ref = `ref-${items.size + 1}`;
      items.set(ref, plaintext);
      return ref;
    },
    revealSecret: async (ref) => {
      const value = items.get(ref);
      if (value === undefined) {
        throw new Error("没有");
      }
      return value;
    },
  };
}

const PEER_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("来源过滤", () => {
  it("本机、私有网段、链路本地、Tailscale 可以；公网不行", () => {
    for (const ok of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.9",
      "172.31.255.1",
      "192.168.1.20",
      "169.254.3.4",
      "::1",
      "::ffff:192.168.0.8",
      "fe80::1%12",
      "fd12:3456::1",
      // 七-3：Tailscale 这类组网的网段当局域网
      "100.64.1.1",
    ]) {
      expect(isAllowedLanSource(ok), ok).toBe(true);
    }
    for (const bad of [
      "8.8.8.8",
      "172.32.0.1",
      "100.128.1.1",
      "::ffff:1.2.3.4",
      "2001:db8::1",
      "",
      undefined,
      "ffpane-relay",
    ]) {
      expect(isAllowedLanSource(bad), String(bad)).toBe(false);
    }
  });
});

describe("配对码（30 秒自动换，§4.1）", () => {
  /** 每次要新码就给下一个数，方便看出换没换。 */
  const counter = (start = 1) => {
    let n = start;
    return () => n++;
  };

  it("6 位；用对了立刻作废，这次配对结束", () => {
    const now = 1000;
    const codes = new PairingCodes(() => now, counter(4321));
    const view = codes.create(["p1", "p1", "p2"]);
    expect(view.code).toBe("004321");
    expect(view.projectIds).toEqual(["p1", "p2"]);
    expect(codes.tryCode("004321")).toEqual({ ok: true, projectIds: ["p1", "p2"] });
    expect(codes.tryCode("004321")).toEqual({ ok: false, reason: "none" });
    expect(codes.current()).toBeUndefined();
  });

  it("每 30 秒换一个；认当前和上一个，再早的不认", () => {
    let now = 0;
    const codes = new PairingCodes(() => now, counter(1));
    const first = codes.create(["p1"]);
    expect(first.rotatesAt).toBe(PAIRING_ROTATE_MS);
    now = PAIRING_ROTATE_MS;
    const second = codes.current();
    expect(second?.code).toBe("000002");
    expect(second?.rotatesAt).toBe(2 * PAIRING_ROTATE_MS);
    // 刚念给对方就换了：上一个还认
    expect(codes.tryCode(first.code).ok).toBe(true);
    // 再过两段，之前的都不认
    const again = codes.create(["p1"]);
    now += 2 * PAIRING_ROTATE_MS;
    expect(codes.tryCode(again.code)).toEqual({ ok: false, reason: "wrong" });
  });

  it("10 分钟后自己关", () => {
    let now = 0;
    const codes = new PairingCodes(() => now, counter());
    const { code } = codes.create([]);
    now = PAIRING_SESSION_MS;
    expect(codes.current()).toBeUndefined();
    expect(codes.tryCode(code)).toEqual({ ok: false, reason: "none" });
  });

  it("同一来源错 5 次封 10 分钟，封着时对的也不行；别的来源不受影响", () => {
    let now = 0;
    const codes = new PairingCodes(() => now, counter(777));
    const { code } = codes.create([]);
    for (let i = 0; i < PAIRING_SOURCE_MAX_WRONG; i += 1) {
      expect(codes.tryCode("999999", "10.0.0.9")).toEqual({ ok: false, reason: "wrong" });
    }
    expect(codes.tryCode(code, "10.0.0.9")).toEqual({ ok: false, reason: "blocked" });
    expect(codes.tryCode(code, "10.0.0.5").ok).toBe(true);
    now = PAIRING_SOURCE_BLOCK_MS;
    codes.create([]);
    expect(codes.tryCode(codes.current()?.code ?? "", "10.0.0.9").ok).toBe(true);
  });

  it("所有来源一分钟超过 20 次：整体暂停 1 分钟，界面上看得到", () => {
    let now = 0;
    const codes = new PairingCodes(() => now, counter(500));
    codes.create([]);
    for (let i = 0; i < PAIRING_GLOBAL_MAX_PER_MIN; i += 1) {
      expect(codes.tryCode("999999", `src-${i}`).ok).toBe(false);
    }
    expect(codes.tryCode("999999", "src-x")).toEqual({ ok: false, reason: "paused" });
    const right = codes.current()?.code ?? "";
    expect(codes.tryCode(right, "src-y")).toEqual({ ok: false, reason: "paused" });
    expect(codes.current()?.pausedUntil).toBe(PAIRING_GLOBAL_PAUSE_MS);
    now = PAIRING_GLOBAL_PAUSE_MS;
    expect(codes.current()?.pausedUntil).toBeUndefined();
    expect(codes.tryCode(codes.current()?.code ?? "", "src-y").ok).toBe(true);
  });

  it("再生成顶掉旧码；作废后不认", () => {
    const codes = new PairingCodes(() => 0, counter());
    const { code } = codes.create([]);
    codes.create([]);
    expect(codes.tryCode(code).ok).toBe(false);
    codes.cancel();
    expect(codes.current()).toBeUndefined();
  });

  it("换码时不会换成同一个", () => {
    let now = 0;
    const codes = new PairingCodes(
      () => now,
      () => 42,
    );
    codes.create([]);
    now = PAIRING_ROTATE_MS;
    // 随机数一直给 42，换了几次还是 42 就只好用它（真实环境随机数不会这样）
    expect(codes.current()?.code).toBe("000042");
  });
});

describe("设备身份", () => {
  it("第一次新建，之后读回同一个；私钥进加密存储，文件里没有私钥", async () => {
    const dir = tempDir();
    const file = join(dir, "remote", "identity.json");
    const vault = memoryVault();
    const first = await loadOrCreateIdentity({ file, vault, now: () => 5, defaultName: "PC-A" });
    expect(first.name).toBe("PC-A");
    expect(first.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(fingerprintOf(first.publicKey)).toBe(first.fingerprint);
    const again = await loadOrCreateIdentity({ file, vault, now: () => 6 });
    expect(again.deviceId).toBe(first.deviceId);
    expect(again.privateKey).toBe(first.privateKey);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(file, "utf8")).not.toContain("PRIVATE");
  });

  it("私钥取不回来就换一份新身份", async () => {
    const dir = tempDir();
    const file = join(dir, "identity.json");
    const first = await loadOrCreateIdentity({ file, vault: memoryVault(), now: () => 1 });
    const second = await loadOrCreateIdentity({ file, vault: memoryVault(), now: () => 2 });
    expect(second.deviceId).not.toBe(first.deviceId);
  });

  it("名字去控制字符、限长，空了用电脑名", () => {
    expect(cleanDeviceName("  B\u0007机  ")).toBe("B机");
    expect(cleanDeviceName("", "HOST")).toBe("HOST");
    expect(cleanDeviceName("x".repeat(80)).length).toBe(40);
  });
});

describe("B 端配置", () => {
  const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";

  it("坏文件当空的；字段不对的条目丢掉", () => {
    expect(parseHostConfig("{坏")).toEqual(EMPTY_HOST_CONFIG);
    const config = parseHostConfig(
      JSON.stringify({
        enabled: true,
        port: 80,
        shares: [{ projectId: "p1", maxPermission: "超级", shell: "fish" }, { projectId: "" }],
        peers: [{ deviceId: PEER_ID, publicKey: key, projectIds: ["p1", 3] }, { deviceId: "x y" }],
      }),
    );
    expect(config.enabled).toBe(true);
    expect(config.port).toBe(47210);
    expect(config.shares).toEqual([
      { projectId: "p1", maxPermission: "read-only", shell: defaultRemoteShell() },
    ]);
    expect(config.peers).toHaveLength(1);
    expect(config.peers[0]?.projectIds).toEqual(["p1"]);
  });

  it("配对登记只留还开放着的项目；收回项目时从每台电脑上拿掉", () => {
    let config = withShare(EMPTY_HOST_CONFIG, {
      projectId: "p1",
      maxPermission: "edit-exec",
      shell: "powershell",
    });
    config = withShare(config, { projectId: "p2", maxPermission: "read-only", shell: "cmd" });
    config = withPeer(config, {
      deviceId: PEER_ID,
      name: "A",
      publicKey: key,
      fingerprint: "f",
      pairedAt: 1,
      projectIds: ["p1", "p9"],
    });
    expect(config.peers[0]?.projectIds).toEqual(["p1"]);
    config = withPeerProjects(config, PEER_ID, ["p1", "p2"]);
    const peer = config.peers[0];
    expect(peer !== undefined && peerShares(config, peer).map((s) => s.projectId)).toEqual([
      "p1",
      "p2",
    ]);
    config = withoutShare(config, "p1");
    expect(config.peers[0]?.projectIds).toEqual(["p2"]);
  });

  it("改开放项目保留原来的位置；端口要合法", () => {
    let config = withShare(EMPTY_HOST_CONFIG, {
      projectId: "a",
      maxPermission: "edit",
      shell: "powershell",
    });
    config = withShare(config, { projectId: "b", maxPermission: "edit", shell: "powershell" });
    config = withShare(config, { projectId: "a", maxPermission: "yolo", shell: "cmd" });
    expect(config.shares.map((s) => `${s.projectId}:${s.maxPermission}`)).toEqual([
      "a:yolo",
      "b:edit",
    ]);
    expect(() => withPort(config, 80)).toThrow();
    expect(withPort(config, 50000).port).toBe(50000);
  });
});

describe("A 端配置", () => {
  const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
  const device = {
    deviceId: PEER_ID,
    name: "B",
    hostKey: key,
    fingerprint: fingerprintOf(key) ?? "",
    host: "192.168.1.9",
    port: 47210,
    addedAt: 1,
  };

  it("连远程项目（七-1 一对一）：名字不能空；一个项目只连一个远程项目，一个远程项目只连一个项目；移除设备连同工作区", () => {
    let config = withDevice(EMPTY_CLIENT_CONFIG, device);
    const first = addWorkspace(
      config,
      { projectId: "a1", deviceId: PEER_ID, remoteProjectId: "b1", label: "后端" },
      () => "w1",
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    config = first.config;
    expect(
      addWorkspace(config, {
        projectId: "a2",
        deviceId: PEER_ID,
        remoteProjectId: "b2",
        label: " ",
      }).ok,
    ).toBe(false);
    // a1 已经连着 b1，不能再连 b2
    expect(
      addWorkspace(config, {
        projectId: "a1",
        deviceId: PEER_ID,
        remoteProjectId: "b2",
        label: "x",
      }),
    ).toEqual({
      ok: false,
      error: "这个项目已经连着一个远程项目了：一个项目只能连一个远程项目，先把原来的断开",
    });
    // b1 已经连在 a1 上，a2 不能再连 b1
    expect(
      addWorkspace(config, {
        projectId: "a2",
        deviceId: PEER_ID,
        remoteProjectId: "b1",
        label: "x",
      }),
    ).toEqual({
      ok: false,
      error: "这个远程项目已经连在本机另一个项目上了：一个远程项目只能连一个项目，先把那边的断开",
    });
    // 别的项目连别的远程项目可以
    expect(
      addWorkspace(config, {
        projectId: "a2",
        deviceId: PEER_ID,
        remoteProjectId: "b2",
        label: "后端",
      }).ok,
    ).toBe(true);
    expect(
      addWorkspace(config, {
        projectId: "a3",
        deviceId: "11111111-2222",
        remoteProjectId: "b3",
        label: "x",
      }).ok,
    ).toBe(false);
    expect(withoutDevice(config, PEER_ID)).toEqual(EMPTY_CLIENT_CONFIG);
  });

  it("旧配置里一个项目挂了好几个工作区：读的时候只留第一个（一对一）", () => {
    const text = JSON.stringify({
      devices: [device],
      workspaces: [
        { id: "w1", projectId: "a", deviceId: PEER_ID, remoteProjectId: "b", label: "后端" },
        { id: "w2", projectId: "a", deviceId: PEER_ID, remoteProjectId: "c", label: "文档" },
        { id: "w3", projectId: "z", deviceId: PEER_ID, remoteProjectId: "b", label: "又挂一次" },
        { id: "w4", projectId: "z", deviceId: PEER_ID, remoteProjectId: "d", label: "别的" },
      ],
    });
    expect(parseClientConfig(text).workspaces.map((w) => w.id)).toEqual(["w1", "w4"]);
  });

  it("B 端：一个开放项目只给一台电脑；后给的拿走；旧配置留给最近配对的那台", () => {
    const share = (projectId: string) => ({
      projectId,
      maxPermission: "edit-exec" as const,
      shell: "powershell" as const,
    });
    const peer = (deviceId: string, pairedAt: number, projectIds: string[]) => ({
      deviceId,
      name: deviceId.slice(0, 4),
      publicKey: generateEd25519KeyPair().publicKey,
      fingerprint: "f",
      pairedAt,
      projectIds,
    });
    const X = "aaaaaaaa-0000-4000-8000-000000000001";
    const Y = "aaaaaaaa-0000-4000-8000-000000000002";
    let config = withShare(withShare(EMPTY_HOST_CONFIG, share("p1")), share("p2"));
    config = withPeer(config, peer(X, 1, ["p1"]));
    config = withPeer(config, peer(Y, 2, ["p1", "p2"]));
    expect(projectOwner(config, "p1")?.deviceId).toBe(Y);
    expect(config.peers.find((p) => p.deviceId === X)?.projectIds).toEqual([]);
    config = withPeerProjects(config, X, ["p2"]);
    expect(projectOwner(config, "p2")?.deviceId).toBe(X);
    expect(config.peers.find((p) => p.deviceId === Y)?.projectIds).toEqual(["p1"]);
    // 旧配置：同一个项目给了两台，留给最近配对的
    const old = JSON.stringify({
      ...config,
      peers: [
        { ...peer(X, 5, ["p1"]), fingerprint: undefined },
        { ...peer(Y, 3, ["p1"]), fingerprint: undefined },
      ],
    });
    const parsed = parseHostConfig(old);
    expect(projectOwner(parsed, "p1")?.deviceId).toBe(X);
    expect(parsed.peers.find((p) => p.deviceId === Y)?.projectIds).toEqual([]);
  });

  it("读回时丢掉挂在不存在设备上的工作区", () => {
    const text = JSON.stringify({
      devices: [device],
      workspaces: [
        { id: "w1", projectId: "a", deviceId: PEER_ID, remoteProjectId: "b", label: "后端" },
        {
          id: "w2",
          projectId: "a",
          deviceId: "99999999-0000",
          remoteProjectId: "b",
          label: "别的",
        },
      ],
    });
    expect(parseClientConfig(text).workspaces.map((w) => w.id)).toEqual(["w1"]);
  });
});

describe("请求格式", () => {
  const caller = { permission: "edit-exec" as const, windowId: "w1" };

  it("编码再解析得回原样", () => {
    const request = {
      op: "shell.exec" as const,
      projectId: "p",
      command: "dir",
      waitSec: 10,
      caller,
    };
    const parsed = parseRemoteRequest(encodeRemoteRequest(request));
    expect(parsed).toEqual({ ok: true, request });
  });

  it("版本不对、不是 JSON、缺字段、不认识的操作、等待时间越界", () => {
    expect(parseRemoteRequest("x").ok).toBe(false);
    expect(parseRemoteRequest(JSON.stringify({ v: 2, op: "hello" })).ok).toBe(false);
    expect(
      parseRemoteRequest(JSON.stringify({ v: 1, op: "shell.exec", projectId: "p", command: "x" }))
        .ok,
    ).toBe(false);
    expect(
      parseRemoteRequest(
        JSON.stringify({ v: 1, op: "shell.exec", projectId: "p", command: " ", caller }),
      ).ok,
    ).toBe(false);
    expect(parseRemoteRequest(JSON.stringify({ v: 1, op: "rm", projectId: "p", caller })).ok).toBe(
      false,
    );
    expect(
      parseRemoteRequest(
        JSON.stringify({
          v: 1,
          op: "shell.exec",
          projectId: "p",
          command: "x",
          caller: { permission: "god" },
        }),
      ).ok,
    ).toBe(false);
    const wait = parseRemoteRequest(
      JSON.stringify({ v: 1, op: "shell.poll", projectId: "p", waitSec: 9999, caller }),
    );
    expect(wait.ok && wait.request.op === "shell.poll" && wait.request.waitSec).toBe(120);
  });

  it("写文件超过 2 MB 拒绝", () => {
    const big = Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64");
    expect(
      parseRemoteRequest(
        JSON.stringify({
          v: 1,
          op: "fs.write",
          projectId: "p",
          path: "a",
          contentBase64: big,
          caller,
        }),
      ).ok,
    ).toBe(false);
  });

  it("没写入的身份文件被手改坏了也能读（当没有）", async () => {
    const dir = tempDir();
    const file = join(dir, "identity.json");
    writeFileSync(file, "{坏");
    const identity = await loadOrCreateIdentity({ file, vault: memoryVault(), now: () => 1 });
    expect(identity.deviceId).toMatch(/[0-9a-f-]{36}/);
  });
});

describe("沙盒状态", () => {
  it("没账户、版本不对、装好了、读不出", async () => {
    const { parseUserStatus } = await import("../src/main/remote/sandbox-admin");
    expect(parseUserStatus(JSON.stringify({ user: { exists: false } })).state).toBe(
      "not-installed",
    );
    expect(
      parseUserStatus(JSON.stringify({ setup_version: 2, user: { exists: true } })).state,
    ).toBe("outdated");
    expect(
      parseUserStatus(JSON.stringify({ setup_version: 3, user: { exists: true } })).state,
    ).toBe("installed");
    expect(parseUserStatus("坏").state).toBe("unknown");
  });
});
