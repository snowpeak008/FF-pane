/**
 * 画板左边的任务清单（Tony 2026-12-12，docs/画板分页与任务清单计划.md §3.1、§6）。
 *
 * - 只是显示：管理者排了哪些任务、哪些在处理。不能在这里改任务，不和右边的图联动。
 * - 按状态分组：进行中、待检查、待做、卡住、已完成（已完成默认折起来）。
 * - 账本变了跟着更新（workbench:tasks-changed），不弹窗、不抢焦点。
 * - 子任务挂在同组的父任务下面；时间写「几分钟前」，没完成又两天没动静的标出来；
 *   点一条展开看完整的执行情况；宽度能拖（记在这台电脑上）。
 */

import type { ProjectId } from "@ff-pane/shared";
import {
  type ReactElement,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  groupTaskBoard,
  isTaskStale,
  nestTaskGroup,
  type TaskAge,
  type TaskBoardGroupKey,
  type TaskBoardItem,
  type TaskBoardStatus,
  taskAgeOf,
} from "../../../../shared/workbench/task-board";
import { invokeQuery } from "../../ipc/query";
import { useSubscription } from "../../ipc/useSubscription";
import { cn } from "../../lib/cn";

const GROUP_DOT: Readonly<Record<TaskBoardGroupKey, string>> = {
  doing: "bg-primary",
  review: "bg-warning",
  todo: "bg-border-strong",
  stuck: "bg-danger",
  done: "bg-success",
};

/** 一组里不止一种状态时（返工、失败、取消），在条目上标出来。 */
const MARKED_STATUSES: readonly TaskBoardStatus[] = ["rework", "failed", "cancelled"];

const WIDTH_KEY = "ffpane.canvas.taskListWidth";
const DEFAULT_WIDTH = 288;
const MIN_WIDTH = 200;
const MAX_WIDTH = 640;

function clampWidth(value: number): number {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(value)));
}

