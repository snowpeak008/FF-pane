/**
 * 远程主机第四期（docs/远程主机开发计划.md R4）：经云服务器中转。
 *
 * 服务器上不装 FF-pane 的东西，只用它自带的 SSH 服务：
 * - B 连服务器，开一个只有服务器本机能连的口子（反向转发 127.0.0.1:<端口>），转进来的连接交给内置 SSH 服务；
 * - A 连服务器，经它转到那个口子，在里面再跑 A、B 之间原来那条 SSH 连接。
 * 加密在 A、B 两头，服务器只转发加密后的数据；B 的指纹照样核对，服务器冒充不了 B。
 * 服务器那边只需建一个专用账户、加两把只许转发的钥匙（relayServerScript 生成）。
 */

import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { writeTextAtomic } from "@ff-pane/storage";
import { hostKeyLine } from "./client";
import { isValidHost } from "./client-config";
import { isValidPort } from "./host-config";
import { fingerprintOfBlob, remoteDir } from "./identity";
import { Client } from "./ssh2-lib";

export const RELAY_USER_DEFAULT = "ffpane";
const RELAY_CONNECT_TIMEOUT_MS = 10_000;
const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;

export interface RelayConfig {
  readonly v: 1;
  readonly host?: string;
  readonly port: number;
  readonly user: string;
  /** 服务器的主机钥匙（第一次连时核对后记下）。 */
  readonly hostKey?: string;
  /** B：经服务器接受连接。 */
  readonly publish: boolean;
  /** B：在服务器上开的端口（服务器本机 127.0.0.1）。 */
  readonly listenPort: number;
}

export function relayConfigFile(globalRoot: string): string {
  return join(remoteDir(globalRoot), "relay.json");
}

/** 按设备 ID 给一个默认的服务器端口，几台设备用同一台服务器时不容易撞。 */
export function defaultListenPort(deviceId: string): number {
  const n = createHash("sha256").update(deviceId).digest().readUInt16BE(0);
  return 41000 + (n % 8000);
}

export function emptyRelayConfig(deviceId: string): RelayConfig {
  return {
    v: 1,
    port: 22,
    user: RELAY_USER_DEFAULT,
    publish: false,
    listenPort: defaultListenPort(deviceId),
  };
}

export function isRelayUser(value: unknown): value is string {
  return typeof value === "string" && /^[a-z_][a-z0-9_-]{0,31}$/.test(value);
}

export function parseRelayConfig(text: string | undefined, deviceId: string): RelayConfig {
  const empty = emptyRelayConfig(deviceId);
  if (text === undefined) {
    return empty;
  }
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    return {
      v: 1,
      ...(isValidHost(raw["host"]) ? { host: raw["host"] } : {}),
      port:
        typeof raw["port"] === "number" && raw["port"] > 0 && raw["port"] < 65536
          ? raw["port"]
          : 22,
      user: isRelayUser(raw["user"]) ? raw["user"] : RELAY_USER_DEFAULT,
      ...(typeof raw["hostKey"] === "string" && raw["hostKey"].startsWith("ssh-")
        ? { hostKey: raw["hostKey"] }
        : {}),
      publish: raw["publish"] === true,
      listenPort: isValidPort(raw["listenPort"]) ? raw["listenPort"] : empty.listenPort,
    };
  } catch {
    return empty;
  }
}

export async function readRelayConfig(file: string, deviceId: string): Promise<RelayConfig> {
  try {
    return parseRelayConfig(await readFile(file, "utf8"), deviceId);
  } catch {
    return emptyRelayConfig(deviceId);
  }
}

export async function writeRelayConfig(file: string, config: RelayConfig): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeTextAtomic(file, `${JSON.stringify(config, null, 2)}\n`);
}

export function relayReady(
  config: RelayConfig,
): config is RelayConfig & { host: string; hostKey: string } {
  return config.host !== undefined && config.hostKey !== undefined;
}

