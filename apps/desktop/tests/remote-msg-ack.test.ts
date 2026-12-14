/**
 * 七-1 第 5 步：消息确认、每条消息只执行一次（docs/远程多平台与联机方式计划.md §7）。
 * - 消息账：同一个编号只执行一次、重启后还认得、跑到一半重启回「结果不明」、留 24 小时；
 * - A 端重发：一开始连不上马上回离线；断了用同一个编号重发；重发完还没确认就说「可能执行了」；
 * - 坏网：A、B 之间插一个随机断连接的代理（种子固定，能重现），1000 条命令每条只执行一次、顺序不乱；
 *   B 重启后旧编号重发不再执行。
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pairWithDevice, RemoteDevicePool } from "../src/main/remote/client";
import type { KnownDevice } from "../src/main/remote/client-config";
import {
  EMPTY_HOST_CONFIG,
  type HostConfig,
  parseHostConfig,
  withPeer,
  withPeerDisconnected,
  withPeerFeatures,
  withShare,
} from "../src/main/remote/host-config";
import { createHostHandler, DISCONNECTED_BY_OWNER } from "../src/main/remote/host-handler";
import { startHostServer } from "../src/main/remote/host-server";
import { MSG_KEEP_MS, MSG_LOST_MESSAGE, MsgLedger } from "../src/main/remote/msg-ledger";
import { PairingCodes } from "../src/main/remote/pairing";
import {
  DEFAULT_LOCAL_FEATURES,
  featureFields,
  type RemoteRequest,
  type RemoteResponse,
} from "../src/main/remote/protocol";
import { newMsgId, ReadHashes, sendReliably } from "../src/main/remote/reliable";
import { generateEd25519KeyPair } from "../src/main/remote/ssh2-lib";

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-msgack-"));
  dirs.push(dir);
  return join(dir, name);
}

const ok = (text: string): RemoteResponse => ({ ok: true, output: text });

describe("消息账", () => {
  it("同一个编号只执行一次；重发回当时的结果并说明没再执行", async () => {
    const ledger = await MsgLedger.open(tempFile("ledger.jsonl"), () => 1000);
    let runs = 0;
    const exec = async () => {
      runs += 1;
      return ok(`第 ${runs} 次`);
    };
    expect(await ledger.run("A:p1:1:aaaa", exec)).toEqual(ok("第 1 次"));
    const again = await ledger.run("A:p1:1:aaaa", exec);
    expect(runs).toBe(1);
    expect(again).toMatchObject({ ok: true, output: "第 1 次" });
    expect(again.notes?.[0]).toContain("之前已经执行过，这次没有再执行");
    expect(ledger.status("A:p1:1:aaaa")).toMatchObject({ state: "done" });
  });

  it("同一个编号同时来两次（第一次还在跑）：等同一次执行的结果", async () => {
    const ledger = await MsgLedger.open(tempFile("ledger.jsonl"));
    let runs = 0;
    let release: () => void = () => {};
    const exec = () =>
      new Promise<RemoteResponse>((resolve) => {
        runs += 1;
        release = () => resolve(ok("跑完了"));
      });
    const first = ledger.run("A:p1:2:bbbb", exec);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ledger.status("A:p1:2:bbbb")?.state).toBe("running");
    const second = ledger.run("A:p1:2:bbbb", exec);
    release();
    expect(await first).toEqual(ok("跑完了"));
    expect(await second).toMatchObject({ ok: true, output: "跑完了" });
    expect(runs).toBe(1);
  });

  it("B 重启后旧编号还认得；跑到一半重启的回「结果不明」，不再执行", async () => {
    const file = tempFile("ledger.jsonl");
    const before = await MsgLedger.open(file, () => 1000);
    await before.run("A:p1:3:cccc", async () => ok("重启前跑的"));
    await before.flush();
    // 假装重启前有一条刚开始跑
    writeFileSync(
      file,
      `${readFileSync(file, "utf8")}${JSON.stringify({ id: "A:p1:4:dddd", state: "running", at: 1000 })}\n`,
    );
    const after = await MsgLedger.open(file, () => 2000);
    let runs = 0;
    const exec = async () => {
      runs += 1;
      return ok("不该跑");
    };
    expect(await after.run("A:p1:3:cccc", exec)).toMatchObject({ output: "重启前跑的" });
    expect(await after.run("A:p1:4:dddd", exec)).toEqual({
      ok: false,
      code: "failed",
      error: MSG_LOST_MESSAGE,
    });
    expect(runs).toBe(0);
  });

  it("留 24 小时，之前的打开时去掉；坏行跳过", async () => {
    const file = tempFile("ledger.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ id: "old:1:1:aaaa", state: "done", at: 0, response: ok("旧") }),
        "{坏的一行",
        JSON.stringify({ id: "new:1:1:aaaa", state: "done", at: MSG_KEEP_MS, response: ok("新") }),
        "",
      ].join("\n"),
    );
    const ledger = await MsgLedger.open(file, () => MSG_KEEP_MS + 1);
    expect(ledger.status("old:1:1:aaaa")).toBeUndefined();
    expect(ledger.status("new:1:1:aaaa")?.state).toBe("done");
    expect(readFileSync(file, "utf8")).not.toContain("old:1:1:aaaa");
  });
});

describe("B 处理带编号的消息", () => {
  async function handlerWith(ledgerFile: string) {
    const peerKey = generateEd25519KeyPair();
    let config: HostConfig = withShare(EMPTY_HOST_CONFIG, {
      projectId: "p1",
      maxPermission: "edit-exec",
      shell: "powershell",
    });
    config = withPeer(config, {
      deviceId: A_ID,
      name: "A",
      publicKey: peerKey.publicKey,
      fingerprint: "f",
      pairedAt: 1,
      projectIds: ["p1"],
    });
    config = withPeerFeatures(config, A_ID, [...DEFAULT_LOCAL_FEATURES.features]);
    const ledger = await MsgLedger.open(ledgerFile);
    const executed: string[] = [];
    const handle = createHostHandler({
      ledger,
      readConfig: async () => config,
      updatePeerName: async () => {},
      listProjects: async () => [{ id: "p1", name: "后端", rootPath: "C:/b/p1" }],
      self: () => ({ deviceId: B_ID, name: "B" }),
      isPaused: () => false,
      now: () => Date.now(),
      execute: async (_approved, request) => {
        if (request.op === "shell.exec") {
          executed.push(request.command);
        }
        return { ok: true, output: "ok" };
      },
    });
    const peer = () => config.peers[0] as HostConfig["peers"][number];
    return { run: (request: RemoteRequest) => handle(peer(), request, "lan"), executed };
  }
  const caller = { permission: "edit-exec" as const };

  it("同一个编号来两次只执行一次；按编号查得到状态和当时的结果；没见过的编号说「没收到过」", async () => {
    const b = await handlerWith(tempFile("ledger.jsonl"));
    const exec = {
      op: "shell.exec",
      projectId: "p1",
      command: "dir",
      waitSec: 1,
      caller,
      msgId: "A:p1:1:abcd1234",
    } as const;
    await b.run(exec);
    const again = await b.run(exec);
    expect(b.executed).toEqual(["dir"]);
    expect(again.notes?.join("")).toContain("之前已经执行过");
    expect(
      await b.run({ op: "msg.status", projectId: "p1", msgId: "A:p1:1:abcd1234", caller }),
    ).toMatchObject({ ok: true, state: "done", result: { ok: true, output: "ok" } });
    expect(
      await b.run({ op: "msg.status", projectId: "p1", msgId: "A:p1:9:00000000", caller }),
    ).toMatchObject({ ok: true, state: "unknown" });
  });

  it("AI 又发了一次同样的命令（新编号）：照样执行，提醒它刚跑过", async () => {
    const b = await handlerWith(tempFile("ledger.jsonl"));
    const exec = (msgId: string) =>
      ({
        op: "shell.exec",
        projectId: "p1",
        command: "npm test",
        waitSec: 1,
        caller,
        msgId,
      }) as const;
    await b.run(exec("A:p1:1:aaaaaaaa"));
    const second = await b.run(exec("A:p1:2:bbbbbbbb"));
    expect(b.executed).toEqual(["npm test", "npm test"]);
    expect(second.notes?.join("")).toMatch(/这条命令 \d+ 秒前刚在这里跑过/);
  });
});

describe("A 端重发", () => {
  const exec: RemoteRequest = {
    op: "shell.exec",
    projectId: "p1",
    command: "dir",
    waitSec: 1,
    caller: { permission: "edit-exec" },
  };
  const fast = { delays: [1, 1, 1], sleep: async () => {} };

  it("一开始就连不上：马上回离线，不重发", async () => {
    let sends = 0;
    const result = await sendReliably(exec, {
      ...fast,
      send: async () => {
        sends += 1;
        return { ok: false, code: "offline", error: "连不上" };
      },
      reset: () => {},
      ack: true,
      makeMsgId: () => "A:p1:1:0000",
    });
    expect(result).toMatchObject({ ok: false, code: "offline" });
    expect(sends).toBe(1);
  });

  it("发了没等到回复：断开重连、用同一个编号重发，直到 B 回了", async () => {
    const seen: (string | undefined)[] = [];
    let resets = 0;
    const result = await sendReliably(exec, {
      ...fast,
      send: async (request) => {
        seen.push("msgId" in request ? request.msgId : undefined);
        return seen.length < 3
          ? { ok: false, code: "transport", error: "对方没回复就断了" }
          : ok("好了");
      },
      reset: () => {
        resets += 1;
      },
      ack: true,
      makeMsgId: () => "A:p1:7:abcd",
    });
    expect(result).toMatchObject({ ok: true, output: "好了", msgId: "A:p1:7:abcd" });
    expect(seen).toEqual(["A:p1:7:abcd", "A:p1:7:abcd", "A:p1:7:abcd"]);
    expect(resets).toBe(2);
  });

  it("重发完还没确认：告诉 AI 可能执行了也可能没执行，给编号；只读的不给编号", async () => {
    const result = await sendReliably(exec, {
      ...fast,
      send: async () => ({ ok: false, code: "transport", error: "断了" }),
      reset: () => {},
      ack: true,
      makeMsgId: () => "A:p1:8:ffff",
    });
    expect(result).toMatchObject({ ok: false, code: "unconfirmed" });
    expect(result.ok ? "" : result.error).toContain(
      "可能没执行，也可能执行了。消息编号 A:p1:8:ffff",
    );
    const reads: RemoteRequest[] = [];
    await sendReliably(
      { op: "fs.read", projectId: "p1", path: "a.txt", caller: { permission: "read-only" } },
      {
        ...fast,
        send: async (request) => {
          reads.push(request);
          return ok("x");
        },
        reset: () => {},
        ack: true,
        makeMsgId: () => "不该用",
      },
    );
    expect("msgId" in (reads[0] ?? {})).toBe(false);
  });

  it("对方是 2.2.x（不会 msg.ack）：不给编号", async () => {
    const sent: RemoteRequest[] = [];
    await sendReliably(exec, {
      ...fast,
      send: async (request) => {
        sent.push(request);
        return ok("x");
      },
      reset: () => {},
      ack: false,
      makeMsgId: () => "不该用",
    });
    expect("msgId" in (sent[0] ?? {})).toBe(false);
  });

  it("编号：设备 ID、通道、序号、随机数", () => {
    expect(newMsgId("aaaaaaaa-1111-4111", "proj-1", 42)).toMatch(
      /^aaaaaaaa1111:proj1:42:[0-9a-f]{8}$/,
    );
  });
});

/** 能重现的随机数（mulberry32）。 */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 坏网：A 连代理，代理转给 B。每转一块数据，按概率把这条连接整个掐断——
 * 可能掐在请求还没到 B 的时候，也可能掐在 B 回复回来的路上（请求到了、回复丢了）。
 */
