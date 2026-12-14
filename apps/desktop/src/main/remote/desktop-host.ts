/**
 * 远程桌面 B 端（十，docs/远程多平台与联机方式计划.md §14、§21）：谁在看、谁在操作，两条通道的开和关。
 *
 * - 开通道时核对滚动密钥、B 的主人给这台电脑开了「远控电脑」、两边都会 `desktop`，缺一样就回一句为什么、关通道；
 * - 一台 A 同一时间一个远程桌面（再开一个把旧的关掉）；
 * - B 的主人关掉开关、点断开、移除这台电脑，马上关它的通道；
 * - 操作记录记开始和结束；画面不录像。
 * 截屏、编码（第 2 步）和键鼠注入（第 4 步）由外面给进来，这里只管通道。
 */

import {
  type DesktopStreamKind,
  encodeJsonMessage,
  JsonLineReader,
  type StreamHello,
} from "./desktop-protocol";
import type { PairedPeer } from "./host-config";
import type { ConnectionOrigin } from "./host-server";
import type { RequestAuth } from "./rolling-key";

/** 通道要的样子（ssh2 的 ServerChannel；测试里用假的）。 */
export interface StreamChannel {
  write(data: Buffer | string): boolean;
  end(): void;
  /** ssh2 的 exec 通道：报个退出码、真关掉（没有就只 end）。 */
  exit?(code: number): void;
  close?(): void;
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "drain", listener: () => void): unknown;
  on(event: "end", listener: () => void): unknown;
  once(event: "close" | "drain", listener: () => void): unknown;
  removeListener(event: string, listener: (...args: never[]) => void): unknown;
}

export interface DesktopStreamOpen {
  readonly peer: PairedPeer;
  readonly kind: DesktopStreamKind;
  readonly origin: ConnectionOrigin;
  readonly hello: StreamHello | undefined;
  /** 开通道那一行后面已经收到的（属于这条通道的数据）。 */
  readonly rest: Buffer;
  readonly channel: StreamChannel;
}

/** 一条画面通道交给截屏那边（第 2 步）。返回停掉它的函数。 */
export type DesktopVideoAttach = (session: {
  readonly deviceId: string;
  readonly channel: StreamChannel;
  readonly screen?: string;
  /** A 发来的一条控制（要多少帧、要关键帧、换屏）。 */
  readonly onControl: (listener: (control: Record<string, unknown>) => void) => void;
}) => () => void;

/** 一条键鼠通道交给注入那边（第 4 步）。返回停掉它的函数。 */
export type DesktopInputAttach = (session: {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly channel: StreamChannel;
  readonly onEvent: (listener: (event: Record<string, unknown>) => void) => void;
}) => () => void;

export interface DesktopHostDeps {
  /** 核对滚动密钥。回 undefined 是对的，回一句话是不对。 */
  readonly checkAuth: (
    deviceId: string,
    auth: RequestAuth | undefined,
  ) => Promise<string | undefined>;
  /** 这台电脑现在能不能远控本机（开关、功能）。回 undefined 是能，回一句话是不能。 */
  readonly allowed: (peer: PairedPeer) => Promise<string | undefined>;
  readonly audit?: (peer: PairedPeer, event: "start" | "end") => void;
  readonly onChanged?: () => void;
  /** 有画面要的屏幕列表（第 2 步）。没有就空。 */
  readonly screens?: () => Promise<readonly { readonly id: string; readonly name: string }[]>;
  readonly attachVideo?: DesktopVideoAttach;
  readonly attachInput?: DesktopInputAttach;
  readonly now: () => number;
}

interface Session {
  readonly peer: PairedPeer;
  readonly since: number;
  video?: { channel: StreamChannel; stop: () => void };
  input?: { channel: StreamChannel; stop: () => void };
}

export interface DesktopViewer {
  readonly deviceId: string;
  readonly name: string;
  readonly since: number;
}

/** 给 A 回一句为什么不行，然后关通道。画面通道回二进制的 JSON 消息，键鼠通道回一行 JSON。 */
function refuse(kind: DesktopStreamKind, channel: StreamChannel, error: string): void {
  try {
    channel.write(
      kind === "video"
        ? encodeJsonMessage({ type: "error", error })
        : `${JSON.stringify({ type: "error", error })}\n`,
    );
  } catch {
    // 对方已经走了
  }
  shut(channel);
}

