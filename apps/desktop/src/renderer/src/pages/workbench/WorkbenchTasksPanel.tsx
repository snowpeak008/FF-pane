/**
 * 任务清单界面（Tony 2026-12-12 提出；12-17 改成独立界面、TAPD 式，docs/任务编号与任务清单计划.md）。
 *
 * - 标题栏有自己的「任务清单」按钮，和画板各进各的界面。关着时不挂载、不读账本。
 * - 一行一条：编号、标题、状态、执行情况、执行人、更新时间。编号点一下复制：Tony 直接说编号，管理者就知道是哪条。
 * - 按状态分组（已完成默认折起来），能按类型筛、按编号或标题搜。子任务缩进挂在同组的父任务下面。
 * - 点一行在右边看详情：任务说明、验收标准、检查结论和完整记录（时间线）。详情只在点开时向主进程要这一条。
 * - 只能在详情里改优先级（2026-12-23），别的不在这里改。账本变了跟着更新（workbench:tasks-changed），不弹窗、不抢焦点。
 * - 有优先级列，能按优先级筛；暂停的单独一组、默认折起来；衍生任务写「从 X 来」。
 */

import type { ProjectId } from "@ff-pane/shared";
import { type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  boardPriorityOf,
  filterTaskBoard,
  groupTaskBoard,
  isTaskBoardPriority,
  isTaskStale,
  nestTaskGroup,
  TASK_BOARD_PRIORITIES,
  TASK_BOARD_TYPES,
  type TaskAge,
  type TaskBoardDetail,
  type TaskBoardGroupKey,
  type TaskBoardItem,
  type TaskBoardPriority,
  type TaskBoardType,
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
  paused: "bg-fg-subtle",
  done: "bg-success",
};

