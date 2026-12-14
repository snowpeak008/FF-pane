/**
 * 远程桌面 B 端的键鼠（十第 4 步，docs/远程多平台与联机方式计划.md §14.4、§21）。
 *
 * - 键鼠通道收到的事件，换成本机那块屏上的位置、虚拟键码，交给注入的（Windows 是 SendInput）。
 * - 本机的人优先：每 250 毫秒看一眼系统的最后输入时间，不是我们注入的就停远程输入 2 秒，告诉所有在看的 A。
 * - 同一时间只有一台 A 能操作（ControlArbiter）；换人、放手、走了的时候把它按着没放的键放开，免得 B 上卡键。
 * - 记下最后一次远程输入的时间：§15 里「有人在远程桌面上操作」时带界面的做法先不开。
 * 不碰 Electron：屏幕位置、注入由外面给（测试里换成假的）。
 */

import type { DesktopInputAttach, StreamChannel } from "./desktop-host";
import type { DesktopInjector } from "./desktop-inject-win";
import {
  absoluteOnVirtualDesk,
  CLIPBOARD_MAX_CHARS,
  ControlArbiter,
  type DesktopInputEvent,
  keyOf,
  LocalPriority,
  parseInputEvent,
  pointOnScreen,
  type Rect,
} from "./desktop-input";

export interface DesktopInputHostDeps {
  /** 注入的；没有（不是 Windows、koffi 加载不了）就只能看不能操作。 */
  readonly injector: DesktopInjector | undefined;
  /** 这台 A 在看的那块屏（物理像素，在虚拟桌面里的位置）。 */
  readonly screenBounds: (deviceId: string) => Rect | undefined;
  readonly now: () => number;
  /** 看本机有没有人在动的间隔（测试里改短）。 */
  readonly pollMs?: number;
  /** 本机剪贴板（十，§14.5）。没给就不同步。 */
  readonly clipboard?: { read(): string | Promise<string>; write(text: string): void };
  /** 多久看一次本机剪贴板（测试里改短）。 */
  readonly clipboardPollMs?: number;
}

interface InputSession {
  readonly deviceId: string;
  readonly name: string;
  readonly channel: StreamChannel;
  readonly held: Set<string>;
}

export class DesktopInputHost {
  private readonly arbiter: ControlArbiter;
  private readonly local = new LocalPriority();
  private readonly sessions = new Map<string, InputSession>();
  private timer: NodeJS.Timeout | undefined;
  private localBusy = false;
  private lastRemoteInput = 0;
  private clipboardTimer: NodeJS.Timeout | undefined;
  /** 本机剪贴板上次看到的（变了才发）。 */
  private lastClipboard: string | undefined;

  constructor(private readonly deps: DesktopInputHostDeps) {
    this.arbiter = new ControlArbiter(deps.now);
  }

  /** 最后一次远程键鼠生效的时间（§15：30 秒内有人在远程桌面上操作）。 */
  lastRemoteInputAt(): number {
    return this.lastRemoteInput;
  }

  readonly attach: DesktopInputAttach = (session) => {
    const entry: InputSession = {
      deviceId: session.deviceId,
      name: session.deviceName,
      channel: session.channel,
      held: new Set(),
    };
    this.sessions.set(session.deviceId, entry);
    session.onEvent((raw) => this.handle(entry, raw));
    if (this.deps.injector === undefined) {
      this.send(entry, { type: "no-input" });
    }
    this.broadcast();
    this.startPolling();
    this.startClipboard();
    return () => {
      this.releaseKeys(entry);
      if (this.sessions.get(entry.deviceId) === entry) {
        this.sessions.delete(entry.deviceId);
      }
      this.arbiter.release(entry.deviceId);
      this.broadcast();
      if (this.sessions.size === 0) {
        this.stopPolling();
        this.stopClipboard();
      }
    };
  };

  private send(entry: InputSession, value: Record<string, unknown>): void {
    try {
      entry.channel.write(`${JSON.stringify(value)}\n`);
    } catch {
      // 对方走了
    }
  }

  /** 告诉每台在看的 A：谁在操作、它自己是不是、在不在排队、本机有没有人在动。 */
  private broadcast(): void {
    const state = this.arbiter.state();
    const controllerName =
      state.controller !== undefined ? this.sessions.get(state.controller)?.name : undefined;
    for (const entry of this.sessions.values()) {
      this.send(entry, {
        type: "control",
        you: state.controller === entry.deviceId,
        ...(controllerName !== undefined ? { controller: controllerName } : {}),
        waiting: state.waiting.includes(entry.deviceId),
        localBusy: this.localBusy,
      });
    }
  }

