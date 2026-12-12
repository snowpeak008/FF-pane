/**
 * 远程主机：A 端连接（R1.5）。
 *
 * - `probeHostKey`：配对前先连一下，只拿 B 的主机钥匙给人核对指纹，不登录。
 * - `pairWithDevice`：核对过指纹后，用本机钥匙 + 配对码配对，主机钥匙必须是刚才核对的那把。
 * - `RemoteDevicePool`：按需连已登记的设备、复用连接、发请求；主机钥匙变了直接拒绝。
 */

import type { Duplex } from "node:stream";
import type { KnownDevice } from "./client-config";
import { fingerprintOfBlob } from "./identity";
import {
  encodePairSecretRequest,
  encodeRemoteRequest,
  type FeatureVersionsWire,
  parseRemoteResponse,
  REMOTE_EXEC_COMMAND,
  type RemoteRequest,
  type RemoteResponse,
  remoteError,
} from "./protocol";
import { isPairSecret, type RequestAuth, signRequest } from "./rolling-key";
import { Client, type ClientChannel } from "./ssh2-lib";

export const CONNECT_TIMEOUT_MS = 8000;
export const REQUEST_TIMEOUT_MS = 30_000;
const RESPONSE_MAX_BYTES = 8 * 1024 * 1024;

export interface LocalIdentity {
  readonly deviceId: string;
  readonly privateKey: string;
}

export interface ConnectTarget {
  readonly host: string;
  readonly port: number;
  /** 经云服务器中转时，已经打通的那条流。 */
  readonly sock?: Duplex;
}

/** 从主机钥匙二进制拼出 OpenSSH 一行格式。 */
export function hostKeyLine(blob: Buffer): string {
  const len = blob.length >= 4 ? blob.readUInt32BE(0) : 0;
  const algo = blob.subarray(4, 4 + len).toString("latin1");
  return `${algo} ${blob.toString("base64")}`;
}

function blobOfLine(line: string): Buffer {
  return Buffer.from(line.trim().split(/\s+/)[1] ?? "", "base64");
}

export class RemoteConnectError extends Error {
  constructor(
    readonly kind: "unreachable" | "key-mismatch" | "denied" | "timeout",
    message: string,
  ) {
    super(message);
  }
}

function describeConnectError(error: unknown, host: string, port: number): RemoteConnectError {
  const message = error instanceof Error ? error.message : String(error);
  const level = (error as { level?: string } | undefined)?.level;
  if (level === "client-authentication") {
    return new RemoteConnectError("denied", "对方不认这台电脑（没配对、被移除了，或者配对码不对）");
  }
  if (/timed out/i.test(message)) {
    return new RemoteConnectError(
      "timeout",
      `连 ${host}:${port} 超时（对方没开「允许连接」、不在同一个网络，或者防火墙拦了）`,
    );
  }
  return new RemoteConnectError("unreachable", `连不上 ${host}:${port}：${message}`);
}

/** 连上去只拿主机钥匙（给人核对指纹），不登录。 */
export function probeHostKey(
  target: ConnectTarget,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<{ readonly hostKey: string; readonly fingerprint: string }> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let found: { hostKey: string; fingerprint: string } | undefined;
    let settled = false;
    const done = (error?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      client.end();
      if (found !== undefined) {
        resolve(found);
      } else {
        reject(
          describeConnectError(error ?? new Error("没拿到对方的钥匙"), target.host, target.port),
        );
      }
    };
    client.on("error", (error) => {
      done(error);
    });
    client.on("close", () => {
      done();
    });
    client.connect({
      host: target.host,
      port: target.port,
      ...(target.sock !== undefined ? { sock: target.sock as never } : {}),
      username: "probe",
      readyTimeout: timeoutMs,
      hostVerifier: (key: Buffer) => {
        found = { hostKey: hostKeyLine(key), fingerprint: fingerprintOfBlob(key) };
        // 拿到就不往下登录
        setImmediate(() => {
          done();
        });
        return false;
      },
    });
  });
}

