/**
 * 远程主机：配对码（R1.3；七-1 改成 30 秒自动换，docs/远程多平台与联机方式计划.md §4.1）。
 *
 * - B 的主人点「生成配对码」后，屏幕上一直有一个 6 位码，每 30 秒自动换一个。
 *   认当前和上一个（刚念给对方就换了也不要紧）。码只在主进程内存里，只存摘要比对。
 * - 防猜：同一来源错 5 次封 10 分钟；所有尝试每分钟最多 20 次，超了整体暂停 1 分钟，
 *   界面上写「有人在反复试配对码」。
 * - 用对了立刻作废，这次配对就结束（一次配一台、一个项目；要再配一台就再点生成）。
 *   生成后 10 分钟没配上就自己关（免得忘了关一直开着）。
 * - 生成时选好这次给哪些开放项目。
 */

import { createHash, randomInt, timingSafeEqual } from "node:crypto";

/** 多久换一个码。 */
export const PAIRING_ROTATE_MS = 30 * 1000;
/** 生成后多久自己关。 */
export const PAIRING_SESSION_MS = 10 * 60 * 1000;
/** 同一来源错几次封掉。 */
export const PAIRING_SOURCE_MAX_WRONG = 5;
export const PAIRING_SOURCE_BLOCK_MS = 10 * 60 * 1000;
/** 所有来源加起来，一分钟最多试几次。 */
export const PAIRING_GLOBAL_MAX_PER_MIN = 20;
export const PAIRING_GLOBAL_PAUSE_MS = 60 * 1000;

export interface PairingView {
  readonly code: string;
  /** 什么时候换下一个码。 */
  readonly rotatesAt: number;
  /** 什么时候自己关。 */
  readonly endsAt: number;
  readonly projectIds: readonly string[];
  /** 有人在反复试配对码，暂停到这个时候。 */
  readonly pausedUntil?: number;
}

export type PairingResult =
  | { readonly ok: true; readonly projectIds: readonly string[] }
  | {
      readonly ok: false;
      /** none：没在配对；wrong：码不对；blocked：这个来源错太多被封；paused：整体暂停中。 */
      readonly reason: "none" | "wrong" | "blocked" | "paused";
    };

interface IssuedCode {
  readonly digest: Buffer;
  /** 明文只留着给 B 的界面显示（B 自己的主进程内存里），不落盘。 */
  readonly code: string;
  readonly issuedAt: number;
}

interface Session {
  readonly projectIds: readonly string[];
  readonly endsAt: number;
  current: IssuedCode;
  /** 上一个码，在 current 这一段里还认。 */
  previous: IssuedCode | undefined;
}

interface SourceState {
  wrong: number;
  blockedUntil: number;
}

function digestOf(code: string): Buffer {
  return createHash("sha256").update(`ffpane-pair:${code}`).digest();
}

export class PairingCodes {
  private session: Session | undefined;
  private readonly sources = new Map<string, SourceState>();
  /** 最近一分钟里所有尝试的时间。 */
  private attempts: number[] = [];
  private pausedUntil = 0;

  constructor(
    private readonly now: () => number,
    private readonly random: (max: number) => number = (max) => randomInt(max),
  ) {}

  create(projectIds: readonly string[]): PairingView {
    const at = this.now();
    this.session = {
      projectIds: [...new Set(projectIds)],
      endsAt: at + PAIRING_SESSION_MS,
      current: this.issue(at, undefined),
      previous: undefined,
    };
    return this.toView(this.session);
  }

  cancel(): void {
    this.session = undefined;
  }

  /** 当前的码（到点就换；过了 10 分钟当没有）。 */
  current(): PairingView | undefined {
    const session = this.live();
    return session === undefined ? undefined : this.toView(session);
  }

  /** 对方交来一个码。source 是来源（IP，经云服务器的都算一个来源）。 */
  tryCode(code: string, source = "?"): PairingResult {
    const at = this.now();
    const session = this.live();
    if (session === undefined) {
      return { ok: false, reason: "none" };
    }
    const state = this.sources.get(source) ?? { wrong: 0, blockedUntil: 0 };
    if (state.blockedUntil > at) {
      return { ok: false, reason: "blocked" };
    }
    if (this.pausedUntil > at) {
      return { ok: false, reason: "paused" };
    }
    this.attempts = this.attempts.filter((t) => t > at - 60_000);
    this.attempts.push(at);
    if (this.attempts.length > PAIRING_GLOBAL_MAX_PER_MIN) {
      this.pausedUntil = at + PAIRING_GLOBAL_PAUSE_MS;
      this.attempts = [];
      return { ok: false, reason: "paused" };
    }
    const given = digestOf(code.trim());
    const matches = (issued: IssuedCode | undefined): boolean =>
      issued !== undefined && timingSafeEqual(given, issued.digest);
    if (matches(session.current) || matches(session.previous)) {
      // 用对了立刻作废，这次配对结束。
      this.session = undefined;
      this.sources.delete(source);
      return { ok: true, projectIds: session.projectIds };
    }
    state.wrong += 1;
    if (state.wrong >= PAIRING_SOURCE_MAX_WRONG) {
      state.wrong = 0;
      state.blockedUntil = at + PAIRING_SOURCE_BLOCK_MS;
    }
    this.sources.set(source, state);
    return { ok: false, reason: "wrong" };
  }

  /** 还开着的配对，顺手把码换到现在这一段。 */
  private live(): Session | undefined {
    const session = this.session;
    const at = this.now();
    if (session === undefined) {
      return undefined;
    }
    if (at >= session.endsAt) {
      this.session = undefined;
      return undefined;
    }
    const elapsed = at - session.current.issuedAt;
    if (elapsed >= PAIRING_ROTATE_MS) {
      const periods = Math.floor(elapsed / PAIRING_ROTATE_MS);
      // 只差一段：刚才显示的码变成「上一个」；差了好几段说明这期间没人看过，旧码都不认。
      session.previous = periods === 1 ? session.current : undefined;
      session.current = this.issue(
        session.current.issuedAt + periods * PAIRING_ROTATE_MS,
        session.previous,
      );
    }
    return session;
  }

  /** 发一个新码，不和刚才那个一样。 */
  private issue(issuedAt: number, avoid: IssuedCode | undefined): IssuedCode {
    let code = String(this.random(1_000_000)).padStart(6, "0");
    for (let i = 0; i < 5 && code === avoid?.code; i += 1) {
      code = String(this.random(1_000_000)).padStart(6, "0");
    }
    return { digest: digestOf(code), code, issuedAt };
  }

  private toView(session: Session): PairingView {
    const at = this.now();
    return {
      code: session.current.code,
      rotatesAt: Math.min(session.current.issuedAt + PAIRING_ROTATE_MS, session.endsAt),
      endsAt: session.endsAt,
      projectIds: session.projectIds,
      ...(this.pausedUntil > at ? { pausedUntil: this.pausedUntil } : {}),
    };
  }
}