/** 优先级的样子：立即、高醒目，中、低淡一些。 */
const PRIORITY_STYLE: Readonly<Record<TaskBoardPriority, string>> = {
  urgent: "border-danger-border bg-danger-surface text-danger-text",
  high: "border-warning-border bg-warning-surface text-warning-text",
  medium: "border-border text-fg-muted",
  low: "border-border text-fg-subtle",
};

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
  const [folded, setFolded] = useState<ReadonlySet<TaskBoardGroupKey>>(
    () => new Set(["done", "paused"]),
  );
  const [typeFilter, setTypeFilter] = useState<TaskBoardType | undefined>(undefined);
  const [priorityFilter, setPriorityFilter] = useState<TaskBoardPriority | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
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
    setSelectedId(null);
    void reload();
  }, [reload]);

  // Esc：先关详情，再关清单（上面又开了对话框时先关对话框）。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || overlayDialogOpen()) {
        return;
      }
      if (selectedId !== null) {
        setSelectedId(null);
      } else {
        closeTasks();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeTasks, selectedId]);

  const [detailVersion, setDetailVersion] = useState(0);
  useSubscription("workbench:tasks-changed", (payload) => {
    if (payload.projectId === projectId) {
      void reload();
      setDetailVersion((value) => value + 1);
    }
  });

  const copyId = (id: string): void => {
    void navigator.clipboard.writeText(id).then(
      () => toast.success(t("workbench.taskBoard.copied", { id })),
      () => undefined,
    );
  };

  const all = items ?? [];
  const openCount = groupTaskBoard(all)
    .filter((group) => group.key !== "done" && group.key !== "paused")
    .reduce((sum, group) => sum + group.items.length, 0);
  const groups = groupTaskBoard(filterTaskBoard(all, typeFilter, query, priorityFilter));
  const shownCount = groups.reduce((sum, group) => sum + group.items.length, 0);

  const ageText = (age: TaskAge): string =>
    age.unit === "now"
      ? t("workbench.taskBoard.age.now")
      : t(`workbench.taskBoard.age.${age.unit}`, { count: age.count });

  const renderRow = (item: TaskBoardItem, depth: 0 | 1): ReactElement => {
    const stale = isTaskStale(item, now);
    const age = ageText(taskAgeOf(item.updatedAt, now));
    const selected = selectedId === item.id;
    return (
      <tr
        key={item.id}
        className={cn(
          "cursor-pointer border-b border-border align-top hover:bg-surface-raised",
          selected ? "bg-primary/10" : "",
        )}
        data-testid="task-item"
        data-task-id={item.id}
        data-status={item.status}
        data-depth={depth}
        data-stale={stale ? "true" : "false"}
        onClick={() => setSelectedId(selected ? null : item.id)}
      >
        <td className="px-2 py-1.5">
          <button
            type="button"
            className="rounded-sm border border-border px-1.5 py-0.5 font-mono text-[12px] text-fg hover:bg-surface"
            title={t("workbench.taskBoard.copyId")}
            aria-label={t("workbench.taskBoard.copyId")}
            data-testid="task-id"
            onClick={(event) => {
              event.stopPropagation();
              copyId(item.id);
            }}
          >
            {item.id}
          </button>
        </td>
        <td className="px-2 py-1.5">
          <button
            type="button"
            className={cn("block w-full text-left", depth === 1 ? "pl-4" : "")}
            aria-pressed={selected}
            data-testid="task-title"
          >
            <span className="break-words text-[13px] leading-snug text-fg">
              {depth === 1 ? <span className="text-fg-muted">↳ </span> : null}
              {item.blocked !== undefined ? (
                <span
                  className="mr-1 rounded-sm border border-danger-border bg-danger-surface px-1 text-[11px] text-danger-text"
                  title={item.blocked}
                  data-testid="task-blocked"
                >
                  {t("workbench.taskBoard.blockedFlag")}
                </span>
              ) : null}
              {item.title}
            </span>
            {depth === 0 && item.parentId !== undefined ? (
              <span className="block truncate text-[11px] text-fg-muted">
                {t("workbench.taskBoard.subtaskOf", { id: item.parentId })}
              </span>
            ) : null}
            {item.from !== undefined ? (
              <span className="block truncate text-[11px] text-fg-muted" data-testid="task-from">
                {t("workbench.taskBoard.fromTask", { id: item.from })}
              </span>
            ) : null}
            {item.status === "paused" && item.pausedReason !== undefined ? (
              <span className="block truncate text-[11px] text-fg-muted" title={item.pausedReason}>
                {t("workbench.taskBoard.pausedBecause", { reason: item.pausedReason })}
              </span>
            ) : null}
          </button>
        </td>
        <td className="px-2 py-1.5">
          <span
            className={cn(
              "inline-block rounded-sm border px-1.5 py-0.5 text-[11px]",
              PRIORITY_STYLE[boardPriorityOf(item)],
            )}
            data-testid="task-priority"
          >
            {t(`workbench.taskBoard.priority.${boardPriorityOf(item)}`)}
          </span>
        </td>
        <td className="whitespace-nowrap px-2 py-1.5 text-[12px]" data-testid="task-status">
          {t(`workbench.taskBoard.status.${item.status}`)}
        </td>
        <td className="px-2 py-1.5">
          {item.progress !== undefined ? (
            <span
              className="line-clamp-2 text-[12px] text-fg-muted"
              title={item.progress}
              data-testid="task-progress"
            >
              {item.progress}
            </span>
          ) : null}
        </td>
        <td className="truncate px-2 py-1.5 text-[12px] text-fg-muted" title={item.assignee}>
          {item.assignee ?? t("workbench.taskBoard.unassigned")}
        </td>
        <td className="whitespace-nowrap px-2 py-1.5 text-[12px]">
          <span
            className={cn(
              "tabular-nums",
              stale ? "rounded-sm bg-warning-surface px-1 text-warning-text" : "text-fg-muted",
            )}
            title={new Date(item.updatedAt).toLocaleString()}
            data-testid="task-age"
          >
            {stale ? t("workbench.taskBoard.stale", { age }) : age}
          </span>
        </td>
      </tr>
    );
  };

  return (
    <div
      className="absolute inset-0 z-40 flex flex-col bg-surface-sunken"
      role="dialog"
      aria-label={t("workbench.taskBoard.title")}
      data-testid="task-board"
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-border bg-surface px-3 py-2 pr-14">
        <h2 className="text-sm font-medium">{t("workbench.taskBoard.title")}</h2>
        <span className="text-xs text-fg-muted" data-testid="task-open-count">
          {t("workbench.taskBoard.openCount", { count: openCount })}
        </span>
        <select
          className="h-8 rounded-md border border-border bg-surface px-2 text-sm"
          aria-label={t("workbench.taskBoard.typeFilter")}
          data-testid="task-type-filter"
          value={typeFilter ?? ""}
          onChange={(event) =>
            setTypeFilter(
              (TASK_BOARD_TYPES as readonly string[]).includes(event.target.value)
                ? (event.target.value as TaskBoardType)
                : undefined,
            )
          }
        >
          <option value="">{t("workbench.taskBoard.type.all")}</option>
          {TASK_BOARD_TYPES.map((type) => (
            <option key={type} value={type}>
              {t(`workbench.taskBoard.type.${type}`)}
            </option>
          ))}
        </select>
        <select
          className="h-8 rounded-md border border-border bg-surface px-2 text-sm"
          aria-label={t("workbench.taskBoard.priorityFilter")}
          data-testid="task-priority-filter"
          value={priorityFilter ?? ""}
          onChange={(event) =>
            setPriorityFilter(
              isTaskBoardPriority(event.target.value) ? event.target.value : undefined,
            )
          }
        >
          <option value="">{t("workbench.taskBoard.priority.all")}</option>
          {TASK_BOARD_PRIORITIES.map((priority) => (
            <option key={priority} value={priority}>
              {t(`workbench.taskBoard.priority.${priority}`)}
            </option>
          ))}
        </select>
        <input
          className="h-8 w-56 rounded-md border border-border bg-surface px-2 text-sm"
          placeholder={t("workbench.taskBoard.searchPlaceholder")}
          data-testid="task-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </header>
      <button
        type="button"
        aria-label={t("workbench.taskBoard.close")}
        className="absolute right-3 top-2 z-50 flex h-8 w-8 items-center justify-center rounded-full border border-border bg-surface text-lg leading-none shadow-sm"
        onClick={closeTasks}
      >
        ×
      </button>
      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-3 py-2 text-sm">
          {failed ? (
            <p className="px-1 text-xs text-danger">{t("workbench.taskBoard.loadFailed")}</p>
          ) : null}
          {recovered ? (
            <p className="px-1 pb-1 text-xs text-warning-text">
              {unreadable
                ? t("workbench.taskBoard.unreadable")
                : t("workbench.taskBoard.recovered")}
            </p>
          ) : null}
          {items !== null && items.length === 0 && !failed ? (
            <p className="px-1 text-xs text-fg-muted" data-testid="task-empty">
              {t("workbench.taskBoard.empty")}
            </p>
          ) : null}
          {items !== null && items.length > 0 && shownCount === 0 ? (
            <p className="px-1 text-xs text-fg-muted" data-testid="task-no-match">
              {t("workbench.taskBoard.noMatch")}
            </p>
          ) : null}
          {items !== null && shownCount > 0
            ? groups.map((group) => {
                if (group.items.length === 0) {
                  return null;
                }
                const isFolded = folded.has(group.key);
                return (
                  <section
                    key={group.key}
                    className="mb-3"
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
                      <table className="w-full table-fixed border-collapse rounded-md bg-surface">
                        <colgroup>
                          <col className="w-28" />
                          <col />
                          <col className="w-14" />
                          <col className="w-20" />
                          <col className="w-[30%]" />
                          <col className="w-36" />
                          <col className="w-28" />
                        </colgroup>
                        <thead>
                          <tr className="border-b border-border text-left text-[11px] text-fg-muted">
                            <th className="px-2 py-1 font-normal">
                              {t("workbench.taskBoard.column.id")}
                            </th>
                            <th className="px-2 py-1 font-normal">
                              {t("workbench.taskBoard.column.title")}
                            </th>
                            <th className="px-2 py-1 font-normal">
                              {t("workbench.taskBoard.column.priority")}
                            </th>
                            <th className="px-2 py-1 font-normal">
                              {t("workbench.taskBoard.column.status")}
                            </th>
                            <th className="px-2 py-1 font-normal">
                              {t("workbench.taskBoard.column.progress")}
                            </th>
                            <th className="px-2 py-1 font-normal">
                              {t("workbench.taskBoard.column.assignee")}
                            </th>
                            <th className="px-2 py-1 font-normal">
                              {t("workbench.taskBoard.column.updated")}
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {nestTaskGroup(group.items).map(({ item, depth }) =>
                            renderRow(item, depth),
                          )}
                        </tbody>
                      </table>
                    )}
                  </section>
                );
              })
            : null}
        </div>
        {selectedId !== null ? (
          <TaskDetailPane
            projectId={projectId}
            taskId={selectedId}
            version={detailVersion}
            onClose={() => setSelectedId(null)}
            onCopy={copyId}
          />
        ) : null}
      </div>
    </div>
  );
}

