/**
 * 画板分页（docs/画板分页与任务清单计划.md）：格子顺序、冻住、分页、行列排布、前后张。
 */

import { describe, expect, it } from "vitest";
import {
  type CanvasEntry,
  canvasEntries,
  clampPage,
  DEFAULT_CANVAS_PAGE_SIZE,
  findNextEntry,
  freezeEntries,
  gridFor,
  isCanvasPageSize,
  pageCountOf,
  pageOfPath,
  pageSlice,
  stepEntry,
} from "../src/shared/workbench/canvas-pages";

const row = (id: string, ...versions: [string, string][]) => ({
  id,
  versions: versions.map(([path, addedAt]) => ({ path, addedAt })),
});

describe("canvasEntries", () => {
  it("一行一格，显示最新版；按第一次进画板的时间排，最新的在前；空行跳过", () => {
    const entries = canvasEntries([
      row("r1", ["a1.png", "2026-12-01T00:00:00Z"], ["a2.png", "2026-12-05T00:00:00Z"]),
      row("r2", ["b.png", "2026-12-03T00:00:00Z"]),
      row("r3"),
    ]);
    expect(entries.map((entry) => entry.rowId)).toEqual(["r2", "r1"]);
    expect(entries[1]).toMatchObject({ path: "a2.png", versions: ["a1.png", "a2.png"] });
  });

  it("时间一样按行号排，结果稳定", () => {
    const at = "2026-12-01T00:00:00Z";
    const ids = canvasEntries([row("b", ["b", at]), row("a", ["a", at])]).map((e) => e.rowId);
    expect(ids).toEqual(["a", "b"]);
  });
});

const entriesOf = (count: number): CanvasEntry[] =>
  Array.from({ length: count }, (_, index) => ({
    rowId: `r${index}`,
    path: `p${index}.png`,
    versions: [`p${index}.png`],
    addedAt: "",
  }));

describe("freezeEntries", () => {
  it("不冻时全部照排", () => {
    const all = entriesOf(3);
    expect(freezeEntries(all, null)).toEqual({ shown: all, newCount: 0 });
  });

  it("冻住时新来的只记数、不插进来；已经没了的去掉", () => {
    const all = entriesOf(5);
    const frozen = new Set(["r1", "r2", "r9"]);
    const { shown, newCount } = freezeEntries(all, frozen);
    expect(shown.map((entry) => entry.rowId)).toEqual(["r1", "r2"]);
    expect(newCount).toBe(3);
  });
});

describe("分页", () => {
  it("默认每页 10 张；只认 10/20/40/80", () => {
    expect(DEFAULT_CANVAS_PAGE_SIZE).toBe(10);
    expect(isCanvasPageSize(40)).toBe(true);
    expect(isCanvasPageSize(48)).toBe(false);
  });

  it("页数至少 1；页码夹到范围里；切出这一页", () => {
    expect(pageCountOf(0, 10)).toBe(1);
    expect(pageCountOf(21, 10)).toBe(3);
    expect(clampPage(9, 21, 10)).toBe(2);
    expect(clampPage(-1, 21, 10)).toBe(0);
    expect(clampPage(Number.NaN, 21, 10)).toBe(0);
    const all = entriesOf(21);
    expect(pageSlice(all, 2, 10).map((entry) => entry.rowId)).toEqual(["r20"]);
    expect(pageSlice(all, 5, 10).map((entry) => entry.rowId)).toEqual(["r20"]);
  });

  it("找某张图（任何版本）在第几页", () => {
    const all = entriesOf(25);
    expect(pageOfPath(all, "p0.png", 10)).toBe(0);
    expect(pageOfPath(all, "p24.png", 10)).toBe(2);
    expect(pageOfPath(all, "nope.png", 10)).toBeUndefined();
  });
});

describe("gridFor", () => {
  it("10 张在宽的地方排成 5 × 2，窄的地方竖着排", () => {
    expect(gridFor(10, 1600, 700)).toMatchObject({ cols: 5, rows: 2 });
    const tall = gridFor(10, 500, 1400);
    expect(tall.cols).toBeLessThan(tall.rows);
  });

  it("卡片不超出地方：列宽、行高加空隙都放得下", () => {
    for (const count of [10, 20, 40, 80]) {
      const width = 1500;
      const height = 800;
      const grid = gridFor(count, width, height, 12);
      expect(grid.cols * grid.rows).toBeGreaterThanOrEqual(count);
      expect(grid.cols * grid.cardW + (grid.cols - 1) * 12).toBeLessThanOrEqual(width + 0.5);
      expect(grid.rows * grid.cardH + (grid.rows - 1) * 12).toBeLessThanOrEqual(height + 0.5);
      expect(grid.cardW).toBeGreaterThan(0);
    }
  });

  it("没有地方时不出错", () => {
    expect(gridFor(10, 0, 0).cardW).toBe(0);
  });
});

describe("前后张", () => {
  const all = entriesOf(12);

  it("按格子顺序走，过了页边界就到下一页；到头不绕回去", () => {
    expect(stepEntry(all, "p9.png", 1)?.rowId).toBe("r10");
    expect(stepEntry(all, "p0.png", -1)).toBeUndefined();
    expect(stepEntry(all, "p11.png", 1)).toBeUndefined();
  });

  it("只在满足条件的里走（比如只看待检查）", () => {
    const pending = new Set(["r3", "r7"]);
    expect(stepEntry(all, "p3.png", 1, (entry) => pending.has(entry.rowId))?.rowId).toBe("r7");
  });

  it("旧版本也认得出在哪一格", () => {
    const withVersions: CanvasEntry[] = [
      { rowId: "a", path: "a2", versions: ["a1", "a2"], addedAt: "" },
      { rowId: "b", path: "b", versions: ["b"], addedAt: "" },
    ];
    expect(stepEntry(withVersions, "a1", 1)?.rowId).toBe("b");
  });

  it("下一张满足条件的：从当前之后找，到头从头找，不回自己", () => {
    const pending = new Set(["r2", "r8"]);
    const match = (entry: CanvasEntry) => pending.has(entry.rowId);
    expect(findNextEntry(all, "p8.png", match)?.rowId).toBe("r2");
    expect(findNextEntry(all, null, match)?.rowId).toBe("r2");
    expect(findNextEntry(all, "p2.png", (entry) => entry.rowId === "r2")).toBeUndefined();
  });
});
