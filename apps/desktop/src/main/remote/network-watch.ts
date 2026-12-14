/**
 * 远程主机：本机网络变了没有（七-3 第 3 步，docs/远程多平台与联机方式计划.md §18）。
 *
 * 换 Wi-Fi、开手机热点、插拔网线时，本机的地址会变。旧的 SSH 连接可能已经不通了，
 * 但要等心跳（10 秒 × 3）才知道；这里隔几秒看一次网卡地址，变了就马上通知，好重新选路。
 */

import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";

export const NETWORK_POLL_MS = 3000;

/** 本机对外的地址（不含本机回环），排好序，用来比较变没变。 */
export function networkSignature(interfaces: NodeJS.Dict<readonly NetworkInterfaceInfo[]>): string {
  const list: string[] = [];
  for (const [name, items] of Object.entries(interfaces)) {
    for (const item of items ?? []) {
      if (!item.internal) {
        list.push(`${name}|${item.address}`);
      }
    }
  }
  return list.sort().join(",");
}

export interface NetworkWatch {
  stop(): void;
}

export function watchNetwork(
  onChange: () => void,
  options: {
    readonly intervalMs?: number;
    readonly read?: () => NodeJS.Dict<readonly NetworkInterfaceInfo[]>;
  } = {},
): NetworkWatch {
  const read = options.read ?? networkInterfaces;
  const safeRead = (): string => {
    try {
      return networkSignature(read());
    } catch {
      return "";
    }
  };
  let last = safeRead();
  const timer = setInterval(() => {
    const next = safeRead();
    if (next !== last) {
      last = next;
      onChange();
    }
  }, options.intervalMs ?? NETWORK_POLL_MS);
  timer.unref?.();
  return {
    stop: () => clearInterval(timer),
  };
}
