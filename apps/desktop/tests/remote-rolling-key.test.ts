/**
 * 七-1 第 3 步：共享密钥、30 秒滚动密钥和时间戳（docs/远程多平台与联机方式计划.md §4.3）。
 * 纯函数单测 + 真的走一遍 SSH：配对时拿到共享密钥、带密钥的请求放行、时间差太多说清楚、
 * 时间往回走拒绝、共享密钥只在配对那条连接上给一次。
 */

import { afterEach, describe, expect, it } from "vitest";
import { openConnection, pairWithDevice, sendRequest } from "../src/main/remote/client";
import {
  EMPTY_HOST_CONFIG,
  type HostConfig,
  withPeer,
  withPeerFeatures,
  withShare,
} from "../src/main/remote/host-config";
import { createHostHandler } from "../src/main/remote/host-handler";
import { type HostServerHandle, startHostServer } from "../src/main/remote/host-server";
import { PairingCodes } from "../src/main/remote/pairing";
import {
  DEFAULT_LOCAL_FEATURES,
  encodePairSecretRequest,
  encodeRemoteRequest,
  featureFields,
  isPairSecretRequest,
  parseRemoteRequest,
} from "../src/main/remote/protocol";
import {
  CLOCK_SKEW_MAX_MS,
  checkRequestAuth,
  isPairSecret,
  newPairSecret,
  parseRequestAuth,
  ROLLING_STEP_MS,
  rollingKey,
  signRequest,
} from "../src/main/remote/rolling-key";
import { generateEd25519KeyPair } from "../src/main/remote/ssh2-lib";

