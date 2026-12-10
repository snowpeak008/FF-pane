/**
 * 远程主机：配对码（R1.3）。
 *
 * B 的主人点「生成配对码」：6 位数字，密码学随机，只存摘要；5 分钟有效、最多试 5 次、用一次作废。
 * 同一时间只有一个码，再生成就顶掉旧的。生成时选好这次给哪些开放项目。
 */

import { createHash, randomInt, timingSafeEqual } from "node:crypto";

export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
export const PAIRING_MAX_TRIES = 5;

export interface PairingView {
  readonly code: string;
  readonly expiresAt: number;
  readonly projectIds: readonly string[];
  readonly triesLeft: number;
}

export type PairingResult =
  | { readonly ok: true; readonly projectIds: readonly string[] }
  | { readonly ok: false; readonly reason: "none" | "expired" | "wrong" | "used-up" };

interface ActiveCode {
  readonly digest: Buffer;
  /** 明文只留着给 B 的界面显示（B 自己的主进程内存里），不落盘。 */
  readonly code: string;
  readonly expiresAt: number;
  readonly projectIds: readonly string[];
  tries: number;
}

function digestOf(code: string): Buffer {
  return createHash("sha256").update(`ffpane-pair:${code}`).digest();
}

export class PairingCodes {
  private active: ActiveCode | undefined;

  constructor(
    private readonly now: () => number,
    private readonly random: (max: number) => number = (max) => randomInt(max),
  ) {}

  create(projectIds: readonly string[]): PairingView {
    const code = String(this.random(1_000_000)).padStart(6, "0");
    this.active = {
      digest: digestOf(code),
      code,
      expiresAt: this.now() + PAIRING_CODE_TTL_MS,
      projectIds: [...new Set(projectIds)],
      tries: 0,
    };
    return this.toView(this.active);
  }

  cancel(): void {
    this.active = undefined;
  }

  /** 当前有效的码（过期的当没有）。 */
  current(): PairingView | undefined {
    const active = this.active;
    if (active === undefined) {
      return undefined;
    }
    if (this.now() >= active.expiresAt || active.tries >= PAIRING_MAX_TRIES) {
      this.active = undefined;
      return undefined;
    }
    return this.toView(active);
  }

  /** 对方交来一个码。对了就作废这个码并返回给哪些项目；错了记一次。 */
  tryCode(code: string): PairingResult {
    const active = this.active;
    if (active === undefined) {
      return { ok: false, reason: "none" };
    }
    if (this.now() >= active.expiresAt) {
      this.active = undefined;
      return { ok: false, reason: "expired" };
    }
    if (active.tries >= PAIRING_MAX_TRIES) {
      this.active = undefined;
      return { ok: false, reason: "used-up" };
    }
    const given = digestOf(code.trim());
    if (timingSafeEqual(given, active.digest)) {
      this.active = undefined;
      return { ok: true, projectIds: active.projectIds };
    }
    active.tries += 1;
    if (active.tries >= PAIRING_MAX_TRIES) {
      this.active = undefined;
      return { ok: false, reason: "used-up" };
    }
    return { ok: false, reason: "wrong" };
  }

  private toView(active: ActiveCode): PairingView {
    return {
      code: active.code,
      expiresAt: active.expiresAt,
      projectIds: active.projectIds,
      triesLeft: PAIRING_MAX_TRIES - active.tries,
    };
  }
}