async function chaosProxy(
  targetPort: number,
  random: () => number,
  dropChance: number,
): Promise<{ port: number; cuts: () => number; close: () => Promise<void> }> {
  let cuts = 0;
  const sockets = new Set<Socket>();
  const server: Server = createServer((client) => {
    const upstream = createConnection({ host: "127.0.0.1", port: targetPort });
    // 代理只是模拟断线，自己不攒小包（真的网络上路由器也不攒）
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    sockets.add(client);
    sockets.add(upstream);
    const cut = () => {
      cuts += 1;
      client.destroy();
      upstream.destroy();
    };
    const forward = (from: Socket, to: Socket) => {
      from.on("data", (chunk: Buffer) => {
        if (random() < dropChance) {
          cut();
          return;
        }
        to.write(chunk);
      });
    };
    forward(client, upstream);
    forward(upstream, client);
    const end = () => {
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
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    cuts: () => cuts,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        server.close(() => resolve());
      }),
  };
}

const A_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const B_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

/** B：真的 SSH 服务 + 消息账；执行者是假的，只记下执行了哪些命令。 */
async function setupHost(ledgerFile: string) {
  const hostKeys = generateEd25519KeyPair();
  let config: HostConfig = withShare(EMPTY_HOST_CONFIG, {
    projectId: "p1",
    maxPermission: "edit-exec",
    shell: "powershell",
  });
  const executed: string[] = [];
  const pairing = new PairingCodes(() => Date.now());
  const start = async (ledger: MsgLedger) =>
    startHostServer(
      { port: 0, host: "127.0.0.1" },
      {
        hostKey: hostKeys.privateKey,
        readConfig: async () => config,
        pairing,
        onPaired: async (event) => {
          config = withPeer(config, { ...event, name: "A", pairedAt: 1 });
          return config.peers.find((p) => p.deviceId === event.deviceId);
        },
        handle: createHostHandler({
          ledger,
          readConfig: async () => config,
          updatePeerName: async () => {},
          updatePeerFeatures: async (deviceId, features, featureVersions) => {
            config = withPeerFeatures(config, deviceId, features, featureVersions);
          },
          listProjects: async () => [{ id: "p1", name: "后端", rootPath: "C:/b/p1" }],
          self: () => ({ deviceId: B_ID, name: "B 电脑" }),
          isPaused: () => false,
          now: () => Date.now(),
          execute: async (_approved, request) => {
            if (request.op === "shell.exec") {
              executed.push(request.command);
              return { ok: true, status: "done", output: `ran ${request.command}`, next: 1 };
            }
            return { ok: true };
          },
        }),
      },
    );
  let ledger = await MsgLedger.open(ledgerFile);
  let server = await start(ledger);
  return {
    hostKey: hostKeys.publicKey,
    pairing,
    executed,
    port: () => server.port,
    /** 假装 B 的 FF-pane 重启：换一个服务、从磁盘重新读消息账（端口会变）。 */
    restart: async () => {
      await ledger.flush();
      await server.close();
      ledger = await MsgLedger.open(ledgerFile);
      server = await start(ledger);
    },
    close: async () => {
      await ledger.flush();
      await server.close();
    },
  };
}

