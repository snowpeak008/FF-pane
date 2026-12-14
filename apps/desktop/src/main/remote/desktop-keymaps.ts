/**
 * 远程桌面键盘：KeyboardEvent.code → 各系统的键（十一，docs/远程多平台与联机方式计划.md §22）。
 * Windows 的虚拟键码在 desktop-input.ts（VK_BY_CODE）；这里是 Mac 的键码和 X11 的 keysym。
 * code 是键的位置（不管输入法、不管大小写），所以中文照样由 B 自己的输入法管。
 */

/** Mac 的虚拟键码（Carbon 的 kVK_*，按 ANSI 键盘的位置）。 */
export const MAC_KEYCODE_BY_CODE: ReadonlyMap<string, number> = new Map([
  ["KeyA", 0x00],
  ["KeyS", 0x01],
  ["KeyD", 0x02],
  ["KeyF", 0x03],
  ["KeyH", 0x04],
  ["KeyG", 0x05],
  ["KeyZ", 0x06],
  ["KeyX", 0x07],
  ["KeyC", 0x08],
  ["KeyV", 0x09],
  ["IntlBackslash", 0x0a],
  ["KeyB", 0x0b],
  ["KeyQ", 0x0c],
  ["KeyW", 0x0d],
  ["KeyE", 0x0e],
  ["KeyR", 0x0f],
  ["KeyY", 0x10],
  ["KeyT", 0x11],
  ["Digit1", 0x12],
  ["Digit2", 0x13],
  ["Digit3", 0x14],
  ["Digit4", 0x15],
  ["Digit6", 0x16],
  ["Digit5", 0x17],
  ["Equal", 0x18],
  ["Digit9", 0x19],
  ["Digit7", 0x1a],
  ["Minus", 0x1b],
  ["Digit8", 0x1c],
  ["Digit0", 0x1d],
  ["BracketRight", 0x1e],
  ["KeyO", 0x1f],
  ["KeyU", 0x20],
  ["BracketLeft", 0x21],
  ["KeyI", 0x22],
  ["KeyP", 0x23],
  ["Enter", 0x24],
  ["KeyL", 0x25],
  ["KeyJ", 0x26],
  ["Quote", 0x27],
  ["KeyK", 0x28],
  ["Semicolon", 0x29],
  ["Backslash", 0x2a],
  ["Comma", 0x2b],
  ["Slash", 0x2c],
  ["KeyN", 0x2d],
  ["KeyM", 0x2e],
  ["Period", 0x2f],
  ["Tab", 0x30],
  ["Space", 0x31],
  ["Backquote", 0x32],
  ["Backspace", 0x33],
  ["Escape", 0x35],
  ["MetaRight", 0x36],
  ["MetaLeft", 0x37],
  ["ShiftLeft", 0x38],
  ["CapsLock", 0x39],
  ["AltLeft", 0x3a],
  ["ControlLeft", 0x3b],
  ["ShiftRight", 0x3c],
  ["AltRight", 0x3d],
  ["ControlRight", 0x3e],
  ["F17", 0x40],
  ["NumpadDecimal", 0x41],
  ["NumpadMultiply", 0x43],
  ["NumpadAdd", 0x45],
  ["NumLock", 0x47],
  ["NumpadDivide", 0x4b],
  ["NumpadEnter", 0x4c],
  ["NumpadSubtract", 0x4e],
  ["F18", 0x4f],
  ["F19", 0x50],
  ["Numpad0", 0x52],
  ["Numpad1", 0x53],
  ["Numpad2", 0x54],
  ["Numpad3", 0x55],
  ["Numpad4", 0x56],
  ["Numpad5", 0x57],
  ["Numpad6", 0x58],
  ["Numpad7", 0x59],
  ["F20", 0x5a],
  ["Numpad8", 0x5b],
  ["Numpad9", 0x5c],
  ["F5", 0x60],
  ["F6", 0x61],
  ["F7", 0x62],
  ["F3", 0x63],
  ["F8", 0x64],
  ["F9", 0x65],
  ["F11", 0x67],
  ["F13", 0x69],
  ["F16", 0x6a],
  ["F14", 0x6b],
  ["F10", 0x6d],
  ["ContextMenu", 0x6e],
  ["F12", 0x6f],
  ["F15", 0x71],
  ["Insert", 0x72],
  ["Home", 0x73],
  ["PageUp", 0x74],
  ["Delete", 0x75],
  ["F4", 0x76],
  ["End", 0x77],
  ["F2", 0x78],
  ["PageDown", 0x79],
  ["F1", 0x7a],
  ["ArrowLeft", 0x7b],
  ["ArrowRight", 0x7c],
  ["ArrowDown", 0x7d],
  ["ArrowUp", 0x7e],
]);

