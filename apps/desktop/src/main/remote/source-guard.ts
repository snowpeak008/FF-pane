/**
 * 远程主机：B 端按来源地址防人乱试（七-3 第 1 步，docs/远程多平台与联机方式计划.md §5、§18）。
 *
 * 开了公网以后，谁都能连到 B 的端口上来试。配对码另有防猜（pairing.ts），这里管连接本身：
 * - 同一个地址 10 分钟里登录失败 10 次，封 30 分钟；
 * - 同一个地址同时没登录好的连接最多 4 条（占满了别人就连不上）；
 * - 同一个地址一分钟最多新连 30 次。
 * 本机和经云服务器中转进来的不管（中转的都是一个来源，而且已经过了服务器那一关）。
 * 只在内存里记，B 重启就清掉；B 的主人能在设置里看到被封的地址、点「解封」。
 */

export const GUARD_FAIL_WINDOW_MS = 10 * 60 * 1000;
export const GUARD_FAIL_MAX = 10;
export const GUARD_BAN_MS = 30 * 60 * 1000;
export const GUARD_PENDING_MAX = 4;
export const GUARD_OPEN_WINDOW_MS = 60 * 1000;
export const GUARD_OPEN_MAX = 30;
/** 连上以后多久还没登录好就断开。 */
export const AUTH_DEADLINE_MS = 20 * 1000;
/** 最多记多少个地址（太多时先丢最久没动静的）。 */
const GUARD_SOURCES_MAX = 2000;

export type AdmitResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "banned" | "too-many" | "too-fast" };

/** 一条连接怎么结束的：登录上了、试过登录没成、根本没试（比如只来拿钥匙核对指纹）。 */
export type SettleOutcome = "ok" | "failed" | "none";

export interface BlockedSource {
  readonly address: string;
  readonly until: number;
  /** 被封前失败了几次。 */
  readonly fails: number;
}

interface SourceState {
  fails: number[];
  opens: number[];
  pending: number;
  bannedUntil: number;
  /** 被封那一下记的失败次数（解封或者到期前给界面看）。 */
  bannedFails: number;
  touchedAt: number;
}

export class SourceGuard {
  private readonly sources = new Map<string, SourceState>();

  constructor(private readonly now: () => number = Date.now) {}

  private state(address: string): SourceState {
    let state = this.sources.get(address);
    if (state === undefined) {
      if (this.sources.size >= GUARD_SOURCES_MAX) {
        this.evict();
      }
      state = { fails: [], opens: [], pending: 0, bannedUntil: 0, bannedFails: 0, touchedAt: 0 };
      this.sources.set(address, state);
    }
    state.touchedAt = this.now();
    return state;
  }

  private evict(): void {
    let oldest: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [address, state] of this.sources) {
      if (state.pending === 0 && state.touchedAt < oldestAt) {
        oldest = address;
        oldestAt = state.touchedAt;
      }
    }
    if (oldest !== undefined) {
      this.sources.delete(oldest);
    }
  }

  /** 一条新连接来了。放行时算一条「没登录好的」，之后一定要 settle。 */
  admit(address: string): AdmitResult {
    const at = this.now();
    const state = this.state(address);
    if (state.bannedUntil > at) {
      return { ok: false, reason: "banned" };
    }
    state.opens = state.opens.filter((t) => at - t < GUARD_OPEN_WINDOW_MS);
    if (state.opens.length >= GUARD_OPEN_MAX) {
      return { ok: false, reason: "too-fast" };
    }
    if (state.pending >= GUARD_PENDING_MAX) {
      return { ok: false, reason: "too-many" };
    }
    state.opens.push(at);
    state.pending += 1;
    return { ok: true };
  }

  /** 放行过的连接登录上了，或者没登录上就断了。 */
  settle(address: string, outcome: SettleOutcome): void {
    const at = this.now();
    const state = this.state(address);
    state.pending = Math.max(0, state.pending - 1);
    if (outcome === "ok") {
      state.fails = [];
      return;
    }
    if (outcome === "none") {
      return;
    }
    state.fails = state.fails.filter((t) => at - t < GUARD_FAIL_WINDOW_MS);
    state.fails.push(at);
    if (state.fails.length >= GUARD_FAIL_MAX) {
      state.bannedUntil = at + GUARD_BAN_MS;
      state.bannedFails = state.fails.length;
      state.fails = [];
    }
  }

  /** 现在被封着的地址。 */
  blocked(): readonly BlockedSource[] {
    const at = this.now();
    const out: BlockedSource[] = [];
    for (const [address, state] of this.sources) {
      if (state.bannedUntil > at) {
        out.push({ address, until: state.bannedUntil, fails: state.bannedFails });
      }
    }
    return out.sort((a, b) => b.until - a.until);
  }

  /** B 的主人点了「解封」。 */
  unblock(address: string): boolean {
    const state = this.sources.get(address);
    if (state === undefined || state.bannedUntil <= this.now()) {
      return false;
    }
    state.bannedUntil = 0;
    state.bannedFails = 0;
    state.fails = [];
    state.opens = [];
    return true;
  }
}
