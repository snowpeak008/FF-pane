/**
 * 对话过长自动换新对话的阈值（docs/对话过长自动换新对话计划.md）。
 * 只给管理者窗口用，默认关。窗口上记 `rotateAtTokens`：缺省或 0 = 关，其余只认列表里的几档。
 */

/** 缺省：关。 */
export const DEFAULT_ROTATE_AT_TOKENS = 0;

/** 菜单里能选的几档（0 = 关）。 */
export const ROTATE_AT_TOKEN_CHOICES = [0, 100_000, 150_000, 200_000, 300_000] as const;

/** 只认列表里的几档；别的一律当成缺省（undefined）。 */
export function parseRotateAtTokens(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return undefined;
  }
  return (ROTATE_AT_TOKEN_CHOICES as readonly number[]).includes(value) ? value : undefined;
}

/** 这个窗口实际用的阈值：0 表示关。 */
export function effectiveRotateAtTokens(value: unknown): number {
  return parseRotateAtTokens(value) ?? DEFAULT_ROTATE_AT_TOKENS;
}
