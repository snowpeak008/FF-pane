/**
 * 关软件前在等管理者写交接（docs/对话过长自动换新对话计划.md §4.3）。
 * 只在用户自己关软件、而且有开了「对话过长换新对话」并已超阈值的管理者时出现。
 * 写完自动关；点「不等了」马上关，下次打开照旧续接原对话。
 */

import { type ReactElement, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { EventPayload } from "../../../shared-ipc/contracts";
import { Button } from "../components/ui/Button";
import { invokeQuery } from "../ipc/query";
import { useSubscription } from "../ipc/useSubscription";

export function QuitHandoffOverlay(): ReactElement | null {
  const { t } = useTranslation();
  const [state, setState] = useState<EventPayload<"workbench:quit-handoff"> | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useSubscription("workbench:quit-handoff", (payload) => {
    setState(payload.state === "done" ? null : payload);
  });

  const waiting = state !== null && state.state === "waiting";
  useEffect(() => {
    if (!waiting) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);

  if (state === null || state.state !== "waiting") {
    return null;
  }
  const seconds = Math.max(0, Math.ceil((state.deadlineAt - now) / 1000));
  return (
    <div
      role="status"
      data-testid="quit-handoff"
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-sunken/70 backdrop-blur-[1px]"
    >
      <div className="flex max-w-md flex-col gap-2 rounded-md border border-border bg-surface px-5 py-4 text-sm text-fg shadow-lg">
        <div className="font-medium">{t("app.quitHandoff.title")}</div>
        <div className="text-xs text-fg-muted">{t("app.quitHandoff.body", { seconds })}</div>
        <ul className="flex flex-col gap-0.5 text-xs">
          {state.windows.map((item) => (
            <li key={item.windowId} data-written={item.written ? "yes" : "no"}>
              {t(item.written ? "app.quitHandoff.written" : "app.quitHandoff.writing", {
                title: item.title,
              })}
            </li>
          ))}
        </ul>
        <div className="flex justify-end">
          <Button
            size="sm"
            variant="secondary"
            data-testid="quit-handoff-skip"
            onClick={() => {
              void invokeQuery("workbench:quit-handoff-skip");
            }}
          >
            {t("app.quitHandoff.skip")}
          </Button>
        </div>
      </div>
    </div>
  );
}