function readWidth(): number {
  try {
    const raw = Number(window.localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(raw) && raw > 0 ? clampWidth(raw) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

/** 「几分钟前」每分钟刷新一次。 */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

function toggleIn<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
  const next = new Set(set);
  if (next.has(value)) {
    next.delete(value);
  } else {
    next.add(value);
  }
  return next;
}

export function CanvasTaskList({ projectId }: { readonly projectId: ProjectId }): ReactElement {
  const { t } = useTranslation();
  const [items, setItems] = useState<readonly TaskBoardItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [recovered, setRecovered] = useState(false);
  const [unreadable, setUnreadable] = useState(false);
  /** 换了项目以后，上一个项目晚到的结果不要。 */
  const projectRef = useRef(projectId);
  projectRef.current = projectId;
  /** 折起来的组；已完成默认折起来。 */
  const [folded, setFolded] = useState<ReadonlySet<TaskBoardGroupKey>>(() => new Set(["done"]));
  /** 展开看完整执行情况的那几条。 */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [width, setWidth] = useState(readWidth);
  const now = useNow();

  const reload = useCallback(async () => {
    const settled = await invokeQuery("workbench:get-task-board", { projectId });
    if (projectRef.current !== projectId) {
      return;
    }
    if (settled.status === "error") {
      // 清单只是看的：读不到不弹提示，在清单里写一行。
      setFailed(true);
      return;
    }
    setFailed(false);
    setItems(settled.data.items);
    setRecovered(settled.data.recovered);
    setUnreadable(settled.data.unreadable === true);
  }, [projectId]);

  useEffect(() => {
    setItems(null);
    void reload();
  }, [reload]);

  useSubscription("workbench:tasks-changed", (payload) => {
    if (payload.projectId === projectId) {
      void reload();
    }
  });

  const groups = groupTaskBoard(items ?? []);
  const titles = new Map((items ?? []).map((item) => [item.id, item.title]));
  const openCount = groups
    .filter((group) => group.key !== "done")
    .reduce((sum, group) => sum + group.items.length, 0);

  const ageText = (age: TaskAge): string =>
    age.unit === "now"
      ? t("workbench.canvas.tasks.age.now")
      : t(`workbench.canvas.tasks.age.${age.unit}`, { count: age.count });

  /** 拖右边的竖条改宽度，松手时记下来。 */
  const startResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = width;
    let latest = startWidth;
    const onMove = (move: PointerEvent): void => {
      latest = clampWidth(startWidth + move.clientX - startX);
      setWidth(latest);
    };
    const onUp = (): void => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      try {
        window.localStorage.setItem(WIDTH_KEY, String(latest));
      } catch {
        // 记不住就算了
      }
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  };

  const renderItem = (item: TaskBoardItem, depth: 0 | 1): ReactElement => {
    const parent =
      depth === 0 && item.parentId !== undefined ? titles.get(item.parentId) : undefined;
    const stale = isTaskStale(item, now);
    const isOpen = expanded.has(item.id);
    const age = ageText(taskAgeOf(item.updatedAt, now));
    return (
      <li
        key={item.id}
        className={cn(
          "rounded-md border bg-surface-raised",
          depth === 1 ? "ml-4 border-border" : "border-border-strong",
        )}
        data-testid="canvas-task-item"
        data-task-id={item.id}
        data-status={item.status}
        data-depth={depth}
        data-stale={stale ? "true" : "false"}
      >
        <button
          type="button"
          className="block w-full px-2 py-1.5 text-left"
          aria-expanded={isOpen}
          onClick={() => setExpanded((before) => toggleIn(before, item.id))}
        >
          <span className="flex items-start gap-2">
            <span className="min-w-0 flex-1 break-words text-[13px] leading-snug text-fg">
              {item.title}
            </span>
            {MARKED_STATUSES.includes(item.status) ? (
              <span className="shrink-0 rounded-sm bg-warning-surface px-1 text-[11px] text-warning-text">
                {t(`workbench.canvas.tasks.status.${item.status}`)}
              </span>
            ) : null}
          </span>
          {parent !== undefined ? (
            <span className="block truncate text-[11px] text-fg-muted">
              {t("workbench.canvas.tasks.subtaskOf", { title: parent })}
            </span>
          ) : null}
          {item.progress !== undefined ? (
            <span
              className={cn(
                "block text-[11px] text-fg-muted",
                isOpen ? "whitespace-pre-wrap break-words" : "line-clamp-2",
              )}
              data-testid="canvas-task-progress"
            >
              {item.progress}
            </span>
          ) : null}
          <span className="flex gap-2 text-[11px] text-fg-muted">
            <span className="min-w-0 flex-1 truncate">
              {item.assignee ?? t("workbench.canvas.tasks.unassigned")}
            </span>
            <span
              className={cn(
                "shrink-0 tabular-nums",
                stale ? "rounded-sm bg-warning-surface px-1 text-warning-text" : "",
              )}
              title={new Date(item.updatedAt).toLocaleString()}
              data-testid="canvas-task-age"
            >
              {stale ? t("workbench.canvas.tasks.stale", { age }) : age}
            </span>
          </span>
        </button>
      </li>
    );
  };

  return (
    <aside
      className="relative flex shrink-0 flex-col border-r border-border bg-surface"
      style={{ width }}
      data-testid="canvas-task-list"
      aria-label={t("workbench.canvas.tasks.title")}
    >
      <div
        className="absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize hover:bg-primary/30"
        data-testid="canvas-task-resize"
        onPointerDown={startResize}
      />
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <h3 className="text-sm font-medium">{t("workbench.canvas.tasks.title")}</h3>
        <span className="text-xs text-fg-muted" data-testid="canvas-task-open-count">
          {t("workbench.canvas.tasks.openCount", { count: openCount })}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2 text-sm">
        {failed ? (
          <p className="px-1 text-xs text-danger">{t("workbench.canvas.tasks.loadFailed")}</p>
        ) : null}
        {recovered ? (
          <p className="px-1 pb-1 text-xs text-warning-text">
            {unreadable
              ? t("workbench.canvas.tasks.unreadable")
              : t("workbench.canvas.tasks.recovered")}
          </p>
        ) : null}
        {items !== null && items.length === 0 && !failed ? (
          <p className="px-1 text-xs text-fg-muted" data-testid="canvas-task-empty">
            {t("workbench.canvas.tasks.empty")}
          </p>
        ) : null}
        {items !== null && items.length > 0
          ? groups.map((group) => {
              if (group.items.length === 0) {
                return null;
              }
              const isFolded = folded.has(group.key);
              return (
                <section
                  key={group.key}
                  className="mb-2"
                  data-testid={`canvas-task-group-${group.key}`}
                  data-count={group.items.length}
                >
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-sm px-1 py-1 text-left text-xs font-medium text-fg-muted hover:bg-surface-raised"
                    aria-expanded={!isFolded}
                    data-testid={`canvas-task-group-toggle-${group.key}`}
                    onClick={() => setFolded((before) => toggleIn(before, group.key))}
                  >
                    <span aria-hidden="true">{isFolded ? "▸" : "▾"}</span>
                    <span className={cn("h-2 w-2 rounded-full", GROUP_DOT[group.key])} />
                    <span>
                      {t(`workbench.canvas.tasks.group.${group.key}`, {
                        count: group.items.length,
                      })}
                    </span>
                  </button>
                  {isFolded ? null : (
                    <ul className="flex flex-col gap-1">
                      {nestTaskGroup(group.items).map(({ item, depth }) => renderItem(item, depth))}
                    </ul>
                  )}
                </section>
              );
            })
          : null}
      </div>
    </aside>
  );
}
