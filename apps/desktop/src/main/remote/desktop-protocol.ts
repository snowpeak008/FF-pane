/**
 * 远程桌面（十，docs/远程多平台与联机方式计划.md §14、§21）：两条长通道上的格式。纯函数，两边都用。
 *
 * 一次远程桌面开两条 SSH exec 通道（和别的请求同一条 SSH 连接，局域网、公网、中转都能走）：
 * - 画面通道 `ffpane-desktop-video`：B → A 是二进制消息（每条前面 4 字节长度、1 字节种类）：
 *   种类 1 是 JSON（画面设置、状态、出错），种类 2 是一帧编码后的画面（1 字节标记 + 8 字节时间 + 数据）。
 *   A → B 是一行一条的 JSON：要多少帧、多大、要关键帧、看哪块屏。
 * - 键鼠通道 `ffpane-desktop-input`：两个方向都是一行一条的 JSON。和画面分开走，画面积压时键鼠不排在后面。
 * 两条通道开的时候，A 先写一行「开通道」：带滚动密钥（§4.3），B 核对过才接着来。
 */

import type { RequestAuth } from "./rolling-key";
import { parseRequestAuth } from "./rolling-key";

export const DESKTOP_VIDEO_COMMAND = "ffpane-desktop-video";
export const DESKTOP_INPUT_COMMAND = "ffpane-desktop-input";
export const DESKTOP_STREAM_COMMANDS: readonly string[] = [
  DESKTOP_VIDEO_COMMAND,
  DESKTOP_INPUT_COMMAND,
];
export type DesktopStreamKind = "video" | "input";

export function streamKindOf(command: string): DesktopStreamKind | undefined {
  return command === DESKTOP_VIDEO_COMMAND
    ? "video"
    : command === DESKTOP_INPUT_COMMAND
      ? "input"
      : undefined;
}

/** 开通道那一行最长多少（只放密钥和几个设置）。 */
export const STREAM_HELLO_MAX_BYTES = 4096;
/** 一条消息最长多少（一帧 4K 关键帧也够）。 */
export const DESKTOP_MESSAGE_MAX_BYTES = 16 * 1024 * 1024;
/** 一行 JSON 最长多少（键鼠、控制）。 */
export const DESKTOP_LINE_MAX_BYTES = 64 * 1024;

export interface StreamHello {
  readonly auth?: RequestAuth;
  /** 想看哪块屏（画面通道）。 */
  readonly screen?: string;
}

export function encodeStreamHello(hello: StreamHello): string {
  return `${JSON.stringify({ v: 1, ...hello })}\n`;
}

export function parseStreamHello(line: string): StreamHello | undefined {
  try {
    const raw = JSON.parse(line) as Record<string, unknown>;
    if (typeof raw !== "object" || raw === null || raw["v"] !== 1) {
      return undefined;
    }
    const auth = parseRequestAuth(raw["auth"]);
    const screen =
      typeof raw["screen"] === "string" && raw["screen"].length <= 200 ? raw["screen"] : undefined;
    return {
      ...(auth !== undefined ? { auth } : {}),
      ...(screen !== undefined ? { screen } : {}),
    };
  } catch {
    return undefined;
  }
}

// ---------- 画面通道 B → A 的二进制消息 ----------

export const MESSAGE_JSON = 1;
export const MESSAGE_FRAME = 2;

export interface EncodedFrame {
  readonly key: boolean;
  /** 微秒。 */
  readonly timestamp: number;
  readonly data: Uint8Array;
}

export type DesktopMessage =
  | { readonly kind: "json"; readonly value: Record<string, unknown> }
  | { readonly kind: "frame"; readonly frame: EncodedFrame };

export function encodeJsonMessage(value: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  const head = Buffer.alloc(5);
  head.writeUInt32BE(body.length + 1, 0);
  head.writeUInt8(MESSAGE_JSON, 4);
  return Buffer.concat([head, body]);
}

export function encodeFrameMessage(frame: EncodedFrame): Buffer {
  const head = Buffer.alloc(14);
  head.writeUInt32BE(1 + 1 + 8 + frame.data.length, 0);
  head.writeUInt8(MESSAGE_FRAME, 4);
  head.writeUInt8(frame.key ? 1 : 0, 5);
  head.writeDoubleBE(frame.timestamp, 6);
  return Buffer.concat([
    head,
    Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.length),
  ]);
}

/** 一段一段收进来，拼出完整的消息。格式不对（太长、种类不认识）就报错，调用方断通道。 */
export class DesktopMessageReader {
  private buffered: Buffer[] = [];
  private size = 0;

