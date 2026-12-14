/**
 * 远程主机：连过来的地址算哪一种（R1.4；七-3 加了 Tailscale 和公网，docs/远程多平台与联机方式计划.md §5、§18）。
 *
 * - 本机、私有网段、链路本地、IPv6 唯一本地：局域网，一直放行；
 * - `100.64.0.0/10`（Tailscale 这类组网工具用的网段）：当局域网放行，界面上叫 Tailscale；
 * - 别的：公网，B 开了「允许从公网连接」才放行。
 * 经云服务器中转进来的连接不经过这里（它们是被转进来的，另有标记）。
 */

import { isIPv4, isIPv6 } from "node:net";

export type SourceKind = "loopback" | "lan" | "vpn" | "public";

function ipv4Parts(ip: string): readonly number[] | undefined {
  if (!isIPv4(ip)) {
    return undefined;
  }
  return ip.split(".").map((part) => Number(part));
}

function ipv4Kind(ip: string): SourceKind | undefined {
  const p = ipv4Parts(ip);
  if (p === undefined) {
    return undefined;
  }
  const [a = -1, b = -1] = p;
  if (a === 127) {
    return "loopback";
  }
  if (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) // 链路本地（没有路由器分地址时）
  ) {
    return "lan";
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return "vpn";
  }
  if (
    a === 0 ||
    a >= 224 ||
    // 198.18.0.0/15 测速用的保留段（代理软件的虚拟网卡常用它）；192.0.0.0/24、文档用的三个 TEST-NET
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 192 && b === 0 && (p[2] === 0 || p[2] === 2)) ||
    (a === 198 && b === 51 && p[2] === 100) ||
    (a === 203 && b === 0 && p[2] === 113)
  ) {
    // 0.x、组播、保留：不是能连过来的地址
    return undefined;
  }
  return "public";
}

/** 一个地址算哪一种；不是合法地址回 undefined。 */
export function classifySource(address: string | undefined): SourceKind | undefined {
  if (address === undefined || address === "") {
    return undefined;
  }
  // IPv4 映射到 IPv6 的写法：::ffff:192.168.1.5
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped?.[1] !== undefined) {
    return ipv4Kind(mapped[1]);
  }
  if (isIPv4(address)) {
    return ipv4Kind(address);
  }
  const lower = address.toLowerCase().replace(/%.*$/, "");
  if (!isIPv6(lower)) {
    return undefined;
  }
  if (lower === "::1") {
    return "loopback";
  }
  // fe80::/10 链路本地；fc00::/7 唯一本地（Tailscale 的 IPv6 也在这里面）
  if (/^fe[89ab]/.test(lower) || /^f[cd]/.test(lower)) {
    return "lan";
  }
  if (lower === "::" || /^ff/.test(lower)) {
    return undefined;
  }
  return "public";
}

/** 这个来源算不算局域网（本机、私有网段、链路本地、Tailscale）：局域网发现只理这些。 */
export function isAllowedLanSource(address: string | undefined): boolean {
  const kind = classifySource(address);
  return kind !== undefined && kind !== "public";
}
