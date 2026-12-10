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
  EMPTY_HOST_CONFIG,
  parseHostConfig,
  peerShares,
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
import { PAIRING_CODE_TTL_MS, PAIRING_MAX_TRIES, PairingCodes } from "../src/main/remote/pairing";
import { encodeRemoteRequest, parseRemoteRequest } from "../src/main/remote/protocol";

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
  it("本机、私有网段、链路本地可以；公网不行", () => {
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
    ]) {
      expect(isAllowedLanSource(ok), ok).toBe(true);
    }
    for (const bad of [
      "8.8.8.8",
      "172.32.0.1",
      "100.64.1.1",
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

describe("配对码", () => {
  it("6 位，对了就作废，只能用一次", () => {
    let now = 1000;
    const codes = new PairingCodes(
      () => now,
      () => 4321,
    );
    const view = codes.create(["p1", "p1", "p2"]);
    expect(view.code).toBe("004321");
    expect(view.projectIds).toEqual(["p1", "p2"]);
    expect(codes.tryCode("004321")).toEqual({ ok: true, projectIds: ["p1", "p2"] });
    expect(codes.tryCode("004321")).toEqual({ ok: false, reason: "none" });
    now += 1;
    expect(codes.current()).toBeUndefined();
  });

  it("5 分钟过期", () => {
    let now = 0;
    const codes = new PairingCodes(
      () => now,
      () => 1,
    );
    codes.create([]);
    now = PAIRING_CODE_TTL_MS;
    expect(codes.tryCode("000001")).toEqual({ ok: false, reason: "expired" });
  });

  it("错 5 次作废，作废后对的也不行", () => {
    const codes = new PairingCodes(
      () => 0,
      () => 777777,
    );
    codes.create([]);
    for (let i = 1; i < PAIRING_MAX_TRIES; i += 1) {
      expect(codes.tryCode("000000")).toEqual({ ok: false, reason: "wrong" });
      expect(codes.current()?.triesLeft).toBe(PAIRING_MAX_TRIES - i);
    }
    expect(codes.tryCode("000000")).toEqual({ ok: false, reason: "used-up" });
    expect(codes.tryCode("777777")).toEqual({ ok: false, reason: "none" });
  });

  it("再生成顶掉旧码", () => {
    let n = 1;
    const codes = new PairingCodes(
      () => 0,
      () => n++,
    );
    codes.create([]);
    codes.create([]);
    expect(codes.tryCode("000001").ok).toBe(false);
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
        shares: [{ projectId: "p1", maxPermission: "超级", shell: "bash" }, { projectId: "" }],
        peers: [{ deviceId: PEER_ID, publicKey: key, projectIds: ["p1", 3] }, { deviceId: "x y" }],
      }),
    );
    expect(config.enabled).toBe(true);
    expect(config.port).toBe(47210);
    expect(config.shares).toEqual([
      { projectId: "p1", maxPermission: "read-only", shell: "powershell" },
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

  it("挂工作区：名字不能空、不能重，同一个远程项目不重复挂；移除设备连同工作区", () => {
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
        projectId: "a1",
        deviceId: PEER_ID,
        remoteProjectId: "b2",
        label: " ",
      }).ok,
    ).toBe(false);
    expect(
      addWorkspace(config, {
        projectId: "a1",
        deviceId: PEER_ID,
        remoteProjectId: "b2",
        label: "后端",
      }).ok,
    ).toBe(false);
    expect(
      addWorkspace(config, {
        projectId: "a1",
        deviceId: PEER_ID,
        remoteProjectId: "b1",
        label: "别名",
      }).ok,
    ).toBe(false);
    expect(
      addWorkspace(config, {
        projectId: "a2",
        deviceId: PEER_ID,
        remoteProjectId: "b1",
        label: "后端",
      }).ok,
    ).toBe(true);
    expect(
      addWorkspace(config, {
        projectId: "a1",
        deviceId: "11111111-2222",
        remoteProjectId: "b1",
        label: "x",
      }).ok,
    ).toBe(false);
    expect(withoutDevice(config, PEER_ID)).toEqual(EMPTY_CLIENT_CONFIG);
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