/** 坏网下的一套 A、B：真的 SSH，A 经随机掐断连接的代理连 B。 */
async function chaosPair(options: {
  readonly seed: number;
  readonly dropChance: number;
  readonly delays: readonly number[];
}) {
  const host = await setupHost(tempFile("ledger.jsonl"));
  cleanups.push(() => host.close());
  const a = generateEd25519KeyPair();
  const { code } = host.pairing.create(["p1"]);
  await pairWithDevice(
    { host: "127.0.0.1", port: host.port() },
    { deviceId: A_ID, privateKey: a.privateKey },
    {
      expectedHostKey: host.hostKey,
      code,
      myName: "A",
      features: featureFields(DEFAULT_LOCAL_FEATURES),
    },
  );
  const proxy = await chaosProxy(host.port(), seeded(options.seed), options.dropChance);
  cleanups.push(() => proxy.close());
  const device: KnownDevice = {
    deviceId: B_ID,
    name: "B",
    hostKey: host.hostKey,
    fingerprint: "f",
    host: "127.0.0.1",
    port: proxy.port,
    addedAt: 1,
  };
  const pool = new RemoteDevicePool({
    identity: () => ({ deviceId: A_ID, privateKey: a.privateKey }),
    now: () => Date.now(),
  });
  cleanups.push(() => pool.close());
  let seq = 0;
  const reliable = (request: RemoteRequest) =>
    sendReliably(request, {
      // 一次请求花了 3 秒以上就记一笔（Linux 的 CI 上这两条跑超时，要看是不是断了没发现、干等到 5 秒）
      send: async (r) => {
        const started = Date.now();
        const response = await pool.request(device, r, 5000);
        const took = Date.now() - started;
        if (took > 3000) {
          console.warn(
            `[chaos] ${r.op} took ${took}ms: ${response.ok ? "ok" : `${response.code} ${response.error}`}`,
          );
        }
        return response;
      },
      reset: () => pool.disconnect(B_ID),
      ack: true,
      makeMsgId: () => newMsgId(A_ID, "p1", ++seq),
      delays: options.delays,
    });
  return { host, proxy, device, a, reliable };
}

