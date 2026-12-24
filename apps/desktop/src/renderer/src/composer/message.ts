/** 输入框里的正文和附件拼成一条消息；草稿的几个小操作。都是纯函数。 */

/** 正文在前，附件路径各占一行（只能发单行的 CLI 用空格隔开）。带空格的路径加引号。 */
export function composeMessage(
  text: string,
  attachments: readonly string[],
  multiline: boolean,
): string {
  const paths = attachments.map((path) => (/\s/.test(path) ? `"${path}"` : path));
  return [text.trim(), ...paths].filter((part) => part !== "").join(multiline ? "\n" : " ");
}

export function fileNameOf(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export function isImagePath(path: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(path);
}

/** 没发成的话放回框里。发送期间用户又写了新的，接在后面，不盖掉。 */
export function giveBack(returned: string, current: string): string {
  return current.trim() === "" ? returned : `${returned}\n${current}`;
}

/**
 * 上下键翻发过的话。index 是现在翻到第几条（null = 没在翻）。
 * 返回 null 表示没有可翻的，按键照常移动光标。
 */
export function stepHistory(
  history: readonly string[],
  index: number | null,
  direction: "older" | "newer",
): { readonly index: number | null; readonly text: string } | null {
  if (direction === "older") {
    const next = index === null ? history.length - 1 : index - 1;
    const text = history[next];
    return text === undefined ? null : { index: next, text };
  }
  if (index === null) {
    return null;
  }
  const text = history[index + 1];
  return text === undefined ? { index: null, text: "" } : { index: index + 1, text };
}
