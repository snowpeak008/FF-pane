/**
 * 设置 → 工具 →「外链」（计划 docs/外链总设计与Antigravity接入计划.md §3.3，第一期）。
 *
 * 列出能接的外部软件，显示有没有装、装在哪；没装就明说「当前设备未安装」；
 * 装了也可以手动配安装路径，之后 FF-pane 以这个路径为准。
 * 第一期只认软件在哪，不连接它、不读它的数据、不往里面写东西。
 * 第三期加「允许领任务和回报」开关（默认关）：开了以后，外链插件的 task_next / task_wait / task_report 才能用。
 * 第四期加「复制专用对话提示词」和出口日志（看发出过什么、清空）。
 */

import { Copy, FolderOpen, RefreshCw } from "lucide-react";
import { type ReactElement, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type {
  AgyPluginActionResult,
  AgyPluginView,
  ExternalLinkView,
} from "../../../../shared-ipc/contracts";
import { InlineLoading } from "../../components/states/LoadingState";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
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
  // 开关先按用户点的显示，保存失败再改回去。
  const [allow, setAllowShown] = useState(link.allowTasks);
  useEffect(() => setAllowShown(link.allowTasks), [link.allowTasks]);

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

  const setAllow = async (next: boolean): Promise<void> => {
    setAllowShown(next);
    setBusy(true);
    const settled = await invokeQuery("external-links:set-allow-tasks", {
      id: link.id,
      allow: next,
    });
    setBusy(false);
    if (settled.status === "error" || !settled.data.ok) {
      setAllowShown(link.allowTasks);
      toast.error(
        settled.status === "error"
          ? settled.error.message
          : (settled.data.error ?? t("externalLinks.saveFailed")),
      );
      return;
    }
    onChanged();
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
      <label className="flex cursor-pointer items-center gap-2 text-sm text-fg">
        <input
          type="checkbox"
          data-testid={`external-link-${link.id}-allow-tasks`}
          checked={allow}
          disabled={busy}
          onChange={(event) => void setAllow(event.target.checked)}
        />
        {t("externalLinks.allowTasks.label", { name: link.name })}
      </label>
      <p className="text-2xs text-fg-subtle">{t("externalLinks.allowTasks.hint")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          className="gap-1"
          data-testid={`external-link-${link.id}-copy-prompt`}
          onClick={() => {
            void navigator.clipboard
              .writeText(t("externalLinks.prompt.text"))
              .then(() => toast.success(t("externalLinks.prompt.copied")))
              .catch(() => toast.error(t("externalLinks.prompt.copyFailed")));
          }}
        >
          <Copy aria-hidden size={14} />
          {t("externalLinks.prompt.copy")}
        </Button>
        <span className="text-2xs text-fg-subtle">{t("externalLinks.prompt.hint")}</span>
      </div>
    </div>
  );
}

function formatTime(at: number): string {
  return new Date(at).toLocaleString();
}

/** 出口日志：外链插件每次调用记一行（发了什么、多大，不记内容）。默认只显示最近一次的时间，点开看记录。 */
function EgressLogPanel(): ReactElement {
  const { t } = useTranslation();
  const query = useInvokeQuery("external-links:egress-list");
  const data = queryData(query.state);
  const [open, setOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const entries = data?.entries ?? [];
  const last = entries[0];

  const clear = async (): Promise<void> => {
    const settled = await invokeQuery("external-links:egress-clear");
    if (settled.status === "error") {
      toast.error(settled.error.message);
    }
    query.refetch();
  };

  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border bg-surface p-3"
      data-testid="links-egress-panel"
      data-count={entries.length}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-fg">{t("externalLinks.egress.title")}</span>
        <span className="text-xs text-fg-muted" data-testid="links-egress-last">
          {last !== undefined
            ? t("externalLinks.egress.last", { time: formatTime(last.at), tool: last.tool })
            : t("externalLinks.egress.none")}
        </span>
      </div>
      <p className="text-xs text-fg-muted">{t("externalLinks.egress.intro")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          data-testid="links-egress-toggle"
          disabled={entries.length === 0}
          onClick={() => {
            setOpen((value) => !value);
            query.refetch();
          }}
        >
          {open ? t("externalLinks.egress.hide") : t("externalLinks.egress.show")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          data-testid="links-egress-clear"
          disabled={entries.length === 0}
          onClick={() => setConfirmClear(true)}
        >
          {t("externalLinks.egress.clear")}
        </Button>
      </div>
      {open && entries.length > 0 ? (
        <ul
          className="flex max-h-64 flex-col gap-0.5 overflow-auto font-mono text-2xs text-fg-muted"
          data-testid="links-egress-list"
        >
          {entries.map((entry) => (
            <li
              key={`${entry.at}-${entry.tool}-${entry.taskId ?? entry.path ?? ""}`}
              className={entry.error !== undefined ? "text-warning-text" : undefined}
            >
              {t("externalLinks.egress.row", {
                time: formatTime(entry.at),
                tool: entry.tool,
                target: [entry.project, entry.path ?? entry.taskId].filter(Boolean).join(" / "),
                bytes: entry.bytes,
              })}
              {entry.error !== undefined
                ? t("externalLinks.egress.error", { error: entry.error })
                : null}
            </li>
          ))}
        </ul>
      ) : null}
      <ConfirmDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title={t("externalLinks.egress.confirmClearTitle")}
        description={t("externalLinks.egress.confirmClearBody")}
        tone="primary"
        confirmLabel={t("externalLinks.egress.clear")}
        onConfirm={() => {
          setConfirmClear(false);
          setOpen(false);
          void clear();
        }}
      />
    </div>
  );
}

function pluginTone(view: AgyPluginView): "success" | "warning" | "neutral" | "danger" {
  switch (view.state) {
    case "installed":
      return view.current && view.enabled ? "success" : "warning";
    case "not-installed":
      return "neutral";
    case "foreign":
      return "warning";
    default:
      return "danger";
  }
}

function pluginText(t: (key: string) => string, view: AgyPluginView): string {
  switch (view.state) {
    case "agy-missing":
      return t("externalLinks.plugin.state.missing");
    case "not-installed":
      return t("externalLinks.plugin.state.notInstalled");
    case "foreign":
      return t("externalLinks.plugin.state.foreign");
    case "installed":
      if (!view.enabled) {
        return t("externalLinks.plugin.state.disabled");
      }
      return view.current
        ? t("externalLinks.plugin.state.current")
        : t("externalLinks.plugin.state.stale");
  }
}

/** 外链插件：装进 agy 的全局插件目录，Antigravity 软件里也能用。用户点了才装，可卸载。 */
function LinksPluginPanel(): ReactElement {
  const { t } = useTranslation();
  const query = useInvokeQuery("external-links:plugin-status");
  const view = queryData(query.state);
  const [busy, setBusy] = useState(false);
  const [confirmAdd, setConfirmAdd] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const run = async (kind: "install" | "uninstall"): Promise<void> => {
    setBusy(true);
    const settled = await invokeQuery(
      kind === "install" ? "external-links:plugin-install" : "external-links:plugin-uninstall",
    );
    setBusy(false);
    if (settled.status === "error") {
      toast.error(settled.error.message);
    } else {
      const result: AgyPluginActionResult = settled.data;
      if (result.ok) {
        toast.success(t("externalLinks.plugin.done"));
      } else {
        toast.error(result.error ?? t("externalLinks.plugin.failed"));
      }
    }
    query.refetch();
  };

  if (query.state.status === "error") {
    return (
      <p className="text-xs text-danger-text" data-testid="links-plugin-error">
        {query.state.error.message}
      </p>
    );
  }
  if (view === undefined) {
    return <InlineLoading />;
  }
  const installed = view.state === "installed";
  const stale = view.state === "installed" && !view.current;
  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border bg-surface p-3"
      data-testid="links-plugin-panel"
      data-state={view.state}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-fg">{t("externalLinks.plugin.title")}</span>
        <Badge tone={pluginTone(view)} data-testid="links-plugin-state">
          {pluginText(t, view)}
        </Badge>
      </div>
      <p className="text-xs text-fg-muted">{t("externalLinks.plugin.intro")}</p>
      {view.state === "installed" && view.lastError !== undefined ? (
        <p className="text-xs text-warning-text">
          {t("externalLinks.plugin.lastError", { error: view.lastError })}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {view.state === "not-installed" ? (
          <Button
            size="sm"
            loading={busy}
            disabled={busy}
            data-testid="links-plugin-add"
            onClick={() => setConfirmAdd(true)}
          >
            {t("externalLinks.plugin.add")}
          </Button>
        ) : null}
        {stale ? (
          <Button
            size="sm"
            variant="secondary"
            loading={busy}
            disabled={busy}
            data-testid="links-plugin-update"
            onClick={() => void run("install")}
          >
            {t("externalLinks.plugin.update")}
          </Button>
        ) : null}
        {installed ? (
          <Button
            size="sm"
            variant="ghost"
            loading={busy}
            disabled={busy}
            data-testid="links-plugin-remove"
            onClick={() => setConfirmRemove(true)}
          >
            {t("externalLinks.plugin.remove")}
          </Button>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirmAdd}
        onOpenChange={setConfirmAdd}
        title={t("externalLinks.plugin.confirmAddTitle")}
        description={t("externalLinks.plugin.confirmAddBody")}
        tone="primary"
        confirmLabel={t("externalLinks.plugin.add")}
        onConfirm={() => {
          setConfirmAdd(false);
          void run("install");
        }}
      />
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={t("externalLinks.plugin.confirmRemoveTitle")}
        description={t("externalLinks.plugin.confirmRemoveBody")}
        tone="primary"
        confirmLabel={t("externalLinks.plugin.remove")}
        onConfirm={() => {
          setConfirmRemove(false);
          void run("uninstall");
        }}
      />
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
      <LinksPluginPanel />
      <EgressLogPanel />
    </section>
  );
}