/**
 * 在服务器上跑一次的设置脚本（bash，要 root 或 sudo）：建专用账户，加本机这把钥匙，限定只能转发。
 * B 的钥匙只许在服务器本机开自己那个端口；A 的钥匙只许连那些端口。
 */
export function relayServerScript(input: {
  readonly user: string;
  readonly publicKey: string;
  readonly deviceName: string;
  /** B：允许开的端口。 */
  readonly listenPort?: number;
  /** A：允许连的端口（对方各台 B 的端口）。空时允许连 41000-48999 里的任何一个。 */
  readonly openPorts?: readonly number[];
}): string {
  const options: string[] = ["restrict", "port-forwarding"];
  if (input.listenPort !== undefined) {
    options.push(`permitlisten="127.0.0.1:${input.listenPort}"`);
  } else {
    options.push('permitlisten="none"');
  }
  const ports = input.openPorts ?? [];
  if (ports.length > 0) {
    for (const port of ports) {
      options.push(`permitopen="127.0.0.1:${port}"`);
    }
  } else if (input.listenPort !== undefined) {
    options.push('permitopen="none"');
  }
  const comment = `ffpane:${input.deviceName.replace(/[^A-Za-z0-9._-]/g, "_")}`;
  const line = `${options.join(",")} ${input.publicKey.trim()} ${comment}`;
  const user = input.user;
  return [
    "#!/bin/bash",
    "# FF-pane 云服务器中转：建专用账户，加一把只能转发、不能登录开命令行的钥匙。可重复运行。",
    "# 需要 OpenSSH 7.8 以上（permitlisten）。在服务器上用 root 运行：bash 这个文件",
    "set -e",
    `U=${user}`,
    'id "$U" >/dev/null 2>&1 || useradd -m -s /usr/sbin/nologin "$U"',
    'H=$(getent passwd "$U" | cut -d: -f6)',
    'install -d -m 700 -o "$U" -g "$U" "$H/.ssh"',
    'touch "$H/.ssh/authorized_keys"',
    'chown "$U:$U" "$H/.ssh/authorized_keys"',
    'chmod 600 "$H/.ssh/authorized_keys"',
    `KEY='${input.publicKey.trim().split(/\s+/).slice(0, 2).join(" ")}'`,
    'grep -vF "$KEY" "$H/.ssh/authorized_keys" > "$H/.ssh/authorized_keys.tmp" || true',
    `echo '${line}' >> "$H/.ssh/authorized_keys.tmp"`,
    'mv "$H/.ssh/authorized_keys.tmp" "$H/.ssh/authorized_keys"',
    'chown "$U:$U" "$H/.ssh/authorized_keys"',
    'chmod 600 "$H/.ssh/authorized_keys"',
    'echo "好了：$U 账户的钥匙已更新"',
    "",
  ].join("\n");
}

/** 连服务器，只拿它的主机钥匙（第一次核对用）。 */
export function probeRelayHostKey(
  host: string,
  port: number,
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
          new Error(
            `连不上服务器 ${host}:${port}${error instanceof Error ? `：${error.message}` : ""}`,
          ),
        );
      }
    };
    client.on("error", (error) => done(error));
    client.on("close", () => done());
    client.connect({
      host,
      port,
      username: "probe",
      readyTimeout: RELAY_CONNECT_TIMEOUT_MS,
      hostVerifier: (key: Buffer) => {
        found = { hostKey: hostKeyLine(key), fingerprint: fingerprintOfBlob(key) };
        setImmediate(() => done());
        return false;
      },
    });
  });
}

