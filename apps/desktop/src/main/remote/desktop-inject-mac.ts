/**
 * 远程桌面 B 端：在 Mac 上注入键鼠（十一，docs/远程多平台与联机方式计划.md §14.3、§22）。
 * 用 koffi 调 CoreGraphics 的 CGEvent。要 B 的人在 系统设置 → 隐私与安全性 → 辅助功能 里给 FF-pane 打开，
 * 没给的话系统悄悄丢掉注入的事件（设置里显示开没开，desktop-permissions.ts）。
 *
 * - 位置是点（和 Electron 的显示器位置一样，左上角是主屏的左上角）。
 * - 按着鼠标键移动要发「拖动」事件，不然拖不动东西；连点两下要带点击次数，不然应用认成两次单击。
 * - Shift / Control / Option / Command 按着时，按键事件要带上对应的标记。
 * - 本机有没有人在动：CGEventSourceSecondsSinceLastEventType（我们注入的也算，由 LocalPriority 扣掉）。
 * 开发机是 Windows，这里只有单测（键码表、事件种类）；真机要在 Mac 上测。
 */

import { createRequire } from "node:module";
import type { DesktopInjector } from "./desktop-inject";
import {
  MAC_KEYCODE_BY_CODE,
  MAC_MODIFIER_FLAG_BY_CODE,
  MAC_MOUSE,
  wheelNotches,
} from "./desktop-keymaps";

const CG_PATH = "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics";
const CF_PATH = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation";
const KCG_HID_EVENT_TAP = 0;
const KCG_EVENT_MOUSE_MOVED = 5;
const KCG_SCROLL_UNIT_LINE = 1;
const KCG_MOUSE_EVENT_CLICK_STATE = 1;
const KCG_EVENT_SOURCE_STATE_HID = 1;
const KCG_ANY_INPUT_EVENT_TYPE = 0xffffffff;
/** 两次点击算连点：间隔和挪动不超过这些。 */
const DOUBLE_CLICK_MS = 400;
const DOUBLE_CLICK_PX = 4;

interface CoreGraphics {
  CGEventCreateMouseEvent(
    source: null,
    type: number,
    position: { x: number; y: number },
    button: number,
  ): unknown;
  CGEventCreateKeyboardEvent(source: null, key: number, down: boolean): unknown;
  CGEventCreateScrollWheelEvent2(
    source: null,
    units: number,
    count: number,
    wheel1: number,
    wheel2: number,
    wheel3: number,
  ): unknown;
  CGEventSetFlags(event: unknown, flags: bigint | number): void;
  CGEventSetIntegerValueField(event: unknown, field: number, value: bigint | number): void;
  CGEventPost(tap: number, event: unknown): void;
  CGEventSourceSecondsSinceLastEventType(state: number, type: number): number;
}

/** 移动时该发哪种事件：按着哪个键就发那个键的拖动，没按就是普通移动。 */
export function macMoveType(held: ReadonlySet<0 | 1 | 2>): number {
  for (const button of [0, 2, 1] as const) {
    if (held.has(button)) {
      return MAC_MOUSE[button].drag;
    }
  }
  return KCG_EVENT_MOUSE_MOVED;
}

