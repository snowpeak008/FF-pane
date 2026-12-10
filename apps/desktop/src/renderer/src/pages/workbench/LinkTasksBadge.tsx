/**
 * 外链第四期（计划 docs/外链总设计与Antigravity接入计划.md §6）：给人看的待领取角标。
 *
 * 本项目有派给外链（如 Antigravity）、还没被领走的任务时，标题栏出一个小标「Antigravity 待领 N」；
 * 等得太久或用户还没允许它领任务时变成提醒色。没有待领取就什么都不显示，不弹窗、不抢焦点。
 * FF-pane 不能叫醒 Antigravity，只能提醒用户本人去它的专用对话里说一句；点小标复制那段提示词。
 */

import type { ProjectId } from "@ff-pane/shared";
import { type ReactElement, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { LinkTaskSummaryView } from "../../../../shared-ipc/contracts";
import { invokeQuery } from "../../ipc/query";
import { AttentionBadge } from "./WorkbenchRuntimeBar";

const POLL_MS = 15_000;

export function LinkTasksBadge({
  projectId,
}: {
  readonly projectId: ProjectId;
}): ReactElement | null {
  const { t } = useTranslation();
  const [summaries, setSummaries] = useState<readonly LinkTaskSummaryView[]>([]);

  useEffect(() => {
    let cancelled = false;
    const poll = async (): Promise<void> => {
      const settled = await invokeQuery("external-links:task-summary", { projectId });
      if (!cancelled && settled.status === "success") {
        setSummaries(settled.data);
      }
    };
    void poll();
    const timer = setInterval(() => {
      void poll();
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [projectId]);

  const waiting = summaries.filter((summary) => summary.waiting > 0);
  if (waiting.length === 0) {
    return null;
  }
  return (
    <>
      {waiting.map((summary) => {
        const minutes =
          summary.oldestWaitingSince !== undefined
            ? Math.max(0, Math.floor((Date.now() - summary.oldestWaitingSince) / 60_000))
            : 0;
        const hint = !summary.allowTasks
          ? t("externalLinks.badge.hintNotAllowed", { name: summary.linkName })
          : summary.stale
            ? t("externalLinks.badge.hintStale", { name: summary.linkName, minutes })
            : t("externalLinks.badge.hint", { name: summary.linkName });
        return (
          <span
            key={summary.linkId}
            className="inline-flex items-center"
            data-testid={`link-tasks-badge-${summary.linkId}`}
            data-waiting={summary.waiting}
            data-stale={summary.stale || !summary.allowTasks}
          >
            <AttentionBadge
              tone={summary.stale || !summary.allowTasks ? "danger" : "warning"}
              hint={hint}
              onClick={() => {
                void navigator.clipboard
                  .writeText(t("externalLinks.prompt.text"))
                  .then(() => toast.success(t("externalLinks.prompt.copied")))
                  .catch(() => toast.error(t("externalLinks.prompt.copyFailed")));
              }}
            >
              {t("externalLinks.badge.waiting", { name: summary.linkName, count: summary.waiting })}
            </AttentionBadge>
          </span>
        );
      })}
    </>
  );
}
