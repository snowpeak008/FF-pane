/**
 * 远程桌面的键鼠（十第 4 步，docs/远程多平台与联机方式计划.md §14.4、§21）：纯函数和小状态，两边都用。
 *
 * - A 发的键鼠事件：鼠标位置是看到的画面里的比例（0 到 1），按键按 KeyboardEvent.code（键的位置，不管输入法）。
 * - B 换成本机那块屏上的位置、Windows 的虚拟键码；注入由 desktop-inject-win.ts 做。
 * - 本机的人优先：B 的鼠标键盘一动（不是我们注入的），远程输入停 2 秒。
 * - 几台 A 同时看，同一时间只有一台能操作：先来的拿着；别人可以请求，拿着的放手或者 30 秒没动就交出去。
 */

export type DesktopInputEvent =
  | { readonly t: "move"; readonly x: number; readonly y: number }
  | {
      readonly t: "button";
      readonly b: 0 | 1 | 2;
      readonly down: boolean;
      readonly x: number;
      readonly y: number;
    }
  | { readonly t: "wheel"; readonly dx: number; readonly dy: number }
  | { readonly t: "key"; readonly code: string; readonly down: boolean }
  | { readonly t: "request-control" }
  | { readonly t: "release" }
  /** 剪贴板文字（十，§14.5：只同步文字，只在远程桌面开着时）。 */
  | { readonly t: "clipboard"; readonly text: string };

/** 剪贴板文字最长多少（一行键鼠消息最长 64K 字节）。 */
export const CLIPBOARD_MAX_CHARS = 16_000;

function ratio(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : undefined;
}

/** 读 A 发来的一条；认不出的丢掉。 */
export function parseInputEvent(raw: Record<string, unknown>): DesktopInputEvent | undefined {
  const t = raw["t"];
  if (t === "move") {
    const x = ratio(raw["x"]);
    const y = ratio(raw["y"]);
    return x !== undefined && y !== undefined ? { t, x, y } : undefined;
  }
  if (t === "button") {
    const x = ratio(raw["x"]);
    const y = ratio(raw["y"]);
    const b = raw["b"];
    return x !== undefined && y !== undefined && (b === 0 || b === 1 || b === 2)
      ? { t, b, down: raw["down"] === true, x, y }
      : undefined;
  }
  if (t === "wheel") {
    const dx = typeof raw["dx"] === "number" && Number.isFinite(raw["dx"]) ? raw["dx"] : 0;
    const dy = typeof raw["dy"] === "number" && Number.isFinite(raw["dy"]) ? raw["dy"] : 0;
    return {
      t,
      dx: Math.max(-5000, Math.min(5000, dx)),
      dy: Math.max(-5000, Math.min(5000, dy)),
    };
  }
  if (t === "key") {
    const code = raw["code"];
    return typeof code === "string" && code.length <= 40 && VK_BY_CODE.has(code)
      ? { t, code, down: raw["down"] === true }
      : undefined;
  }
  if (t === "request-control" || t === "release") {
    return { t };
  }
  if (t === "clipboard") {
    const text = raw["text"];
    return typeof text === "string" && text.length <= CLIPBOARD_MAX_CHARS ? { t, text } : undefined;
  }
  return undefined;
}

// ---------- 按键 → Windows 虚拟键码 ----------

function table(): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < 26; i += 1) {
    map.set(`Key${String.fromCharCode(65 + i)}`, 0x41 + i);
  }
  for (let i = 0; i < 10; i += 1) {
    map.set(`Digit${i}`, 0x30 + i);
    map.set(`Numpad${i}`, 0x60 + i);
  }
  for (let i = 1; i <= 24; i += 1) {
    map.set(`F${i}`, 0x6f + i);
  }
  const named: [string, number][] = [
    ["Enter", 0x0d],
    ["Escape", 0x1b],
    ["Backspace", 0x08],
    ["Tab", 0x09],
    ["Space", 0x20],
    ["ShiftLeft", 0xa0],
    ["ShiftRight", 0xa1],
    ["ControlLeft", 0xa2],
    ["ControlRight", 0xa3],
    ["AltLeft", 0xa4],
    ["AltRight", 0xa5],
    ["MetaLeft", 0x5b],
    ["MetaRight", 0x5c],
    ["ContextMenu", 0x5d],
    ["CapsLock", 0x14],
    ["NumLock", 0x90],
    ["ScrollLock", 0x91],
    ["Pause", 0x13],
    ["PrintScreen", 0x2c],
    ["ArrowLeft", 0x25],
    ["ArrowUp", 0x26],
    ["ArrowRight", 0x27],
    ["ArrowDown", 0x28],
    ["Insert", 0x2d],
    ["Delete", 0x2e],
    ["Home", 0x24],
    ["End", 0x23],
    ["PageUp", 0x21],
    ["PageDown", 0x22],
    ["Minus", 0xbd],
    ["Equal", 0xbb],
    ["BracketLeft", 0xdb],
    ["BracketRight", 0xdd],
    ["Backslash", 0xdc],
    ["IntlBackslash", 0xe2],
    ["Semicolon", 0xba],
    ["Quote", 0xde],
    ["Backquote", 0xc0],
    ["Comma", 0xbc],
    ["Period", 0xbe],
    ["Slash", 0xbf],
    ["NumpadMultiply", 0x6a],
    ["NumpadAdd", 0x6b],
    ["NumpadSubtract", 0x6d],
    ["NumpadDecimal", 0x6e],
    ["NumpadDivide", 0x6f],
    ["NumpadEnter", 0x0d],
  ];
  for (const [code, vk] of named) {
    map.set(code, vk);
  }
  return map;
}

