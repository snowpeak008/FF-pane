/**
 * 远程主机：共享密钥、30 秒滚动密钥和时间戳（七-1 第 3 步，docs/远程多平台与联机方式计划.md §4.3）。
 *
 * - 配对成功时 B 生成 256 位共享密钥，在配对那条加密的 SSH 连接里交给 A（`pair.secret`），
 *   两边都存进系统的加密存储。
 * - 以后每个请求带上 A 的时间和那一段（30 秒）的滚动密钥：用共享密钥对「时间除以 30 秒取整」
 *   算 HMAC-SHA256，取前 8 个字节。和手机验证器一个原理，两边各算各的。
 * - B 核对：时间差不超过 90 秒；密钥是请求时间那一段的；同一条连接上时间不往回走（允许差 30 秒：
 *   几个请求一起发时，先签的大请求可能后到）。
 *   （计划写的是「B 的前一段、当前段、后一段」；按请求时间那一段核对，再加 90 秒的时间差，
 *   一样严，而且两边时钟差几十秒时不会误判。）
 * - 时间差超过 90 秒时直接写「两台电脑的时间差了 N 秒」，不只回一句认证失败。
 *
 * 纯函数，不碰网络和磁盘。
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const ROLLING_STEP_MS = 30 * 1000;
export const CLOCK_SKEW_MAX_MS = 90 * 1000;
/** 同一条连接上的请求可以比上一条早多少（几个请求一起发、大的后到）。 */
export const REORDER_SLACK_MS = 30 * 1000;
const SECRET_BYTES = 32;
const KEY_BYTES = 8;

/** 新的共享密钥（base64）。 */
export function newPairSecret(): string {
  return randomBytes(SECRET_BYTES).toString("base64");
}

/** 共享密钥是不是像样（base64 的 32 字节）。 */
export function isPairSecret(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9+/]{43}=$/.test(value) &&
    Buffer.from(value, "base64").length === SECRET_BYTES
  );
}

/** 某个时间所在那一段的滚动密钥（16 位十六进制）。 */
export function rollingKey(secret: string, atMs: number): string {
  const step = Math.floor(atMs / ROLLING_STEP_MS);
  return createHmac("sha256", Buffer.from(secret, "base64"))
    .update(`ffpane-roll:${step}`)
    .digest()
    .subarray(0, KEY_BYTES)
    .toString("hex");
}

/** 每个请求带的认人信息。 */
export interface RequestAuth {
  /** A 发请求时的时间（毫秒）。 */
  readonly ts: number;
  /** 这个时间那一段的滚动密钥。 */
  readonly rk: string;
}

export function signRequest(secret: string, now: number): RequestAuth {
  return { ts: now, rk: rollingKey(secret, now) };
}

/** 从请求里读认人信息；没带或样子不对回 undefined。 */
export function parseRequestAuth(raw: unknown): RequestAuth | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const ts = r["ts"];
  const rk = r["rk"];
  if (
    typeof ts !== "number" ||
    !Number.isSafeInteger(ts) ||
    ts <= 0 ||
    typeof rk !== "string" ||
    !/^[0-9a-f]{16}$/.test(rk)
  ) {
    return undefined;
  }
  return { ts, rk };
}

export type AuthCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "clock" | "denied"; readonly error: string };

/** 「两台电脑的时间差了 N 秒」：给人和 AI 看的。 */
export function clockSkewMessage(diffMs: number): string {
  return `两台电脑的时间差了 ${Math.round(Math.abs(diffMs) / 1000)} 秒（最多差 ${CLOCK_SKEW_MAX_MS / 1000} 秒），把两台电脑的「自动设置时间」都打开`;
}

/**
 * B 核对一个请求。lastTs 是同一条连接上一条请求的时间（没有就 0）。
 * 只说「时间差」和「密钥不对 / 时间往回走」，不说密钥是什么。
 */
export function checkRequestAuth(
  secret: string,
  auth: RequestAuth,
  now: number,
  lastTs: number,
): AuthCheck {
  const diff = auth.ts - now;
  if (Math.abs(diff) > CLOCK_SKEW_MAX_MS) {
    return { ok: false, code: "clock", error: clockSkewMessage(diff) };
  }
  // 同一条连接上几个请求一起发时，先签的大请求可能后到：差一点不算往回走（重放由 SSH 本身防住）
  if (auth.ts < lastTs - REORDER_SLACK_MS) {
    return { ok: false, code: "denied", error: "请求的时间比同一连接上的上一条早太多，拒绝" };
  }
  const expected = Buffer.from(rollingKey(secret, auth.ts), "hex");
  const given = Buffer.from(auth.rk, "hex");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, code: "denied", error: "滚动密钥不对（两边的共享密钥对不上），要重新配对" };
  }
  return { ok: true };
}
