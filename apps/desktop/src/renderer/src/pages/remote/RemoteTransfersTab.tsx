/**
 * 远程会话窗口的「传输」一栏（七-2 第 1 步，docs/远程多平台与联机方式计划.md §8.3）。
 *
 * - 本机发起的：两个方向（本机 → 对方、对方 → 本机），进度、速度、状态；能取消、能重试。
 * - 传进本机的：别的电脑传进本机项目收件区的；本机的主人能取消（清掉收件区里这一次）。
 * 打开时才轮询本机主进程，不弹窗、不抢焦点。
 */

import { type ReactElement, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type {
  RemoteInboxView,
  RemoteTransferStatus,
  RemoteTransferView,
} from "../../../../shared-ipc/contracts";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { invokeQuery } from "../../ipc/query";

const POLL_MS = 1000;

function sizeText(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function statusTone(
  status: RemoteTransferStatus | RemoteInboxView["status"],
): "success" | "warning" | "danger" | "neutral" {
  switch (status) {
    case "arrived":
    case "placed":
      return "success";
    case "waiting":
      return "warning";
    case "failed":
      return "danger";
    default:
      return "neutral";
  }
}

const ACTIVE: readonly RemoteTransferStatus[] = ["queued", "sending", "waiting", "verifying"];

export function RemoteTransfersTab(): ReactElement {
  const { t } = useTranslation();
  const [transfers, setTransfers] = useState<readonly RemoteTransferView[]>([]);
  const [inbox, setInbox] = useState<readonly RemoteInboxView[]>([]);
  const [busy, setBusy] = useState<string | undefined>();

  const load = useCallback(async () => {
    const settled = await invokeQuery("remote:transfers");
    if (settled.status === "success") {
      setTransfers(settled.data.transfers);
      setInbox(settled.data.inbox);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const act = (
    key: string,
    run: () => ReturnType<typeof invokeQuery<"remote:transfer-cancel">>,
  ) => {
    setBusy(key);
    void run().then((settled) => {
      setBusy(undefined);
      if (settled.status === "error" || !settled.data.ok) {
        toast.error(
          settled.status === "error"
            ? settled.error.message
            : (settled.data.error ?? t("remote.saveFailed")),
        );
      }
      void load();
    });
  };

  return (
    <div className="flex flex-col gap-3" data-testid="remote-transfers">
      <p className="text-2xs text-fg-subtle">{t("remote.transfer.intro")}</p>
      <section className="flex flex-col gap-1">
        <h4 className="text-xs font-medium text-fg">{t("remote.transfer.mine")}</h4>
        {transfers.length === 0 ? (
          <p className="text-xs text-fg-muted">{t("remote.transfer.noneMine")}</p>
        ) : null}
        {transfers.map((item) => {
          const pct = item.total > 0 ? Math.floor((item.done / item.total) * 100) : 100;
          const active = ACTIVE.includes(item.status);
          return (
            <div
              key={item.id}
              className="flex flex-col gap-1 rounded-sm border border-border px-2 py-1 text-xs"
              data-testid="remote-transfer"
              data-status={item.status}
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={statusTone(item.status)}>
                  {t(`remote.transfer.status.${item.status}`)}
                </Badge>
                <span className="text-fg">
                  {t(item.direction === "push" ? "remote.transfer.push" : "remote.transfer.pull", {
                    device: item.deviceName,
                  })}
                </span>
                <span className="break-all font-mono text-fg">{item.source}</span>
                <span className="text-fg-muted">
                  {item.fileCount > 1
                    ? t("remote.transfer.files", {
                        count: item.fileCount,
                        size: sizeText(item.total),
                      })
                    : sizeText(item.total)}
                </span>
                <span className="ml-auto flex gap-1">
                  {item.status === "failed" ||
                  item.status === "cancelled" ||
                  item.status === "waiting" ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy !== undefined}
                      data-testid="remote-transfer-retry"
                      onClick={() =>
                        act(item.id, () => invokeQuery("remote:transfer-retry", { id: item.id }))
                      }
                    >
                      {t("remote.transfer.retry")}
                    </Button>
                  ) : null}
                  {active || item.status === "arrived" ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy !== undefined}
                      data-testid="remote-transfer-cancel"
                      onClick={() =>
                        act(item.id, () => invokeQuery("remote:transfer-cancel", { id: item.id }))
                      }
                    >
                      {t("remote.transfer.cancel")}
                    </Button>
                  ) : null}
                </span>
              </div>
              {active ? (
                <div className="flex items-center gap-2">
                  <progress
                    className="h-1.5 flex-1"
                    max={100}
                    value={pct}
                    aria-label={t("remote.transfer.progress")}
                  />
                  <span className="text-fg-muted">
                    {pct}%
                    {item.rate !== undefined && item.rate > 0 ? ` · ${sizeText(item.rate)}/s` : ""}
                  </span>
                </div>
              ) : null}
              <p className="text-2xs text-fg-subtle">
                {item.workspaceLabel} · {item.by} · {new Date(item.createdAt).toLocaleString()}
                {item.placedTo !== undefined
                  ? ` · ${t("remote.transfer.placedTo", { dest: item.placedTo })}`
                  : ""}
              </p>
              {item.error !== undefined ? (
                <p className={item.status === "waiting" ? "text-warning-text" : "text-danger-text"}>
                  {item.error}
                </p>
              ) : null}
            </div>
          );
        })}
      </section>
      <section className="flex flex-col gap-1">
        <h4 className="text-xs font-medium text-fg">{t("remote.transfer.incoming")}</h4>
        {inbox.length === 0 ? (
          <p className="text-xs text-fg-muted">{t("remote.transfer.noneIncoming")}</p>
        ) : null}
        {inbox.map((item) => (
          <div
            key={`${item.projectId}/${item.id}`}
            className="flex flex-wrap items-center gap-2 rounded-sm border border-border px-2 py-1 text-xs"
            data-testid="remote-inbox"
            data-status={item.status}
          >
            <Badge tone={statusTone(item.status)}>
              {t(`remote.transfer.inboxStatus.${item.status}`)}
            </Badge>
            <span className="text-fg">
              {t("remote.transfer.from", { device: item.fromName, project: item.projectName })}
            </span>
            <span className="break-all font-mono text-fg">{item.firstPath}</span>
            <span className="text-fg-muted">
              {item.fileCount > 1
                ? t("remote.transfer.files", { count: item.fileCount, size: sizeText(item.total) })
                : sizeText(item.total)}
            </span>
            {item.placedTo !== undefined ? (
              <span className="text-fg-muted">
                {t("remote.transfer.placedTo", { dest: item.placedTo })}
              </span>
            ) : null}
            {item.status === "receiving" || item.status === "arrived" ? (
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto"
                disabled={busy !== undefined}
                data-testid="remote-inbox-cancel"
                onClick={() =>
                  act(`${item.projectId}/${item.id}`, () =>
                    invokeQuery("remote:inbox-cancel", { projectId: item.projectId, id: item.id }),
                  )
                }
              >
                {t("remote.transfer.clear")}
              </Button>
            ) : null}
          </div>
        ))}
      </section>
    </div>
  );
}