/** 建一条登录好的连接。`expectedHostKey` 不对就拒绝。 */
export function openConnection(
  target: ConnectTarget,
  identity: LocalIdentity,
  options: {
    readonly expectedHostKey: string;
    readonly pairingCode?: string;
    readonly timeoutMs?: number;
  },
): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let keyMismatch = false;
    let settled = false;
    const expected = blobOfLine(options.expectedHostKey);
    const tried: string[] = [];
    client.on("ready", () => {
      settled = true;
      resolve(client);
    });
    client.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      client.end();
      reject(
        keyMismatch
          ? new RemoteConnectError(
              "key-mismatch",
              "对方的钥匙和登记的不一样，已拒绝连接。如果对方重装过 FF-pane，请移除这台设备后重新配对；否则可能有人冒充",
            )
          : describeConnectError(error, target.host, target.port),
      );
    });
    client.connect({
      host: target.host,
      port: target.port,
      ...(target.sock !== undefined ? { sock: target.sock as never } : {}),
      username: identity.deviceId,
      readyTimeout: options.timeoutMs ?? CONNECT_TIMEOUT_MS,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      hostVerifier: (key: Buffer) => {
        if (!key.equals(expected)) {
          keyMismatch = true;
          return false;
        }
        return true;
      },
      authHandler: (_methodsLeft, _partial, next) => {
        if (!tried.includes("publickey")) {
          tried.push("publickey");
          next({ type: "publickey", username: identity.deviceId, key: identity.privateKey });
          return;
        }
        if (options.pairingCode !== undefined && !tried.includes("password")) {
          tried.push("password");
          next({ type: "password", username: identity.deviceId, password: options.pairingCode });
          return;
        }
        next(false as never);
      },
    });
  });
}

/** 在一条连接上发一个请求，等回复。 */
export function sendRequest(
  client: Client,
  request: RemoteRequest,
  timeoutMs = REQUEST_TIMEOUT_MS,
  auth?: RequestAuth,
): Promise<RemoteResponse> {
  return sendLine(client, encodeRemoteRequest(request, auth), timeoutMs);
}

/** 开一个 exec 通道，写一行、读一行。 */
function sendLine(client: Client, line: string, timeoutMs: number): Promise<RemoteResponse> {
  return new Promise((resolve) => {
    client.exec(REMOTE_EXEC_COMMAND, (error: Error | undefined, stream: ClientChannel) => {
      if (error !== undefined) {
        resolve(remoteError("failed", `对方没接这个请求：${error.message}`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (response: RemoteResponse): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(response);
        }
      };
      const timer = setTimeout(() => {
        finish(remoteError("failed", `等对方回复超时（${Math.round(timeoutMs / 1000)} 秒）`));
        stream.close();
      }, timeoutMs);
      stream.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= RESPONSE_MAX_BYTES) {
          chunks.push(chunk);
        }
      });
      stream.stderr.on("data", () => {});
      stream.on("close", () => {
        if (size > RESPONSE_MAX_BYTES) {
          finish(remoteError("too-large", "对方的回复太大"));
          return;
        }
        const text = Buffer.concat(chunks).toString("utf8").trim();
        finish(text === "" ? remoteError("failed", "对方没回复就断了") : parseRemoteResponse(text));
      });
      stream.end(`${line}\n`);
    });
  });
}

export type DeviceState = "online" | "offline" | "connecting" | "key-mismatch" | "denied";

export interface DeviceStatus {
  readonly state: DeviceState;
  readonly error?: string;
  readonly at: number;
}

export interface DevicePoolDeps {
  readonly identity: () => LocalIdentity;
  readonly now: () => number;
  /** 测试或中转时替换「怎么连」。 */
  readonly open?: (device: KnownDevice, identity: LocalIdentity) => Promise<Client>;
  readonly onStatus?: (deviceId: string, status: DeviceStatus) => void;
  /** 这台设备的共享密钥（§4.3），有就给每个请求带上时间和滚动密钥。 */
  readonly secretOf?: (deviceId: string) => Promise<string | undefined>;
}

/** A 端：按需连已登记的设备，复用连接。断了下次请求自动重连。 */
export class RemoteDevicePool {
  private readonly connections = new Map<string, Promise<Client>>();
  private readonly statuses = new Map<string, DeviceStatus>();

