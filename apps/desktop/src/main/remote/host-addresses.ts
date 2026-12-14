/**
 * 远程主机：B 报给 A 的地址列表（七-3 第 2 步，docs/远程多平台与联机方式计划.md §5、§18）。
 *
 * B 打招呼时把自己能被连到的地址都报给 A：各网卡的局域网地址、Tailscale 这类组网的地址；
 * 开了「允许从公网连接」时再报网卡上的公网地址（多半是 IPv6）、B 的主人填的公网地址、UPnP 拿到的地址。
 * A 记在这台设备上，连的时候按局域网 → Tailscale → 公网 → 中转一层层试（第 3 步）。
 * 列表是 B 自己说的，A 照样核对 B 的钥匙，地址不对只是连不上，冒充不了。
 */

import type { NetworkInterfaceInfo } from "node:os";
import { classifySource } from "./addresses";
import { isPublicHost, isPublicPort } from "./host-config";

export const HOST_ADDRESS_KINDS = ["lan", "vpn", "public"] as const;
/** 局域网、Tailscale 这类组网、公网。 */
export type HostAddressKind = (typeof HOST_ADDRESS_KINDS)[number];
/** 地址哪来的：网卡上的、B 的主人填的、路由器 UPnP 给的。 */
export type HostAddressSource = "nic" | "manual" | "upnp";

export interface HostAddress {
  readonly host: string;
  readonly port: number;
  readonly kind: HostAddressKind;
  readonly source: HostAddressSource;
}

/** 最多报几个（虚拟网卡多的电脑能有一长串）。 */
export const HOST_ADDRESSES_MAX = 16;

export interface LocalAddressOptions {
  /** 本机内置 SSH 服务在听的端口。 */
  readonly port: number;
  readonly publicEnabled: boolean;
  /** B 的主人填的公网地址（域名或 IP）和路由器上对外的端口。 */
  readonly publicHost?: string;
  readonly publicPort?: number;
  /** UPnP 在路由器上开好的口子（第 4 步）。 */
  readonly upnp?: { readonly host: string; readonly port: number };
}

/** 虚拟网卡（WSL、Hyper-V、虚拟机、Docker、代理软件）：别的电脑多半连不上，排在真网卡后面。 */
const VIRTUAL_NIC =
  /vEthernet|WSL|Hyper-V|VMware|VirtualBox|vbox|docker|br-|veth|virbr|utun|tun|tap|Clash|Meta|Tailscale|ZeroTier/i;

/** 局域网里常见的家用网段排前面：192.168 → 10 → 172.16/12 → 链路本地 → IPv6。 */
function lanRank(host: string): number {
  if (host.includes(":")) {
    return 4;
  }
  if (host.startsWith("192.168.")) {
    return 0;
  }
  if (host.startsWith("10.")) {
    return 1;
  }
  if (host.startsWith("169.254.")) {
    return 3;
  }
  return 2;
}

function order(a: HostAddress, virtual: boolean): number {
  const kind = HOST_ADDRESS_KINDS.indexOf(a.kind) * 100;
  const source = a.source === "nic" ? 0 : a.source === "manual" ? 40 : 60;
  const v6 = a.host.includes(":") ? 1 : 0;
  const lan = a.kind === "lan" ? lanRank(a.host) : 0;
  return kind + source + (virtual ? 20 : 0) + lan * 2 + v6;
}

/** B：本机现在的地址列表。网卡列表由调用方给（`os.networkInterfaces()`），方便测试。 */
export function localAddresses(
  interfaces: NodeJS.Dict<readonly NetworkInterfaceInfo[]>,
  options: LocalAddressOptions,
): readonly HostAddress[] {
  const out: { readonly address: HostAddress; readonly virtual: boolean }[] = [];
  const seen = new Set<string>();
  const add = (address: HostAddress, virtual = false): void => {
    const key = `${address.host.toLowerCase()}|${address.port}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ address, virtual });
    }
  };
  for (const [name, list] of Object.entries(interfaces)) {
    const virtual = VIRTUAL_NIC.test(name);
    for (const item of list ?? []) {
      if (item.internal) {
        continue;
      }
      const host = item.address.replace(/%.*$/, "");
      // IPv6 链路本地要带网卡编号才能连，别的电脑用不上
      if (/^fe[89ab]/i.test(host)) {
        continue;
      }
      const kind = classifySource(host);
      if (kind === "lan" || kind === "vpn") {
        add({ host, port: options.port, kind, source: "nic" }, virtual && kind === "lan");
      } else if (kind === "public" && options.publicEnabled) {
        add({ host, port: options.port, kind: "public", source: "nic" }, virtual);
      }
    }
  }
  if (options.publicEnabled && options.publicHost !== undefined) {
    add({
      host: options.publicHost,
      port: options.publicPort ?? options.port,
      kind: "public",
      source: "manual",
    });
  }
  if (options.publicEnabled && options.upnp !== undefined) {
    add({ host: options.upnp.host, port: options.upnp.port, kind: "public", source: "upnp" });
  }
  return out
    .map((item, index) => ({ ...item, index }))
    .sort((a, b) => order(a.address, a.virtual) - order(b.address, b.virtual) || a.index - b.index)
    .slice(0, HOST_ADDRESSES_MAX)
    .map((x) => x.address);
}

/** A：读 B 报来的地址列表。认不出的条目丢掉；不是列表回 undefined（旧版 B 不报）。 */
export function parseHostAddresses(raw: unknown): readonly HostAddress[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const out: HostAddress[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, HOST_ADDRESSES_MAX * 2)) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const r = item as Record<string, unknown>;
    const kind = r["kind"];
    const source = r["source"];
    if (
      !isPublicHost(r["host"]) ||
      !isPublicPort(r["port"]) ||
      typeof kind !== "string" ||
      !(HOST_ADDRESS_KINDS as readonly string[]).includes(kind)
    ) {
      continue;
    }
    const key = `${r["host"].toLowerCase()}|${r["port"]}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({
      host: r["host"],
      port: r["port"],
      kind: kind as HostAddressKind,
      source: source === "manual" || source === "upnp" ? source : "nic",
    });
    if (out.length >= HOST_ADDRESSES_MAX) {
      break;
    }
  }
  return out;
}

export function sameAddresses(
  a: readonly HostAddress[] | undefined,
  b: readonly HostAddress[] | undefined,
): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return (
    a.length === b.length &&
    a.every(
      (x, i) =>
        x.host === b[i]?.host &&
        x.port === b[i]?.port &&
        x.kind === b[i]?.kind &&
        x.source === b[i]?.source,
    )
  );
}