const caller = { permission: "edit-exec" as const };

/**
 * 像 AI 一样一条一条发命令：
 * - 一开始就没连上（离线）：这条肯定没发出去，再发；
 * - 没等到确认（可能执行了）：按编号查，执行了就算了，没收到才重发。
 */
async function driveCommands(
  reliable: (request: RemoteRequest) => Promise<RemoteResponse>,
  count: number,
): Promise<{ readonly usedIds: readonly string[]; readonly unconfirmed: number }> {
  const usedIds: string[] = [];
  let unconfirmed = 0;
  for (let i = 0; i < count; i += 1) {
    const command = `cmd-${i}`;
    for (;;) {
      const response = await reliable({
        op: "shell.exec",
        projectId: "p1",
        command,
        waitSec: 1,
        caller,
      });
      if (response.ok) {
        usedIds.push(String(response["msgId"]));
        break;
      }
      if (response.code === "offline") {
        continue;
      }
      if (response.code === "unconfirmed") {
        unconfirmed += 1;
        const msgId = /消息编号 (\S+?)——/.exec(response.error)?.[1] ?? "";
        let state = "";
        for (;;) {
          const status = await reliable({ op: "msg.status", projectId: "p1", msgId, caller });
          if (status.ok) {
            state = String(status["state"]);
            break;
          }
          if (status.code !== "offline" && status.code !== "transport") {
            throw new Error(`按编号查失败：${JSON.stringify(status)}`);
          }
        }
        if (state === "done") {
          usedIds.push(msgId);
          break;
        }
        // 收到了还在跑：等一下再查（这里的假执行者马上就完，基本不会走到）
        if (state === "running" || state === "received") {
          await new Promise((resolve) => setTimeout(resolve, 20));
          continue;
        }
        // B 没收到过：当它没执行，重发（新编号）
        continue;
      }
      throw new Error(`意外的回复：${JSON.stringify(response)}`);
    }
  }
  return { usedIds, unconfirmed };
}

