/**
 * 远程会话窗口（docs/远程主机开发计划.md R2.5、R2.7）。
 *
 * 三页：
 * - 「别的电脑在本机做的」（B 端）：实时看会话记录（谁敲了什么、输出），能暂停这台电脑、断开、停止当前命令；
 *   B 的主人也能手动输入，但要先点「我要手动输入」并确认（不推荐：会脱离 A 那边管理者的安排），期间 A 自动暂停。
 * - 「本机在别的电脑上做的」（A 端）：看某个远程工作区的会话，A 的人也能在里面敲命令、停止。
 * - 「传输」（七-2 §8.3）：本机发起的传文件和别的电脑传进本机收件区的，能取消、重试。
 * 只轮询本机主进程，不弹窗、不抢焦点；打开时才轮询。
 */

import { type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type {
  RemoteHostSessionView,
  RemoteSessionEventView,
  RemoteWorkspaceView,
} from "../../../../shared-ipc/contracts";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { Dialog, DialogBody, DialogContent, DialogHeader } from "../../components/ui/Dialog";
import { Input } from "../../components/ui/Input";
import { invokeQuery } from "../../ipc/query";
import { cn } from "../../lib/cn";
import { RemoteTransfersTab } from "./RemoteTransfersTab";
import { type ConnectedPeer, connectedPeers } from "./remote-connected";

const POLL_MS = 1000;
const KEEP_EVENTS = 3000;

function mergeEvents(
  prev: readonly RemoteSessionEventView[],
  next: readonly RemoteSessionEventView[],
): readonly RemoteSessionEventView[] {
  if (next.length === 0) {
    return prev;
  }
  const seen = new Set(prev.map((e) => `${e.sessionId ?? ""}:${e.seq}`));
  const merged = [...prev, ...next.filter((e) => !seen.has(`${e.sessionId ?? ""}:${e.seq}`))];
  return merged.slice(-KEEP_EVENTS);
}

function Transcript({
  events,
  testId,
}: {
  readonly events: readonly RemoteSessionEventView[];
  readonly testId: string;
}): ReactElement {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 有新记录就滚到底
  useEffect(() => {
    const el = ref.current;
    if (el !== null) {
      el.scrollTop = el.scrollHeight;
    }
  }, [events.length]);
  return (
    <div
      ref={ref}
      className="h-80 overflow-auto rounded-sm border border-border bg-surface-sunken p-2 font-mono text-xs whitespace-pre-wrap text-fg"
      data-testid={testId}
    >
      {events.length === 0 ? (
        <span className="text-fg-muted">{t("remote.session.empty")}</span>
      ) : null}
      {events.map((e) => (
        <div
          key={`${e.sessionId ?? ""}:${e.seq}`}
          className={cn(
            e.kind === "cmd" && "mt-1 font-semibold text-primary-text",
            e.kind === "err" && "text-danger-text",
            (e.kind === "done" || e.kind === "info") && "text-fg-subtle",
          )}
        >
          {e.kind === "cmd"
            ? `${e.by === "owner" ? t("remote.session.byOwner") : (e.who ?? t("remote.session.byRemote"))}> ${e.text}`
            : e.kind === "done"
              ? t("remote.session.done", { code: e.text })
              : e.text}
        </div>
      ))}
    </div>
  );
}

// ---------- B 端 ----------

function IncomingTab(): ReactElement {
  const { t } = useTranslation();
  const [sessions, setSessions] = useState<readonly RemoteHostSessionView[]>([]);
  const [connected, setConnected] = useState<readonly ConnectedPeer[]>([]);
  const [confirmDisconnect, setConfirmDisconnect] = useState<ConnectedPeer | undefined>();
  const [events, setEvents] = useState<readonly RemoteSessionEventView[]>([]);
  const [selected, setSelected] = useState<string | undefined>();
  const [confirmManual, setConfirmManual] = useState(false);
  const [command, setCommand] = useState("");
  const cursor = useRef(0);

  const poll = useCallback(async (): Promise<void> => {
    const [settled, host] = await Promise.all([
      invokeQuery("remote:host-sessions", { after: cursor.current }),
      invokeQuery("remote:host-view"),
    ]);
    if (host.status === "success") {
      setConnected(connectedPeers(host.data));
    }
    if (settled.status !== "success") {
      return;
    }
    setSessions(settled.data.sessions);
    const last = settled.data.events.at(-1);
    if (last !== undefined) {
      cursor.current = last.seq;
    }
    setEvents((prev) => mergeEvents(prev, settled.data.events));
  }, []);

  useEffect(() => {
    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => clearInterval(timer);
  }, [poll]);

  const current = sessions.find((s) => s.id === selected) ?? sessions[0];
  const shown = current === undefined ? [] : events.filter((e) => e.sessionId === current.id);

  const run = async (
    channel:
      | "remote:host-session-manual"
      | "remote:host-session-run"
      | "remote:host-session-interrupt",
    request: Record<string, unknown>,
  ): Promise<boolean> => {
    const settled = await invokeQuery(channel, request as never);
    if (settled.status === "error") {
      toast.error(settled.error.message);
      return false;
    }
    const data = settled.data as { ok: boolean; error?: string };
    if (!data.ok) {
      toast.error(data.error ?? t("remote.saveFailed"));
      return false;
    }
    void poll();
    return true;
  };

  const peerAction = async (
    channel: "remote:peer-pause" | "remote:peer-disconnect",
    deviceId: string,
    paused?: boolean,
  ): Promise<boolean> => {
    const settled =
      channel === "remote:peer-pause"
        ? await invokeQuery(channel, { deviceId, paused: paused === true })
        : await invokeQuery(channel, { deviceId });
    void poll();
    if (settled.status === "error") {
      toast.error(settled.error.message);
      return false;
    }
    const data = settled.data as { ok: boolean; error?: string };
    if (!data.ok) {
      toast.error(data.error ?? t("remote.saveFailed"));
      return false;
    }
    return true;
  };

  // §4.4：连着本机的电脑一直列在最上面，随时能断开（还没跑过命令、没有会话时也能断）。
  const connectedRow =
    connected.length > 0 ? (
      <div className="flex flex-col gap-1" data-testid="remote-incoming-connected">
        {connected.map((peer) => (
          <div
            key={peer.deviceId}
            className="flex flex-wrap items-center gap-2 rounded-sm border border-warning bg-warning-surface px-2 py-1 text-xs text-warning-text"
          >
            <span className="min-w-0 flex-1">
              {peer.projects.length > 0
                ? t("remote.session.developedBy", {
                    project: peer.projects.join(t("remote.featureSep")),
                    device: peer.name,
                  })
                : t("remote.session.connectedNoProject", { device: peer.name })}
            </span>
            <Button
              size="sm"
              variant="secondary"
              data-testid={`remote-incoming-pause-${peer.deviceId}`}
              onClick={() => void peerAction("remote:peer-pause", peer.deviceId, !peer.paused)}
            >
              {peer.paused ? t("remote.peers.resume") : t("remote.peers.pause")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              data-testid={`remote-incoming-disconnect-${peer.deviceId}`}
              onClick={() => setConfirmDisconnect(peer)}
            >
              {t("remote.peers.disconnect")}
            </Button>
          </div>
        ))}
        <ConfirmDialog
          open={confirmDisconnect !== undefined}
          onOpenChange={(next) => {
            if (!next) {
              setConfirmDisconnect(undefined);
            }
          }}
          title={t("remote.peers.disconnectTitle", { device: confirmDisconnect?.name ?? "" })}
          description={t("remote.peers.disconnectBody")}
          tone="primary"
          confirmLabel={t("remote.peers.disconnect")}
          onConfirm={() => {
            const peer = confirmDisconnect;
            setConfirmDisconnect(undefined);
            if (peer !== undefined) {
              void peerAction("remote:peer-disconnect", peer.deviceId).then((ok) => {
                if (ok) {
                  toast.message(t("remote.peers.disconnected", { device: peer.name }));
                }
              });
            }
          }}
        />
      </div>
    ) : null;

  if (sessions.length === 0) {
    return (
      <div className="flex flex-col gap-2">
        {connectedRow}
        <p className="text-sm text-fg-muted" data-testid="remote-incoming-empty">
          {t("remote.session.noIncoming")}
        </p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2" data-testid="remote-incoming">
      {connectedRow}
      <div className="flex flex-wrap gap-2">
        {sessions.map((s) => (
          <Button
            key={s.id}
            size="sm"
            variant={current?.id === s.id ? "primary" : "secondary"}
            onClick={() => setSelected(s.id)}
          >
            {t("remote.session.incomingTitle", { device: s.deviceName, project: s.projectName })}
          </Button>
        ))}
      </div>
      {current !== undefined ? (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
            <Badge tone={current.mode === "sandbox" ? "success" : "warning"}>
              {t(`remote.session.mode.${current.mode}`)}
            </Badge>
            <span>{t(`remote.shell.${current.shell}`)}</span>
            <span className="break-all">{current.cwd}</span>
            {current.busy ? <Badge tone="primary">{t("remote.session.busy")}</Badge> : null}
            {current.manual ? <Badge tone="warning">{t("remote.session.manualOn")}</Badge> : null}
          </div>
          <Transcript events={shown} testId="remote-incoming-transcript" />
          <div className="flex flex-wrap items-center gap-2">
            {current.busy ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void run("remote:host-session-interrupt", { sessionId: current.id })}
              >
                {t("remote.session.interrupt")}
              </Button>
            ) : null}
            {current.manual ? (
              <Button
                size="sm"
                variant="primary"
                data-testid="remote-manual-off"
                onClick={() =>
                  void run("remote:host-session-manual", { sessionId: current.id, manual: false })
                }
              >
                {t("remote.session.manualOff")}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                data-testid="remote-manual-on"
                onClick={() => setConfirmManual(true)}
              >
                {t("remote.session.manual")}
              </Button>
            )}
          </div>
          {current.manual ? (
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const text = command;
                void run("remote:host-session-run", { sessionId: current.id, command: text }).then(
                  (ok) => {
                    if (ok) {
                      setCommand("");
                    }
                  },
                );
              }}
            >
              <Input
                className="flex-1 font-mono"
                value={command}
                placeholder={t("remote.session.inputPlaceholder")}
                data-testid="remote-owner-input"
                onChange={(e) => setCommand(e.target.value)}
              />
              <Button size="sm" type="submit" disabled={command.trim() === ""}>
                {t("remote.session.send")}
              </Button>
            </form>
          ) : null}
          <ConfirmDialog
            open={confirmManual}
            onOpenChange={setConfirmManual}
            title={t("remote.session.manualTitle")}
            description={t("remote.session.manualBody")}
            tone="primary"
            confirmLabel={t("remote.session.manual")}
            onConfirm={() => {
              setConfirmManual(false);
              void run("remote:host-session-manual", { sessionId: current.id, manual: true });
            }}
          />
        </>
      ) : null}
    </div>
  );
}

