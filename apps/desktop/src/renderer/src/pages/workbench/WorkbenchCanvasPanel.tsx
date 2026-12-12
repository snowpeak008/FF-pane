/**
 * 项目画板：分页网格（Tony 2026-12-12，docs/画板分页与任务清单计划.md；之前是 T11.0c 的无限画布）。
 * - 位置固定、不能拖；按进画板的时间排，最新的在前；每页张数能设（默认 10）。
 * - 点一格看大图，大图里前一张、后一张按格子顺序走，过了页边界自动翻页。
 * - 不在第一页时新图不插进来打乱正在看的页，顶上只记「有 N 张新图」。
 * 画板是项目图库（T11.0）：删图进回收站；可以标「不要」；AI 的删图申请在这里同意或保留；
 * 彻底删除、清空回收站只有这里能做。新图待检查，Tony 或 AI 检查（T11.0c）。
 * 图片走 `ffpane-canvas://`（T11.0d）：缩略图懒加载、主进程缓存，原图只在大图里取。
 */

import type { CanvasBoard, CanvasImageNote, ProjectId } from "@ff-pane/shared";
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { projectImageTag } from "../../../../shared/canvas-image-tag";
import {
  CANVAS_PAGE_SIZES,
  type CanvasEntry,
  type CanvasPageSize,
  canvasEntries,
  clampPage,
  DEFAULT_CANVAS_PAGE_SIZE,
  findNextEntry,
  freezeEntries,
  isCanvasPageSize,
  pageCountOf,
  pageOfPath,
  pageSlice,
  stepEntry,
} from "../../../../shared/workbench/canvas-pages";
import { needsTonyReview } from "../../../../shared/workbench/canvas-review";
import type {
  WorkbenchCanvasEdit,
  WorkbenchCanvasTrashEntryView,
  WorkbenchGetCanvasResponse,
} from "../../../../shared-ipc/contracts";
import { Button } from "../../components/ui/Button";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { invokeQuery } from "../../ipc/query";
import { useSubscription } from "../../ipc/useSubscription";
import { cn } from "../../lib/cn";
import { useWorkbenchCanvasStore } from "../../stores/workbench-canvas";
import { CanvasGrid } from "./CanvasGrid";
import { CanvasTaskList } from "./CanvasTaskList";
import { CanvasViewer } from "./CanvasViewer";

/** 画板里每个路径最近一次放进来的时间，当图片地址的版本号用（同一路径换了图会重新取）。 */
function versionsByPath(board: CanvasBoard): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const page of board.pages) {
    for (const row of page.rows) {
      for (const version of row.versions) {
        out.set(version.path, version.addedAt);
      }
    }
  }
  return out;
}

/** 每页张数记在这台电脑上、按项目分开。 */
function pageSizeKey(projectId: string): string {
  return `ffpane.canvas.pageSize:${projectId}`;
}

function readPageSize(projectId: string): CanvasPageSize {
  try {
    const raw = Number(window.localStorage.getItem(pageSizeKey(projectId)));
    return isCanvasPageSize(raw) ? raw : DEFAULT_CANVAS_PAGE_SIZE;
  } catch {
    return DEFAULT_CANVAS_PAGE_SIZE;
  }
}

/** 连着来的画板变化，合成一次重读（毫秒）。 */
const RELOAD_COALESCE_MS = 250;

const EMPTY_NOTES: Readonly<Record<string, CanvasImageNote>> = {};

/** 左边任务清单开没开，记在这台电脑上（默认开着）。 */
const TASK_LIST_KEY = "ffpane.canvas.taskList";

function readTaskListOpen(): boolean {
  try {
    return window.localStorage.getItem(TASK_LIST_KEY) !== "closed";
  } catch {
    return true;
  }
}

/** 画板上面又开了一个对话框（比如彻底删除的确认）：键盘交给它。 */
export function overlayDialogOpen(): boolean {
  return (
    document.querySelector(
      '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
    ) !== null
  );
}

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  );
}