const expected = (count: number) => Array.from({ length: count }, (_, i) => `cmd-${i}`);

describe("坏网：每条消息只执行一次", () => {
  it("A、B 之间随机断连接：1000 条命令每条只执行一次、顺序不乱；B 重启后旧编号重发不再执行", {
    timeout: 240_000,
  }, async () => {
    const { host, proxy, device, a, reliable } = await chaosPair({
      seed: 20261212,
      dropChance: 0.02,
      delays: [5, 10, 20, 40, 80, 160, 320],
    });
    const { usedIds } = await driveCommands(reliable, 1000);
    // B 上每条命令正好执行了一次，顺序就是 A 发的顺序
    expect(host.executed).toEqual(expected(1000));
    // 代理真的掐断过很多次（不是一路顺风）
    expect(proxy.cuts()).toBeGreaterThan(50);

    // B 重启：用旧编号把前 100 条再发一遍，一条都不再执行
    await host.restart();
    const direct: KnownDevice = { ...device, port: host.port() };
    const pool = new RemoteDevicePool({
      identity: () => ({ deviceId: A_ID, privateKey: a.privateKey }),
      now: () => Date.now(),
    });
    cleanups.push(() => pool.close());
    for (let i = 0; i < 100; i += 1) {
      const response = await pool.request(direct, {
        op: "shell.exec",
        projectId: "p1",
        command: `cmd-${i}`,
        waitSec: 1,
        caller,
        msgId: usedIds[i] as string,
      });
      expect(response).toMatchObject({ ok: true, output: `ran cmd-${i}` });
    }
    expect(host.executed).toHaveLength(1000);
  });

  it("网很差、重发次数少：常常没等到确认，按编号查过再决定，200 条还是每条只执行一次", {
    timeout: 240_000,
  }, async () => {
    const { host, reliable } = await chaosPair({
      seed: 7,
      dropChance: 0.12,
      delays: [2, 4],
    });
    const { unconfirmed } = await driveCommands(reliable, 200);
    expect(host.executed).toEqual(expected(200));
    // 真的走到了「没等到确认 → 按编号查」这条路
    expect(unconfirmed).toBeGreaterThan(5);
  });
});

