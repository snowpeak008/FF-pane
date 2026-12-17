/**
 * 任务清单界面（Tony 2026-12-12 提出，docs/画板分页与任务清单计划.md §3.1、§6）。
 *
 * - 2026-12-17 起是独立的界面：标题栏有自己的「任务」按钮，不再放在画板左边。
 * - 每条写出任务 ID，点一下复制：Tony 直接说任务 ID，管理者就知道是哪条。
 * - 只是显示：管理者排了哪些任务、哪些在处理。不能在这里改任务。
 * - 按状态分组：进行中、待检查、待做、卡住、已完成（已完成默认折起来）。
 * - 账本变了跟着更新（workbench:tasks-changed），不弹窗、不抢焦点。
 * - 子任务挂在同组的父任务下面；时间写「几分钟前」，没完成又两天没动静的标出来；
 *   点一条展开看完整的执行情况。
 * - 关着时不挂载，不读账本。
 */

import type { ProjectId } from "@ff-pane/shared";
import { type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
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
import { useWorkbenchTasksStore } from "../../stores/workbench-tasks";
import { overlayDialogOpen } from "./WorkbenchCanvasPanel";

const GROUP_DOT: Readonly<Record<TaskBoardGroupKey, string>> = {
  doing: "bg-primary",
  review: "bg-warning",
  todo: "bg-border-strong",
  stuck: "bg-danger",
  done: "bg-success",
};

/** 一组里不止一种状态时（返工、失败、取消），在条目上标出来。 */
const MARKED_STATUSES: readonly TaskBoardStatus[] = ["rework", "failed", "cancelled"];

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

export function WorkbenchTasksPanel({
  projectId,
}: {
  readonly projectId: ProjectId;
}): ReactElement | null {
  const open = useWorkbenchTasksStore((s) => s.open);
  return open ? <TaskBoard projectId={projectId} /> : null;
}

function TaskBoard({ projectId }: { readonly projectId: ProjectId }): ReactElement {
  const { t } = useTranslation();
  const closeTasks = useWorkbenchTasksStore((s) => s.closeTasks);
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

  // Esc 关掉（上面又开了对话框时先关对话框）。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !event.defaultPrevented && !overlayDialogOpen()) {
        closeTasks();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeTasks]);

  const copyId = (id: string): void => {
    void navigator.clipboard.writeText(id).then(
      () => toast.success(t("workbench.taskBoard.copied", { id })),
      () => undefined,
    );
  };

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
      ? t("workbench.taskBoard.age.now")
      : t(`workbench.taskBoard.age.${age.unit}`, { count: age.count });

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
          "flex items-start rounded-md border bg-surface-raised",
          depth === 1 ? "ml-6 border-border" : "border-border-strong",
        )}
        data-testid="task-item"
        data-task-id={item.id}
        data-status={item.status}
        data-depth={depth}
        data-stale={stale ? "true" : "false"}
      >
        <button
          type="button"
          className="block min-w-0 flex-1 px-3 py-2 text-left"
          aria-expanded={isOpen}
          onClick={() => setExpanded((before) => toggleIn(before, item.id))}
        >
          <span className="flex items-start gap-2">
            <span className="min-w-0 flex-1 break-words text-[13px] leading-snug text-fg">
              {item.title}
            </span>
            {MARKED_STATUSES.includes(item.status) ? (
              <span className="shrink-0 rounded-sm bg-warning-surface px-1 text-[11px] text-warning-text">
                {t(`workbench.taskBoard.status.${item.status}`)}
              </span>
            ) : null}
          </span>
          {parent !== undefined ? (
            <span className="block truncate text-[11px] text-fg-muted">
              {t("workbench.taskBoard.subtaskOf", { title: parent })}
            </span>
          ) : null}
          {item.progress !== undefined ? (
            <span
              className={cn(
                "block text-[11px] text-fg-muted",
                isOpen ? "whitespace-pre-wrap break-words" : "line-clamp-2",
              )}
              data-testid="task-progress"
            >
              {item.progress}
            </span>
          ) : null}
          <span className="flex gap-2 text-[11px] text-fg-muted">
            <span className="min-w-0 flex-1 truncate">
              {item.assignee ?? t("workbench.taskBoard.unassigned")}
            </span>
            <span
              className={cn(
                "shrink-0 tabular-nums",
                stale ? "rounded-sm bg-warning-surface px-1 text-warning-text" : "",
              )}
              title={new Date(item.updatedAt).toLocaleString()}
              data-testid="task-age"
            >
              {stale ? t("workbench.taskBoard.stale", { age }) : age}
            </span>
          </span>
        </button>
        <button
          type="button"
          className="m-1.5 shrink-0 rounded-sm border border-border px-1.5 py-0.5 font-mono text-[12px] text-fg-muted hover:bg-surface hover:text-fg"
          title={t("workbench.taskBoard.copyId")}
          aria-label={t("workbench.taskBoard.copyId")}
          data-testid="task-id"
          onClick={() => copyId(item.id)}
        >
          {item.id}
        </button>
      </li>
    );
  };

  return (
    <div
      className="absolute inset-0 z-40 flex flex-col bg-surface-sunken"
      role="dialog"
      aria-label={t("workbench.taskBoard.title")}
      data-testid="task-board"
    >
      <header className="flex items-center gap-2 border-b border-border bg-surface px-3 py-2 pr-14">
        <h2 className="text-sm font-medium">{t("workbench.taskBoard.title")}</h2>
        <span className="text-xs text-fg-muted" data-testid="task-open-count">
          {t("workbench.taskBoard.openCount", { count: openCount })}
        </span>
      </header>
      <button
        type="button"
        aria-label={t("workbench.taskBoard.close")}
        className="absolute right-3 top-2 z-50 flex h-8 w-8 items-center justify-center rounded-full border border-border bg-surface text-lg leading-none shadow-sm"
        onClick={closeTasks}
      >
        ×
      </button>
      <div className="mx-auto min-h-0 w-full max-w-5xl flex-1 overflow-y-auto px-4 py-3 text-sm">
        {failed ? (
          <p className="px-1 text-xs text-danger">{t("workbench.taskBoard.loadFailed")}</p>
        ) : null}
        {recovered ? (
          <p className="px-1 pb-1 text-xs text-warning-text">
            {unreadable ? t("workbench.taskBoard.unreadable") : t("workbench.taskBoard.recovered")}
          </p>
        ) : null}
        {items !== null && items.length === 0 && !failed ? (
          <p className="px-1 text-xs text-fg-muted" data-testid="task-empty">
            {t("workbench.taskBoard.empty")}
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
                  data-testid={`task-group-${group.key}`}
                  data-count={group.items.length}
                >
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-sm px-1 py-1 text-left text-xs font-medium text-fg-muted hover:bg-surface-raised"
                    aria-expanded={!isFolded}
                    data-testid={`task-group-toggle-${group.key}`}
                    onClick={() => setFolded((before) => toggleIn(before, group.key))}
                  >
                    <span aria-hidden="true">{isFolded ? "▸" : "▾"}</span>
                    <span className={cn("h-2 w-2 rounded-full", GROUP_DOT[group.key])} />
                    <span>
                      {t(`workbench.taskBoard.group.${group.key}`, {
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
    </div>
  );
}
