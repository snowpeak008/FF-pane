/**
 * 七-3 第 2 步（docs/远程多平台与联机方式计划.md §18）：B 报地址列表，A 记下。
 */

import type { NetworkInterfaceInfo } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { pairWithDevice } from "../src/main/remote/client";
import {
  EMPTY_CLIENT_CONFIG,
  type KnownDevice,
  parseClientConfig,
  withDevice,
  withDeviceAddresses,
} from "../src/main/remote/client-config";
import {
  HOST_ADDRESSES_MAX,
  type HostAddress,
  localAddresses,
  parseHostAddresses,
  sameAddresses,
} from "../src/main/remote/host-addresses";
import {
  EMPTY_HOST_CONFIG,
  type HostConfig,
  withPeer,
  withShare,
} from "../src/main/remote/host-config";
import { createHostHandler } from "../src/main/remote/host-handler";
import { type HostServerHandle, startHostServer } from "../src/main/remote/host-server";
import { fingerprintOf } from "../src/main/remote/identity";
import { PairingCodes } from "../src/main/remote/pairing";
import { generateEd25519KeyPair } from "../src/main/remote/ssh2-lib";

function nic(address: string, internal = false): NetworkInterfaceInfo {
  const v6 = address.includes(":");
  return {
    address,
    netmask: v6 ? "ffff:ffff:ffff:ffff::" : "255.255.255.0",
    family: v6 ? "IPv6" : "IPv4",
    mac: "00:00:00:00:00:00",
    internal,
    cidr: null,
    ...(v6 ? { scopeid: 0 } : {}),
  } as NetworkInterfaceInfo;
}

const NICS = {
  lo: [nic("127.0.0.1", true), nic("::1", true)],
  wifi: [nic("192.168.1.20"), nic("fe80::1234"), nic("2408:8000::20"), nic("fd00::20")],
  tailscale: [nic("100.88.1.2")],
  modem: [nic("36.110.1.2")],
};

