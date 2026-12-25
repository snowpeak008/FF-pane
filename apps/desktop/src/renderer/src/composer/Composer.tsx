/**
 * 独立输入框（docs/独立输入框与文本插件计划.md）。只管编辑，写好后交给 ComposerChannel。
 *
 * - 回车发送，Shift+回车换行；输入法选词时的回车不发。
 * - 占一行高；内容多了向上盖住终端，不挤压终端（终端每变一次尺寸，CLI 都整屏重画）。
 * - 发出去就清空；没发成放回来并说明原因，不丢字。
 * - 不弹窗、不抢焦点。
 */

import { ChevronDown, Clock, FileText, ImageIcon, PenLine, SendHorizontal, X } from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  type ReactElement,
  type KeyboardEvent as ReactKeyboardEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { ComposerSendOutcome } from "../../../shared-ipc/contracts";
import { Button } from "../components/ui/Button";
import { Tooltip } from "../components/ui/Tooltip";
import { cn } from "../lib/cn";
import { type ComposerChannel, isHandedOver } from "./channel";
import { composeMessage, fileNameOf, giveBack, isImagePath, stepHistory } from "./message";
import { EMPTY_DRAFT, useComposerStore } from "./store";
import { runBeforeSend } from "./transforms";

/** 最多长到这么高（约 6 行），再多在框里滚动。 */
const MAX_HEIGHT_PX = 132;
const NO_HISTORY: readonly string[] = [];

export interface ComposerProps {
  /** 草稿、收起状态按它记。 */
  readonly id: string;
  readonly channel: ComposerChannel;
}

