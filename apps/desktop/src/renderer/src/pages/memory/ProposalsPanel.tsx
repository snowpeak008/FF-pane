import type { MemoryEntry } from "@ff-pane/shared";
import { type ReactElement, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { MemoryProposalView } from "../../../../shared-ipc/contracts";
import { Button } from "../../components/ui/Button";
import { Card } from "../../components/ui/Card";
import { invokeQuery } from "../../ipc/query";
import { whenFormOf } from "./memory-view";
import { WhenSentence } from "./WhenFields";

/** 提议的样子套在条目上，好用同一句话显示。 */
function proposedEntry(item: MemoryProposalView): MemoryEntry {
  const { when: _when, level: _level, ...rest } = item.entry;
  return {
    ...rest,
    ...(item.when !== undefined ? { when: item.when } : {}),
    ...(item.level !== undefined ? { level: item.level } : {}),
  };
}

/**
 * 待确认的时机修改（docs/补挂衍生任务与提议记忆时机计划.md §2.2）：管理者给已有记忆提议的时机，
 * 每条对照「现在」和「提议」两句话，Tony 点「用这个」或「不用」，也可以全部采用。
 */
export function ProposalsPanel({
  projectRoot,
  proposals,
  onChanged,
}: {
  readonly projectRoot: string;
  readonly proposals: readonly MemoryProposalView[];
  readonly onChanged: () => void;
}): ReactElement | null {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(true);
  if (proposals.length === 0) {
    return null;
  }

  const resolve = async (accept: boolean, entryIds?: readonly string[]): Promise<void> => {
    setBusy(true);
    const settled = await invokeQuery("memory:resolve-proposal", {
      projectRoot,
      accept,
      ...(entryIds !== undefined ? { entryIds } : {}),
    });
    setBusy(false);
    if (settled.status === "error") {
      toast.error(t("memory.proposals.failed"), { description: settled.error.message });
      return;
    }
    onChanged();
  };

  return (
    <section className="flex flex-col gap-2 pt-3" data-testid="memory-proposals">
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="text-xs font-medium text-warning-text"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? "▾ " : "▸ "}
          {t("memory.proposals.title", { count: proposals.length })}
        </button>
        <span className="flex-1" />
        <Button
          variant="primary"
          size="sm"
          disabled={busy}
          data-testid="memory-proposals-accept-all"
          onClick={() => void resolve(true)}
        >
          {t("memory.proposals.acceptAll")}
        </Button>
      </div>
      {open
        ? proposals.map((item) => (
            <Card
              key={item.entry.id}
              padding="compact"
              className="flex flex-col gap-1.5"
              data-testid="memory-proposal"
            >
              <p className="text-sm font-medium text-fg select-text">{item.entry.title}</p>
              <div className="flex gap-2 text-xs">
                <span className="w-12 shrink-0 text-fg-muted">{t("memory.proposals.now")}</span>
                <WhenSentence form={whenFormOf(item.entry)} />
              </div>
              <div className="flex gap-2 text-xs">
                <span className="w-12 shrink-0 text-primary-text">
                  {t("memory.proposals.proposed")}
                </span>
                <WhenSentence form={whenFormOf(proposedEntry(item))} />
              </div>
              {item.reason !== undefined ? (
                <p className="text-xs text-fg-muted select-text">
                  {t("memory.proposals.reason", { by: item.by, reason: item.reason })}
                </p>
              ) : null}
              <div className="flex items-center gap-1 pt-0.5">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={() => void resolve(true, [item.entry.id])}
                >
                  {t("memory.proposals.accept")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void resolve(false, [item.entry.id])}
                >
                  {t("memory.proposals.reject")}
                </Button>
              </div>
            </Card>
          ))
        : null}
    </section>
  );
}