export function createMacInjector(): DesktopInjector | undefined {
  if (process.platform !== "darwin") {
    return undefined;
  }
  let cg: CoreGraphics;
  let release: (ref: unknown) => void;
  try {
    const koffi = createRequire(import.meta.url)("koffi") as {
      load: (lib: string) => { func: (proto: string) => never };
      struct: (name: string, fields: Record<string, string>) => unknown;
    };
    koffi.struct("CGPoint", { x: "double", y: "double" });
    const lib = koffi.load(CG_PATH);
    const cf = koffi.load(CF_PATH);
    cg = {
      CGEventCreateMouseEvent: lib.func(
        "void* CGEventCreateMouseEvent(void* source, uint32_t type, CGPoint position, uint32_t button)",
      ),
      CGEventCreateKeyboardEvent: lib.func(
        "void* CGEventCreateKeyboardEvent(void* source, uint16_t key, bool down)",
      ),
      CGEventCreateScrollWheelEvent2: lib.func(
        "void* CGEventCreateScrollWheelEvent2(void* source, uint32_t units, uint32_t count, int32_t wheel1, int32_t wheel2, int32_t wheel3)",
      ),
      CGEventSetFlags: lib.func("void CGEventSetFlags(void* event, uint64_t flags)"),
      CGEventSetIntegerValueField: lib.func(
        "void CGEventSetIntegerValueField(void* event, uint32_t field, int64_t value)",
      ),
      CGEventPost: lib.func("void CGEventPost(uint32_t tap, void* event)"),
      CGEventSourceSecondsSinceLastEventType: lib.func(
        "double CGEventSourceSecondsSinceLastEventType(int32_t state, uint32_t type)",
      ),
    } as unknown as CoreGraphics;
    release = cf.func("void CFRelease(void* ref)") as unknown as (ref: unknown) => void;
  } catch {
    return undefined;
  }
  const post = (event: unknown): void => {
    if (event === null || event === undefined) {
      return;
    }
    cg.CGEventPost(KCG_HID_EVENT_TAP, event);
    release(event);
  };
  const held = new Set<0 | 1 | 2>();
  const modifiers = new Set<string>();
  let lastClick = { at: 0, x: Number.NaN, y: Number.NaN, button: -1, count: 0 };
  const flags = (): number => {
    let mask = 0;
    for (const code of modifiers) {
      mask |= MAC_MODIFIER_FLAG_BY_CODE.get(code) ?? 0;
    }
    return mask;
  };
  return {
    move: (x, y) => {
      post(cg.CGEventCreateMouseEvent(null, macMoveType(held), { x, y }, 0));
    },
    button: (button, down, x, y) => {
      const spec = MAC_MOUSE[button];
      const event = cg.CGEventCreateMouseEvent(
        null,
        down ? spec.down : spec.up,
        { x, y },
        spec.button,
      );
      if (down) {
        const now = Date.now();
        const again =
          lastClick.button === button &&
          now - lastClick.at <= DOUBLE_CLICK_MS &&
          Math.abs(x - lastClick.x) <= DOUBLE_CLICK_PX &&
          Math.abs(y - lastClick.y) <= DOUBLE_CLICK_PX;
        lastClick = { at: now, x, y, button, count: again ? lastClick.count + 1 : 1 };
        held.add(button);
      } else {
        held.delete(button);
      }
      cg.CGEventSetIntegerValueField(event, KCG_MOUSE_EVENT_CLICK_STATE, lastClick.count);
      post(event);
    },
    wheel: (dx, dy) => {
      // CGEvent 的滚轮正数是往上，浏览器的 deltaY 正数是往下
      const vertical = -wheelNotches(dy);
      const horizontal = -wheelNotches(dx);
      if (vertical !== 0 || horizontal !== 0) {
        post(
          cg.CGEventCreateScrollWheelEvent2(null, KCG_SCROLL_UNIT_LINE, 2, vertical, horizontal, 0),
        );
      }
    },
    key: (code, down) => {
      const key = MAC_KEYCODE_BY_CODE.get(code);
      if (key === undefined) {
        return;
      }
      if (MAC_MODIFIER_FLAG_BY_CODE.has(code)) {
        if (down) {
          modifiers.add(code);
        } else {
          modifiers.delete(code);
        }
      }
      const event = cg.CGEventCreateKeyboardEvent(null, key, down);
      cg.CGEventSetFlags(event, flags());
      post(event);
    },
    lastInputTick: () =>
      Date.now() -
      cg.CGEventSourceSecondsSinceLastEventType(
        KCG_EVENT_SOURCE_STATE_HID,
        KCG_ANY_INPUT_EVENT_TYPE,
      ) *
        1000,
    tick: () => Date.now(),
  };
}
