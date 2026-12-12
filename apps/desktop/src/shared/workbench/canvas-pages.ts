/**
 * 画板分页（Tony 2026-12-12，docs/画板分页与任务清单计划.md）。纯函数，不碰 React，单测直接测。
 *
 * - 位置固定、不能拖：一个版本行是一格，按进画板的时间排，最新的在前。
 * - 每页张数能设（默认 10），行列按画板的大小排满一页、不出滚动条。
 * - 不在第一页时，新进来的图不插进来打乱正在看的页，只记数（「有 N 张新图」）。
 */

export const CANVAS_PAGE_SIZES = [10, 20, 40, 80] as const;
export type CanvasPageSize = (typeof CANVAS_PAGE_SIZES)[number];
export const DEFAULT_CANVAS_PAGE_SIZE: CanvasPageSize = 10;

export function isCanvasPageSize(value: unknown): value is CanvasPageSize {
  return (CANVAS_PAGE_SIZES as readonly unknown[]).includes(value);
}

export interface CanvasRowInput {
  readonly id: string;
  readonly versions: readonly { readonly path: string; readonly addedAt: string }[];
}

/** 一格：一个版本行，显示最新的版本。 */
export interface CanvasEntry {
  readonly rowId: string;
  /** 格子里显示的图（最新版）。 */
  readonly path: string;
  /** 这一行所有版本，从旧到新。 */
  readonly versions: readonly string[];
  /** 这一行第一次进画板的时间，排序用（加新版本不改变位置）。 */
  readonly addedAt: string;
}

/** 版本行 → 格子，最新的在前。没有版本的行跳过。 */
export function canvasEntries(rows: readonly CanvasRowInput[]): CanvasEntry[] {
  const out: CanvasEntry[] = [];
  for (const row of rows) {
    const last = row.versions[row.versions.length - 1];
    const first = row.versions[0];
    if (last === undefined || first === undefined) {
      continue;
    }
    out.push({
      rowId: row.id,
      path: last.path,
      versions: row.versions.map((version) => version.path),
      addedAt: first.addedAt,
    });
  }
  // 时间一样时按行号排，结果稳定。
  return out.sort(
    (a, b) =>
      b.addedAt.localeCompare(a.addedAt) || (a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0),
  );
}

/**
 * 不在第一页时冻住顺序：只排冻住时就有的格子（已经没了的去掉），新来的只记数。
 * frozen 为 null 时不冻，全部照排。
 */
export function freezeEntries(
  entries: readonly CanvasEntry[],
  frozen: ReadonlySet<string> | null,
): { readonly shown: readonly CanvasEntry[]; readonly newCount: number } {
  if (frozen === null) {
    return { shown: entries, newCount: 0 };
  }
  const shown: CanvasEntry[] = [];
  let newCount = 0;
  for (const entry of entries) {
    if (frozen.has(entry.rowId)) {
      shown.push(entry);
    } else {
      newCount += 1;
    }
  }
  return { shown, newCount };
}

export function pageCountOf(total: number, size: number): number {
  return Math.max(1, Math.ceil(Math.max(0, total) / Math.max(1, size)));
}

/** 把页码夹到有效范围（0 起）。 */
export function clampPage(page: number, total: number, size: number): number {
  const last = pageCountOf(total, size) - 1;
  return Math.min(last, Math.max(0, Math.floor(Number.isFinite(page) ? page : 0)));
}

export function pageSlice<T>(items: readonly T[], page: number, size: number): readonly T[] {
  const start = clampPage(page, items.length, size) * size;
  return items.slice(start, start + size);
}

/** 这张图（任何一个版本）在第几页；不在里面回 undefined。 */
export function pageOfPath(
  entries: readonly CanvasEntry[],
  path: string,
  size: number,
): number | undefined {
  const index = entries.findIndex((entry) => entry.versions.includes(path));
  return index < 0 ? undefined : Math.floor(index / Math.max(1, size));
}

/** 卡片的宽高比（图在上、两行字在下），行列排布按它算。 */
export const CANVAS_CARD_ASPECT = 240 / 210;

/**
 * 一页 count 张，在 width × height 的地方排几列几行，让每张卡片尽量大、不出滚动条。
 * gap 是卡片之间的空隙（像素）。
 */
export function gridFor(
  count: number,
  width: number,
  height: number,
  gap = 12,
  aspect = CANVAS_CARD_ASPECT,
): {
  readonly cols: number;
  readonly rows: number;
  readonly cardW: number;
  readonly cardH: number;
} {
  const n = Math.max(1, Math.floor(count));
  let best = { cols: n, rows: 1, cardW: 0, cardH: 0 };
  for (let cols = 1; cols <= n; cols += 1) {
    const rows = Math.ceil(n / cols);
    const cellW = (width - gap * (cols - 1)) / cols;
    const cellH = (height - gap * (rows - 1)) / rows;
    if (cellW <= 0 || cellH <= 0) {
      continue;
    }
    // 卡片按比例放进格子：宽度受格子宽、高度受格子高限制，取能放下的最大的。
    const cardW = Math.min(cellW, cellH * aspect);
    if (cardW > best.cardW + 0.01) {
      best = { cols, rows, cardW, cardH: cardW / aspect };
    }
  }
  if (best.cardW === 0) {
    return { cols: Math.min(n, 5), rows: Math.ceil(n / Math.min(n, 5)), cardW: 0, cardH: 0 };
  }
  return best;
}

/**
 * 大图里的前一张、后一张：在给定顺序里走，满足条件的才停；走到头不绕回去。
 * 顺序就是格子的顺序，所以走过一页的边界就自然到了下一页。
 */
export function stepEntry(
  entries: readonly CanvasEntry[],
  currentPath: string,
  direction: 1 | -1,
  matches: (entry: CanvasEntry) => boolean = () => true,
): CanvasEntry | undefined {
  const start = entries.findIndex((entry) => entry.versions.includes(currentPath));
  if (start < 0) {
    return undefined;
  }
  for (let index = start + direction; index >= 0 && index < entries.length; index += direction) {
    const entry = entries[index];
    if (entry !== undefined && matches(entry)) {
      return entry;
    }
  }
  return undefined;
}

/** 从 current 之后找下一个满足条件的（到头了从头接着找），给「下一张待检查」「按名字找」用。 */
export function findNextEntry(
  entries: readonly CanvasEntry[],
  currentPath: string | null,
  matches: (entry: CanvasEntry) => boolean,
): CanvasEntry | undefined {
  if (entries.length === 0) {
    return undefined;
  }
  const start =
    currentPath === null ? -1 : entries.findIndex((entry) => entry.versions.includes(currentPath));
  for (let step = 1; step <= entries.length; step += 1) {
    const entry = entries[(start + step) % entries.length];
    if (entry !== undefined && matches(entry) && !entry.versions.includes(currentPath ?? "")) {
      return entry;
    }
  }
  return undefined;
}
