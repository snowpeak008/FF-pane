/**
 * 远程主机第四期：经云服务器中转。
 * 用 ssh2 写一个假的服务器（只做反向转发和转发，像 OpenSSH 那样），A、B 都只连它：
 * B 开反向转发、A 经它核对指纹、配对、发请求；在假服务器上抓转发的数据，找不到明文。
 */

import { createServer, type Server as NetServer, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  openConnection,
  pairWithDevice,
  probeHostKey,
  sendRequest,
} from "../src/main/remote/client";
import {
  EMPTY_HOST_CONFIG,
  type HostConfig,
  withPeer,
  withPeerFeatures,
  withShare,
} from "../src/main/remote/host-config";
import { createHostHandler } from "../src/main/remote/host-handler";
import type { ConnectionOrigin } from "../src/main/remote/host-server";
import { startHostServer } from "../src/main/remote/host-server";
import { fingerprintOf } from "../src/main/remote/identity";
import { PairingCodes } from "../src/main/remote/pairing";
import { DEFAULT_LOCAL_FEATURES, featureFields } from "../src/main/remote/protocol";
import {
  defaultListenPort,
  openRelayTunnel,
  parseRelayConfig,
  type RelayConfig,
  RelayPublisher,
  relayServerScript,
} from "../src/main/remote/relay";
import {
  type Connection,
  generateEd25519KeyPair,
  Server,
  utils,
} from "../src/main/remote/ssh2-lib";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

const A_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const B_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

/** 假的云服务器：认钥匙登录，支持 tcpip-forward（反向转发）和 direct-tcpip（转发），记下经过的数据。 */
async function startFakeRelay(allowedKeys: readonly string[]) {
  const hostKeys = generateEd25519KeyPair();
  const captured: Buffer[] = [];
  const listeners: NetServer[] = [];
  const allowed = allowedKeys.map((k) => utils.parseKey(k));
  const server = new Server({ hostKeys: [hostKeys.privateKey] }, (client: Connection) => {
    client.on("authentication", (ctx) => {
      if (ctx.method !== "publickey") {
        ctx.reject(["publickey"]);
        return;
      }
      const match = allowed.find(
        (k) => !(k instanceof Error) && k.getPublicSSH().equals(ctx.key.data),
      );
      if (match === undefined || match instanceof Error) {
        ctx.reject();
        return;
      }
      if (
        ctx.signature !== undefined &&
        ctx.blob !== undefined &&
        match.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true
      ) {
        ctx.reject();
        return;
      }
      ctx.accept();
    });
    client.on("ready", () => {
      client.on("request", (accept, reject, name, info) => {
        if (name !== "tcpip-forward") {
          reject?.();
          return;
        }
        const { bindAddr, bindPort } = info as { bindAddr: string; bindPort: number };
        const listener = createServer((socket) => {
          client.forwardOut(
            bindAddr,
            bindPort,
            socket.remoteAddress ?? "127.0.0.1",
            socket.remotePort ?? 0,
            (error, channel) => {
              if (error !== undefined) {
                socket.destroy();
                return;
              }
              socket.on("data", (d: Buffer) => captured.push(Buffer.from(d)));
              channel.on("data", (d: Buffer) => captured.push(Buffer.from(d)));
              socket.pipe(channel).pipe(socket);
            },
          );
        });
        listener.listen(bindPort, "127.0.0.1", () => accept?.());
        listeners.push(listener);
      });
      client.on("tcpip", (accept, _reject, info) => {
        const channel = accept();
        const socket = new Socket();
        socket.connect(info.destPort, "127.0.0.1", () => {
          socket.pipe(channel).pipe(socket);
        });
        socket.on("error", () => channel.close());
      });
    });
    client.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const l of listeners) {
          l.close();
        }
        server.close(() => resolve());
      }),
  );
  const port = (server.address() as { port: number }).port;
  return { port, hostKey: hostKeys.publicKey, captured };
}

describe("服务器设置脚本和配置", () => {
  it("B 的钥匙只许开自己的端口；A 的只许连给定端口；不许登录开命令行", () => {
    const keys = generateEd25519KeyPair();
    const forB = relayServerScript({
      user: "ffpane",
      publicKey: keys.publicKey,
      deviceName: "B 电脑",
      listenPort: 41234,
    });
    expect(forB).toContain(
      'restrict,port-forwarding,permitlisten="127.0.0.1:41234",permitopen="none"',
    );
    expect(forB).toContain("useradd -m -s /usr/sbin/nologin");
    const forA = relayServerScript({
      user: "ffpane",
      publicKey: keys.publicKey,
      deviceName: "A",
      openPorts: [41234, 42000],
    });
    expect(forA).toContain(
      'permitlisten="none",permitopen="127.0.0.1:41234",permitopen="127.0.0.1:42000"',
    );
  });

  it("配置读回：坏值丢掉，端口按设备 ID 给默认值", () => {
    const config = parseRelayConfig(
      JSON.stringify({ host: "bad host", port: 99999, user: "Root!", publish: true }),
      B_ID,
    );
    expect(config.host).toBeUndefined();
    expect(config.port).toBe(22);
    expect(config.user).toBe("ffpane");
    expect(config.listenPort).toBe(defaultListenPort(B_ID));
    expect(config.listenPort).toBeGreaterThanOrEqual(41000);
    expect(config.listenPort).toBeLessThan(49000);
  });
});