/** Mac 修饰键按着时，按键要带的标记（kCGEventFlagMask*）。 */
export const MAC_MODIFIER_FLAG_BY_CODE: ReadonlyMap<string, number> = new Map([
  ["ShiftLeft", 0x20000],
  ["ShiftRight", 0x20000],
  ["ControlLeft", 0x40000],
  ["ControlRight", 0x40000],
  ["AltLeft", 0x80000],
  ["AltRight", 0x80000],
  ["MetaLeft", 0x100000],
  ["MetaRight", 0x100000],
]);

function x11Table(): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < 26; i += 1) {
    // X 的 keysym 按小写字母算（大小写由 Shift 管）
    map.set(`Key${String.fromCharCode(65 + i)}`, 0x61 + i);
  }
  for (let i = 0; i < 10; i += 1) {
    map.set(`Digit${i}`, 0x30 + i);
    map.set(`Numpad${i}`, 0xffb0 + i);
  }
  for (let i = 1; i <= 24; i += 1) {
    map.set(`F${i}`, 0xffbe + i - 1);
  }
  const named: [string, number][] = [
    ["Enter", 0xff0d],
    ["Escape", 0xff1b],
    ["Backspace", 0xff08],
    ["Tab", 0xff09],
    ["Space", 0x20],
    ["ShiftLeft", 0xffe1],
    ["ShiftRight", 0xffe2],
    ["ControlLeft", 0xffe3],
    ["ControlRight", 0xffe4],
    ["AltLeft", 0xffe9],
    ["AltRight", 0xffea],
    ["MetaLeft", 0xffeb],
    ["MetaRight", 0xffec],
    ["ContextMenu", 0xff67],
    ["CapsLock", 0xffe5],
    ["NumLock", 0xff7f],
    ["ScrollLock", 0xff14],
    ["Pause", 0xff13],
    ["PrintScreen", 0xff61],
    ["ArrowLeft", 0xff51],
    ["ArrowUp", 0xff52],
    ["ArrowRight", 0xff53],
    ["ArrowDown", 0xff54],
    ["Insert", 0xff63],
    ["Delete", 0xffff],
    ["Home", 0xff50],
    ["End", 0xff57],
    ["PageUp", 0xff55],
    ["PageDown", 0xff56],
    ["Minus", 0x2d],
    ["Equal", 0x3d],
    ["BracketLeft", 0x5b],
    ["BracketRight", 0x5d],
    ["Backslash", 0x5c],
    ["IntlBackslash", 0x3c],
    ["Semicolon", 0x3b],
    ["Quote", 0x27],
    ["Backquote", 0x60],
    ["Comma", 0x2c],
    ["Period", 0x2e],
    ["Slash", 0x2f],
    ["NumpadMultiply", 0xffaa],
    ["NumpadAdd", 0xffab],
    ["NumpadSubtract", 0xffad],
    ["NumpadDecimal", 0xffae],
    ["NumpadDivide", 0xffaf],
    ["NumpadEnter", 0xff8d],
  ];
  for (const [code, sym] of named) {
    map.set(code, sym);
  }
  return map;
}

/** X11 的 keysym（注入前再按本机键盘换成 keycode）。 */
export const X11_KEYSYM_BY_CODE: ReadonlyMap<string, number> = x11Table();

/** Mac 的鼠标：我们的按钮 0 左、1 中、2 右 → CGMouseButton（左 0、右 1、中 2）和按下、松开、拖动的事件种类。 */
export const MAC_MOUSE: Readonly<
  Record<
    0 | 1 | 2,
    { readonly button: number; readonly down: number; readonly up: number; readonly drag: number }
  >
> = {
  0: { button: 0, down: 1, up: 2, drag: 6 },
  1: { button: 2, down: 25, up: 26, drag: 27 },
  2: { button: 1, down: 3, up: 4, drag: 7 },
};

/** X11 的鼠标按钮：左 1、中 2、右 3；滚轮上 4、下 5、左 6、右 7。 */
export const X11_BUTTON: Readonly<Record<0 | 1 | 2, number>> = { 0: 1, 1: 2, 2: 3 };

/** 滚轮：120 一格（Windows 的单位）→ 格数，至少一格。 */
export function wheelNotches(units: number): number {
  if (units === 0) {
    return 0;
  }
  const notches = Math.round(Math.abs(units) / 120);
  return Math.sign(units) * Math.max(1, notches);
}
