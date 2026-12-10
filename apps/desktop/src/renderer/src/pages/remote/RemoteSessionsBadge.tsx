/**
 * 工作台标题栏的「远程」小标（不弹窗、不抢焦点）：
 * - 有别的电脑正在本机的项目里干活时显示「远程 N」，正在跑命令时用提醒色；
 * - 本机有远程工作区时显示「远程」，点开看本机在别的电脑上做的。
 * 都没有就什么都不显示。
 */

import { type ReactElement, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invokeQuery } from "../../ipc/query";
import { AttentionBadge } from "../workbench/WorkbenchRuntimeBar";
import { RemoteSessionsDialog } from "./RemoteSessionsDialog";

const POLL_MS = 5000;

export function RemoteSessionsBadge(): ReactElement | null {
  const { t } = useTranslation();
  const [incoming, setIncoming] = useState({ count: 0, busy: false });
  const [hasWorkspaces, setHasWorkspaces] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const poll = async (): Promise<void> => {
      const [sessions, client] = await Promise.all([
        // after 取很大，只要会话列表，不要记录
        invokeQuery("remote:host-sessions", { after: Number.MAX_SAFE_INTEGER }),
        invokeQuery("remote:client-view"),
      ]);
      if (cancelled) {
        return;
      }
      if (sessions.status === "success") {
        setIncoming({
          count: sessions.data.sessions.length,
          busy: sessions.data.sessions.some((s) => s.busy),
        });
      }
      if (client.status === "success") {
        setHasWorkspaces(client.data.workspaces.length > 0);
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  if (incoming.count === 0 && !hasWorkspaces) {
    return null;
  }
  return (
    <>
      <AttentionBadge
        tone={incoming.busy ? "danger" : "warning"}
        hint={t("remote.session.badgeHint")}
        testId="remote-sessions-badge"
        onClick={() => setOpen(true)}
      >
        {incoming.count > 0
          ? t("remote.session.badgeIncoming", { count: incoming.count })
          : t("remote.session.badge")}
      </AttentionBadge>
      <RemoteSessionsDialog
        open={open}
        onOpenChange={setOpen}
        initialTab={incoming.count > 0 ? "incoming" : "outgoing"}
      />
    </>
  );
}
