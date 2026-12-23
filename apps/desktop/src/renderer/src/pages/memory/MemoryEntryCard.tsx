import { MEMORY_STALE_DAYS, type MemoryEntry, memoryUsageHints } from "@ff-pane/shared";
import { type ReactElement, type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MemoryUsageInfo } from "../../../../shared-ipc/contracts";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Card } from "../../components/ui/Card";
import { invokeQuery } from "../../ipc/query";
import { formatAbsoluteTime, formatRelativeTime } from "../../lib/time";
import { EntryWhenSentence } from "./WhenFields";

export interface MemoryEntryCardProps {
  readonly entry: MemoryEntry;
  /** 底部操作区（候选审核时传入通过/编辑/拒绝；只读展示时省略）。 */
  readonly actions?: ReactNode;
  /** 违反次数与最近递出时间（记忆按时机送达）。没有时不显示重犯、过时提示。 */
  readonly usage?: MemoryUsageInfo | undefined;
  /** 判断「很久没用到」用的当前时间。 */
  readonly now?: number;
  /** 项目根：展开做法文档时读全文用。 */
  readonly projectRoot?: string;
}

/**
 * 记忆条目卡片（W3.8 / §8.1）：类别徽章 + 置信度 + 更新时间 → 标题 → 正文。
 * 正文为 Markdown（§8.1），Phase 3 先保留换行纯文本渲染，富渲染随会话/计划页统一接入。
 * 记忆按时机送达（2026-12-23）：必查、重犯、很久没用到。
 * 做法固定下来（2026-12-24）：适用时机写成一句大白话；挂的做法文档可以展开看；验收时自动补的时机标出来。
 */
export function MemoryEntryCard({
  entry,
  actions,
  usage,
  now,
  projectRoot,
}: MemoryEntryCardProps): ReactElement {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const hints = now === undefined ? undefined : memoryUsageHints(entry, usage, now);
  const [playbookText, setPlaybookText] = useState<string | null | undefined>(undefined);
  const [showPlaybook, setShowPlaybook] = useState(false);

  const togglePlaybook = async (): Promise<void> => {
    if (showPlaybook) {
      setShowPlaybook(false);
      return;
    }
    setShowPlaybook(true);
    if (playbookText === undefined && projectRoot !== undefined && entry.playbook !== undefined) {
      const settled = await invokeQuery("memory:playbook", { projectRoot, path: entry.playbook });
      setPlaybookText(settled.status === "success" ? settled.data.text : null);
    }
  };

  return (
    <Card padding="compact" className="flex flex-col gap-1.5" data-testid="memory-entry">
      <div className="flex flex-wrap items-center gap-2">
        <Badge>{t(`memory.category.${entry.category}`)}</Badge>
        {entry.source.kind === "workbench" ? (
          <Badge data-testid="memory-entry-source">
            {t("memory.source.workbench", {
              title: entry.source.windowTitle,
              role: t(`workbench.role.level.${entry.source.role}`),
            })}
          </Badge>
        ) : null}
        {entry.level === "must" ? <Badge tone="primary">{t("memory.badge.must")}</Badge> : null}
        {hints?.repeated === true ? (
          <Badge
            tone="danger"
            data-testid="memory-entry-repeated"
            title={t("memory.badge.repeatedHint", { count: hints.violations })}
          >
            {t("memory.badge.repeated", { count: hints.violations })}
          </Badge>
        ) : null}
        {hints?.stale === true ? (
          <Badge
            tone="warning"
            data-testid="memory-entry-stale"
            title={t("memory.badge.staleHint", { days: MEMORY_STALE_DAYS })}
          >
            {t("memory.badge.stale")}
          </Badge>
        ) : null}
        <span className="text-2xs text-fg-subtle">
          {t(`memory.confidence.${entry.confidence}`)}
        </span>
        <span
          className="ml-auto font-mono text-2xs text-fg-subtle"
          title={formatAbsoluteTime(entry.updatedAt, locale)}
        >
          {formatRelativeTime(entry.updatedAt, locale)}
        </span>
      </div>
      <p className="text-sm font-medium text-fg select-text">{entry.title}</p>
      <p className="line-clamp-4 whitespace-pre-wrap text-sm text-fg-muted select-text">
        {entry.body}
      </p>
      <EntryWhenSentence entry={entry} />
      {(usage?.widened ?? []).map((item) => (
        <p
          key={`${item.at}-${item.taskId}`}
          className="text-xs text-warning-text"
          data-testid="memory-entry-widened"
        >
          {t("memory.widened", {
            added: item.added
              .map((part) =>
                part === "assign" ? t("memory.when.moment.assign") : t(`memory.typeName.${part}`),
              )
              .join(t("memory.sentence.comma")),
            taskId: item.taskId,
          })}
        </p>
      ))}
      {entry.playbook !== undefined ? (
        <div className="flex flex-col gap-1">
          <Button
            variant="ghost"
            size="sm"
            className="self-start"
            data-testid="memory-entry-playbook"
            onClick={() => void togglePlaybook()}
          >
            {t(showPlaybook ? "memory.playbook.hide" : "memory.playbook.show", {
              path: entry.playbook,
            })}
          </Button>
          {showPlaybook ? (
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-surface-sunken p-2 text-xs text-fg select-text">
              {playbookText === undefined
                ? t("memory.playbook.loading")
                : playbookText === null
                  ? t("memory.playbook.missing")
                  : playbookText}
            </pre>
          ) : null}
        </div>
      ) : null}
      {actions !== undefined ? (
        <div className="flex items-center gap-1 pt-0.5">{actions}</div>
      ) : null}
    </Card>
  );
}
