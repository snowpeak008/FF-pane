/**
 * 远程主机：内置 SSH 服务只接受哪些来源（R1.4）。
 * 第一到三期只走局域网：本机、私有网段、链路本地。公网地址一律拒绝。
 * 经云服务器中转进来的连接不经过这里（它们是被转进来的，另有标记）。
 */

import { isIPv4, isIPv6 } from "node:net";

function ipv4Parts(ip: string): readonly number[] | undefined {
  if (!isIPv4(ip)) {
    return undefined;
  }
  return ip.split(".").map((part) => Number(part));
}

function isPrivateIpv4(ip: string): boolean {
  const p = ipv4Parts(ip);
  if (p === undefined) {
    return false;
  }
  const [a = -1, b = -1] = p;
  return (
    a === 127 || // 本机
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) // 链路本地（没有路由器分地址时）
  );
}

/** 这个来源地址能不能连本机的内置 SSH 服务。 */
export function isAllowedLanSource(address: string | undefined): boolean {
  if (address === undefined || address === "") {
    return false;
  }
  // IPv4 映射到 IPv6 的写法：::ffff:192.168.1.5
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped?.[1] !== undefined) {
    return isPrivateIpv4(mapped[1]);
  }
  if (isIPv4(address)) {
    return isPrivateIpv4(address);
  }
  if (!isIPv6(address)) {
    return false;
  }
  const lower = address.toLowerCase().replace(/%.*$/, "");
  if (lower === "::1") {
    return true;
  }
  // fe80::/10 链路本地；fc00::/7 唯一本地
  return /^fe[89ab]/.test(lower) || /^f[cd]/.test(lower);
}
