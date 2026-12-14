/**
 * 远程主机：B 端内置 SSH 服务（R1.4）。
 *
 * - 局域网、Tailscale 来源一直接受；公网来源要 B 开了「允许从公网连接」（addresses.ts，七-3）；
 *   经云服务器中转进来的连接由 injectSocket 交进来，带中转标记。
 * - 除了本机和中转，每个来源地址都过一道防乱试（source-guard.ts）：登录失败多了封掉、没登录的连接有上限、
 *   连上 20 秒还没登录好就断。
 * - 只认公钥登录。已配对的电脑用登记的钥匙直接进；
 *   没配对的先用自己的钥匙签名（证明钥匙在手），B 记下这把钥匙再拒绝，
 *   对方接着用「密码」交配对码，码对了就把刚才那把钥匙登记下来。
 * - 登录后只接受 exec 通道、命令名固定 `ffpane`：读一行 JSON 请求，回一行 JSON。
 *   命令行、端口转发、文件传输子系统等一律不给。
 * - 刚用配对码登录的那条连接上，A 可以要一次共享密钥（`pair.secret`，§4.3）；
 *   以后每个请求都要带时间和滚动密钥，由 checkAuth 核对，同一条连接上时间不能往回走。
 */

import { createServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { classifySource, type SourceKind } from "./addresses";
import type { DesktopStreamOpen } from "./desktop-host";
import { parseStreamHello, STREAM_HELLO_MAX_BYTES, streamKindOf } from "./desktop-protocol";
import type { HostConfig, PairedPeer } from "./host-config";
import { isDeviceId } from "./host-config";
import { fingerprintOfBlob } from "./identity";
import type { PairingCodes } from "./pairing";
import {
  isPairSecretRequest,
  parseRemoteRequest,
  REMOTE_EXEC_COMMAND,
  REMOTE_REQUEST_MAX_BYTES,
  type RemoteRequest,
  type RemoteResponse,
  remoteError,
} from "./protocol";
import type { RequestAuth } from "./rolling-key";
import { AUTH_DEADLINE_MS, type SettleOutcome, type SourceGuard } from "./source-guard";
import { type AuthContext, type Connection, Server, utils } from "./ssh2-lib";

/** 中转进来的连接在 ssh2 看来的「来源地址」（不是合法 IP，局域网上的人冒充不了）。 */
export const RELAY_SOURCE_MARK = "ffpane-relay";
const MAX_CONNECTIONS = 16;
const MAX_AUTH_ATTEMPTS = 8;
const MAX_OPEN_REQUESTS = 8;
/** 一条连接上最多几条远程桌面的长通道（画面、键鼠各一条，换屏时短暂多一条）。 */
const MAX_OPEN_STREAMS = 4;

/** 连接从哪来：局域网（含本机）、Tailscale 这类组网（`100.64/10`）、公网、经云服务器中转。 */
export type ConnectionOrigin = "lan" | "vpn" | "public" | "relay";

export interface PairedEvent {
  readonly deviceId: string;
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly projectIds: readonly string[];
}

export interface HostServerDeps {
  /** 本机设备私钥（OpenSSH 文本），同时是主机钥匙。 */
  readonly hostKey: string;
  readonly readConfig: () => Promise<HostConfig>;
  readonly pairing: PairingCodes;
  /** 配对码对了：登记这台电脑。返回登记后的样子。 */
  readonly onPaired: (event: PairedEvent) => Promise<PairedPeer | undefined>;
  /** 处理一个请求。每次都由处理方现读配置（被移除、被收回立即生效）。 */
  readonly handle: (
    peer: PairedPeer,
    request: RemoteRequest,
    origin: ConnectionOrigin,
  ) => Promise<RemoteResponse>;
  readonly log?: (message: string) => void;
  /** 连接、断开时通知（界面刷新在线状态）。 */
  readonly onConnectionsChanged?: () => void;
  /** 刚配对的电脑要共享密钥（§4.3）。没有就当这台 B 不会 pair.rolling。 */
  readonly pairSecret?: (deviceId: string) => Promise<string | undefined>;
  /**
   * 核对请求带的时间和滚动密钥（§4.3）。回 undefined 放行，回一个回复就直接拒绝。
   * lastTs 是同一条连接上一条请求的时间。
   */
  readonly checkAuth?: (
    peer: PairedPeer,
    request: RemoteRequest,
    auth: RequestAuth | undefined,
    lastTs: number,
  ) => Promise<RemoteResponse | undefined>;
  /** 远程桌面的长通道（十）：开通道那一行读完以后交过去。没给就不接。 */
  readonly openStream?: (open: DesktopStreamOpen) => Promise<void>;
  /** B 的主人开了「允许从公网连接」（七-3）。没给就是不允许。 */
  readonly allowPublic?: () => boolean;
  /** 按来源地址防乱试（七-3）。没给就不防（只给测试用）。 */
  readonly guard?: SourceGuard;
}

export interface HostServerHandle {
  readonly port: number;
  /** 经云服务器转进来的连接。 */
  injectSocket(socket: Duplex): void;
  /** 断开某台电脑的所有连接（移除它、收回项目、点「断开」时用）。 */
  disconnectPeer(deviceId: string): void;
  /** 断开从某种来源进来的所有连接（关掉「允许从公网连接」时用）。 */
  disconnectOrigin(origin: ConnectionOrigin): void;
  /** 现在连着的电脑。 */
  connectedPeers(): readonly string[];
  close(): Promise<void>;
}

/** 一条直接连进来的 TCP 连接，交给 ssh2 之前过的那道关。 */
interface Gate {
  readonly ip: string;
  readonly origin: ConnectionOrigin;
  /** 过了防乱试（本机的不过）。 */
  readonly guarded: boolean;
  attempted: boolean;
  settled: boolean;
  readonly timer: NodeJS.Timeout;
}

function publicKeyLine(algo: string, data: Buffer): string {
  return `${algo} ${data.toString("base64")}`;
}

function sameKey(line: string, algo: string, data: Buffer): boolean {
  return line.trim() === publicKeyLine(algo, data);
}

export async function startHostServer(
  options: {
    readonly port: number;
    readonly host?: string;
    /** 测试用：把 127.0.0.1 当成公网之类。 */
    readonly classify?: (address: string) => SourceKind | undefined;
    /** 测试用：连上多久还没登录好就断。 */
    readonly authDeadlineMs?: number;
  },
  deps: HostServerDeps,
): Promise<HostServerHandle> {
  const classify = options.classify ?? classifySource;
  const log = deps.log ?? (() => {});
  const byPeer = new Map<string, Set<Connection>>();
  const all = new Set<Connection>();
  const origins = new Map<Connection, ConnectionOrigin>();

  const deadlineMs = options.authDeadlineMs ?? AUTH_DEADLINE_MS;
  /** 直接连进来的 TCP 连接（不含中转的），按「地址|端口」找回来。 */
  const gates = new Map<string, Gate>();

  const server = new Server(
    { hostKeys: [deps.hostKey], ident: "FF-pane" },
    (client: Connection, info: { ip: string; port?: number }) => {
      const relayed = info.ip === RELAY_SOURCE_MARK;
      const gate = relayed ? undefined : gates.get(`${info.ip}|${String(info.port)}`);
      const origin: ConnectionOrigin | undefined = relayed ? "relay" : gate?.origin;
      if (origin === undefined || (relayed && connectionCount() >= MAX_CONNECTIONS)) {
        log(`拒绝连接：${origin === undefined ? `认不出的来源（${info.ip}）` : "连接太多"}`);
        client.end();
        return;
      }
      all.add(client);
      origins.set(client, origin);
      /** 试过登录（交了签名或者码，或者用户名就不对）。 */
      let attempted = false;
      const settle = (outcome: "ok" | "failed"): void => {
        if (gate !== undefined) {
          settleGate(gate, outcome);
        }
      };
      let offered: { deviceId: string; publicKey: string } | undefined;
      let peer: PairedPeer | undefined;
      let attempts = 0;
      let openRequests = 0;
      let openStreams = 0;
      /** 这条连接是刚用配对码登录的，还没交过共享密钥。 */
      let secretPending = false;
      /** 同一条连接上一条请求的时间（§4.3：不能往回走）。 */
      let lastTs = 0;

      client.on("authentication", (ctx: AuthContext) => {
        attempts += 1;
        if (attempts > MAX_AUTH_ATTEMPTS) {
          ctx.reject();
          client.end();
          return;
        }
        void authenticate(ctx).catch((error: unknown) => {
          log(`登录出错：${error instanceof Error ? error.message : String(error)}`);
          ctx.reject();
        });
      });

      async function authenticate(ctx: AuthContext): Promise<void> {
        if (
          ctx.method === "password" ||
          (ctx.method === "publickey" && ctx.signature !== undefined) ||
          (!isDeviceId(ctx.username) && ctx.method !== "none")
        ) {
          attempted = true;
          if (gate !== undefined) {
            gate.attempted = true;
          }
        }
        if (!isDeviceId(ctx.username)) {
          ctx.reject(["publickey"]);
          return;
        }
        if (ctx.method === "publickey") {
          if (ctx.key.algo !== "ssh-ed25519") {
            ctx.reject(["publickey"]);
            return;
          }
          if (ctx.signature === undefined) {
            // 先问「这把钥匙行不行」：说行，让对方签名，签了再判断。
            ctx.accept();
            return;
          }
          const line = publicKeyLine(ctx.key.algo, ctx.key.data);
          const parsed = utils.parseKey(line);
          if (
            parsed instanceof Error ||
            ctx.blob === undefined ||
            parsed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true
          ) {
            ctx.reject(["publickey"]);
            return;
          }
          const config = await deps.readConfig();
          const known = config.peers.find(
            (p) => p.deviceId === ctx.username && sameKey(p.publicKey, ctx.key.algo, ctx.key.data),
          );
          // 以前（2.3.0 以前）配对的、没有共享密钥的电脑，在本机正显示配对码时来连：要它用码重新配对，
          // 这样「重新配对一次」不用先移除（§4.3）。
          const repairing =
            known !== undefined &&
            known.secretRef === undefined &&
            deps.pairing.current() !== undefined;
          if (known !== undefined && !repairing) {
            peer = known;
            ctx.accept();
            return;
          }
          offered = { deviceId: ctx.username, publicKey: line };
          ctx.reject(["password"]);
          return;
        }
        if (ctx.method === "password") {
          if (offered === undefined || offered.deviceId !== ctx.username) {
            ctx.reject(["publickey"]);
            return;
          }
          const result = deps.pairing.tryCode(ctx.password, info.ip);
          if (!result.ok) {
            log(`配对码不对（${result.reason}，来源 ${info.ip}）`);
            ctx.reject(["password"]);
            return;
          }
          const keyBlob = Buffer.from(offered.publicKey.split(" ")[1] ?? "", "base64");
          const registered = await deps.onPaired({
            deviceId: offered.deviceId,
            publicKey: offered.publicKey,
            fingerprint: fingerprintOfBlob(keyBlob),
            projectIds: result.projectIds,
          });
          if (registered === undefined) {
            ctx.reject();
            return;
          }
          peer = registered;
          secretPending = true;
          log(`新配对：${registered.deviceId}`);
          ctx.accept();
          return;
        }
        ctx.reject(["publickey"]);
      }

      client.on("ready", () => {
        if (peer === undefined) {
          settle("failed");
          client.end();
          return;
        }
        settle("ok");
        const me = peer;
        const set = byPeer.get(me.deviceId) ?? new Set<Connection>();
        set.add(client);
        byPeer.set(me.deviceId, set);
        deps.onConnectionsChanged?.();
        client.on("session", (acceptSession) => {
          const session = acceptSession();
          session.on("exec", (acceptExec, rejectExec, execInfo) => {
            const streamKind = streamKindOf(execInfo.command);
            if (streamKind !== undefined) {
              // 远程桌面的长通道（十）：读完开通道那一行就交给远程桌面那边，后面的数据都归它
              if (deps.openStream === undefined || openStreams >= MAX_OPEN_STREAMS) {
                rejectExec?.();
                return;
              }
              openStreams += 1;
              const channel = acceptExec();
              channel.once("close", () => {
                openStreams -= 1;
              });
              let head = Buffer.alloc(0);
              const onHead = (chunk: Buffer): void => {
                head = Buffer.concat([head, chunk]);
                const newline = head.indexOf(10);
                if (newline < 0) {
                  if (head.length > STREAM_HELLO_MAX_BYTES) {
                    channel.removeListener("data", onHead);
                    channel.close();
                  }
                  return;
                }
                channel.removeListener("data", onHead);
                const open = deps.openStream;
                void open?.({
                  peer: me,
                  kind: streamKind,
                  origin,
                  hello: parseStreamHello(head.subarray(0, newline).toString("utf8")),
                  rest: head.subarray(newline + 1),
                  channel: channel as never,
                }).catch((error: unknown) => {
                  log(
                    `远程桌面通道出错：${error instanceof Error ? error.message : String(error)}`,
                  );
                  channel.close();
                });
              };
              channel.on("data", onHead);
              return;
            }
            if (execInfo.command !== REMOTE_EXEC_COMMAND || openRequests >= MAX_OPEN_REQUESTS) {
              rejectExec?.();
              return;
            }
            openRequests += 1;
            const channel = acceptExec();
            const chunks: Buffer[] = [];
            let size = 0;
            let tooLarge = false;
            channel.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > REMOTE_REQUEST_MAX_BYTES) {
                tooLarge = true;
                return;
              }
              chunks.push(chunk);
            });
            const reply = (response: RemoteResponse): void => {
              openRequests -= 1;
              try {
                channel.write(`${JSON.stringify(response)}\n`);
                channel.exit(0);
                channel.end();
              } catch {
                // 对方已经走了
              }
            };
            channel.on("end", () => {
              if (tooLarge) {
                reply(remoteError("too-large", "请求太大"));
                return;
              }
              const text = Buffer.concat(chunks).toString("utf8").trim();
              const fail = (error: unknown): void => {
                reply(
                  remoteError("failed", error instanceof Error ? error.message : String(error)),
                );
              };
              if (isPairSecretRequest(text)) {
                if (!secretPending || deps.pairSecret === undefined) {
                  reply(remoteError("denied", "共享密钥只在刚配对的那条连接上给一次"));
                  return;
                }
                secretPending = false;
                deps.pairSecret(me.deviceId).then((secret) => {
                  reply(
                    secret === undefined
                      ? remoteError("failed", "共享密钥没存好，要重新配对")
                      : { ok: true, secret },
                  );
                }, fail);
                return;
              }
              const parsed = parseRemoteRequest(text);
              if (!parsed.ok) {
                reply(remoteError(parsed.code ?? "bad-request", parsed.error));
                return;
              }
              const run = async (): Promise<RemoteResponse> => {
                const denied = await deps.checkAuth?.(me, parsed.request, parsed.auth, lastTs);
                if (denied !== undefined) {
                  log(`请求没通过核对（${me.deviceId}）：${denied.ok ? "" : denied.error}`);
                  return denied;
                }
                if (parsed.auth !== undefined) {
                  lastTs = Math.max(lastTs, parsed.auth.ts);
                }
                return deps.handle(me, parsed.request, origin);
              };
              run().then(reply, fail);
            });
          });
        });
      });

      client.on("error", () => {
        // 对方断线、握手失败：在 close 里收拾
      });
      client.on("close", () => {
        if (attempted) {
          settle("failed");
        }
        all.delete(client);
        origins.delete(client);
        if (peer !== undefined) {
          const set = byPeer.get(peer.deviceId);
          set?.delete(client);
          if (set !== undefined && set.size === 0) {
            byPeer.delete(peer.deviceId);
          }
          deps.onConnectionsChanged?.();
        }
      });
    },
  );

  /** 现在有几条连接：直接连进来的 TCP 连接，加经中转进来的。 */
  function connectionCount(): number {
    let relayed = 0;
    for (const from of origins.values()) {
      if (from === "relay") {
        relayed += 1;
      }
    }
    return sockets.size + relayed;
  }

  /** 一条直接连进来的 TCP 连接登录上了，或者没登录上就断了：记进防乱试，停掉到点断开。 */
  function settleGate(gate: Gate, outcome: SettleOutcome): void {
    if (gate.settled) {
      return;
    }
    gate.settled = true;
    clearTimeout(gate.timer);
    if (gate.guarded) {
      deps.guard?.settle(gate.ip, outcome);
    }
  }

  // 自己收 TCP 连接，过了来源、防乱试再交给 ssh2：ssh2 要等对方报了版本才通知，
  // 连上一声不吭的连接它管不着（七-3 第 1 步）。
  const sockets = new Set<Socket>();
  const tcp = createServer((socket) => {
    // 和 A 那边一样关掉攒小包：每条请求都是几个小包一来一回
    socket.setNoDelay(true);
    const ip = socket.remoteAddress ?? "";
    const kind = classify(ip);
    const origin: ConnectionOrigin | undefined =
      kind === "loopback" || kind === "lan"
        ? "lan"
        : kind === "vpn"
          ? "vpn"
          : kind === "public" && deps.allowPublic?.() === true
            ? "public"
            : undefined;
    if (origin === undefined || connectionCount() >= MAX_CONNECTIONS) {
      log(
        `拒绝连接：${
          origin !== undefined
            ? "连接太多"
            : kind === "public"
              ? `公网来源（${ip}），本机没开「允许从公网连接」`
              : `认不出的来源（${ip}）`
        }`,
      );
      socket.destroy();
      return;
    }
    // 本机之外的来源都过一道防乱试
    const guarded = kind !== "loopback" && deps.guard !== undefined;
    if (guarded) {
      const admitted = deps.guard?.admit(ip);
      if (admitted !== undefined && !admitted.ok) {
        log(
          `拒绝连接（${ip}）：${
            admitted.reason === "banned"
              ? "登录失败太多，封着"
              : admitted.reason === "too-many"
                ? "没登录好的连接太多"
                : "连得太频繁"
          }`,
        );
        socket.destroy();
        return;
      }
    }
    const key = `${ip}|${String(socket.remotePort)}`;
    const gate: Gate = {
      ip,
      origin,
      guarded,
      attempted: false,
      settled: false,
      // 连上了却一直不登录（占着连接）：到点硬断
      timer: setTimeout(() => {
        if (!gate.settled) {
          log(`断开（${ip}）：连上 ${Math.round(deadlineMs / 1000)} 秒还没登录好`);
          socket.destroy();
        }
      }, deadlineMs),
    };
    gate.timer.unref();
    gates.set(key, gate);
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      if (gates.get(key) === gate) {
        gates.delete(key);
      }
      settleGate(gate, gate.attempted ? "failed" : "none");
    });
    socket.on("error", () => {
      // 在 close 里收拾
    });
    server.injectSocket(socket as never);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };
    tcp.once("error", onError);
    tcp.listen(options.port, options.host, () => {
      tcp.off("error", onError);
      resolve();
    });
  });
  tcp.on("error", (error: Error) => {
    log(`内置 SSH 服务出错：${error.message}`);
  });
  server.on("error", (error: Error) => {
    log(`内置 SSH 服务出错：${error.message}`);
  });
  const address = tcp.address();
  const port = typeof address === "object" && address !== null ? address.port : options.port;

  return {
    port,
    injectSocket(socket: Duplex): void {
      Object.defineProperty(socket, "remoteAddress", { value: RELAY_SOURCE_MARK });
      server.injectSocket(socket as never);
    },
    disconnectPeer(deviceId: string): void {
      for (const connection of byPeer.get(deviceId) ?? []) {
        connection.end();
      }
    },
    disconnectOrigin(origin: ConnectionOrigin): void {
      for (const [connection, from] of origins) {
        if (from === origin) {
          connection.end();
        }
      }
    },
    connectedPeers(): readonly string[] {
      return [...byPeer.keys()];
    },
    close(): Promise<void> {
      for (const connection of all) {
        connection.end();
      }
      for (const socket of sockets) {
        socket.destroy();
      }
      return new Promise((resolve) => {
        tcp.close(() => {
          resolve();
        });
      });
    },
  };
}