describe("经假服务器中转", () => {
  it("B 开反向转发；A 经服务器核对指纹、配对、发请求；服务器上看不到明文", async () => {
    const aKeys = generateEd25519KeyPair();
    const bKeys = generateEd25519KeyPair();
    const relay = await startFakeRelay([aKeys.publicKey, bKeys.publicKey]);

    // ---- B：内置服务（这里不让它直接被连，只靠中转）----
    let config: HostConfig = withShare(EMPTY_HOST_CONFIG, {
      projectId: "p1",
      maxPermission: "edit",
      shell: "powershell",
    });
    const pairing = new PairingCodes(() => 1);
    const origins: ConnectionOrigin[] = [];
    const server = await startHostServer(
      { port: 0, host: "127.0.0.1" },
      {
        hostKey: bKeys.privateKey,
        readConfig: async () => config,
        pairing,
        onPaired: async (event) => {
          config = withPeer(config, { ...event, name: "A", pairedAt: 1 });
          return config.peers.find((p) => p.deviceId === event.deviceId);
        },
        handle: async (peer, request, origin) => {
          origins.push(origin);
          return createHostHandler({
            readConfig: async () => config,
            updatePeerName: async () => {},
            updatePeerFeatures: async (deviceId, features, featureVersions) => {
              config = withPeerFeatures(config, deviceId, features, featureVersions);
            },
            listProjects: async () => [{ id: "p1", name: "后端", rootPath: "C:/x" }],
            self: () => ({ deviceId: B_ID, name: "B 电脑" }),
            isPaused: () => false,
            now: () => 1,
            relayPort: () => listenPort,
          })(peer, request, origin);
        },
      },
    );
    cleanups.push(() => server.close());
    // 向系统要空端口；自己随机挑会挑到 Windows 保留的端口段（EACCES）
    const portProbe = createServer();
    await new Promise<void>((done) => portProbe.listen(0, "127.0.0.1", () => done()));
    const listenPort = (portProbe.address() as { port: number }).port;
    await new Promise<void>((done) => portProbe.close(() => done()));
    const relayConfig = (): RelayConfig & { host: string; hostKey: string } => ({
      v: 1,
      host: "127.0.0.1",
      port: relay.port,
      user: "ffpane",
      hostKey: relay.hostKey,
      publish: true,
      listenPort,
    });
    const states: string[] = [];
    const publisher = new RelayPublisher({
      config: async () => relayConfig(),
      privateKey: () => bKeys.privateKey,
      accept: (stream) => server.injectSocket(stream),
      log: () => {},
      onState: () => states.push(publisher.state),
    });
    cleanups.push(() => publisher.stop());
    publisher.start();
    await expect.poll(() => publisher.state, { timeout: 10_000 }).toBe("online");

    // ---- A：经服务器先只拿 B 的指纹 ----
    const probe = await probeHostKey({
      host: "relay",
      port: listenPort,
      sock: await openRelayTunnel(relayConfig(), aKeys.privateKey, listenPort),
    });
    expect(probe.fingerprint).toBe(fingerprintOf(bKeys.publicKey));

    // ---- 配对、再用钥匙连、发请求 ----
    const { code } = pairing.create(["p1"]);
    const { response: hello } = await pairWithDevice(
      {
        host: "relay",
        port: listenPort,
        sock: await openRelayTunnel(relayConfig(), aKeys.privateKey, listenPort),
      },
      { deviceId: A_ID, privateKey: aKeys.privateKey },
      {
        expectedHostKey: bKeys.publicKey,
        code,
        myName: "A",
        features: featureFields(DEFAULT_LOCAL_FEATURES),
      },
    );
    expect(hello).toMatchObject({ ok: true, deviceId: B_ID, relayPort: listenPort });
    const client = await openConnection(
      {
        host: "relay",
        port: listenPort,
        sock: await openRelayTunnel(relayConfig(), aKeys.privateKey, listenPort),
      },
      { deviceId: A_ID, privateKey: aKeys.privateKey },
      { expectedHostKey: bKeys.publicKey },
    );
    cleanups.push(() => {
      client.end();
    });
    const secret = "SECRET_COMMAND_TEXT_12345";
    const response = await sendRequest(client, {
      op: "fs.list",
      projectId: "p1",
      path: secret,
      caller: { permission: "edit" },
    });
    expect(response.ok).toBe(false);
    expect(origins.every((o) => o === "relay")).toBe(true);
    expect(origins.length).toBeGreaterThan(0);

    // 服务器上转发的数据里找不到明文
    const all = Buffer.concat(relay.captured);
    expect(all.length).toBeGreaterThan(1000);
    expect(all.includes(Buffer.from(secret))).toBe(false);
    expect(all.includes(Buffer.from('"op":"hello"'))).toBe(false);
    expect(states).toContain("online");
  }, 60_000);

  it("服务器的钥匙和记下的不一样：拒绝连接", async () => {
    const aKeys = generateEd25519KeyPair();
    const relay = await startFakeRelay([aKeys.publicKey]);
    await expect(
      openRelayTunnel(
        {
          v: 1,
          host: "127.0.0.1",
          port: relay.port,
          user: "ffpane",
          hostKey: generateEd25519KeyPair().publicKey,
          publish: false,
          listenPort: 41000,
        },
        aKeys.privateKey,
        41000,
      ),
    ).rejects.toThrow("服务器的钥匙和记下的不一样");
  });
});
