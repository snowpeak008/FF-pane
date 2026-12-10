/**
 * 远程主机：局域网发现（R1.7）。
 *
 * B 开着「允许连接」时在 UDP 端口上听；A 发一个广播问「谁在」，B 回自己的名字、SSH 端口、指纹。
 * 只回局域网来源；回的东西都是本来就要给对方核对的（名字、指纹），不含任何项目信息。
 */

import { createSocket, type Socket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { isAllowedLanSource } from "./addresses";

export const DEFAULT_DISCOVERY_PORT = 47211;
const QUESTION = "FFPANE-DISCOVER 1";

export interface DiscoveryAnswer {
  readonly deviceId: string;
  readonly name: string;
  readonly port: number;
  readonly fingerprint: string;
}

export interface FoundDevice extends DiscoveryAnswer {
  readonly host: string;
}

/** 测试和同一台电脑开两个 FF-pane 时，用环境变量换发现端口。 */
export function discoveryPort(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env["FF_PANE_REMOTE_DISCOVERY_PORT"]);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : DEFAULT_DISCOVERY_PORT;
}

export function parseAnswer(text: string): DiscoveryAnswer | undefined {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (
      raw["t"] === "ffpane" &&
      typeof raw["deviceId"] === "string" &&
      typeof raw["name"] === "string" &&
      typeof raw["port"] === "number" &&
      typeof raw["fingerprint"] === "string"
    ) {
      return {
        deviceId: raw["deviceId"].slice(0, 64),
        name: raw["name"].slice(0, 40),
        port: raw["port"],
        fingerprint: raw["fingerprint"].slice(0, 80),
      };
    }
  } catch {
    // 不是我们的
  }
  return undefined;
}

/** 本机各网卡的 IPv4 广播地址。 */
export function broadcastAddresses(): string[] {
  const out = new Set<string>(["255.255.255.255", "127.0.0.1"]);
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family !== "IPv4" || item.internal) {
        continue;
      }
      const ip = item.address.split(".").map(Number);
      const mask = item.netmask.split(".").map(Number);
      if (ip.length === 4 && mask.length === 4) {
        out.add(ip.map((part, i) => (part | (~(mask[i] ?? 255) & 255)) >>> 0).join("."));
      }
    }
  }
  return [...out];
}

export interface DiscoveryResponder {
  close(): void;
}

/** B：开始回应发现请求。端口被占了就不回应（不影响 SSH 服务）。 */
export function startDiscoveryResponder(
  answer: () => DiscoveryAnswer,
  options: { readonly port?: number; readonly log?: (message: string) => void } = {},
): DiscoveryResponder {
  const socket: Socket = createSocket({ type: "udp4", reuseAddr: true });
  socket.on("error", (error) => {
    options.log?.(`局域网发现没开：${error.message}`);
    socket.close();
  });
  socket.on("message", (message, from) => {
    if (message.toString("utf8") !== QUESTION || !isAllowedLanSource(from.address)) {
      return;
    }
    const reply = Buffer.from(JSON.stringify({ t: "ffpane", ...answer() }));
    socket.send(reply, from.port, from.address);
  });
  socket.bind(options.port ?? discoveryPort());
  return {
    close: () => {
      try {
        socket.close();
      } catch {
        // 已经关了
      }
    },
  };
}

/** A：发广播，收一段时间的回答。同一台设备多个地址只留第一个。 */
export function discoverDevices(
  options: {
    readonly port?: number;
    readonly waitMs?: number;
    readonly targets?: readonly string[];
  } = {},
): Promise<FoundDevice[]> {
  return new Promise((resolve) => {
    const found = new Map<string, FoundDevice>();
    const socket = createSocket("udp4");
    const finish = (): void => {
      try {
        socket.close();
      } catch {
        // 已经关了
      }
      resolve([...found.values()]);
    };
    socket.on("error", finish);
    socket.on("message", (message, from) => {
      if (!isAllowedLanSource(from.address)) {
        return;
      }
      const answer = parseAnswer(message.toString("utf8"));
      if (answer !== undefined && !found.has(answer.deviceId)) {
        found.set(answer.deviceId, { ...answer, host: from.address });
      }
    });
    socket.bind(0, () => {
      socket.setBroadcast(true);
      const question = Buffer.from(QUESTION);
      for (const target of options.targets ?? broadcastAddresses()) {
        socket.send(question, options.port ?? discoveryPort(), target, () => {});
      }
      setTimeout(finish, options.waitMs ?? 1500);
    });
  });
}
