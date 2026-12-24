/**
 * 点右上角 X 时问：最小化到托盘还是退出（main/close-to-tray.ts）。
 * 两个选项直接点就生效，默认停在「最小化」上，回车就是它；Esc、点外面、取消都是不关。
 */

import { type LucideIcon, Minimize2, Power } from "lucide-react";
import { type ReactElement, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppCloseRequestEvent } from "../../../shared-ipc/contracts";
import { Button } from "../components/ui/Button";
import { Dialog, DialogContent, DialogHeader } from "../components/ui/Dialog";
import { invokeQuery } from "../ipc/query";
import { useSubscription } from "../ipc/useSubscription";
import { cn } from "../lib/cn";

export function CloseRequestDialog(): ReactElement {
  const [request, setRequest] = useState<AppCloseRequestEvent | null>(null);
  useSubscription("app:close-request", (payload) => {
    setRequest(payload);
    // 告诉主进程弹框出来了；它等不到就改用系统弹框，界面卡住时也关得掉。
    void invokeQuery("app:close-respond", { id: payload.id, kind: "shown" });
  });
  return (
    <CloseChoice
      request={request}
      onAnswer={(choice, remember) => {
        if (request !== null) {
          void invokeQuery("app:close-respond", {
            id: request.id,
            kind: "answer",
            choice,
            remember,
          });
        }
        setRequest(null);
      }}
    />
  );
}

export function CloseChoice({
  request,
  onAnswer,
}: {
  readonly request: AppCloseRequestEvent | null;
  readonly onAnswer: (choice: "tray" | "quit" | "cancel", remember: boolean) => void;
}): ReactElement {
  const { t } = useTranslation();
  const [remember, setRemember] = useState(false);
  const firstRef = useRef<HTMLButtonElement | null>(null);
  const running = request?.running ?? 0;

  const answer = (choice: "tray" | "quit" | "cancel"): void => {
    onAnswer(choice, remember);
    setRemember(false);
  };

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) {
          answer("cancel");
        }
      }}
    >
      <DialogContent
        size="confirm"
        showClose={false}
        data-testid="close-request"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          firstRef.current?.focus();
        }}
      >
        <DialogHeader
          title={t("app.closeRequest.title")}
          description={
            running > 0
              ? t("app.closeRequest.running", { count: running })
              : t("app.closeRequest.idle")
          }
        />
        <div className="flex flex-col gap-2">
          <Choice
            buttonRef={firstRef}
            icon={Minimize2}
            title={t("app.closeRequest.tray")}
            detail={t("app.closeRequest.trayDetail")}
            testId="close-request-tray"
            onClick={() => answer("tray")}
          />
          <Choice
            icon={Power}
            title={t("app.closeRequest.quit")}
            detail={t(running > 0 ? "app.closeRequest.quitDetail" : "app.closeRequest.quitIdle")}
            danger={running > 0}
            testId="close-request-quit"
            onClick={() => answer("quit")}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-fg-muted">
            <input
              type="checkbox"
              className="accent-primary"
              checked={remember}
              data-testid="close-request-remember"
              onChange={(event) => setRemember(event.target.checked)}
            />
            {t("app.closeRequest.remember")}
          </label>
          <Button variant="ghost" onClick={() => answer("cancel")}>
            {t("common.cancel")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Choice({
  buttonRef,
  icon: Icon,
  title,
  detail,
  danger = false,
  testId,
  onClick,
}: {
  readonly buttonRef?: React.Ref<HTMLButtonElement>;
  readonly icon: LucideIcon;
  readonly title: string;
  readonly detail: string;
  readonly danger?: boolean;
  readonly testId: string;
  readonly onClick: () => void;
}): ReactElement {
  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid={testId}
      className={cn(
        "flex items-center gap-3 rounded-md border border-border bg-surface px-3 py-2.5 text-left outline-none",
        "hover:border-border-strong hover:bg-surface-hover focus-visible:border-primary focus-visible:ring-1 focus-visible:ring-primary",
      )}
      onClick={onClick}
    >
      <span
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-md",
          danger ? "bg-danger-surface text-danger-text" : "bg-primary-surface text-fg",
        )}
      >
        <Icon aria-hidden size={16} />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="text-sm font-medium text-fg">{title}</span>
        <span className="text-xs text-fg-muted">{detail}</span>
      </span>
    </button>
  );
}
