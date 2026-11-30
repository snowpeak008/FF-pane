/**
 * 设置 → 工具 →「外链」（计划 docs/外链总设计与Antigravity接入计划.md §3.3，第一期）。
 *
 * 列出能接的外部软件，显示有没有装、装在哪；没装就明说「当前设备未安装」；
 * 装了也可以手动配安装路径，之后 FF-pane 以这个路径为准。
 * 第一期只认软件在哪，不连接它、不读它的数据、不往里面写东西。
 */

import { FolderOpen, RefreshCw } from "lucide-react";
import { type ReactElement, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { ExternalLinkView } from "../../../../shared-ipc/contracts";
import { InlineLoading } from "../../components/states/LoadingState";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Input } from "../../components/ui/Input";
import { Tooltip } from "../../components/ui/Tooltip";
import { invokeQuery, queryData } from "../../ipc/query";
import { useInvokeQuery } from "../../ipc/useInvokeQuery";

function stateTone(state: ExternalLinkView["state"]): "success" | "warning" | "neutral" {
  switch (state) {
    case "found":
      return "success";
    case "path-invalid":
      return "warning";
    default:
      return "neutral";
  }
}

function LinkRow({
  link,
  onChanged,
}: {
  readonly link: ExternalLinkView;
  readonly onChanged: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(link.configuredPath ?? "");
  const [busy, setBusy] = useState(false);

  const save = async (path: string): Promise<void> => {
    setBusy(true);
    const settled = await invokeQuery("external-links:set-path", { id: link.id, path });
    setBusy(false);
    if (settled.status === "error") {
      toast.error(settled.error.message);
      return;
    }
    if (!settled.data.ok) {
      toast.error(settled.data.error ?? t("externalLinks.saveFailed"));
      return;
    }
    toast.success(t("externalLinks.saved"));
    onChanged();
  };

  const pick = async (): Promise<void> => {
    const picked = await invokeQuery("dialog:pick-directory");
    if (picked.status === "error") {
      toast.error(picked.error.message);
      return;
    }
    if (picked.data.cancelled) {
      return;
    }
    setDraft(picked.data.path);
    await save(picked.data.path);
  };

  const clear = async (): Promise<void> => {
    setBusy(true);
    const settled = await invokeQuery("external-links:clear-path", { id: link.id });
    setBusy(false);
    if (settled.status === "error") {
      toast.error(settled.error.message);
      return;
    }
    setDraft("");
    onChanged();
  };

  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border bg-surface p-3"
      data-testid={`external-link-${link.id}`}
      data-state={link.state}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-fg">{link.name}</span>
        <Badge tone={stateTone(link.state)} data-testid={`external-link-${link.id}-state`}>
          {t(`externalLinks.state.${link.state}`)}
        </Badge>
        {link.source !== undefined ? (
          <span className="text-xs text-fg-subtle">{t(`externalLinks.source.${link.source}`)}</span>
        ) : null}
      </div>
      {link.state === "not-installed" ? (
        <p className="text-xs text-fg-muted">{t("externalLinks.hintNotInstalled")}</p>
      ) : null}
      {link.state === "path-invalid" ? (
        <p className="text-xs text-warning-text">
          {t("externalLinks.hintPathInvalid", { path: link.configuredPath ?? "" })}
        </p>
      ) : null}
      {link.exePath !== undefined ? (
        <p className="break-all text-xs text-fg-muted" data-testid={`external-link-${link.id}-exe`}>
          {link.exePath}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="min-w-64 flex-1"
          value={draft}
          placeholder={t("externalLinks.pathPlaceholder")}
          aria-label={t("externalLinks.pathLabel", { name: link.name })}
          data-testid={`external-link-${link.id}-path`}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Tooltip content={t("externalLinks.pick")}>
          <Button
            variant="secondary"
            size="sm"
            iconOnly
            aria-label={t("externalLinks.pick")}
            disabled={busy}
            data-testid={`external-link-${link.id}-pick`}
            onClick={() => void pick()}
          >
            <FolderOpen aria-hidden size={14} />
          </Button>
        </Tooltip>
        <Button
          size="sm"
          loading={busy}
          disabled={busy || draft.trim() === ""}
          data-testid={`external-link-${link.id}-save`}
          onClick={() => void save(draft)}
        >
          {t("externalLinks.save")}
        </Button>
        {link.configuredPath !== undefined ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            data-testid={`external-link-${link.id}-clear`}
            onClick={() => void clear()}
          >
            {t("externalLinks.clear")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function ExternalLinksSection(): ReactElement {
  const { t } = useTranslation();
  const query = useInvokeQuery("external-links:list");
  const links = queryData(query.state);

  return (
    <section className="flex flex-col gap-2" data-testid="settings-external-links">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-medium text-fg">{t("externalLinks.title")}</h2>
        <Tooltip content={t("externalLinks.refresh")}>
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            aria-label={t("externalLinks.refresh")}
            data-testid="external-links-refresh"
            onClick={() => query.refetch()}
          >
            <RefreshCw aria-hidden size={14} />
          </Button>
        </Tooltip>
      </div>
      <p className="text-xs text-fg-muted">{t("externalLinks.intro")}</p>
      {query.state.status === "error" ? (
        <p className="text-xs text-danger-text" data-testid="external-links-error">
          {query.state.error.message}
        </p>
      ) : links === undefined ? (
        <InlineLoading />
      ) : (
        links.map((link) => <LinkRow key={link.id} link={link} onChanged={() => query.refetch()} />)
      )}
    </section>
  );
}