  private startPolling(): void {
    const injector = this.deps.injector;
    if (this.timer !== undefined || injector === undefined) {
      return;
    }
    this.timer = setInterval(() => {
      const busy = this.local.observe(injector.lastInputTick(), injector.tick()) !== undefined;
      if (busy !== this.localBusy) {
        this.localBusy = busy;
        this.broadcast();
      }
    }, this.deps.pollMs ?? 250);
    this.timer.unref?.();
  }

  /** 远程桌面开着时每秒看一眼本机剪贴板，变了发给在看的 A（只发文字）。 */
  private startClipboard(): void {
    const clipboard = this.deps.clipboard;
    if (this.clipboardTimer !== undefined || clipboard === undefined) {
      return;
    }
    void Promise.resolve(clipboard.read()).then((text) => {
      this.lastClipboard ??= text;
    });
    this.clipboardTimer = setInterval(async () => {
      const text = await Promise.resolve(clipboard.read()).catch(() => this.lastClipboard ?? "");
      if (text === this.lastClipboard) {
        return;
      }
      this.lastClipboard = text;
      if (text === "" || text.length > CLIPBOARD_MAX_CHARS) {
        return;
      }
      for (const entry of this.sessions.values()) {
        this.send(entry, { type: "clipboard", text });
      }
    }, this.deps.clipboardPollMs ?? 1000);
    this.clipboardTimer.unref?.();
  }

  private stopClipboard(): void {
    if (this.clipboardTimer !== undefined) {
      clearInterval(this.clipboardTimer);
      this.clipboardTimer = undefined;
    }
  }

  private stopPolling(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** 把这台按着没放的键放开（换人、放手、走了）。 */
  private releaseKeys(entry: InputSession): void {
    const injector = this.deps.injector;
    if (injector === undefined) {
      entry.held.clear();
      return;
    }
    for (const code of entry.held) {
      const key = keyOf(code);
      if (key !== undefined) {
        injector.key(key.vk, key.extended, false);
      }
    }
    entry.held.clear();
  }

  private handle(entry: InputSession, raw: Record<string, unknown>): void {
    const event = parseInputEvent(raw);
    if (event === undefined) {
      return;
    }
    if (event.t === "request-control") {
      const before = this.arbiter.state().controller;
      this.arbiter.request(entry.deviceId);
      const after = this.arbiter.state().controller;
      if (before !== undefined && before !== after) {
        const previous = this.sessions.get(before);
        if (previous !== undefined) {
          this.releaseKeys(previous);
        }
      }
      this.broadcast();
      return;
    }
    if (event.t === "release") {
      this.releaseKeys(entry);
      this.arbiter.release(entry.deviceId);
      this.broadcast();
      return;
    }
    if (event.t === "clipboard") {
      // 只有在操作的那台能改本机剪贴板；写了记下来，免得又原样发回去
      if (this.deps.clipboard !== undefined && this.arbiter.use(entry.deviceId)) {
        this.lastClipboard = event.text;
        this.deps.clipboard.write(event.text);
      }
      return;
    }
    const injector = this.deps.injector;
    if (injector === undefined) {
      return;
    }
    // 本机的人在动：远程输入先停（按键松开照样放，免得卡键）
    if (this.local.blocked(injector.tick()) && !(event.t === "key" && !event.down)) {
      return;
    }
    const before = this.arbiter.state().controller;
    if (!this.arbiter.use(entry.deviceId)) {
      return;
    }
    if (before !== entry.deviceId) {
      this.broadcast();
    }
    this.inject(entry, injector, event);
    this.local.noteInjected(injector.tick());
    this.lastRemoteInput = this.deps.now();
  }

  private inject(entry: InputSession, injector: DesktopInjector, event: DesktopInputEvent): void {
    if (event.t === "key") {
      const key = keyOf(event.code);
      if (key === undefined) {
        return;
      }
      if (event.down) {
        entry.held.add(event.code);
      } else {
        entry.held.delete(event.code);
      }
      injector.key(key.vk, key.extended, event.down);
      return;
    }
    if (event.t === "wheel") {
      injector.wheel(event.dx, event.dy);
      return;
    }
    if (event.t !== "move" && event.t !== "button") {
      return;
    }
    const bounds = this.deps.screenBounds(entry.deviceId);
    if (bounds === undefined) {
      return;
    }
    const { dx, dy } = absoluteOnVirtualDesk(
      injector.virtualDesk(),
      pointOnScreen(bounds, event.x, event.y),
    );
    if (event.t === "move") {
      injector.move(dx, dy);
    } else {
      injector.button(event.b, event.down, dx, dy);
    }
  }

  closeAll(): void {
    for (const entry of this.sessions.values()) {
      this.releaseKeys(entry);
    }
    this.stopPolling();
    this.stopClipboard();
  }
}