export function Composer({ id, channel }: ComposerProps): ReactElement {
  const { t, i18n } = useTranslation();
  const draft = useComposerStore((s) => s.drafts[id] ?? EMPTY_DRAFT);
  const open = useComposerStore((s) => s.open[id] ?? s.defaultOpen);
  const history = useComposerStore((s) => s.history[id] ?? NO_HISTORY);
  const setDraft = useComposerStore((s) => s.setDraft);
  const setOpen = useComposerStore((s) => s.setOpen);
  const remember = useComposerStore((s) => s.remember);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  /** 文本处理改过、还没发：记着原文，能还原。再按发送就不再处理，直接发。 */
  const [reviewed, setReviewed] = useState<{ readonly original: string } | null>(null);

  const text = draft.text;
  useLayoutEffect(() => {
    const element = inputRef.current;
    if (element === null || !open) {
      return;
    }
    void text;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, MAX_HEIGHT_PX)}px`;
  }, [text, open]);

  const latest = () => useComposerStore.getState().drafts[id] ?? EMPTY_DRAFT;

  const explain = (outcome: ComposerSendOutcome): void => {
    setNotice(
      outcome === "sent" || outcome === "queued" || outcome === "empty"
        ? undefined
        : t(`composer.outcome.${outcome}`),
    );
  };

  const submit = async (mode: "now" | "queue"): Promise<void> => {
    const before = latest();
    if (busy || (before.text.trim() === "" && before.attachments.length === 0)) {
      return;
    }
    setBusy(true);
    setNotice(undefined);
    try {
      if (reviewed === null && before.text.trim() !== "") {
        const result = await runBeforeSend({
          text: before.text,
          cli: channel.cli,
          locale: i18n.language,
        });
        if (latest().text !== before.text) {
          // 处理期间用户又改了字：结果作废。
          return;
        }
        if (result.kind === "failed") {
          setNotice(t("composer.transform.failed", { name: result.name, reason: result.reason }));
          return;
        }
        if (result.kind === "changed") {
          setReviewed({ original: before.text });
          setDraft(id, { text: result.text });
          setNotice([t("composer.transform.review"), ...result.notes].join(" "));
          return;
        }
      }
      const message = composeMessage(before.text, before.attachments, channel.multiline);
      setDraft(id, EMPTY_DRAFT);
      const outcome = await (mode === "queue" ? channel.queue(message) : channel.send(message));
      if (isHandedOver(outcome)) {
        remember(id, before.text.trim() === "" ? message : before.text);
        setReviewed(null);
        setHistoryIndex(null);
      } else {
        const now = latest();
        setDraft(id, {
          text: giveBack(before.text, now.text),
          attachments: [...new Set([...before.attachments, ...now.attachments])],
        });
      }
      explain(outcome);
    } catch (error) {
      const now = latest();
      setDraft(id, {
        text: now.text === before.text ? before.text : giveBack(before.text, now.text),
        attachments: [...new Set([...before.attachments, ...now.attachments])],
      });
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const attach = (paths: readonly string[]): void => {
    const clean = paths.filter((path) => path !== "");
    if (clean.length > 0) {
      setDraft(id, { attachments: [...new Set([...latest().attachments, ...clean])] });
    }
  };

  /** 磁盘上的文件直接用原路径；截图没有路径，存进项目。 */
  const takeFiles = async (files: readonly File[]): Promise<void> => {
    for (const file of files) {
      const path = window.ffpaneFiles?.pathOf(file) ?? "";
      if (path !== "") {
        attach([path]);
        continue;
      }
      try {
        attach([await channel.saveImage(file)]);
      } catch (error) {
        setNotice(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = [...event.clipboardData.files];
    // 从表格、网页复制时会同时带文字和图片，按文字粘贴。
    if (files.length > 0 && event.clipboardData.getData("text/plain") === "") {
      event.preventDefault();
      void takeFiles(files);
    }
  };

  const onDrop = (event: DragEvent<HTMLElement>): void => {
    const files = [...event.dataTransfer.files];
    if (files.length > 0) {
      event.preventDefault();
      void takeFiles(files);
    }
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    // 输入法选词：回车、上下键都归输入法。
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === "Enter") {
      if (event.shiftKey) {
        if (!channel.multiline) {
          event.preventDefault();
          setNotice(t("composer.outcome.multiline"));
        }
        return;
      }
      event.preventDefault();
      void submit("now");
      return;
    }
    if ((event.key !== "ArrowUp" && event.key !== "ArrowDown") || event.shiftKey) {
      return;
    }
    const { selectionStart, selectionEnd, value } = event.currentTarget;
    const older = event.key === "ArrowUp";
    if (selectionStart !== selectionEnd || selectionStart !== (older ? 0 : value.length)) {
      return;
    }
    // 正写着别的话时不翻，免得盖掉。
    if (historyIndex === null && value !== "") {
      return;
    }
    const step = stepHistory(history, historyIndex, older ? "older" : "newer");
    if (step === null) {
      return;
    }
    event.preventDefault();
    setHistoryIndex(step.index);
    setDraft(id, { text: step.text });
    requestAnimationFrame(() => {
      const at = older ? 0 : step.text.length;
      inputRef.current?.setSelectionRange(at, at);
    });
  };

  const queued = channel.queued;

  if (!open) {
    return (
      <Tooltip content={t("composer.expand")}>
        <button
          type="button"
          aria-label={t("composer.expand")}
          data-testid="composer-expand"
          className="absolute right-4 bottom-1 z-10 flex items-center gap-1 rounded-sm border border-border bg-surface px-1.5 py-0.5 text-2xs text-fg-muted opacity-70 hover:opacity-100"
          onClick={() => setOpen(id, true)}
        >
          <PenLine aria-hidden size={12} />
          {queued.length > 0 ? queued.length : null}
        </button>
      </Tooltip>
    );
  }

  const empty = text.trim() === "" && draft.attachments.length === 0;
  const sendLabel = channel.stopped ? t("composer.resumeAndSend") : t("composer.send");

  return (
    <div className="relative h-[33px] shrink-0" data-testid="composer">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: 只接住拖进来的文件 */}
      <div
        className="absolute inset-x-0 bottom-0 z-20 flex flex-col gap-1 border-t border-border bg-surface px-2 py-1"
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes("Files")) {
            event.preventDefault();
          }
        }}
        onDrop={onDrop}
      >
        {queued.length > 0 ? (
          <ul
            className="flex max-h-24 flex-col gap-0.5 overflow-y-auto"
            data-testid="composer-queue"
          >
            {queued.map((item) => (
              <li key={item.id} className="flex items-center gap-1 text-2xs text-fg-muted">
                <Clock aria-hidden size={11} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate" title={item.text}>
                  {item.text}
                </span>
                {item.held ? (
                  <span className="shrink-0 text-warning-text">{t("composer.queue.held")}</span>
                ) : null}
                <button
                  type="button"
                  className="shrink-0 px-1 hover:text-fg"
                  data-testid="composer-queue-send"
                  onClick={() => void channel.sendQueued(item.id).then(explain)}
                >
                  {t("composer.queue.sendNow")}
                </button>
                <button
                  type="button"
                  className="shrink-0 px-1 hover:text-fg"
                  data-testid="composer-queue-edit"
                  onClick={() => {
                    void channel.removeQueued(item.id);
                    setDraft(id, { text: giveBack(item.text, latest().text) });
                    inputRef.current?.focus();
                  }}
                >
                  {t("composer.queue.edit")}
                </button>
                <button
                  type="button"
                  className="shrink-0 px-1 hover:text-fg"
                  data-testid="composer-queue-remove"
                  onClick={() => void channel.removeQueued(item.id)}
                >
                  {t("composer.queue.remove")}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {draft.attachments.length > 0 ? (
          <ul className="flex flex-wrap gap-1" data-testid="composer-attachments">
            {draft.attachments.map((path) => (
              <li
                key={path}
                title={path}
                className="flex max-w-48 items-center gap-1 rounded-sm border border-border px-1 text-2xs text-fg-muted"
              >
                {isImagePath(path) ? (
                  <ImageIcon aria-hidden size={11} className="shrink-0" />
                ) : (
                  <FileText aria-hidden size={11} className="shrink-0" />
                )}
                <span className="truncate">{fileNameOf(path)}</span>
                <button
                  type="button"
                  aria-label={t("composer.removeAttachment", { name: fileNameOf(path) })}
                  onClick={() =>
                    setDraft(id, {
                      attachments: draft.attachments.filter((entry) => entry !== path),
                    })
                  }
                >
                  <X aria-hidden size={11} />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {notice !== undefined ? (
          <div
            role="status"
            className="flex items-center gap-2 text-2xs text-warning-text"
            data-testid="composer-notice"
          >
            <span className="min-w-0 flex-1">{notice}</span>
            {reviewed !== null ? (
              <button
                type="button"
                className="shrink-0 underline"
                data-testid="composer-restore"
                onClick={() => {
                  setDraft(id, { text: reviewed.original });
                  setNotice(undefined);
                }}
              >
                {t("composer.transform.restore")}
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="flex items-end gap-1">
          <textarea
            ref={inputRef}
            rows={1}
            value={text}
            aria-label={t("composer.label")}
            placeholder={t(
              channel.multiline ? "composer.placeholder" : "composer.placeholderSingle",
            )}
            data-testid="composer-input"
            // 提示文字不折行：窗口窄时折成两行会把框撑高，盖住上面的「续接上次对话」。
            className="min-h-6 flex-1 resize-none bg-transparent py-0.5 text-sm text-fg outline-none placeholder:overflow-hidden placeholder:text-ellipsis placeholder:whitespace-nowrap placeholder:text-fg-subtle"
            onChange={(event) => {
              setDraft(id, { text: event.target.value });
              setHistoryIndex(null);
              if (event.target.value === "") {
                setReviewed(null);
                setNotice(undefined);
              }
            }}
            onPaste={onPaste}
            onKeyDown={onKeyDown}
          />
          <Tooltip content={t("composer.queueHint")} wrapTrigger>
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              aria-label={t("composer.queueHint")}
              data-testid="composer-queue-button"
              disabled={empty || busy || channel.stopped}
              onClick={() => void submit("queue")}
            >
              <Clock aria-hidden size={14} />
            </Button>
          </Tooltip>
          <Tooltip content={sendLabel} shortcut="Enter" wrapTrigger>
            <Button
              size="sm"
              variant={channel.stopped ? "secondary" : "ghost"}
              iconOnly={!channel.stopped}
              loading={busy}
              aria-label={sendLabel}
              data-testid="composer-send"
              disabled={empty}
              className={cn(!empty && "text-fg")}
              onClick={() => void submit("now")}
            >
              {channel.stopped ? sendLabel : busy ? null : <SendHorizontal aria-hidden size={14} />}
            </Button>
          </Tooltip>
          <Tooltip content={t("composer.collapse")}>
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              aria-label={t("composer.collapse")}
              data-testid="composer-collapse"
              onClick={() => setOpen(id, false)}
            >
              <ChevronDown aria-hidden size={14} />
            </Button>
          </Tooltip>
        </div>
      </div>
    </div>
  );
}