  push(chunk: Buffer): DesktopMessage[] {
    this.buffered.push(chunk);
    this.size += chunk.length;
    const out: DesktopMessage[] = [];
    for (;;) {
      if (this.size < 4) {
        return out;
      }
      const all =
        this.buffered.length === 1 ? (this.buffered[0] as Buffer) : Buffer.concat(this.buffered);
      this.buffered = [all];
      const length = all.readUInt32BE(0);
      if (length < 1 || length > DESKTOP_MESSAGE_MAX_BYTES) {
        throw new Error(`远程桌面的消息长度不对：${length}`);
      }
      if (all.length < 4 + length) {
        return out;
      }
      const type = all.readUInt8(4);
      const body = all.subarray(5, 4 + length);
      if (type === MESSAGE_JSON) {
        const value = JSON.parse(body.toString("utf8")) as unknown;
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          throw new Error("远程桌面的 JSON 消息不是对象");
        }
        out.push({ kind: "json", value: value as Record<string, unknown> });
      } else if (type === MESSAGE_FRAME) {
        if (body.length < 9) {
          throw new Error("远程桌面的画面消息太短");
        }
        out.push({
          kind: "frame",
          frame: {
            key: body.readUInt8(0) === 1,
            timestamp: body.readDoubleBE(1),
            data: new Uint8Array(body.subarray(9)),
          },
        });
      } else {
        throw new Error(`远程桌面的消息种类不认识：${type}`);
      }
      const rest = all.subarray(4 + length);
      this.buffered = rest.length > 0 ? [rest] : [];
      this.size = rest.length;
    }
  }
}

/** 一行一条的 JSON：收进来拼行。太长的一行报错。 */
export class JsonLineReader {
  private text = "";

  push(chunk: Buffer | string): Record<string, unknown>[] {
    this.text += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const out: Record<string, unknown>[] = [];
    let index = this.text.indexOf("\n");
    while (index >= 0) {
      const line = this.text.slice(0, index).trim();
      this.text = this.text.slice(index + 1);
      if (line !== "") {
        try {
          const value = JSON.parse(line) as unknown;
          if (typeof value === "object" && value !== null && !Array.isArray(value)) {
            out.push(value as Record<string, unknown>);
          }
        } catch {
          // 坏的一行丢掉
        }
      }
      index = this.text.indexOf("\n");
    }
    if (this.text.length > DESKTOP_LINE_MAX_BYTES) {
      throw new Error("远程桌面的一行太长");
    }
    return out;
  }
}

// ---------- 看的状态 → 要多少帧（§14.2） ----------

/** focused：正在操作；visible：看得见没在操作；hidden：看不见（切走、最小化）。 */
export type DesktopViewState = "focused" | "visible" | "hidden";

export interface DesktopQuality {
  /** 0 就是停：B 不截屏、不编码。 */
  readonly fps: number;
  readonly maxWidth: number;
  /** 每秒多少比特。 */
  readonly bitrate: number;
}

export function qualityFor(state: DesktopViewState, networkSlow = false): DesktopQuality {
  if (state === "hidden") {
    return { fps: 0, maxWidth: 0, bitrate: 0 };
  }
  if (state === "visible") {
    return { fps: 2, maxWidth: 960, bitrate: 300_000 };
  }
  // 网慢：先降清晰度、再降帧数（§14.3）
  return networkSlow
    ? { fps: 15, maxWidth: 1280, bitrate: 1_000_000 }
    : { fps: 30, maxWidth: 1920, bitrate: 4_000_000 };
}

/** A → B 画面通道上的一条控制。 */
export type VideoControl =
  | { readonly type: "view"; readonly state: DesktopViewState; readonly slow?: boolean }
  | { readonly type: "keyframe" }
  | { readonly type: "screen"; readonly screen: string };

export function parseVideoControl(raw: Record<string, unknown>): VideoControl | undefined {
  if (
    raw["type"] === "view" &&
    (raw["state"] === "focused" || raw["state"] === "visible" || raw["state"] === "hidden")
  ) {
    return { type: "view", state: raw["state"], ...(raw["slow"] === true ? { slow: true } : {}) };
  }
  if (raw["type"] === "keyframe") {
    return { type: "keyframe" };
  }
  if (
    raw["type"] === "screen" &&
    typeof raw["screen"] === "string" &&
    raw["screen"].length <= 200
  ) {
    return { type: "screen", screen: raw["screen"] };
  }
  return undefined;
}