export const VK_BY_CODE: ReadonlyMap<string, number> = table();

/** 要带「扩展键」标记的（方向键、编辑区、右边的 Ctrl / Alt、小键盘回车和除号、Win 键）。 */
const EXTENDED = new Set([
  "ArrowLeft",
  "ArrowUp",
  "ArrowRight",
  "ArrowDown",
  "Insert",
  "Delete",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "ControlRight",
  "AltRight",
  "NumpadEnter",
  "NumpadDivide",
  "MetaLeft",
  "MetaRight",
  "ContextMenu",
  "PrintScreen",
]);

export function keyOf(
  code: string,
): { readonly vk: number; readonly extended: boolean } | undefined {
  const vk = VK_BY_CODE.get(code);
  return vk === undefined ? undefined : { vk, extended: EXTENDED.has(code) };
}

// ---------- 画面里的比例 → 本机的位置 ----------

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 那块屏上的一点（物理像素）。 */
export function pointOnScreen(bounds: Rect, x: number, y: number): { x: number; y: number } {
  return {
    x: Math.round(bounds.x + x * (bounds.width - 1)),
    y: Math.round(bounds.y + y * (bounds.height - 1)),
  };
}

/** SendInput 要的绝对坐标：整个虚拟桌面上的 0 到 65535。 */
export function absoluteOnVirtualDesk(
  virtual: Rect,
  point: { readonly x: number; readonly y: number },
): { dx: number; dy: number } {
  const span = (size: number): number => Math.max(1, size - 1);
  return {
    dx: Math.round(((point.x - virtual.x) * 65535) / span(virtual.width)),
    dy: Math.round(((point.y - virtual.y) * 65535) / span(virtual.height)),
  };
}

// ---------- 本机的人优先 ----------

/** 本机有人在动以后，远程输入停多久。 */
export const LOCAL_PRIORITY_MS = 2000;
/** 我们注入以后这么久之内的「最后输入时间」算我们自己的。 */
const OWN_INPUT_SLACK_MS = 150;

/**
 * 系统的「最后一次输入时间」比我们最后一次注入晚了不少，就是本机的人在动。
 * 时间都用同一个钟（Windows 的 GetTickCount）。
 */
export class LocalPriority {
  private lastInjected = Number.NEGATIVE_INFINITY;
  private busyUntil = 0;

  noteInjected(tick: number): void {
    this.lastInjected = tick;
  }

  /** 看一眼系统的最后输入时间；回本机的人在动、远程输入要停到什么时候（没在动回 undefined）。 */
  observe(lastInputTick: number, now: number): number | undefined {
    if (
      lastInputTick > this.lastInjected + OWN_INPUT_SLACK_MS &&
      now - lastInputTick < LOCAL_PRIORITY_MS
    ) {
      this.busyUntil = lastInputTick + LOCAL_PRIORITY_MS;
    }
    return this.busyUntil > now ? this.busyUntil : undefined;
  }

  blocked(now: number): boolean {
    return this.busyUntil > now;
  }
}

// ---------- 谁在操作 ----------

/** 操作的人多久没动就交出去（有人在等的时候）。 */
export const CONTROL_IDLE_MS = 30_000;

export interface ControlState {
  /** 现在谁在操作（设备 ID），没人是 undefined。 */
  readonly controller: string | undefined;
  /** 在等操作权的。 */
  readonly waiting: readonly string[];
}

export class ControlArbiter {
  private controller: string | undefined;
  private lastActive = 0;
  private readonly waiting: string[] = [];

  constructor(private readonly now: () => number) {}

  state(): ControlState {
    return { controller: this.controller, waiting: [...this.waiting] };
  }

  /** 这台的键鼠能不能生效（顺带：没人操作时第一个动的拿到）。 */
  use(deviceId: string): boolean {
    this.expire();
    if (this.controller === undefined) {
      this.controller = deviceId;
      this.removeWaiting(deviceId);
    }
    if (this.controller === deviceId) {
      this.lastActive = this.now();
      return true;
    }
    return false;
  }

  /** 请求操作权：没人拿着就给；拿着的 30 秒没动也给；不然排上。 */
  request(deviceId: string): boolean {
    this.expire();
    if (this.controller === undefined || this.controller === deviceId) {
      this.controller = deviceId;
      this.lastActive = this.now();
      this.removeWaiting(deviceId);
      return true;
    }
    if (!this.waiting.includes(deviceId)) {
      this.waiting.push(deviceId);
    }
    this.expire();
    return this.controller === deviceId;
  }

  /** 放手（或者走了）：交给排着的第一个。 */
  release(deviceId: string): void {
    this.removeWaiting(deviceId);
    if (this.controller === deviceId) {
      this.controller = this.waiting.shift();
      this.lastActive = this.now();
    }
  }

  private expire(): void {
    if (
      this.controller !== undefined &&
      this.waiting.length > 0 &&
      this.now() - this.lastActive >= CONTROL_IDLE_MS
    ) {
      this.controller = this.waiting.shift();
      this.lastActive = this.now();
    }
  }

  private removeWaiting(deviceId: string): void {
    const index = this.waiting.indexOf(deviceId);
    if (index >= 0) {
      this.waiting.splice(index, 1);
    }
  }
}