  constructor(private readonly deps: DevicePoolDeps) {}

  status(deviceId: string): DeviceStatus {
    return this.statuses.get(deviceId) ?? { state: "offline", at: 0 };
  }

  private setStatus(deviceId: string, status: Omit<DeviceStatus, "at">): void {
    const next = { ...status, at: this.deps.now() };
    this.statuses.set(deviceId, next);
    this.deps.onStatus?.(deviceId, next);
  }

  private connect(device: KnownDevice): Promise<Client> {
    const existing = this.connections.get(device.deviceId);
    if (existing !== undefined) {
      return existing;
    }
    this.setStatus(device.deviceId, { state: "connecting" });
    const open =
      this.deps.open ??
      ((d: KnownDevice, identity: LocalIdentity) =>
        openConnection({ host: d.host, port: d.port }, identity, { expectedHostKey: d.hostKey }));
    const pending = open(device, this.deps.identity()).then(
      (client) => {
        this.setStatus(device.deviceId, { state: "online" });
        const drop = (): void => {
          if (this.connections.get(device.deviceId) === pending) {
            this.connections.delete(device.deviceId);
            this.setStatus(device.deviceId, { state: "offline", error: "连接断了" });
          }
        };
        client.on("close", drop);
        client.on("error", drop);
        return client;
      },
      (error: unknown) => {
        this.connections.delete(device.deviceId);
        const kind = error instanceof RemoteConnectError ? error.kind : "unreachable";
        this.setStatus(device.deviceId, {
          state:
            kind === "key-mismatch" ? "key-mismatch" : kind === "denied" ? "denied" : "offline",
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      },
    );
    this.connections.set(device.deviceId, pending);
    return pending;
  }

  async request(
    device: KnownDevice,
    request: RemoteRequest,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<RemoteResponse> {
    let client: Client;
    try {
      client = await this.connect(device);
    } catch (error) {
      return remoteError("failed", error instanceof Error ? error.message : String(error));
    }
    const secret = await this.deps.secretOf?.(device.deviceId).catch(() => undefined);
    const auth = secret !== undefined ? signRequest(secret, this.deps.now()) : undefined;
    return sendRequest(client, request, timeoutMs, auth);
  }

  disconnect(deviceId: string): void {
    const pending = this.connections.get(deviceId);
    this.connections.delete(deviceId);
    void pending?.then(
      (client) => client.end(),
      () => undefined,
    );
    this.statuses.delete(deviceId);
  }

  close(): void {
    for (const deviceId of [...this.connections.keys()]) {
      this.disconnect(deviceId);
    }
  }
}

/**
 * 配对：连上、核对主机钥匙、交配对码；成功后在这条连接上要共享密钥（§4.3），
 * 再发一个带滚动密钥的 hello 报上本机名字和会的功能。
 * 对方是 2.2.x（不会给共享密钥）时 secret 为 undefined，hello 照常发，由功能商量去说要更新。
 */
export async function pairWithDevice(
  target: ConnectTarget,
  identity: LocalIdentity,
  options: {
    readonly expectedHostKey: string;
    readonly code: string;
    readonly myName: string;
    /** 打招呼时报的功能（设计 §5.10）。 */
    readonly features?: {
      readonly features?: readonly string[];
      readonly required?: readonly string[];
      readonly featureVersions?: FeatureVersionsWire;
    };
    readonly now?: () => number;
  },
): Promise<{ readonly response: RemoteResponse; readonly secret?: string }> {
  const client = await openConnection(target, identity, {
    expectedHostKey: options.expectedHostKey,
    pairingCode: options.code,
  });
  try {
    const given = await sendLine(client, encodePairSecretRequest(), REQUEST_TIMEOUT_MS);
    const secret = given.ok && isPairSecret(given["secret"]) ? given["secret"] : undefined;
    const now = options.now ?? Date.now;
    const response = await sendRequest(
      client,
      { op: "hello", name: options.myName, ...options.features },
      REQUEST_TIMEOUT_MS,
      secret !== undefined ? signRequest(secret, now()) : undefined,
    );
    return secret !== undefined ? { response, secret } : { response };
  } finally {
    client.end();
  }
}