// ---------- A 端 ----------

function OutgoingTab(): ReactElement {
  const { t } = useTranslation();
  /**
   * §15.2：停 AI 起的命令前，先说清楚是哪个任务、哪个执行者，人再点「确定停止」才停。
   * startedAt 是看到的那条命令什么时候起的：停的时候带上，换了别的命令就不停。
   */
  const [stopWarning, setStopWarning] = useState<
    { readonly text: string; readonly startedAt?: number } | undefined
  >();
  const [workspaces, setWorkspaces] = useState<readonly RemoteWorkspaceView[]>([]);
  /** 每台设备两边都会的功能（设计 §5.10）；不在里面的就不显示。 */
  const [features, setFeatures] = useState<ReadonlyMap<string, readonly string[]>>(new Map());
  const [selected, setSelected] = useState<string | undefined>();
  const [events, setEvents] = useState<readonly RemoteSessionEventView[]>([]);
  const [state, setState] = useState<{
    busy: boolean;
    manual: boolean;
    cwd?: string;
    error?: string;
  }>({
    busy: false,
    manual: false,
  });
  const [command, setCommand] = useState("");
  const cursor = useRef(0);

  useEffect(() => {
    void invokeQuery("remote:client-view").then((settled) => {
      if (settled.status === "success") {
        setWorkspaces(settled.data.workspaces);
        setFeatures(
          new Map(
            settled.data.devices.flatMap((d) =>
              d.features !== undefined ? [[d.deviceId, d.features] as const] : [],
            ),
          ),
        );
      }
    });
  }, []);

  const current = workspaces.find((w) => w.id === selected) ?? workspaces[0];
  // 还没打过招呼（不知道）时先都显示，真发出去时主进程还会再查。
  const shared = current !== undefined ? features.get(current.deviceId) : undefined;
  const canShell = shared === undefined || shared.includes("shell");
  const canLog = shared === undefined || shared.includes("session.read");
  const workspaceId = canLog ? current?.id : undefined;

  // biome-ignore lint/correctness/useExhaustiveDependencies: 换工作区时重置
  useEffect(() => {
    cursor.current = 0;
    setEvents([]);
  }, [workspaceId]);

  const poll = useCallback(async (): Promise<void> => {
    if (workspaceId === undefined) {
      return;
    }
    const settled = await invokeQuery("remote:client-session", {
      workspaceId,
      after: cursor.current,
    });
    if (settled.status !== "success") {
      return;
    }
    const data = settled.data;
    setState({
      busy: data.busy,
      manual: data.manual,
      ...(data.cwd !== undefined ? { cwd: data.cwd } : {}),
      ...(data.error !== undefined ? { error: data.error } : {}),
    });
    const last = data.events.at(-1);
    if (last !== undefined) {
      cursor.current = last.seq;
    }
    setEvents((prev) => mergeEvents(prev, data.events));
  }, [workspaceId]);

  useEffect(() => {
    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => clearInterval(timer);
  }, [poll]);

  // 命令跑完了、换了工作区：停止前的警告收起来，下次按停止重新看是谁的
  const currentId = current?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只看这两样变没变
  useEffect(() => {
    setStopWarning(undefined);
  }, [state.busy, currentId]);

  /** 真的停。startedAt 是看到的那条命令的开始时间：换了别的命令主进程会拒绝，让人重新看。 */
  const stopNow = (startedAt: number | undefined): void => {
    if (currentId === undefined) {
      return;
    }
    setStopWarning(undefined);
    void invokeQuery("remote:client-session-interrupt", {
      workspaceId: currentId,
      ...(startedAt !== undefined ? { expectStartedAt: startedAt } : {}),
    }).then((settled) => {
      void poll();
      const error =
        settled.status === "error"
          ? settled.error.message
          : settled.data.ok
            ? undefined
            : (settled.data.error ?? t("remote.saveFailed"));
      if (error !== undefined) {
        toast.error(t("remote.session.stopFailed", { error }));
      }
    });
  };

  if (current === undefined) {
    return <p className="text-sm text-fg-muted">{t("remote.session.noOutgoing")}</p>;
  }
  const send = async (): Promise<void> => {
    const settled = await invokeQuery("remote:client-session-run", {
      workspaceId: current.id,
      command,
    });
    if (settled.status === "error" || !settled.data.ok) {
      toast.error(
        settled.status === "error"
          ? settled.error.message
          : (settled.data.error ?? t("remote.saveFailed")),
      );
      return;
    }
    setCommand("");
    // 两边都会看会话记录才去取输出。
    if (canLog) {
      void poll();
    }
  };
  return (
    <div className="flex flex-col gap-2" data-testid="remote-outgoing">
      <div className="flex flex-wrap gap-2">
        {workspaces.map((w) => (
          <Button
            key={w.id}
            size="sm"
            variant={current.id === w.id ? "primary" : "secondary"}
            onClick={() => setSelected(w.id)}
          >
            {w.label}
          </Button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
        <span>
          {t("remote.workspaces.line", {
            project: current.projectName,
            device: current.deviceName,
            remote: current.remoteProjectName ?? current.remoteProjectId,
          })}
        </span>
        {state.cwd !== undefined ? <span className="break-all">{state.cwd}</span> : null}
        {state.busy ? <Badge tone="primary">{t("remote.session.busy")}</Badge> : null}
        {state.manual ? <Badge tone="warning">{t("remote.session.ownerTyping")}</Badge> : null}
      </div>
      {state.error !== undefined ? <p className="text-xs text-danger-text">{state.error}</p> : null}
      {canLog ? <Transcript events={events} testId="remote-outgoing-transcript" /> : null}
      {canShell ? (
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <Input
            className="flex-1 font-mono"
            value={command}
            placeholder={t("remote.session.inputPlaceholder")}
            data-testid="remote-client-input"
            onChange={(e) => setCommand(e.target.value)}
          />
          <Button
            size="sm"
            type="submit"
            disabled={command.trim() === ""}
            data-testid="remote-client-send"
          >
            {t("remote.session.send")}
          </Button>
          {state.busy && stopWarning === undefined ? (
            <Button
              size="sm"
              variant="secondary"
              data-testid="remote-client-interrupt"
              onClick={() => {
                void invokeQuery("remote:client-interrupt-preview", {
                  workspaceId: current.id,
                }).then((settled) => {
                  const preview: {
                    readonly ai?: (typeof settled & { status: "success" })["data"]["ai"];
                    readonly unknown?: true;
                  } = settled.status === "success" ? settled.data : { unknown: true };
                  const ai = preview.ai;
                  if (ai === undefined && preview.unknown !== true) {
                    // 人自己起的：直接停
                    stopNow(undefined);
                    return;
                  }
                  if (ai === undefined) {
                    setStopWarning({ text: t("remote.session.stopUnknown") });
                    return;
                  }
                  const minutes = Math.round((Date.now() - ai.startedAt) / 60_000);
                  const age =
                    minutes < 1
                      ? t("remote.session.justStarted")
                      : t("remote.session.startedAgo", { minutes });
                  setStopWarning({
                    startedAt: ai.startedAt,
                    text:
                      ai.taskTitle !== undefined
                        ? t("remote.session.stopAiTask", {
                            task: ai.taskTitle,
                            window: ai.windowTitle,
                            age,
                          })
                        : t("remote.session.stopAi", { window: ai.windowTitle, age }),
                  });
                });
              }}
            >
              {t("remote.session.interrupt")}
            </Button>
          ) : null}
          {stopWarning !== undefined && state.busy ? (
            <div
              className="flex basis-full flex-wrap items-center gap-2 rounded-sm border border-warning bg-warning-surface px-2 py-1 text-xs text-warning-text"
              data-testid="remote-client-interrupt-warning"
            >
              <span className="min-w-0 flex-1">{stopWarning.text}</span>
              <Button
                size="sm"
                variant="secondary"
                data-testid="remote-client-interrupt-confirm"
                onClick={() => stopNow(stopWarning.startedAt)}
              >
                {t("remote.session.stopConfirm")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                data-testid="remote-client-interrupt-cancel"
                onClick={() => setStopWarning(undefined)}
              >
                {t("remote.session.stopCancel")}
              </Button>
            </div>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}

export function RemoteSessionsDialog({
  open,
  onOpenChange,
  initialTab = "incoming",
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialTab?: "incoming" | "outgoing" | "transfers";
}): ReactElement {
  const { t } = useTranslation();
  const [tab, setTab] = useState<"incoming" | "outgoing" | "transfers">(initialTab);
  const wasOpen = useRef(open);
  // 只在打开的那一下按情况选页签；开着的时候别的电脑连上、断开，不替人换页签
  useEffect(() => {
    if (open && !wasOpen.current) {
      setTab(initialTab);
    }
    wasOpen.current = open;
  }, [open, initialTab]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="diff" data-testid="remote-sessions-dialog">
        <DialogHeader title={t("remote.session.title")} description={t("remote.session.intro")} />
        <div className="flex gap-2">
          <Button
            size="sm"
            variant={tab === "incoming" ? "primary" : "ghost"}
            data-testid="remote-tab-incoming"
            onClick={() => setTab("incoming")}
          >
            {t("remote.session.incoming")}
          </Button>
          <Button
            size="sm"
            variant={tab === "outgoing" ? "primary" : "ghost"}
            data-testid="remote-tab-outgoing"
            onClick={() => setTab("outgoing")}
          >
            {t("remote.session.outgoing")}
          </Button>
          <Button
            size="sm"
            variant={tab === "transfers" ? "primary" : "ghost"}
            data-testid="remote-tab-transfers"
            onClick={() => setTab("transfers")}
          >
            {t("remote.transfer.tab")}
          </Button>
        </div>
        <DialogBody>
          {open ? (
            tab === "incoming" ? (
              <IncomingTab />
            ) : tab === "outgoing" ? (
              <OutgoingTab />
            ) : (
              <RemoteTransfersTab />
            )
          ) : null}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
