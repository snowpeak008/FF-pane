/**
 * 工作台标题栏的「远程」小标（不弹窗、不抢焦点）：
 * - 只要有别的电脑连着本机，就一直显示「「项目」正被 xxx 远程开发」（§4.4），正在跑命令时用提醒色；
 *   点开看正在跑什么、最近的操作，能断开；
 * - 本机有远程工作区时显示「远程」，点开看本机在别的电脑上做的。
 * 都没有就什么都不显示。
 */

import { type ReactElement, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invokeQuery } from "../../ipc/query";
import { AttentionBadge } from "../workbench/WorkbenchRuntimeBar";
import { RemoteSessionsDialog } from "./RemoteSessionsDialog";
import { type ConnectedPeer, connectedPeers } from "./remote-connected";

const POLL_MS = 5000;

export function RemoteSessionsBadge(): ReactElement | null {
  const { t } = useTranslation();
  const [incoming, setIncoming] = useState({ count: 0, busy: false });
  const [connected, setConnected] = useState<readonly ConnectedPeer[]>([]);
  const [hasWorkspaces, setHasWorkspaces] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const poll = async (): Promise<void> => {
      const [sessions, client, host] = await Promise.all([
        // after 取很大，只要会话列表，不要记录
        invokeQuery("remote:host-sessions", { after: Number.MAX_SAFE_INTEGER }),
        invokeQuery("remote:client-view"),
        invokeQuery("remote:host-view"),
      ]);
      if (cancelled) {
        return;
      }
      if (host.status === "success") {
        setConnected(connectedPeers(host.data));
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

  if (incoming.count === 0 && connected.length === 0 && !hasWorkspaces) {
    return null;
  }
  const only = connected.length === 1 ? connected[0] : undefined;
  // 十：有人在远控本机时最要紧，先写这个
  const controlling = connected.filter((c) => c.desktop);
  const label =
    controlling.length > 0
      ? t("remote.session.badgeControlled", {
          device: controlling.map((c) => c.name).join(t("remote.featureSep")),
        })
      : only !== undefined
        ? only.projects.length > 0
          ? t("remote.session.badgeDeveloped", {
              project: only.projects.join(t("remote.featureSep")),
              device: only.name,
            })
          : t("remote.session.connectedNoProject", { device: only.name })
        : connected.length > 1
          ? t("remote.session.badgeDevelopedMany", { count: connected.length })
          : incoming.count > 0
            ? t("remote.session.badgeIncoming", { count: incoming.count })
            : t("remote.session.badge");
  return (
    <>
      <AttentionBadge
        tone={incoming.busy ? "danger" : "warning"}
        hint={t("remote.session.badgeHint")}
        testId="remote-sessions-badge"
        onClick={() => setOpen(true)}
      >
        {label}
      </AttentionBadge>
      <RemoteSessionsDialog
        open={open}
        onOpenChange={setOpen}
        initialTab={incoming.count > 0 || connected.length > 0 ? "incoming" : "outgoing"}
      />
    </>
  );
}