describe("B 的主人断开（§4.4）", () => {
  it("断开后这台的请求一律回「断开了」，连 hello 也是；只有人点了重新连接的 hello 放行并清掉", async () => {
    const peerKey = generateEd25519KeyPair();
    let config: HostConfig = withShare(EMPTY_HOST_CONFIG, {
      projectId: "p1",
      maxPermission: "edit-exec",
      shell: "powershell",
    });
    config = withPeer(config, {
      deviceId: A_ID,
      name: "A",
      publicKey: peerKey.publicKey,
      fingerprint: "f",
      pairedAt: 1,
      projectIds: ["p1"],
    });
    config = withPeerFeatures(config, A_ID, [...DEFAULT_LOCAL_FEATURES.features]);
    config = withPeerDisconnected(config, A_ID, 5);
    // 存盘再读回来还在（B 重启后也算数）
    expect(parseHostConfig(JSON.stringify(config)).peers[0]?.disconnectedAt).toBe(5);
    const executed: string[] = [];
    const handle = createHostHandler({
      readConfig: async () => config,
      updatePeerName: async () => {},
      clearDisconnected: async (deviceId) => {
        config = withPeerDisconnected(config, deviceId, undefined);
      },
      listProjects: async () => [{ id: "p1", name: "后端", rootPath: "C:/b/p1" }],
      self: () => ({ deviceId: B_ID, name: "B" }),
      isPaused: () => false,
      now: () => Date.now(),
      execute: async (_approved, request) => {
        if (request.op === "shell.exec") {
          executed.push(request.command);
        }
        return { ok: true, output: "ok" };
      },
    });
    const run = (request: RemoteRequest) =>
      handle(config.peers[0] as HostConfig["peers"][number], request, "lan");
    const exec = {
      op: "shell.exec",
      projectId: "p1",
      command: "dir",
      waitSec: 1,
      caller: { permission: "edit-exec" },
    } as const;
    expect(await run(exec)).toEqual({
      ok: false,
      code: "disconnected",
      error: DISCONNECTED_BY_OWNER,
    });
    expect(await run({ op: "hello", name: "A" })).toMatchObject({ code: "disconnected" });
    expect(executed).toEqual([]);
    // A 那边的人点了重新连接
    expect(await run({ op: "hello", name: "A", manualReconnect: true })).toMatchObject({
      ok: true,
    });
    expect(config.peers[0]?.disconnectedAt).toBeUndefined();
    expect(await run(exec)).toMatchObject({ ok: true });
    expect(executed).toEqual(["dir"]);
  });

  it("A 端重发不会把「断开了」当成网不好去重发", async () => {
    let sends = 0;
    const result = await sendReliably(
      {
        op: "shell.exec",
        projectId: "p1",
        command: "dir",
        waitSec: 1,
        caller: { permission: "edit-exec" },
      },
      {
        send: async () => {
          sends += 1;
          return { ok: false, code: "disconnected", error: DISCONNECTED_BY_OWNER };
        },
        reset: () => {},
        ack: true,
        makeMsgId: () => "A:p1:1:12345678",
        delays: [1, 1],
        sleep: async () => {},
      },
    );
    expect(result).toMatchObject({ code: "disconnected" });
    expect(sends).toBe(1);
  });
});

describe("写文件带读到的样子（§15.2）", () => {
  const caller = (windowId: string) => ({ permission: "edit" as const, windowId });
  const read = (windowId: string, path = "src/a.ts") =>
    ({ op: "fs.read", projectId: "p1", path, caller: caller(windowId) }) as const;
  const write = (windowId: string, path = "src/a.ts") =>
    ({
      op: "fs.write",
      projectId: "p1",
      path,
      contentBase64: "eA==",
      caller: caller(windowId),
    }) as const;

  it("同一个窗口读过再写自动带上；别的窗口、别的设备、没读过的不带；写成功记新的样子；被拒了要先重新读", () => {
    const hashes = new ReadHashes();
    expect(hashes.outgoing("B", write("w1"))).not.toHaveProperty("expectSha256");
    hashes.observe("B", read("w1"), { ok: true, sha256: "a".repeat(64) });
    expect(hashes.outgoing("B", write("w1"))).toMatchObject({ expectSha256: "a".repeat(64) });
    // 路径写法不同（反斜杠、大小写、./）也认得
    expect(hashes.outgoing("B", write("w1", "./SRC\\a.ts"))).toMatchObject({
      expectSha256: "a".repeat(64),
    });
    expect(hashes.outgoing("B", write("w2"))).not.toHaveProperty("expectSha256");
    expect(hashes.outgoing("C", write("w1"))).not.toHaveProperty("expectSha256");
    hashes.observe("B", write("w1"), { ok: true, sha256: "b".repeat(64) });
    expect(hashes.outgoing("B", write("w1"))).toMatchObject({ expectSha256: "b".repeat(64) });
    // 被拒了：没重新读之前再写，带一个对不上的样子，B 照样拒（不会不带检查直接覆盖）
    hashes.observe("B", write("w1"), { ok: false, code: "conflict", error: "被改了" });
    expect(hashes.outgoing("B", write("w1"))).toMatchObject({ expectSha256: "0".repeat(64) });
    // 重新读了：带新的样子
    hashes.observe("B", read("w1"), { ok: true, sha256: "c".repeat(64) });
    expect(hashes.outgoing("B", write("w1"))).toMatchObject({ expectSha256: "c".repeat(64) });
  });
});