describe("B 的地址列表", () => {
  it("没开公网：只报局域网和 Tailscale，不报本机、链路本地、公网", () => {
    expect(localAddresses(NICS, { port: 47210, publicEnabled: false })).toEqual([
      { host: "192.168.1.20", port: 47210, kind: "lan", source: "nic" },
      { host: "fd00::20", port: 47210, kind: "lan", source: "nic" },
      { host: "100.88.1.2", port: 47210, kind: "vpn", source: "nic" },
    ]);
  });

  it("开了公网：再报网卡上的公网地址、填的地址（对外端口可以不同）、UPnP 给的", () => {
    const list = localAddresses(NICS, {
      port: 47210,
      publicEnabled: true,
      publicHost: "b.example.com",
      publicPort: 443,
      upnp: { host: "36.110.9.9", port: 47210 },
    });
    expect(list.filter((a) => a.kind === "public")).toEqual([
      { host: "36.110.1.2", port: 47210, kind: "public", source: "nic" },
      { host: "2408:8000::20", port: 47210, kind: "public", source: "nic" },
      { host: "b.example.com", port: 443, kind: "public", source: "manual" },
      { host: "36.110.9.9", port: 47210, kind: "public", source: "upnp" },
    ]);
    // 局域网排在前面
    expect(list[0]?.kind).toBe("lan");
  });

  it("真网卡排在虚拟网卡（WSL、Hyper-V、代理软件）前面；家用网段 192.168 → 10 → 172 排序；保留段不报", () => {
    const list = localAddresses(
      {
        "vEthernet (WSL)": [nic("172.25.80.1")],
        Meta: [nic("198.18.0.1")],
        docker0: [nic("10.88.0.1")],
        以太网: [nic("172.16.5.9")],
        WLAN: [nic("10.1.2.3"), nic("192.168.1.2")],
      },
      { port: 47210, publicEnabled: true },
    );
    expect(list.map((a) => a.host)).toEqual([
      "192.168.1.2",
      "10.1.2.3",
      "172.16.5.9",
      "10.88.0.1",
      "172.25.80.1",
    ]);
  });

  it("填的地址没写对外端口就用本机端口；重复的只报一次；最多报 16 个", () => {
    const many = {
      vm: Array.from({ length: 30 }, (_, i) => nic(`10.0.${i}.1`)),
      dup: [nic("10.0.0.1")],
    };
    const list = localAddresses(many, {
      port: 50000,
      publicEnabled: true,
      publicHost: "1.2.3.4",
    });
    expect(list).toHaveLength(HOST_ADDRESSES_MAX);
    expect(new Set(list.map((a) => a.host)).size).toBe(list.length);
    const manual = localAddresses({}, { port: 50000, publicEnabled: true, publicHost: "1.2.3.4" });
    expect(manual).toEqual([{ host: "1.2.3.4", port: 50000, kind: "public", source: "manual" }]);
  });

  it("A 读的时候：认不出的条目丢掉，旧版不报是 undefined", () => {
    expect(parseHostAddresses(undefined)).toBeUndefined();
    expect(parseHostAddresses("x")).toBeUndefined();
    expect(
      parseHostAddresses([
        { host: "192.168.1.20", port: 47210, kind: "lan", source: "nic" },
        { host: "192.168.1.20", port: 47210, kind: "lan" },
        { host: "bad host", port: 47210, kind: "lan" },
        { host: "1.2.3.4", port: 0, kind: "public" },
        { host: "1.2.3.4", port: 22, kind: "moon" },
        { host: "b.example.com", port: 443, kind: "public", source: "manual" },
        { host: "1.1.1.1", port: 443, kind: "public", source: "evil" },
        null,
      ]),
    ).toEqual([
      { host: "192.168.1.20", port: 47210, kind: "lan", source: "nic" },
      { host: "b.example.com", port: 443, kind: "public", source: "manual" },
      { host: "1.1.1.1", port: 443, kind: "public", source: "nic" },
    ]);
    const long = Array.from({ length: 100 }, (_, i) => ({
      host: `10.0.0.${i}`,
      port: 47210,
      kind: "lan",
    }));
    expect(parseHostAddresses(long)).toHaveLength(HOST_ADDRESSES_MAX);
  });

  it("A 存在设备上，读回来一样", () => {
    const hostKey = generateEd25519KeyPair().publicKey;
    const device: KnownDevice = {
      deviceId: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb",
      name: "B",
      hostKey,
      fingerprint: fingerprintOf(hostKey) ?? "",
      host: "192.168.1.20",
      port: 47210,
      addedAt: 1,
    };
    const addresses: HostAddress[] = [
      { host: "192.168.1.20", port: 47210, kind: "lan", source: "nic" },
      { host: "b.example.com", port: 443, kind: "public", source: "manual" },
    ];
    const config = withDeviceAddresses(
      withDevice(EMPTY_CLIENT_CONFIG, device),
      device.deviceId,
      addresses,
    );
    const round = parseClientConfig(JSON.stringify(config));
    expect(round.devices[0]?.addresses).toEqual(addresses);
    expect(sameAddresses(round.devices[0]?.addresses, addresses)).toBe(true);
    expect(sameAddresses(addresses, addresses.slice(0, 1))).toBe(false);
    expect(sameAddresses(undefined, undefined)).toBe(true);
  });
});

const servers: HostServerHandle[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
});

describe("打招呼时报地址", () => {
  it("B 的 hello 回复带地址列表", async () => {
    const hostKeys = generateEd25519KeyPair();
    let config: HostConfig = withShare(EMPTY_HOST_CONFIG, {
      projectId: "p1",
      maxPermission: "edit-exec",
      shell: "powershell",
    });
    const list: HostAddress[] = [{ host: "192.168.1.20", port: 47210, kind: "lan", source: "nic" }];
    const handle = createHostHandler({
      readConfig: async () => config,
      updatePeerName: async () => {},
      listProjects: async () => [{ id: "p1", name: "后端", rootPath: "C:/b/p1" }],
      self: () => ({ deviceId: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb", name: "B" }),
      isPaused: () => false,
      now: () => 1000,
      addresses: () => list,
    });
    const pairing = new PairingCodes(() => 1000);
    const server = await startHostServer(
      { port: 0, host: "127.0.0.1" },
      {
        hostKey: hostKeys.privateKey,
        readConfig: async () => config,
        pairing,
        onPaired: async (event) => {
          config = withPeer(config, { ...event, name: "?", pairedAt: 1000 });
          return config.peers.find((p) => p.deviceId === event.deviceId);
        },
        handle,
      },
    );
    servers.push(server);
    const { code } = pairing.create(["p1"]);
    const { response } = await pairWithDevice(
      { host: "127.0.0.1", port: server.port },
      {
        deviceId: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
        privateKey: generateEd25519KeyPair().privateKey,
      },
      { expectedHostKey: hostKeys.publicKey, code, myName: "A" },
    );
    if (!response.ok) {
      throw new Error(response.error);
    }
    expect(parseHostAddresses(response["addresses"])).toEqual(list);
  });
});
