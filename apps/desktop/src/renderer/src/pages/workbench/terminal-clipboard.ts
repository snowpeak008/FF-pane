/**
 * 终端窗口的复制粘贴规则：所有 CLI（Claude、Codex、agy、Cursor、普通终端）一样，照 Windows Terminal 的习惯。
 *
 * - Ctrl+C：有选中文字就复制（并清掉选中）；没选中就照旧发给 CLI（中断）。
 * - Ctrl+V：粘贴剪贴板里的文字（括号粘贴，多行不会被拆成一行行提交）；
 *   剪贴板里没有文字（比如只有图片）就把 Ctrl+V 原样交给 CLI，CLI 自己的贴图照常能用。
 * - Ctrl+Shift+C / Ctrl+Shift+V：同上（老习惯保留）。Alt+V 不拦（Claude 在 Windows 上用它贴图）。
 * - 右键：有选中就复制，没选中就粘贴。右键由 FF-pane 先拦下，不交给 CLI，免得各家 CLI 表现不一样。
 */

export type TerminalClipboardAction =
  /** 复制选中的文字。 */
  | "copy"
  /** 粘贴剪贴板文字；没有文字时把 Ctrl+V 交给 CLI。 */
  | "paste"
  /** 吞掉不做事（Ctrl+Shift+C 但没选中）。 */
  | "swallow"
  /** 不管，交给终端按原样处理。 */
  | "pass";

export interface TerminalKeyLike {
  readonly type: string;
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
}

export function terminalKeyAction(
  event: TerminalKeyLike,
  hasSelection: boolean,
): TerminalClipboardAction {
  if (event.type !== "keydown" || !event.ctrlKey || event.altKey || event.metaKey) {
    return "pass";
  }
  const key = event.key.toLowerCase();
  if (key === "c") {
    if (hasSelection) {
      return "copy";
    }
    return event.shiftKey ? "swallow" : "pass";
  }
  if (key === "v") {
    return "paste";
  }
  return "pass";
}

export function terminalRightClickAction(hasSelection: boolean): "copy" | "paste" {
  return hasSelection ? "copy" : "paste";
}

/** Ctrl+V 交给 CLI 时发的控制字符。 */
export const CTRL_V = "\u0016";