/** 关通道：报退出码、发结束、真关掉。 */
export function shut(channel: StreamChannel): void {
  try {
    channel.exit?.(0);
    channel.end();
    channel.close?.();
  } catch {
    // 已经关了
  }
}

export class DesktopHost {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly deps: DesktopHostDeps) {}

  /** 现在在远控本机的电脑（B 的标记、设置里显示）。 */
  viewers(): readonly DesktopViewer[] {
    return [...this.sessions.values()]
      .filter((s) => s.video !== undefined || s.input !== undefined)
      .map((s) => ({ deviceId: s.peer.deviceId, name: s.peer.name, since: s.since }));
  }

  async open(open: DesktopStreamOpen): Promise<void> {
    const { peer, kind, channel } = open;
    const authError = await this.deps.checkAuth(peer.deviceId, open.hello?.auth);
    if (open.hello === undefined || authError !== undefined) {
      refuse(kind, channel, authError ?? "开通道的那一行不对");
      return;
    }
    const notAllowed = await this.deps.allowed(peer);
    if (notAllowed !== undefined) {
      refuse(kind, channel, notAllowed);
      return;
    }
    let session = this.sessions.get(peer.deviceId);
    const fresh =
      session === undefined || (session.video === undefined && session.input === undefined);
    if (session === undefined) {
      session = { peer, since: this.deps.now() };
      this.sessions.set(peer.deviceId, session);
    }
    // 一台 A 同一时间一个远程桌面：同种通道再开一条，把旧的关掉
    const old = session[kind];
    if (old !== undefined) {
      old.stop();
      shut(old.channel);
    }
    const reader = new JsonLineReader();
    const listeners: ((value: Record<string, unknown>) => void)[] = [];
    const feed = (chunk: Buffer): void => {
      let values: Record<string, unknown>[];
      try {
        values = reader.push(chunk);
      } catch {
        shut(channel);
        return;
      }
      for (const value of values) {
        for (const listener of listeners) {
          listener(value);
        }
      }
    };
    let stop: () => void = () => {};
    if (kind === "video") {
      const screens = (await this.deps.screens?.().catch(() => [])) ?? [];
      channel.write(encodeJsonMessage({ type: "ready", screens }));
      stop =
        this.deps.attachVideo?.({
          deviceId: peer.deviceId,
          channel,
          ...(open.hello.screen !== undefined ? { screen: open.hello.screen } : {}),
          onControl: (listener) => listeners.push(listener),
        }) ?? (() => {});
    } else {
      channel.write(`${JSON.stringify({ type: "ready" })}\n`);
      stop =
        this.deps.attachInput?.({
          deviceId: peer.deviceId,
          deviceName: peer.name,
          channel,
          onEvent: (listener) => listeners.push(listener),
        }) ?? (() => {});
    }
    const entry = { channel, stop };
    session[kind] = entry;
    channel.on("data", feed);
    // A 关了它那头（关窗口）：这边也关
    channel.on("end", () => shut(channel));
    if (open.rest.length > 0) {
      feed(open.rest);
    }
    channel.once("close", () => {
      const current = this.sessions.get(peer.deviceId);
      if (current?.[kind] !== entry) {
        return;
      }
      entry.stop();
      delete current[kind];
      if (current.video === undefined && current.input === undefined) {
        this.sessions.delete(peer.deviceId);
        this.deps.audit?.(peer, "end");
      }
      this.deps.onChanged?.();
    });
    if (fresh) {
      this.deps.audit?.(peer, "start");
    }
    this.deps.onChanged?.();
  }

  /** 关掉这台电脑的远程桌面（关开关、断开、移除时）。 */
  closePeer(deviceId: string): void {
    const session = this.sessions.get(deviceId);
    for (const entry of [session?.video, session?.input]) {
      if (entry !== undefined) {
        entry.stop();
        shut(entry.channel);
      }
    }
  }

  closeAll(): void {
    for (const deviceId of [...this.sessions.keys()]) {
      this.closePeer(deviceId);
    }
  }
}
