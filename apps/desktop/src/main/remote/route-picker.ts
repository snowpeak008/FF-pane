/**
 * 远程主机：A 连 B 时选哪条路（七-3 第 3 步，docs/远程多平台与联机方式计划.md §5、§18）。
 *
 * - 候选地址：配对时填的地址、B 报来的地址列表（host-addresses.ts）、云服务器中转。
 * - 一层一层试：局域网 → Tailscale 这类组网 → 公网 → 中转。同一层的几个地址一起试，谁先通用谁，
 *   晚通的关掉；整层都不通才试下一层。
 * - 钥匙不对的地址跳过：多半是换了地址以后那个地址上是别的电脑。只有配对时填的那个地址钥匙不对、
 *   而且别的都不通时，才当成「可能有人冒充」报出来。
 * - 对方不认这台电脑（被移除了）：这就是那台 B 说的，不再往下试。
 */

import { classifySource } from "./addresses";
import { RemoteConnectError } from "./client";
import type { KnownDevice } from "./client-config";

export const ROUTE_KINDS = ["lan", "vpn", "public", "relay"] as const;
/** 局域网、Tailscale 这类组网、公网、经云服务器中转。 */
export type RouteKind = (typeof ROUTE_KINDS)[number];

export interface RouteCandidate {
  readonly kind: RouteKind;
  /** 中转时是 "relay"。 */
  readonly host: string;
  /** 中转时是对方在服务器上的端口。 */
  readonly port: number;
  /** 配对时填的那个地址。 */
  readonly primary?: boolean;
}

/** 每层等多久算不通。 */
export const ROUTE_TIMEOUTS_MS: Readonly<Record<RouteKind, number>> = {
  lan: 3000,
  vpn: 4000,
  public: 8000,
  relay: 10_000,
};

/** 一个地址算哪层。域名当公网（局域网的地址 B 会自己报）。 */
export function routeKindOfHost(host: string): Exclude<RouteKind, "relay"> {
  const kind = classifySource(host);
  return kind === "loopback" || kind === "lan" ? "lan" : kind === "vpn" ? "vpn" : "public";
}

export function routeRank(kind: RouteKind): number {
  return ROUTE_KINDS.indexOf(kind);
}

/**
 * 这台设备的候选地址，按层分好（空的层不要）。
 * relayOnlyHost：只经中转配对的设备，配对地址那里写的占位名字。
 */
export function routeTiers(
  device: KnownDevice,
  options: { readonly canRelay: boolean; readonly relayOnlyHost: string },
): readonly (readonly RouteCandidate[])[] {
  const byKind = new Map<RouteKind, RouteCandidate[]>(ROUTE_KINDS.map((k) => [k, []]));
  const seen = new Set<string>();
  const add = (candidate: RouteCandidate): void => {
    const key = `${candidate.kind === "relay" ? "relay" : candidate.host.toLowerCase()}|${candidate.port}`;
    if (!seen.has(key)) {
      seen.add(key);
      byKind.get(candidate.kind)?.push(candidate);
    }
  };
  if (device.host !== options.relayOnlyHost) {
    add({
      kind: routeKindOfHost(device.host),
      host: device.host,
      port: device.port,
      primary: true,
    });
  }
  for (const address of device.addresses ?? []) {
    // 用 A 这边的眼光再分一次（B 报的种类只作参考）
    const kind = address.kind === "public" ? "public" : routeKindOfHost(address.host);
    add({ kind, host: address.host, port: address.port });
  }
  if (options.canRelay && device.relayPort !== undefined) {
    add({ kind: "relay", host: "relay", port: device.relayPort });
  }
  return ROUTE_KINDS.map((k) => byKind.get(k) ?? []).filter((tier) => tier.length > 0);
}

export interface RouteAttempt {
  readonly candidate: RouteCandidate;
  readonly ok: boolean;
  /** 连上或失败花了多久。 */
  readonly ms: number;
  readonly error?: string;
}

export interface PickedRoute<C> {
  readonly client: C;
  readonly candidate: RouteCandidate;
  readonly ms: number;
  readonly attempts: readonly RouteAttempt[];
}

/** 所有地址都不通：带着每个地址试的结果。 */
export class RouteConnectError extends RemoteConnectError {
  constructor(
    kind: RemoteConnectError["kind"],
    message: string,
    readonly attempts: readonly RouteAttempt[],
  ) {
    super(kind, message);
  }
}

function errorKind(error: unknown): RemoteConnectError["kind"] {
  return error instanceof RemoteConnectError ? error.kind : "unreachable";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 按层试，返回第一个通的连接。都不通抛 RouteConnectError。 */
export async function pickRoute<C>(
  tiers: readonly (readonly RouteCandidate[])[],
  connect: (candidate: RouteCandidate, timeoutMs: number) => Promise<C>,
  close: (client: C) => void,
  options: {
    readonly now?: () => number;
    readonly timeouts?: Partial<Record<RouteKind, number>>;
  } = {},
): Promise<PickedRoute<C>> {
  const now = options.now ?? Date.now;
  const attempts: RouteAttempt[] = [];
  const failures: { readonly candidate: RouteCandidate; readonly error: unknown }[] = [];
  for (const tier of tiers) {
    const won = await new Promise<
      | { readonly client: C; readonly candidate: RouteCandidate; readonly ms: number }
      | { readonly denied: unknown }
      | undefined
    >((resolve) => {
      let pending = tier.length;
      let done = false;
      for (const candidate of tier) {
        const started = now();
        const timeoutMs = options.timeouts?.[candidate.kind] ?? ROUTE_TIMEOUTS_MS[candidate.kind];
        connect(candidate, timeoutMs).then(
          (client) => {
            const ms = now() - started;
            attempts.push({ candidate, ok: true, ms });
            if (done) {
              close(client);
              return;
            }
            done = true;
            resolve({ client, candidate, ms });
          },
          (error: unknown) => {
            attempts.push({ candidate, ok: false, ms: now() - started, error: errorText(error) });
            failures.push({ candidate, error });
            pending -= 1;
            if (done) {
              return;
            }
            if (errorKind(error) === "denied") {
              done = true;
              resolve({ denied: error });
              return;
            }
            if (pending === 0) {
              done = true;
              resolve(undefined);
            }
          },
        );
      }
    });
    if (won === undefined) {
      continue;
    }
    if ("denied" in won) {
      throw new RouteConnectError("denied", errorText(won.denied), attempts);
    }
    return { ...won, attempts };
  }
  const impostor = failures.find(
    (f) => f.candidate.primary === true && errorKind(f.error) === "key-mismatch",
  );
  if (impostor !== undefined) {
    throw new RouteConnectError("key-mismatch", errorText(impostor.error), attempts);
  }
  const last = failures[failures.length - 1];
  if (last === undefined) {
    throw new RouteConnectError("unreachable", "这台设备没有能连的地址", attempts);
  }
  // 别的地址钥匙不对（多半是那个地址上换成了别的电脑）不拿来当理由
  const shown = [...failures].reverse().find((f) => errorKind(f.error) !== "key-mismatch") ?? last;
  const lastText = errorText(shown.error);
  const kind = failures.every((f) => errorKind(f.error) === "timeout") ? "timeout" : "unreachable";
  throw new RouteConnectError(
    kind,
    failures.length === 1
      ? lastText
      : `试了 ${failures.length} 个地址都不通（最后一个：${lastText}）`,
    attempts,
  );
}