describe("滚动密钥（纯函数）", () => {
  const secret = newPairSecret();

  it("共享密钥是 32 字节的 base64；别的不认", () => {
    expect(isPairSecret(secret)).toBe(true);
    expect(isPairSecret("abc")).toBe(false);
    expect(isPairSecret(undefined)).toBe(false);
  });

  it("同一段（30 秒）里密钥不变，换一段就变；换个共享密钥也变", () => {
    const at = 10 * ROLLING_STEP_MS;
    expect(rollingKey(secret, at)).toBe(rollingKey(secret, at + ROLLING_STEP_MS - 1));
    expect(rollingKey(secret, at)).not.toBe(rollingKey(secret, at + ROLLING_STEP_MS));
    expect(rollingKey(secret, at)).not.toBe(rollingKey(newPairSecret(), at));
    expect(rollingKey(secret, at)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("时间差不超过 90 秒、密钥对、时间不往回走才放行", () => {
    const now = 1_000_000_000;
    expect(checkRequestAuth(secret, signRequest(secret, now - 60_000), now, 0)).toEqual({
      ok: true,
    });
    expect(checkRequestAuth(secret, signRequest(secret, now + 89_000), now, 0).ok).toBe(true);
    // 时间往回走
    // 几个请求一起发、先签的后到：差一点放行
    expect(checkRequestAuth(secret, signRequest(secret, now), now, now + 5_000)).toEqual({
      ok: true,
    });
    expect(checkRequestAuth(secret, signRequest(secret, now), now, now + 31_000)).toMatchObject({
      ok: false,
      code: "denied",
    });
    // 别的共享密钥算的
    expect(checkRequestAuth(secret, signRequest(newPairSecret(), now), now, 0)).toMatchObject({
      ok: false,
      code: "denied",
    });
    // 密钥是别的时间段的
    expect(
      checkRequestAuth(secret, { ts: now, rk: rollingKey(secret, now - ROLLING_STEP_MS) }, now, 0),
    ).toMatchObject({ ok: false, code: "denied" });
  });

  it("时间差超过 90 秒：写清楚差了几秒、要打开自动设置时间", () => {
    const now = 1_000_000_000;
    const check = checkRequestAuth(secret, signRequest(secret, now - 3 * 60_000), now, 0);
    expect(check).toEqual({
      ok: false,
      code: "clock",
      error: `两台电脑的时间差了 180 秒（最多差 ${CLOCK_SKEW_MAX_MS / 1000} 秒），把两台电脑的「自动设置时间」都打开`,
    });
  });

  it("请求里的认人信息：样子不对的当没带", () => {
    expect(parseRequestAuth({ ts: 5, rk: "0123456789abcdef" })).toEqual({
      ts: 5,
      rk: "0123456789abcdef",
    });
    expect(parseRequestAuth({ ts: 5, rk: "XYZ" })).toBeUndefined();
    expect(parseRequestAuth({ ts: -1, rk: "0123456789abcdef" })).toBeUndefined();
    expect(parseRequestAuth(undefined)).toBeUndefined();
  });

  it("请求带上认人信息，解析回来一样；要共享密钥的请求单独认", () => {
    const auth = signRequest(secret, 123_456);
    const parsed = parseRemoteRequest(encodeRemoteRequest({ op: "hello", name: "A" }, auth));
    expect(parsed.ok && parsed.auth).toEqual(auth);
    expect(isPairSecretRequest(encodePairSecretRequest())).toBe(true);
    expect(isPairSecretRequest(encodeRemoteRequest({ op: "hello", name: "A" }))).toBe(false);
  });
});

const A_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const B_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const servers: HostServerHandle[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
});

/** B：和 RemoteService 一样的做法（配对时生成共享密钥；每个请求核对时间和密钥）。 */
async function setupHost(legacyPeerKey?: string) {
  const hostKeys = generateEd25519KeyPair();
  let config: HostConfig = withShare(EMPTY_HOST_CONFIG, {
    projectId: "p1",
    maxPermission: "edit-exec",
    shell: "powershell",
  });
  if (legacyPeerKey !== undefined) {
    // 2.3.0 以前配对的：登记了钥匙，没有共享密钥
    config = withPeer(config, {
      deviceId: A_ID,
      name: "A",
      publicKey: legacyPeerKey,
      fingerprint: "f",
      pairedAt: 1,
      projectIds: ["p1"],
    });
  }
  let now = 1_000_000_000;
  const secrets = new Map<string, string>();
  const pairing = new PairingCodes(() => now);
  const handle = createHostHandler({
    readConfig: async () => config,
    updatePeerName: async () => {},
    updatePeerFeatures: async (deviceId, features, featureVersions) => {
      config = withPeerFeatures(config, deviceId, features, featureVersions);
    },
    listProjects: async () => [{ id: "p1", name: "后端", rootPath: "C:/b/p1" }],
    self: () => ({ deviceId: B_ID, name: "B 电脑" }),
    isPaused: () => false,
    now: () => now,
  });
  const server = await startHostServer(
    { port: 0, host: "127.0.0.1" },
    {
      hostKey: hostKeys.privateKey,
      readConfig: async () => config,
      pairing,
      onPaired: async (event) => {
        secrets.set(event.deviceId, newPairSecret());
        config = withPeer(config, { ...event, name: "?", pairedAt: now });
        return config.peers.find((p) => p.deviceId === event.deviceId);
      },
      handle,
      pairSecret: async (deviceId) => secrets.get(deviceId),
      checkAuth: async (peer, request, auth, lastTs) => {
        if (auth === undefined) {
          return request.op === "hello"
            ? undefined
            : { ok: false, code: "denied", error: "请求没带滚动密钥" };
        }
        const secret = secrets.get(peer.deviceId);
        if (secret === undefined) {
          return { ok: false, code: "denied", error: "没有共享密钥" };
        }
        const check = checkRequestAuth(secret, auth, now, lastTs);
        return check.ok ? undefined : { ok: false, code: check.code, error: check.error };
      },
    },
  );
  servers.push(server);
  return {
    server,
    hostKey: hostKeys.publicKey,
    pairing,
    secrets,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("真的走一遍：配对拿共享密钥、每个请求带滚动密钥", () => {
  const caller = { permission: "read-only" as const };

  it("配对时拿到和 B 一样的共享密钥；带密钥的请求放行，不带的拒绝", async () => {
    const host = await setupHost();
    const a = generateEd25519KeyPair();
    const { code } = host.pairing.create(["p1"]);
    const target = { host: "127.0.0.1", port: host.server.port };
    const paired = await pairWithDevice(
      target,
      { deviceId: A_ID, privateKey: a.privateKey },
      {
        expectedHostKey: host.hostKey,
        code,
        myName: "A",
        features: featureFields(DEFAULT_LOCAL_FEATURES),
        now: host.now,
      },
    );
    expect(paired.response).toMatchObject({ ok: true, deviceId: B_ID });
    expect(paired.secret).toBe(host.secrets.get(A_ID));
    const secret = paired.secret as string;

    const client = await openConnection(
      target,
      { deviceId: A_ID, privateKey: a.privateKey },
      { expectedHostKey: host.hostKey },
    );
    try {
      const list = { op: "fs.list", projectId: "p1", path: ".", caller } as const;
      // 不带：拒绝
      expect(await sendRequest(client, list)).toMatchObject({ ok: false, code: "denied" });
      // 带：放行（走到处理那里，这里没有执行者所以回「还不支持」之类，但不是 denied）
      const signed = await sendRequest(client, list, 5000, signRequest(secret, host.now()));
      expect(signed).not.toMatchObject({ code: "denied" });
      // 同一连接上时间往回走：拒绝
      const back = await sendRequest(client, list, 5000, signRequest(secret, host.now() - 40_000));
      expect(back).toMatchObject({ ok: false, code: "denied" });
      // A 的时钟慢了 3 分钟：说清楚差了几秒
      const skewed = await sendRequest(
        client,
        list,
        5000,
        signRequest(secret, host.now() - 3 * 60_000),
      );
      expect(skewed).toMatchObject({ ok: false, code: "clock" });
      expect(skewed.ok ? "" : skewed.error).toContain("两台电脑的时间差了 180 秒");
      // 共享密钥只在配对那条连接上给：用钥匙登录的连接上要，拒绝
      const again = await new Promise<string>((resolve) => {
        client.exec("ffpane", (error, stream) => {
          if (error !== undefined) {
            resolve(String(error));
            return;
          }
          let text = "";
          stream.on("data", (chunk: Buffer) => {
            text += chunk.toString("utf8");
          });
          stream.on("close", () => resolve(text));
          stream.end(`${encodePairSecretRequest()}\n`);
        });
      });
      expect(again).toContain('"code":"denied"');
      expect(again).not.toContain(secret);
    } finally {
      client.end();
    }
  });
});

describe("旧配对重新配对（§4.3）", () => {
  it("以前配对过、没有共享密钥的电脑：B 正显示配对码时来连，要它用码，配上后拿到共享密钥", async () => {
    const a = generateEd25519KeyPair();
    const host = await setupHost(a.publicKey);
    const { code } = host.pairing.create(["p1"]);
    const paired = await pairWithDevice(
      { host: "127.0.0.1", port: host.server.port },
      { deviceId: A_ID, privateKey: a.privateKey },
      {
        expectedHostKey: host.hostKey,
        code,
        myName: "A",
        features: featureFields(DEFAULT_LOCAL_FEATURES),
        now: host.now,
      },
    );
    expect(paired.secret).toBeDefined();
    expect(paired.secret).toBe(host.secrets.get(A_ID));
  });
});