/** 登录服务器（只用钥匙）。服务器钥匙和记下的不一样就拒绝。 */
export function connectRelay(
  config: RelayConfig & { host: string; hostKey: string },
  privateKey: string,
): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    const expected = Buffer.from(config.hostKey.trim().split(/\s+/)[1] ?? "", "base64");
    let mismatch = false;
    let settled = false;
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
        new Error(
          mismatch
            ? "服务器的钥匙和记下的不一样，已拒绝连接（服务器重装过就在设置里重新核对一次）"
            : `连服务器没成功：${error.message}`,
        ),
      );
    });
    client.connect({
      host: config.host,
      port: config.port,
      username: config.user,
      privateKey,
      readyTimeout: RELAY_CONNECT_TIMEOUT_MS,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      hostVerifier: (key: Buffer) => {
        if (!key.equals(expected)) {
          mismatch = true;
          return false;
        }
        return true;
      },
    });
    // 关掉 TCP 攒小包（Nagle）：ssh2 默认不关，一来一回的小包在 Linux 上每次要多等约 40 毫秒
    client.setNoDelay(true);
  });
}

/** A：经服务器打通到 B 在服务器上那个端口的一条流。流关了服务器连接也关。 */
export async function openRelayTunnel(
  config: RelayConfig & { host: string; hostKey: string },
  privateKey: string,
  targetPort: number,
): Promise<Duplex> {
  const client = await connectRelay(config, privateKey);
  return await new Promise<Duplex>((resolve, reject) => {
    client.forwardOut("127.0.0.1", 0, "127.0.0.1", targetPort, (error, stream) => {
      if (error !== undefined) {
        client.end();
        reject(
          new Error(
            `服务器没让转到对方（端口 ${targetPort}）：${error.message}。对方可能没连上服务器，或者服务器上没给本机的钥匙开这个端口`,
          ),
        );
        return;
      }
      stream.on("close", () => client.end());
      resolve(stream);
    });
  });
}

export type RelayPublishState = "off" | "connecting" | "online" | "error";

/** B：一直保持一条到服务器的连接，开着反向转发，转进来的连接交给内置 SSH 服务。断了按退避重连。 */
export class RelayPublisher {
  private client: Client | undefined;
  private timer: NodeJS.Timeout | undefined;
  private delay = RECONNECT_MIN_MS;
  private stopped = true;
  state: RelayPublishState = "off";
  error: string | undefined;

  constructor(
    private readonly deps: {
      readonly config: () => Promise<RelayConfig>;
      readonly privateKey: () => string;
      readonly accept: (stream: Duplex) => void;
      readonly log: (message: string) => void;
      readonly onState?: () => void;
    },
  ) {}

  private setState(state: RelayPublishState, error?: string): void {
    this.state = state;
    this.error = error;
    this.deps.onState?.();
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  private schedule(): void {
    if (this.stopped) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.connect(), this.delay);
    this.timer.unref();
    this.delay = Math.min(this.delay * 2, RECONNECT_MAX_MS);
  }

  private async connect(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const config = await this.deps.config();
    if (!config.publish || !relayReady(config)) {
      this.setState("off");
      return;
    }
    this.setState("connecting");
    let client: Client;
    try {
      client = await connectRelay(config, this.deps.privateKey());
    } catch (error) {
      this.setState("error", error instanceof Error ? error.message : String(error));
      this.schedule();
      return;
    }
    if (this.stopped) {
      client.end();
      return;
    }
    this.client = client;
    client.on("tcp connection", (_info, accept) => {
      this.deps.accept(accept());
    });
    client.on("close", () => {
      if (this.client === client) {
        this.client = undefined;
        this.setState("error", "和服务器的连接断了，正在重连");
        this.schedule();
      }
    });
    client.forwardIn("127.0.0.1", config.listenPort, (error) => {
      if (error !== undefined) {
        this.setState(
          "error",
          `服务器没让开端口 ${config.listenPort}：${error.message}。检查服务器上这把钥匙的设置脚本有没有跑过、端口是不是被占了`,
        );
        client.end();
        return;
      }
      this.delay = RECONNECT_MIN_MS;
      this.setState("online");
      this.deps.log(`经云服务器接受连接：${config.host}:${config.listenPort}`);
    });
  }

  /** 配置改了：断开重连。 */
  restart(): void {
    this.stop();
    this.start();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    const client = this.client;
    this.client = undefined;
    client?.end();
    this.setState("off");
  }
}
