/**
 * 画板分页网格（Tony 2026-12-12，docs/画板分页与任务清单计划.md）：替换原来的无限画布。
 *
 * - 位置固定，不能拖；一页只挂这一页的格子，离开一页这一页的图就卸掉（省内存）。
 * - 行列按画板的大小排满一页、不出滚动条（shared/workbench/canvas-pages.ts 的 gridFor）。
 * - 点一格就看大图。
 */

import type { CanvasImageNote, ProjectId } from "@ff-pane/shared";
import { memo, type ReactElement, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { projectImageTag } from "../../../../shared/canvas-image-tag";
import { canvasImageUrl } from "../../../../shared/canvas-image-url";
import { type CanvasEntry, gridFor } from "../../../../shared/workbench/canvas-pages";
import { cn } from "../../lib/cn";

const GAP = 12;
/** 卡片下面两行字的高度。 */
const CAPTION_H = 40;

function stateClass(note: CanvasImageNote | undefined, pending: boolean): string {
  if (note?.rejected === true) {
    return "border-border opacity-60";
  }
  if (pending) {
    return "border-warning";
  }
  if (note?.review?.state === "ai-fail") {
    return "border-danger";
  }
  return "border-border-strong";
}

export interface CanvasGridProps {
  readonly projectId: ProjectId;
  /** 这一页的格子。 */
  readonly entries: readonly CanvasEntry[];
  /** 每页张数（行列按它排，最后一页不满也按满页排，格子大小不跳）。 */
  readonly pageSize: number;
  readonly notes: Readonly<Record<string, CanvasImageNote>>;
  readonly versions: ReadonlyMap<string, string>;
  readonly selectedPath: string | null;
  readonly isPending: (entry: CanvasEntry) => boolean;
  readonly onOpen: (entry: CanvasEntry) => void;
}

/** 画板别处变了（打字找图、开大图）时，这一页的格子没变就不重画。 */
export const CanvasGrid = memo(function CanvasGrid({
  projectId,
  entries,
  pageSize,
  notes,
  versions,
  selectedPath,
  isPending,
  onOpen,
}: CanvasGridProps): ReactElement {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useEffect(() => {
    const el = containerRef.current;
    if (el === null) {
      return;
    }
    // p-3：上下左右各 12 像素内边距，排格子用里面的地方
    const measure = (): void =>
      setSize({ w: Math.max(0, el.clientWidth - 24), h: Math.max(0, el.clientHeight - 24) });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const grid = gridFor(pageSize, size.w, size.h, GAP);
  // 卡片够大时换 1024 那档，免得 256 的缩略图被放大发糊。
  const tier = grid.cardW * Math.max(1, window.devicePixelRatio) > 384 ? "large" : "thumb";

  return (
    <div
      ref={containerRef}
      data-testid="canvas-grid"
      className="relative min-h-0 flex-1 overflow-hidden bg-surface-sunken p-3"
    >
      {grid.cardW > 0 ? (
        <div
          className="grid content-start justify-center"
          style={{
            gridTemplateColumns: `repeat(${grid.cols}, ${grid.cardW}px)`,
            gridAutoRows: `${grid.cardH}px`,
            gap: GAP,
          }}
        >
          {entries.map((entry) => {
            const note = notes[entry.path];
            const tag = projectImageTag(entry.path);
            const pending = isPending(entry);
            const flag = entry.versions.some((path) => notes[path]?.deleteRequest !== undefined)
              ? t("workbench.canvas.flagRequest")
              : note?.rejected === true
                ? t("workbench.canvas.flagRejected")
                : null;
            return (
              <button
                key={entry.rowId}
                type="button"
                title={tag.label}
                data-testid="canvas-card"
                data-path={entry.path}
                className={cn(
                  "flex flex-col overflow-hidden rounded-md border-4 bg-surface text-left shadow-sm",
                  stateClass(note, pending),
                  entry.versions.includes(selectedPath ?? "") ? "ring-4 ring-primary" : "",
                )}
                onClick={() => onOpen(entry)}
              >
                <span
                  className="relative flex min-h-0 flex-1 items-center justify-center bg-surface-sunken"
                  style={{ height: Math.max(0, grid.cardH - CAPTION_H) }}
                >
                  <img
                    src={canvasImageUrl(projectId, entry.path, tier, versions.get(entry.path))}
                    alt=""
                    decoding="async"
                    draggable={false}
                    className="max-h-full max-w-full object-contain"
                  />
                  {pending ? (
                    <span
                      className="absolute right-1 top-1 h-3 w-3 rounded-full bg-warning"
                      data-testid="canvas-pending-dot"
                    />
                  ) : null}
                  {note?.review?.state === "ai-pass" ? (
                    <span className="absolute bottom-1 right-1 rounded-sm bg-success px-1 text-[11px] text-success-fg">
                      {t("workbench.canvas.aiPassMark")}
                    </span>
                  ) : null}
                  {note?.review?.state === "ai-fail" ? (
                    <span className="absolute bottom-1 right-1 rounded-sm bg-danger px-1 text-[11px] text-danger-fg">
                      {t("workbench.canvas.aiFailMark")}
                    </span>
                  ) : null}
                  {flag !== null ? (
                    <span
                      className="absolute left-1 top-1 rounded-sm bg-warning-surface px-1 text-[11px] text-warning-text"
                      data-testid="canvas-image-flag"
                    >
                      {flag}
                    </span>
                  ) : null}
                  {entry.versions.length > 1 ? (
                    <span
                      className="absolute bottom-1 left-1 rounded-sm bg-surface-raised px-1 text-[11px] text-fg"
                      data-testid="canvas-version-count"
                    >
                      {t("workbench.canvas.versionCount", { count: entry.versions.length })}
                    </span>
                  ) : null}
                </span>
                <span
                  className="flex shrink-0 flex-col justify-center border-t border-border-strong bg-surface-raised px-2 text-fg"
                  style={{ height: CAPTION_H }}
                >
                  <span className="block truncate text-[13px] font-medium leading-tight">
                    {tag.fileName}
                  </span>
                  <span className="block truncate text-[11px] leading-tight text-fg-muted">
                    {tag.path}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
});
