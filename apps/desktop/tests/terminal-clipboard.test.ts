/**
 * 终端复制粘贴规则（所有 CLI 一样，照 Windows Terminal 的习惯）。
 */

import { describe, expect, it } from "vitest";
import {
  type TerminalKeyLike,
  terminalKeyAction,
  terminalRightClickAction,
} from "../src/renderer/src/pages/workbench/terminal-clipboard";

function key(over: Partial<TerminalKeyLike>): TerminalKeyLike {
  return {
    type: "keydown",
    key: "c",
    ctrlKey: true,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...over,
  };
}

describe("终端快捷键", () => {
  it("Ctrl+C：有选中复制，没选中交给 CLI（中断）", () => {
    expect(terminalKeyAction(key({}), true)).toBe("copy");
    expect(terminalKeyAction(key({}), false)).toBe("pass");
  });

  it("Ctrl+Shift+C：有选中复制，没选中吞掉", () => {
    expect(terminalKeyAction(key({ shiftKey: true, key: "C" }), true)).toBe("copy");
    expect(terminalKeyAction(key({ shiftKey: true, key: "C" }), false)).toBe("swallow");
  });

  it("Ctrl+V、Ctrl+Shift+V 都粘贴，不管有没有选中", () => {
    expect(terminalKeyAction(key({ key: "v" }), false)).toBe("paste");
    expect(terminalKeyAction(key({ key: "V", shiftKey: true }), true)).toBe("paste");
  });

  it("Alt+V、Ctrl+Alt+V、Win+V、普通字母、按键抬起都不管", () => {
    expect(terminalKeyAction(key({ key: "v", ctrlKey: false, altKey: true }), false)).toBe("pass");
    expect(terminalKeyAction(key({ key: "v", altKey: true }), false)).toBe("pass");
    expect(terminalKeyAction(key({ key: "v", metaKey: true }), false)).toBe("pass");
    expect(terminalKeyAction(key({ key: "v", ctrlKey: false }), false)).toBe("pass");
    expect(terminalKeyAction(key({ key: "d" }), true)).toBe("pass");
    expect(terminalKeyAction(key({ type: "keyup" }), true)).toBe("pass");
  });

  it("右键：有选中复制，没选中粘贴", () => {
    expect(terminalRightClickAction(true)).toBe("copy");
    expect(terminalRightClickAction(false)).toBe("paste");
  });
});
