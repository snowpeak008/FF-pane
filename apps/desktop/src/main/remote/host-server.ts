/**
 * 远程主机：B 端内置 SSH 服务（R1.4）。
 *
 * - 只接受局域网来源（addresses.ts）；经云服务器中转进来的连接由 injectSocket 交进来，带中转标记。
 * - 只认公钥登录。已配对的电脑用登记的钥匙直接进；
 *   没配对的先用自己的钥匙签名（证明钥匙在手），B 记下这把钥匙再拒绝，
 *   对方接着用「密码」交配对码，码对了就把刚才那把钥匙登记下来。
 * - 登录后只接受 exec 通道、命令名固定 `ffpane`：读一行 JSON 请求，回一行 JSON。
 *   命令行、端口转发、文件传输子系统等一律不给。
 * - 刚用配对码登录的那条连接上，A 可以要一次共享密钥（`pair.secret`，§4.3）；
 *   以后每个请求都要带时间和滚动密钥，由 checkAuth 核对，同一条连接上时间不能往回走。
 */

import type { Duplex } from "node:stream";
import { isAllowedLanSource } from "./addresses";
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
import { type AuthContext, type Connection, Server, utils } from "./ssh2-lib";

/** 中转进来的连接在 ssh2 看来的「来源地址」（不是合法 IP，局域网上的人冒充不了）。 */
export const RELAY_SOURCE_MARK = "ffpane-relay";
const MAX_CONNECTIONS = 16;
const MAX_AUTH_ATTEMPTS = 8;
const MAX_OPEN_REQUESTS = 8;

export type ConnectionOrigin = "lan" | "relay";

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
}

export interface HostServerHandle {
  readonly port: number;
  /** 经云服务器转进来的连接。 */
  injectSocket(socket: Duplex): void;
  /** 断开某台电脑的所有连接（移除它、收回项目、点「断开」时用）。 */
  disconnectPeer(deviceId: string): void;
  /** 现在连着的电脑。 */
  connectedPeers(): readonly string[];
  close(): Promise<void>;
}

function publicKeyLine(algo: string, data: Buffer): string {
  return `${algo} ${data.toString("base64")}`;
}

function sameKey(line: string, algo: string, data: Buffer): boolean {
  return line.trim() === publicKeyLine(algo, data);
}

export async function startHostServer(
  options: { readonly port: number; readonly host?: string },
  deps: HostServerDeps,
): Promise<HostServerHandle> {
  const log = deps.log ?? (() => {});
  const byPeer = new Map<string, Set<Connection>>();
  const all = new Set<Connection>();

  const server = new Server(
    { hostKeys: [deps.hostKey], ident: "FF-pane" },
    (client: Connection, info: { ip: string }) => {
      const origin: ConnectionOrigin | undefined =
        info.ip === RELAY_SOURCE_MARK ? "relay" : isAllowedLanSource(info.ip) ? "lan" : undefined;
      if (origin === undefined || all.size >= MAX_CONNECTIONS) {
        log(`拒绝连接：${origin === undefined ? `来源不在局域网（${info.ip}）` : "连接太多"}`);
        client.end();
        return;
      }
      all.add(client);
      let offered: { deviceId: string; publicKey: string } | undefined;
      let peer: PairedPeer | undefined;
      let attempts = 0;
      let openRequests = 0;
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
          client.end();
          return;
        }
        const me = peer;
        const set = byPeer.get(me.deviceId) ?? new Set<Connection>();
        set.add(client);
        byPeer.set(me.deviceId, set);
        deps.onConnectionsChanged?.();
        client.on("session", (acceptSession) => {
          const session = acceptSession();
          session.on("exec", (acceptExec, rejectExec, execInfo) => {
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
        all.delete(client);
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

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };
    server.once("error", onError);
    server.listen(options.port, options.host, () => {
      server.off("error", onError);
      resolve();
    });
  });
  server.on("error", (error: Error) => {
    log(`内置 SSH 服务出错：${error.message}`);
  });
  const address = server.address();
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
    connectedPeers(): readonly string[] {
      return [...byPeer.keys()];
    },
    close(): Promise<void> {
      for (const connection of all) {
        connection.end();
      }
      return new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