export function WorkbenchCanvasPanel({
  projectId,
}: {
  readonly projectId: ProjectId;
}): ReactElement | null {
  const { t } = useTranslation();
  const open = useWorkbenchCanvasStore((s) => s.open);
  const focusPath = useWorkbenchCanvasStore((s) => s.focusPath);
  const closeCanvas = useWorkbenchCanvasStore((s) => s.closeCanvas);
  const setFocusPath = useWorkbenchCanvasStore((s) => s.setFocusPath);
  const setViewerOpen = useWorkbenchCanvasStore((s) => s.setViewerOpen);
  const [board, setBoard] = useState<CanvasBoard | null>(null);
  const [trash, setTrash] = useState<readonly WorkbenchCanvasTrashEntryView[]>([]);
  const [showTrash, setShowTrash] = useState(false);
  const [showTasks, setShowTasks] = useState(readTaskListOpen);
  const [purging, setPurging] = useState<{ readonly trashId?: string } | null>(null);
  /** 最近看过、找到的那张，格子上框出来。 */
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [viewerPath, setViewerPath] = useState<string | null>(null);
  /** 大图里「上一张 / 下一张」只在待检查的图里走（从待检查的图打开时）。 */
  const [viewerPendingOnly, setViewerPendingOnly] = useState(false);
  const [pendingOnly, setPendingOnly] = useState(false);
  const [search, setSearch] = useState("");
  const [pageSize, setPageSizeState] = useState<CanvasPageSize>(() => readPageSize(projectId));
  const [page, setPageState] = useState(0);
  /** 离开第一页时冻住的格子（行号）；回到第一页就放开。 */
  const [frozen, setFrozen] = useState<ReadonlySet<string> | null>(null);
  /**
   * 「只看待检查」时，这次开着大图看过的行（看了就不算待检查了）先留在格子里，
   * 不然大图里的前一张、后一张找不到当前这张、格子也一张张往前挪。关了大图才放掉。
   */
  const [keptRows, setKeptRows] = useState<ReadonlySet<string>>(() => new Set());

  /** 每次拿到画板都记一个号：先发的读取晚到，不盖掉后来的编辑结果。 */
  const boardSeq = useRef(0);
  const adopt = (data: WorkbenchGetCanvasResponse): CanvasBoard => {
    boardSeq.current += 1;
    const next = data.board;
    setBoard(next);
    setTrash(data.trash);
    return next;
  };

  /** 改画板的一处。主进程只改这一处，不整份覆盖。 */
  const applyEdit = async (edit: WorkbenchCanvasEdit): Promise<boolean> => {
    const settled = await invokeQuery("workbench:canvas-edit", { projectId, edit });
    if (settled.status === "error") {
      toast.error(settled.error.message);
      return false;
    }
    adopt(settled.data);
    return true;
  };

  /** 画板开着才留着整份画板记录；关了就扔掉，晚到的读取结果也不要。 */
  const openRef = useRef(open);
  openRef.current = open;

  const reload = useCallback(async () => {
    boardSeq.current += 1;
    const mine = boardSeq.current;
    const settled = await invokeQuery("workbench:get-canvas", { projectId });
    if (!openRef.current || mine !== boardSeq.current) {
      return;
    }
    if (settled.status === "error") {
      toast.error(settled.error.message);
      return;
    }
    setBoard(settled.data.board);
    setTrash(settled.data.trash);
  }, [projectId]);

  /**
   * AI 一批存好多张图时，每张都会发一次 canvas-changed；每次都整份重读画板记录（游戏项目 2.5 MB）太费。
   * 第一次来了等一小会儿再读，这期间来的合成一次；正在读时又来了，读完再补一次。
   */
  const reloadTimer = useRef<number | null>(null);
  const reloading = useRef(false);
  const reloadAgain = useRef(false);
  const scheduleReload = useCallback(() => {
    if (reloadTimer.current !== null) {
      return;
    }
    reloadTimer.current = window.setTimeout(() => {
      reloadTimer.current = null;
      if (reloading.current) {
        reloadAgain.current = true;
        return;
      }
      reloading.current = true;
      void reload().finally(() => {
        reloading.current = false;
        if (reloadAgain.current && openRef.current) {
          reloadAgain.current = false;
          scheduleReload();
        }
      });
    }, RELOAD_COALESCE_MS);
  }, [reload]);

  useEffect(
    () => () => {
      if (reloadTimer.current !== null) {
        window.clearTimeout(reloadTimer.current);
      }
    },
    [],
  );

  useEffect(() => {
    setPageSizeState(readPageSize(projectId));
  }, [projectId]);

  useEffect(() => {
    if (!open) {
      setViewerPath(null);
      setPageState(0);
      setFrozen(null);
      // 关了画板就放掉整份画板记录（6000 多行），下次打开再读。
      setBoard(null);
      setTrash([]);
      return;
    }
    void reload();
  }, [open, reload]);

  useEffect(() => {
    setViewerOpen(viewerPath !== null);
    if (viewerPath === null) {
      setKeptRows((before) => (before.size === 0 ? before : new Set()));
    }
  }, [setViewerOpen, viewerPath]);

  useSubscription("workbench:canvas-changed", (payload) => {
    if (payload.projectId !== projectId || !open) {
      return;
    }
    scheduleReload();
  });

  const activePageId = board?.activePageId ?? board?.pages[0]?.id ?? "page-1";
  const activePage = board?.pages.find((item) => item.id === activePageId) ?? board?.pages[0];
  const allEntries = useMemo(() => canvasEntries(activePage?.rows ?? []), [activePage]);
  const versions = useMemo(
    () => (board === null ? new Map<string, string>() : versionsByPath(board)),
    [board],
  );
  const notes = board?.notes ?? EMPTY_NOTES;
  const isPendingPath = (path: string): boolean => needsTonyReview(notes[path]);
  // 下面这几样要扫一遍 6000 多行：只在画板记录或筛选变了时算，打字找图、开大图时不重算。
  const pendingRows = useMemo(
    () =>
      new Set(
        allEntries
          .filter((entry) => entry.versions.some((path) => needsTonyReview(notes[path])))
          .map((entry) => entry.rowId),
      ),
    [allEntries, notes],
  );
  const isPendingEntry = useCallback(
    (entry: CanvasEntry): boolean => pendingRows.has(entry.rowId),
    [pendingRows],
  );
  const pendingCount = pendingRows.size;
  const filtered = useMemo(
    () =>
      pendingOnly
        ? allEntries.filter((entry) => pendingRows.has(entry.rowId) || keptRows.has(entry.rowId))
        : allEntries,
    [allEntries, pendingOnly, pendingRows, keptRows],
  );
  const { shown, newCount } = useMemo(() => freezeEntries(filtered, frozen), [filtered, frozen]);
  const pageCount = pageCountOf(shown.length, pageSize);
  const currentPage = clampPage(page, shown.length, pageSize);
  const pageEntries = useMemo(
    () => pageSlice(shown, currentPage, pageSize),
    [shown, currentPage, pageSize],
  );
  // 不管怎么回到第一页的（换每页张数、删了图页数变少），都放开冻住，新图照常排进来。
  useEffect(() => {
    if (currentPage === 0 && frozen !== null) {
      setFrozen(null);
    }
  }, [currentPage, frozen]);

  /** 翻页：离开第一页时冻住当前的格子，回到第一页放开。 */
  const goToPage = (next: number, total = shown.length): void => {
    const target = clampPage(next, total, pageSize);
    if (target === 0) {
      setFrozen(null);
    } else if (frozen === null) {
      setFrozen(new Set(allEntries.map((entry) => entry.rowId)));
    }
    setPageState(target);
  };

  const showNewImages = (): void => {
    setFrozen(null);
    setPageState(0);
  };

  const changePageSize = (next: CanvasPageSize): void => {
    // 换档后还停在原来这一页第一张所在的页。
    const firstIndex = currentPage * pageSize;
    setPageSizeState(next);
    setPageState(Math.floor(firstIndex / next));
    try {
      window.localStorage.setItem(pageSizeKey(projectId), String(next));
    } catch {
      // 存不下就只这次有效
    }
  };

  /** 翻到某张图所在的页并框出来；它不在当前看得到的格子里时先放开冻住、关掉筛选。 */
  const revealPath = (path: string): void => {
    setSelectedPath(path);
    const inShown = pageOfPath(shown, path, pageSize);
    if (inShown !== undefined) {
      goToPage(inShown);
      return;
    }
    const inAll = pageOfPath(allEntries, path, pageSize);
    setPendingOnly(false);
    setFrozen(
      inAll !== undefined && inAll > 0 ? new Set(allEntries.map((entry) => entry.rowId)) : null,
    );
    setPageState(inAll ?? 0);
  };

  // AI 让打开画板并指着某张图（ffpane_open_canvas）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在请求变化、画板读到以后跳一次
  useEffect(() => {
    if (focusPath !== null && board !== null) {
      revealPath(focusPath);
      setFocusPath(null);
    }
  }, [focusPath, board, setFocusPath]);

  const commitChain = useRef(Promise.resolve());

  const saveMarkedPreview = async (path: string, pngBase64: string): Promise<void> => {
    const settled = await invokeQuery("workbench:save-canvas-marked", {
      projectId,
      relativePath: path,
      pngBase64,
    });
    if (settled.status === "error") {
      toast.error(settled.error.message);
    }
  };

  const removeFromBoard = async (path: string): Promise<void> => {
    const settled = await invokeQuery("workbench:remove-canvas-image", {
      projectId,
      relativePath: path,
    });
    if (settled.status === "error") {
      toast.error(settled.error.message);
      return;
    }
    adopt(settled.data);
    setViewerPath(null);
    setSelectedPath(null);
    toast.message(t("workbench.canvas.removedFromBoard"));
  };

  const trashImage = async (path: string): Promise<void> => {
    if (await applyEdit({ kind: "trash", path })) {
      setViewerPath(null);
      setSelectedPath(null);
      toast.message(t("workbench.canvas.trashed"));
    }
  };

  /** 打开大图：待检查的图看过就算已看。 */
  const openViewer = (path: string, pendingQueue: boolean): void => {
    setSelectedPath(path);
    setViewerPath(path);
    setViewerPendingOnly(pendingQueue);
    const row = allEntries.find((entry) => entry.versions.includes(path))?.rowId;
    if (row !== undefined && pendingRows.has(row)) {
      setKeptRows((before) => new Set(before).add(row));
    }
    if (needsTonyReview(notes[path])) {
      void applyEdit({ kind: "review", path, state: "seen" });
    }
  };

  /** 打开一格：有待检查的版本就先看它，否则看最新版。 */
  const openEntry = (entry: CanvasEntry): void => {
    const pendingVersion = entry.versions.find(isPendingPath);
    openViewer(pendingVersion ?? entry.path, pendingVersion !== undefined);
  };
  /** 给网格的点击回调保持同一个函数，网格才不会每次都整页重画。 */
  const openEntryRef = useRef(openEntry);
  openEntryRef.current = openEntry;
  const onOpenCard = useCallback((entry: CanvasEntry) => openEntryRef.current(entry), []);

  const stepViewer = (direction: 1 | -1): void => {
    if (viewerPath === null) {
      return;
    }
    const next = stepEntry(
      shown,
      viewerPath,
      direction,
      viewerPendingOnly ? isPendingEntry : () => true,
    );
    if (next === undefined) {
      toast.message(t("workbench.canvas.noMoreImages"));
      return;
    }
    const target = pageOfPath(shown, next.path, pageSize);
    if (target !== undefined && target !== currentPage) {
      goToPage(target);
    }
    openEntry(next);
  };

  const nextPending = (): void => {
    const next = findNextEntry(shown, selectedPath, isPendingEntry);
    if (next === undefined) {
      toast.message(t("workbench.canvas.noMorePending"));
      return;
    }
    const target = pageOfPath(shown, next.path, pageSize);
    if (target !== undefined) {
      goToPage(target);
    }
    openEntry(next);
  };

  const runSearch = (): void => {
    const text = search.trim().toLowerCase();
    if (text === "") {
      return;
    }
    const found = findNextEntry(allEntries, selectedPath, (entry) =>
      entry.versions.some((path) => path.toLowerCase().includes(text)),
    );
    if (found === undefined) {
      toast.message(t("workbench.canvas.searchNone", { text: search.trim() }));
      return;
    }
    revealPath(found.path);
  };

  // 大图开着时：Esc 关大图（不关画板），← / → 上一张 / 下一张。
  // 大图关着时：← / → 或 PageUp / PageDown 翻页。
  useEffect(() => {
    if (!open) {
      return;
    }
    const onKey = (event: KeyboardEvent): void => {
      if (
        isTypingTarget(event.target) ||
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        purging !== null ||
        overlayDialogOpen()
      ) {
        return;
      }
      if (viewerPath !== null) {
        if (event.key === "Escape") {
          event.preventDefault();
          setViewerPath(null);
        } else if (event.key === "ArrowRight") {
          stepViewer(1);
        } else if (event.key === "ArrowLeft") {
          stepViewer(-1);
        }
        return;
      }
      if (event.key === "ArrowRight" || event.key === "PageDown") {
        event.preventDefault();
        goToPage(currentPage + 1);
      } else if (event.key === "ArrowLeft" || event.key === "PageUp") {
        event.preventDefault();
        goToPage(currentPage - 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!open || board === null) {
    return null;
  }

  const viewerVersion = viewerPath !== null ? versions.get(viewerPath) : undefined;
  const viewerEntry =
    viewerPath === null
      ? undefined
      : allEntries.find((entry) => entry.versions.includes(viewerPath));
  const viewerNote = viewerPath !== null ? notes[viewerPath] : undefined;

  const reviewLabel = (path: string): string => {
    const review = notes[path]?.review;
    switch (review?.state) {
      case "pending":
        return t("workbench.canvas.reviewPending");
      case "ai-pass":
        return t("workbench.canvas.reviewAiPass", {
          by: review.by ?? "",
          reason: review.reason ?? "",
        });
      case "ai-fail":
        return t("workbench.canvas.reviewAiFail", {
          by: review.by ?? "",
          reason: review.reason ?? "",
        });
      default:
        return t("workbench.canvas.reviewSeen");
    }
  };

  const reviewButton = (path: string): ReactElement =>
    needsTonyReview(notes[path]) ? (
      <Button
        type="button"
        size="sm"
        variant="secondary"
        data-testid="canvas-mark-seen"
        onClick={() => void applyEdit({ kind: "review", path, state: "seen" })}
      >
        {t("workbench.canvas.markSeen")}
      </Button>
    ) : (
      <Button
        type="button"
        size="sm"
        variant="ghost"
        data-testid="canvas-reopen"
        onClick={() => void applyEdit({ kind: "review", path, state: "pending" })}
      >
        {notes[path]?.review?.state === "ai-pass"
          ? t("workbench.canvas.reopenAiPass")
          : t("workbench.canvas.reopen")}
      </Button>
    );

  const rejectButton = (path: string): ReactElement => (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      data-testid="canvas-mark-rejected"
      onClick={() =>
        void applyEdit({ kind: "mark-rejected", path, rejected: notes[path]?.rejected !== true })
      }
    >
      {notes[path]?.rejected === true
        ? t("workbench.canvas.unmarkRejected")
        : t("workbench.canvas.markRejected")}
    </Button>
  );

  return (
    <div
      className="absolute inset-0 z-40 flex flex-col bg-surface-sunken"
      role="dialog"
      aria-label={t("workbench.canvas.title")}
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-border bg-surface px-3 py-2 pr-14">
        <h2 className="text-sm font-medium">{t("workbench.canvas.title")}</h2>
        {board.pages.length > 1
          ? board.pages.map((item) => (
              <Button
                key={item.id}
                type="button"
                size="sm"
                variant={item.id === activePageId ? "secondary" : "ghost"}
                onClick={() => {
                  setBoard({ ...board, activePageId: item.id });
                  goToPage(0);
                  void applyEdit({ kind: "set-page", pageId: item.id });
                }}
              >
                {item.title}
              </Button>
            ))
          : null}
        <span className="mx-1 h-5 w-px bg-border" aria-hidden="true" />
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="canvas-next-pending"
          disabled={pendingCount === 0}
          onClick={nextPending}
        >
          {t("workbench.canvas.nextPending", { count: pendingCount })}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={pendingOnly ? "primary" : "ghost"}
          data-testid="canvas-pending-only"
          aria-pressed={pendingOnly}
          onClick={() => {
            setPendingOnly((value) => !value);
            setFrozen(null);
            setPageState(0);
          }}
        >
          {t("workbench.canvas.pendingOnly")}
        </Button>
        <input
          className="h-8 w-48 rounded-md border border-border bg-surface px-2 text-sm"
          placeholder={t("workbench.canvas.searchPlaceholder")}
          data-testid="canvas-search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              runSearch();
            }
          }}
        />
        {newCount > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="canvas-new-images"
            onClick={showNewImages}
          >
            {t("workbench.canvas.newImages", { count: newCount })}
          </Button>
        ) : null}
        <span className="flex-1" />
        <Button
          type="button"
          size="sm"
          variant={showTasks ? "secondary" : "ghost"}
          data-testid="canvas-task-toggle"
          aria-pressed={showTasks}
          onClick={() => {
            const next = !showTasks;
            setShowTasks(next);
            try {
              window.localStorage.setItem(TASK_LIST_KEY, next ? "open" : "closed");
            } catch {
              // 记不住就算了
            }
          }}
        >
          {t("workbench.canvas.tasks.toggle")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="canvas-trash-toggle"
          onClick={() => setShowTrash((value) => !value)}
        >
          {t("workbench.canvas.trash", { count: trash.length })}
        </Button>
      </header>
      {showTrash ? (
        <div
          className="flex max-h-72 shrink-0 flex-col gap-1 overflow-y-auto border-b border-border bg-surface px-3 py-2 text-xs"
          data-testid="canvas-trash"
        >
          {trash.length === 0 ? (
            <p className="text-fg-muted">{t("workbench.canvas.trashEmpty")}</p>
          ) : (
            <>
              {trash.map((entry) => (
                <div key={entry.id} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">
                    {t("workbench.canvas.trashEntry", {
                      name: projectImageTag(entry.originalPath).fileName,
                      by: entry.deletedBy,
                      at: new Date(entry.deletedAt).toLocaleString(),
                    })}
                    {entry.reason !== undefined
                      ? t("workbench.canvas.trashReason", { reason: entry.reason })
                      : ""}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => void applyEdit({ kind: "restore", trashId: entry.id })}
                  >
                    {t("workbench.canvas.restore")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setPurging({ trashId: entry.id })}
                  >
                    {t("workbench.canvas.purge")}
                  </Button>
                </div>
              ))}
              <div className="pt-1">
                <Button type="button" size="sm" variant="ghost" onClick={() => setPurging({})}>
                  {t("workbench.canvas.purgeAll")}
                </Button>
              </div>
            </>
          )}
        </div>
      ) : null}
      <ConfirmDialog
        open={purging !== null}
        onOpenChange={(value) => {
          if (!value) {
            setPurging(null);
          }
        }}
        title={
          purging?.trashId === undefined
            ? t("workbench.canvas.purgeAllTitle", { count: trash.length })
            : t("workbench.canvas.purgeTitle")
        }
        description={t("workbench.canvas.purgeDescription")}
        confirmLabel={t("workbench.canvas.purge")}
        onConfirm={() => {
          const target = purging;
          setPurging(null);
          if (target !== null) {
            void applyEdit({
              kind: "purge",
              ...(target.trashId !== undefined ? { trashId: target.trashId } : {}),
            });
          }
        }}
      />
      <button
        type="button"
        aria-label={t("workbench.canvas.close")}
        className="absolute right-3 top-2 z-50 flex h-8 w-8 items-center justify-center rounded-full border border-border bg-surface text-lg leading-none shadow-sm"
        onClick={closeCanvas}
      >
        ×
      </button>
      <div className="flex min-h-0 flex-1">
        {showTasks ? <CanvasTaskList projectId={projectId} /> : null}
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {shown.length === 0 ? (
            <p className="px-3 py-4 text-sm text-fg-muted">
              {allEntries.length === 0
                ? t("workbench.canvas.empty")
                : t("workbench.canvas.noPending")}
            </p>
          ) : (
            <CanvasGrid
              projectId={projectId}
              entries={pageEntries}
              pageSize={pageSize}
              notes={notes}
              versions={versions}
              selectedPath={selectedPath}
              isPending={isPendingEntry}
              onOpen={onOpenCard}
            />
          )}
          <footer
            className="flex shrink-0 items-center gap-2 border-t border-border bg-surface px-3 py-1.5 text-sm"
            data-testid="canvas-pager"
          >
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="canvas-prev-page"
              disabled={currentPage === 0}
              onClick={() => goToPage(currentPage - 1)}
            >
              {t("workbench.canvas.prevPage")}
            </Button>
            <span className="tabular-nums" data-testid="canvas-page-label">
              {t("workbench.canvas.pageOf", { page: currentPage + 1, pages: pageCount })}
            </span>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="canvas-next-page"
              disabled={currentPage >= pageCount - 1}
              onClick={() => goToPage(currentPage + 1)}
            >
              {t("workbench.canvas.nextPage")}
            </Button>
            <span className="text-xs text-fg-muted">
              {t("workbench.canvas.imageTotal", { count: shown.length })}
            </span>
            <span className="flex-1" />
            <label className="flex items-center gap-1 text-xs text-fg-muted">
              {t("workbench.canvas.pageSize")}
              <select
                className="h-7 rounded-md border border-border bg-surface px-1 text-sm text-fg"
                data-testid="canvas-page-size"
                value={pageSize}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  if (isCanvasPageSize(next)) {
                    changePageSize(next);
                  }
                }}
              >
                {CANVAS_PAGE_SIZES.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </label>
          </footer>
          {viewerPath !== null ? (
            <div
              className="absolute inset-0 z-30 flex flex-col bg-surface-sunken px-3 pb-3 pt-2"
              data-testid="canvas-viewer"
            >
              <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border-2 border-border-strong bg-surface-raised px-3 py-1.5 text-fg">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">
                    {projectImageTag(viewerPath).fileName}
                  </p>
                  <p
                    className={cn(
                      "truncate text-xs",
                      needsTonyReview(viewerNote) ? "text-warning" : "text-fg-muted",
                    )}
                    data-testid="canvas-review-state"
                  >
                    {reviewLabel(viewerPath)}
                  </p>
                  {viewerNote?.exportedTo !== undefined ? (
                    <p
                      className="truncate text-[11px] text-fg-muted"
                      data-testid="canvas-exported-to"
                    >
                      {t("workbench.canvas.exportedTo", {
                        paths: viewerNote.exportedTo.join(", "),
                      })}
                    </p>
                  ) : null}
                </div>
                {viewerEntry !== undefined && viewerEntry.versions.length > 1
                  ? viewerEntry.versions.map((path, index) => (
                      <Button
                        key={path}
                        type="button"
                        size="sm"
                        variant={path === viewerPath ? "primary" : "ghost"}
                        data-testid="canvas-version"
                        onClick={() => openViewer(path, viewerPendingOnly)}
                      >
                        {t("workbench.canvas.versionN", { n: index + 1 })}
                      </Button>
                    ))
                  : null}
                <Button type="button" size="sm" variant="secondary" onClick={() => stepViewer(-1)}>
                  {t("workbench.canvas.prevImage")}
                </Button>
                <Button type="button" size="sm" variant="secondary" onClick={() => stepViewer(1)}>
                  {t("workbench.canvas.nextImage")}
                </Button>
                {reviewButton(viewerPath)}
                {rejectButton(viewerPath)}
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid="canvas-trash-image"
                  onClick={() => void trashImage(viewerPath)}
                >
                  {t("workbench.canvas.moveToTrash")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => void removeFromBoard(viewerPath)}
                >
                  {t("workbench.canvas.removeFromBoard")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="canvas-viewer-close"
                  onClick={() => setViewerPath(null)}
                >
                  {t("workbench.canvas.closeLarge")}
                </Button>
              </div>
              {viewerNote?.deleteRequest !== undefined ? (
                <div
                  className="mb-2 flex items-center gap-2 rounded-md bg-warning-surface px-2 py-1.5 text-xs text-warning-text"
                  data-testid="canvas-delete-request"
                >
                  <span className="min-w-0 flex-1">
                    {t("workbench.canvas.deleteRequest", {
                      by: viewerNote.deleteRequest.by,
                      reason: viewerNote.deleteRequest.reason,
                    })}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      const path = viewerPath;
                      void applyEdit({ kind: "resolve-request", path, approve: true }).then(
                        (ok) => {
                          if (ok) {
                            setViewerPath(null);
                            setSelectedPath(null);
                          }
                        },
                      );
                    }}
                  >
                    {t("workbench.canvas.approveDelete")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      void applyEdit({ kind: "resolve-request", path: viewerPath, approve: false })
                    }
                  >
                    {t("workbench.canvas.keepImage")}
                  </Button>
                </div>
              ) : null}
              <CanvasViewer
                projectId={projectId}
                path={viewerPath}
                {...(viewerVersion !== undefined ? { version: viewerVersion } : {})}
                annotations={board.annotations[viewerPath] ?? []}
                onAnnotationsCommit={(next, preview) => {
                  const path = viewerPath;
                  setBoard({ ...board, annotations: { ...board.annotations, [path]: next } });
                  commitChain.current = commitChain.current
                    .then(async () => {
                      const saved = await applyEdit({
                        kind: "set-annotations",
                        path,
                        annotations: next,
                      });
                      if (!saved || next.length === 0) {
                        return;
                      }
                      const png = await preview;
                      if (png === null) {
                        return;
                      }
                      await saveMarkedPreview(path, png);
                    })
                    .catch(() => undefined);
                }}
              />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