/** 右边的详情：只在点开时读这一条，账本变了（version 变）重读。 */
function TaskDetailPane({
  projectId,
  taskId,
  version,
  onClose,
  onCopy,
}: {
  readonly projectId: ProjectId;
  readonly taskId: string;
  readonly version: number;
  readonly onClose: () => void;
  readonly onCopy: (id: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const [detail, setDetail] = useState<TaskBoardDetail | null | undefined>(undefined);

  // biome-ignore lint/correctness/useExhaustiveDependencies: version 变了表示账本变了，要重读
  useEffect(() => {
    let alive = true;
    void (async () => {
      const settled = await invokeQuery("workbench:get-task-detail", { projectId, taskId });
      if (alive) {
        setDetail(settled.status === "error" ? null : settled.data.detail);
      }
    })();
    return () => {
      alive = false;
    };
  }, [projectId, taskId, version]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 换了一条先显示「正在读」，不显示上一条的内容
  useEffect(() => {
    setDetail(undefined);
  }, [taskId]);

  const time = (at: number): string => new Date(at).toLocaleString();
  const status = (value: string): string => t(`workbench.taskBoard.status.${value}`);
  // 用户改优先级：写进账本，账本一变清单和详情自己会重读。
  const changePriority = async (priority: TaskBoardPriority): Promise<void> => {
    const settled = await invokeQuery("workbench:set-task-priority", {
      projectId,
      taskId,
      priority,
    });
    if (settled.status === "error" || !settled.data.ok) {
      toast.error(t("workbench.taskBoard.priorityFailed"));
    }
  };
  const field = (label: string, value: string | undefined, testId?: string): ReactElement | null =>
    value === undefined || value === "" ? null : (
      <div className="flex gap-2">
        <dt className="w-20 shrink-0 text-fg-muted">{label}</dt>
        <dd className="min-w-0 flex-1 break-words" data-testid={testId}>
          {value}
        </dd>
      </div>
    );
  const block = (label: string, value: string, testId: string): ReactElement => (
    <section className="flex flex-col gap-1">
      <h4 className="text-xs font-medium text-fg-muted">{label}</h4>
      <p className="whitespace-pre-wrap break-words text-[13px]" data-testid={testId}>
        {value.trim() === "" ? t("workbench.taskBoard.detail.none") : value}
      </p>
    </section>
  );

  return (
    <aside
      className="flex w-[440px] shrink-0 flex-col border-l border-border bg-surface"
      data-testid="task-detail"
      data-task-id={taskId}
    >
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <button
          type="button"
          className="rounded-sm border border-border px-1.5 py-0.5 font-mono text-[12px] hover:bg-surface-raised"
          title={t("workbench.taskBoard.copyId")}
          aria-label={t("workbench.taskBoard.copyId")}
          onClick={() => onCopy(taskId)}
        >
          {taskId}
        </button>
        <span className="flex-1" />
        <button
          type="button"
          aria-label={t("workbench.taskBoard.detail.close")}
          className="flex h-7 w-7 items-center justify-center rounded-full border border-border text-base leading-none"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 text-[13px]">
        {detail === undefined ? (
          <p className="text-xs text-fg-muted">{t("workbench.taskBoard.detail.loading")}</p>
        ) : detail === null ? (
          <p className="text-xs text-fg-muted" data-testid="task-detail-missing">
            {t("workbench.taskBoard.detail.notFound")}
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            <h3 className="text-sm font-medium leading-snug" data-testid="task-detail-title">
              {detail.title}
            </h3>
            <dl className="flex flex-col gap-1 text-[12px]">
              {field(t("workbench.taskBoard.column.status"), status(detail.status))}
              <div className="flex items-center gap-2">
                <dt className="w-20 shrink-0 text-fg-muted">
                  {t("workbench.taskBoard.column.priority")}
                </dt>
                <dd>
                  <select
                    className="h-7 rounded-md border border-border bg-surface px-2 text-[12px]"
                    aria-label={t("workbench.taskBoard.column.priority")}
                    data-testid="task-detail-priority"
                    value={boardPriorityOf(detail)}
                    disabled={detail.status === "done" || detail.status === "cancelled"}
                    onChange={(event) => {
                      const next = event.target.value;
                      if (isTaskBoardPriority(next)) {
                        void changePriority(next);
                      }
                    }}
                  >
                    {TASK_BOARD_PRIORITIES.map((priority) => (
                      <option key={priority} value={priority}>
                        {t(`workbench.taskBoard.priority.${priority}`)}
                      </option>
                    ))}
                  </select>
                </dd>
              </div>
              {field(t("workbench.taskBoard.detail.from"), detail.from)}
              {field(t("workbench.taskBoard.detail.pausedReason"), detail.pausedReason)}
              {field(t("workbench.taskBoard.detail.blocked"), detail.blocked)}
              {field(
                t("workbench.taskBoard.column.assignee"),
                detail.assignee ?? t("workbench.taskBoard.unassigned"),
              )}
              {field(t("workbench.taskBoard.detail.createdBy"), detail.createdBy)}
              {field(t("workbench.taskBoard.detail.createdAt"), time(detail.createdAt))}
              {field(t("workbench.taskBoard.detail.updated"), time(detail.updatedAt))}
              {field(t("workbench.taskBoard.detail.source"), detail.source)}
              {field(t("workbench.taskBoard.detail.parent"), detail.parentId)}
              {field(t("workbench.taskBoard.detail.after"), detail.after)}
              {field(t("workbench.taskBoard.detail.brief"), detail.brief)}
            </dl>
            {block(t("workbench.taskBoard.detail.description"), detail.detail, "task-detail-body")}
            {block(
              t("workbench.taskBoard.detail.acceptance"),
              detail.acceptance,
              "task-detail-acceptance",
            )}
            {detail.progress !== undefined
              ? block(
                  t("workbench.taskBoard.detail.progress"),
                  detail.progress,
                  "task-detail-progress",
                )
              : null}
            {detail.verdict !== undefined
              ? block(
                  t("workbench.taskBoard.detail.verdict"),
                  t("workbench.taskBoard.detail.verdictText", {
                    result: t(`workbench.taskBoard.detail.verdictResult.${detail.verdict.result}`),
                    reason: detail.verdict.reason,
                  }),
                  "task-detail-verdict",
                )
              : null}
            <section className="flex flex-col gap-1">
              <h4 className="text-xs font-medium text-fg-muted">
                {t("workbench.taskBoard.detail.events")}
              </h4>
              {detail.events.length === 0 ? (
                <p className="text-xs text-fg-muted">{t("workbench.taskBoard.detail.noEvents")}</p>
              ) : (
                <ol className="flex flex-col gap-2" data-testid="task-detail-events">
                  {detail.events.map((event, index) => (
                    <li
                      // biome-ignore lint/suspicious/noArrayIndexKey: 时间线只追加不改，同一毫秒可能有两条
                      key={`${event.at}-${index}`}
                      className="border-l-2 border-border pl-2"
                      data-testid="task-detail-event"
                    >
                      <div className="flex flex-wrap gap-x-2 text-[11px] text-fg-muted">
                        <span className="tabular-nums">{time(event.at)}</span>
                        <span>{event.by}</span>
                        <span>
                          {event.from !== undefined ? `${status(event.from)} → ` : ""}
                          {status(event.to)}
                        </span>
                      </div>
                      {event.note !== "" ? (
                        <p className="whitespace-pre-wrap break-words text-[12px]">{event.note}</p>
                      ) : null}
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </div>
        )}
      </div>
    </aside>
  );
}
