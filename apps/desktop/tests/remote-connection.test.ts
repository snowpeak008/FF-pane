/**
 * 远程主机第一期：真 ssh2 服务端 + 真 ssh2 客户端，走 127.0.0.1。
 * 覆盖：核对指纹、配对成功、码错作废、过期、用过作废、移除后连不上、钥匙变了拒绝、hello 只给开放的项目。
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  openConnection,
  pairWithDevice,
  probeHostKey,
  RemoteConnectError,
  RemoteDevicePool,
  sendRequest,
} from "../src/main/remote/client";
import type { KnownDevice } from "../src/main/remote/client-config";
import {
  EMPTY_HOST_CONFIG,
  type HostConfig,
  withoutPeer,
  withPeer,
  withPeerFeatures,
  withShare,
} from "../src/main/remote/host-config";
import { createHostHandler } from "../src/main/remote/host-handler";
import { type HostServerHandle, startHostServer } from "../src/main/remote/host-server";
import { fingerprintOf } from "../src/main/remote/identity";
import {
  PAIRING_ROTATE_MS,
  PAIRING_SOURCE_MAX_WRONG,
  PairingCodes,
} from "../src/main/remote/pairing";
import { DEFAULT_LOCAL_FEATURES, featureFields } from "../src/main/remote/protocol";
import { generateEd25519KeyPair } from "../src/main/remote/ssh2-lib";

const servers: HostServerHandle[] = [];
const pools: RemoteDevicePool[] = [];
afterEach(async () => {
  for (const pool of pools.splice(0)) {
    pool.close();
  }
  for (const server of servers.splice(0)) {
    await server.close();
  }
});

function keyPair(): { privateKey: string; publicKey: string } {
  return { ...generateEd25519KeyPair() };
}

const A_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const B_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

async function setupHost(options: { paused?: boolean } = {}) {
  const hostKeys = keyPair();
  let config: HostConfig = withShare(
    withShare(EMPTY_HOST_CONFIG, {
      projectId: "p1",
      maxPermission: "edit-exec",
      shell: "powershell",
    }),
    { projectId: "p2", maxPermission: "read-only", shell: "cmd" },
  );
  let now = 1000;
  const pairing = new PairingCodes(() => now);
  const projects = [
    { id: "p1", name: "后端", rootPath: "C:/b/p1" },
    { id: "p2", name: "文档", rootPath: "C:/b/p2" },
    { id: "p3", name: "私人", rootPath: "C:/b/p3" },
  ];
  const handle = createHostHandler({
    readConfig: async () => config,
    updatePeerName: async (deviceId, name) => {
      config = {
        ...config,
        peers: config.peers.map((p) => (p.deviceId === deviceId ? { ...p, name } : p)),
      };
    },
    updatePeerFeatures: async (deviceId, features, featureVersions) => {
      config = withPeerFeatures(config, deviceId, features, featureVersions);
    },
    listProjects: async () => projects,
    self: () => ({ deviceId: B_ID, name: "B 电脑" }),
    isPaused: () => options.paused === true,
    now: () => now,
  });
  const server = await startHostServer(
    { port: 0, host: "127.0.0.1" },
    {
      hostKey: hostKeys.privateKey,
      readConfig: async () => config,
      pairing,
      onPaired: async (event) => {
        config = withPeer(config, { ...event, name: "?", pairedAt: now });
        return config.peers.find((p) => p.deviceId === event.deviceId);
      },
      handle,
    },
  );
  servers.push(server);
  return {
    server,
    hostKey: hostKeys.publicKey,
    pairing,
    getConfig: () => config,
    setConfig: (next: HostConfig) => {
      config = next;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const target = (server: HostServerHandle) => ({ host: "127.0.0.1", port: server.port });

describe("配对", () => {
  it("先拿到 B 的指纹核对，再用码配对；之后不用码直接连，hello 只给开放给这台的项目", async () => {
    const host = await setupHost();
    const probed = await probeHostKey(target(host.server));
    expect(probed.hostKey).toBe(host.hostKey);
    expect(probed.fingerprint).toBe(fingerprintOf(host.hostKey));

    const a = keyPair();
    const { code } = host.pairing.create(["p1"]);
    const { response: hello } = await pairWithDevice(
      target(host.server),
      { deviceId: A_ID, privateKey: a.privateKey },
      {
        expectedHostKey: probed.hostKey,
        code,
        myName: "A 电脑",
        features: featureFields(DEFAULT_LOCAL_FEATURES),
      },
    );
    expect(hello).toMatchObject({
      ok: true,
      deviceId: B_ID,
      name: "B 电脑",
      paused: false,
      shares: [{ projectId: "p1", name: "后端", maxPermission: "edit-exec", shell: "powershell" }],
    });
    const peer = host.getConfig().peers[0];
    expect(peer).toMatchObject({ deviceId: A_ID, name: "A 电脑", projectIds: ["p1"] });
    expect(peer?.fingerprint).toBe(fingerprintOf(a.publicKey));

    // 码已作废，之后靠钥匙
    const client = await openConnection(
      target(host.server),
      { deviceId: A_ID, privateKey: a.privateKey },
      {
        expectedHostKey: probed.hostKey,
      },
    );
    expect((await sendRequest(client, { op: "hello", name: "A 电脑" })).ok).toBe(true);
    client.end();
  });

  it("码不对连不上；同一来源错满 5 次封掉，封着时对的码也不行", async () => {
    const host = await setupHost();
    const a = keyPair();
    const { code } = host.pairing.create(["p1"]);
    const wrong = code === "000000" ? "000001" : "000000";
    for (let i = 0; i < PAIRING_SOURCE_MAX_WRONG; i += 1) {
      await expect(
        pairWithDevice(
          target(host.server),
          { deviceId: A_ID, privateKey: a.privateKey },
          {
            expectedHostKey: host.hostKey,
            code: wrong,
            myName: "A",
          },
        ),
      ).rejects.toMatchObject({ kind: "denied" });
    }
    await expect(
      pairWithDevice(
        target(host.server),
        { deviceId: A_ID, privateKey: a.privateKey },
        {
          expectedHostKey: host.hostKey,
          code,
          myName: "A",
        },
      ),
    ).rejects.toBeInstanceOf(RemoteConnectError);
    expect(host.getConfig().peers).toEqual([]);
  });

  it("码换过两次就不认了（只认当前和上一个）", async () => {
    const host = await setupHost();
    const { code } = host.pairing.create(["p1"]);
    host.advance(2 * PAIRING_ROTATE_MS);
    await expect(
      pairWithDevice(
        target(host.server),
        { deviceId: A_ID, privateKey: keyPair().privateKey },
        {
          expectedHostKey: host.hostKey,
          code,
          myName: "A",
        },
      ),
    ).rejects.toMatchObject({ kind: "denied" });
  });

  it("B 的钥匙和登记的不一样：A 拒绝连接，不交码", async () => {
    const host = await setupHost();
    const { code } = host.pairing.create(["p1"]);
    await expect(
      pairWithDevice(
        target(host.server),
        { deviceId: A_ID, privateKey: keyPair().privateKey },
        {
          expectedHostKey: keyPair().publicKey,
          code,
          myName: "A",
        },
      ),
    ).rejects.toMatchObject({ kind: "key-mismatch" });
    // 码没被用掉
    expect(host.pairing.current()).toBeDefined();
  });
});

describe("连接池", () => {
  async function paired() {
    const host = await setupHost();
    const a = keyPair();
    const { code } = host.pairing.create(["p1", "p2"]);
    await pairWithDevice(
      target(host.server),
      { deviceId: A_ID, privateKey: a.privateKey },
      {
        expectedHostKey: host.hostKey,
        code,
        myName: "A",
        features: featureFields(DEFAULT_LOCAL_FEATURES),
      },
    );
    const device: KnownDevice = {
      deviceId: B_ID,
      name: "B",
      hostKey: host.hostKey,
      fingerprint: fingerprintOf(host.hostKey) ?? "",
      host: "127.0.0.1",
      port: host.server.port,
      addedAt: 1,
    };
    const pool = new RemoteDevicePool({
      identity: () => ({ deviceId: A_ID, privateKey: a.privateKey }),
      now: () => 1,
    });
    pools.push(pool);
    return { host, device, pool };
  }

  it("复用连接；B 移除这台后，已连着的请求被拒、断开后再也连不上", async () => {
    const { host, device, pool } = await paired();
    expect((await pool.request(device, { op: "hello", name: "A" })).ok).toBe(true);
    expect(pool.status(B_ID).state).toBe("online");
    expect(host.server.connectedPeers()).toEqual([A_ID]);

    host.setConfig(withoutPeer(host.getConfig(), A_ID));
    expect(await pool.request(device, { op: "hello", name: "A" })).toMatchObject({
      ok: false,
      code: "denied",
    });
    host.server.disconnectPeer(A_ID);
    await new Promise((r) => setTimeout(r, 100));
    expect(pool.status(B_ID).state).toBe("offline");
    const after = await pool.request(device, { op: "hello", name: "A" });
    expect(after.ok).toBe(false);
    expect(pool.status(B_ID).state).toBe("denied");
  });

  it("B 换了钥匙（重装）：连接池拒绝并标出来", async () => {
    const { device, pool } = await paired();
    const changed = { ...device, hostKey: keyPair().publicKey };
    const result = await pool.request(changed, { op: "hello", name: "A" });
    expect(result.ok).toBe(false);
    expect(pool.status(B_ID).state).toBe("key-mismatch");
  });

  it("没开放的项目、暂停、还不支持的操作，都有明确的回复", async () => {
    const { device, pool } = await paired();
    const caller = { permission: "edit-exec" as const };
    expect(
      await pool.request(device, { op: "fs.list", projectId: "p3", path: ".", caller }),
    ).toMatchObject({
      ok: false,
      code: "no-project",
    });
    expect(
      await pool.request(device, { op: "fs.list", projectId: "p1", path: ".", caller }),
    ).toMatchObject({
      ok: false,
      code: "failed",
    });
  });

  it("对方没开：说清楚连不上", async () => {
    const pool = new RemoteDevicePool({
      identity: () => ({ deviceId: A_ID, privateKey: keyPair().privateKey }),
      now: () => 1,
    });
    pools.push(pool);
    const device: KnownDevice = {
      deviceId: B_ID,
      name: "B",
      hostKey: keyPair().publicKey,
      fingerprint: "x",
      host: "127.0.0.1",
      port: 1,
      addedAt: 1,
    };
    const result = await pool.request(device, { op: "hello", name: "A" });
    expect(result).toMatchObject({ ok: false });
    expect(pool.status(B_ID).state).toBe("offline");
  });
});

describe("暂停", () => {
  it("B 暂停时，项目操作回「暂停了」", async () => {
    const host = await setupHost({ paused: true });
    const a = keyPair();
    const { code } = host.pairing.create(["p1"]);
    await pairWithDevice(
      target(host.server),
      { deviceId: A_ID, privateKey: a.privateKey },
      {
        expectedHostKey: host.hostKey,
        code,
        myName: "A",
        features: featureFields(DEFAULT_LOCAL_FEATURES),
      },
    );
    const client = await openConnection(
      target(host.server),
      { deviceId: A_ID, privateKey: a.privateKey },
      {
        expectedHostKey: host.hostKey,
      },
    );
    const hello = await sendRequest(client, {
      op: "hello",
      name: "A",
      ...featureFields(DEFAULT_LOCAL_FEATURES),
    });
    expect(hello).toMatchObject({ ok: true, paused: true });
    const result = await sendRequest(client, {
      op: "shell.exec",
      projectId: "p1",
      command: "dir",
      waitSec: 1,
      caller: { permission: "edit-exec" },
    });
    expect(result).toMatchObject({ ok: false, code: "paused" });
    client.end();
  });
});
