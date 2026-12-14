/**
 * 设置 →「远程」（docs/远程主机开发计划.md R1.8）。
 *
 * 两块：
 * - 本机：名字、指纹、允许别的电脑连接（端口）、开放的项目（上限、命令行）、配对码、已配对的电脑；
 * - 我连的设备：局域网里找、手动填地址、核对指纹、填配对码；每台设备开放给我的项目可以挂到本机项目上（远程工作区）。
 * 外加审计日志：两边做过什么都查得到。
 */

import {
  type ProjectRegistryEntry,
  WORKBENCH_PERMISSION_LEVELS,
  type WorkbenchPermissionLevel,
} from "@ff-pane/shared";
import { RefreshCw, Search } from "lucide-react";
import { type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type {
  RemoteAuditEntryView,
  RemoteClientResult,
  RemoteClientView,
  RemoteDesktopPermissionsView,
  RemoteDeviceView,
  RemoteFoundView,
  RemoteHostResult,
  RemoteHostView,
  RemotePeerShareView,
  RemoteRelayView,
  RemoteSandboxStatusView,
  RemoteShellKind,
} from "../../../../shared-ipc/contracts";
import { InlineLoading } from "../../components/states/LoadingState";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { Input } from "../../components/ui/Input";
import { inputVariants } from "../../components/ui/input.variants";
import { invokeQuery } from "../../ipc/query";
import { cn } from "../../lib/cn";
import { RemoteSessionsDialog } from "../remote/RemoteSessionsDialog";
import { RemoteRecipesButton } from "./RemoteRecipesDialog";

const selectClass = cn(inputVariants({}), "w-40 cursor-pointer");
/** 每个系统能选的命令行，第一个是默认的（和主进程 remoteShellsFor 一样，八）。 */
function shellsFor(platform: string): readonly RemoteShellKind[] {
  if (platform === "win32") {
    return ["powershell", "cmd"];
  }
  return platform === "darwin" ? ["zsh", "bash"] : ["bash", "zsh"];
}

function shortFp(fingerprint: string): string {
  return fingerprint.replace(/^SHA256:/, "").slice(0, 8);
}

function useProjects(): readonly ProjectRegistryEntry[] {
  const [projects, setProjects] = useState<readonly ProjectRegistryEntry[]>([]);
  useEffect(() => {
    void invokeQuery("projects:list").then((settled) => {
      if (settled.status === "success") {
        setProjects(settled.data);
      }
    });
  }, []);
  return projects;
}

/** 调一个改设置的通道：失败弹出原因，成功把最新的样子交回去。 */
async function act<T extends { ok: boolean; error?: string }>(
  run: () => ReturnType<typeof invokeQuery>,
  fallback: string,
): Promise<T | undefined> {
  const settled = await run();
  if (settled.status === "error") {
    toast.error(settled.error.message);
    return undefined;
  }
  const data = settled.data as T;
  if (!data.ok) {
    toast.error(data.error ?? fallback);
  }
  return data;
}

function useCountdown(until: number | undefined): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (until === undefined) {
      return undefined;
    }
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [until]);
  return until === undefined ? 0 : Math.max(0, Math.ceil((until - now) / 1000));
}

// ---------- 本机 ----------

/** 远程会话用的沙盒装没装（「可改+跑命令」档的命令在沙盒里跑）。 */
function SandboxRow(): ReactElement {
  const { t } = useTranslation();
  const [status, setStatus] = useState<RemoteSandboxStatusView | undefined>();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    void invokeQuery("remote:sandbox-status").then((settled) => {
      if (settled.status === "success") {
        setStatus(settled.data);
      }
    });
  }, []);
  const install = async (): Promise<void> => {
    setBusy(true);
    const settled = await invokeQuery("remote:sandbox-install");
    setBusy(false);
    if (settled.status === "error") {
      toast.error(settled.error.message);
      return;
    }
    setStatus(settled.data.status);
    if (settled.data.ok) {
      toast.success(t("remote.sandbox.installed"));
    } else if (settled.data.cancelled !== true) {
      toast.error(settled.data.error ?? t("remote.saveFailed"));
    }
  };
  if (status === undefined) {
    return <InlineLoading />;
  }
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="remote-sandbox">
      <span className="text-xs text-fg">{t("remote.sandbox.title")}</span>
      <Badge
        tone={status.state === "installed" ? "success" : "warning"}
        data-testid="remote-sandbox-state"
      >
        {t(`remote.sandbox.state.${status.state}`)}
      </Badge>
      {status.detail !== undefined ? (
        <span className="text-2xs text-fg-subtle">{status.detail}</span>
      ) : null}
      {status.canInstall === true ? (
        <Button
          size="sm"
          variant="secondary"
          loading={busy}
          disabled={busy}
          onClick={() => setConfirm(true)}
        >
          {t("remote.sandbox.install")}
        </Button>
      ) : null}
      {status.installCommands !== undefined ? (
        <div className="flex w-full flex-col gap-0.5" data-testid="remote-sandbox-commands">
          <span className="text-2xs text-fg-muted">{t("remote.sandbox.linuxInstall")}</span>
          {status.installCommands.map((line) => (
            <code key={line} className="select-all text-2xs text-fg">
              {line}
            </code>
          ))}
        </div>
      ) : null}
      <p className="w-full text-2xs text-fg-subtle">{t("remote.sandbox.hint")}</p>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={t("remote.sandbox.confirmTitle")}
        description={t("remote.sandbox.confirmBody")}
        tone="primary"
        confirmLabel={t("remote.sandbox.install")}
        onConfirm={() => {
          setConfirm(false);
          void install();
        }}
      />
    </div>
  );
}

function ThisDevicePanel(): ReactElement {
  const { t } = useTranslation();
  const projects = useProjects();
  const [view, setView] = useState<RemoteHostView | undefined>();
  const [loadError, setLoadError] = useState<string | undefined>();
  const [name, setName] = useState("");
  const [port, setPort] = useState("");
  const [addProject, setAddProject] = useState("");
  const [pairPick, setPairPick] = useState<readonly string[]>([]);
  const [removePeer, setRemovePeer] = useState<string | undefined>();
  const [disconnectPeer, setDisconnectPeer] = useState<
    { readonly deviceId: string; readonly name: string } | undefined
  >();
  const [busy, setBusy] = useState(false);
  const [enabledShown, setEnabledShown] = useState<boolean | undefined>();

  const load = useCallback(async (): Promise<void> => {
    const settled = await invokeQuery("remote:host-view");
    if (settled.status === "error") {
      setLoadError(settled.error.message);
      return;
    }
    setLoadError(undefined);
    setView(settled.data);
  }, []);

  useEffect(() => {
    void load();
    // 在线状态、配对是否成功会变，开着这页时隔几秒看一次。
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [load]);

  // 只在第一次拿到时填表，之后由用户改
  // biome-ignore lint/correctness/useExhaustiveDependencies: 刻意只按设备 ID 触发
  useEffect(() => {
    if (view !== undefined) {
      setName(view.name);
      setPort(String(view.port));
    }
  }, [view?.deviceId]);

  const apply = async (run: () => ReturnType<typeof invokeQuery>): Promise<void> => {
    setBusy(true);
    const result = await act<RemoteHostResult>(run, t("remote.saveFailed"));
    setBusy(false);
    if (result !== undefined) {
      setView(result.host);
    }
  };

  const countdown = useCountdown(view?.pairing?.rotatesAt);
  const closesIn = useCountdown(view?.pairing?.endsAt);
  // 选过的项目已经给了别的电脑（刚配对完、或者在别处给了）：不再算选中，免得把它从那台电脑拿走
  useEffect(() => {
    if (view === undefined) {
      return;
    }
    const given = new Set(
      view.shares.filter((s) => s.givenTo !== undefined).map((s) => s.projectId),
    );
    setPairPick((prev) =>
      prev.some((id) => given.has(id)) ? prev.filter((id) => !given.has(id)) : prev,
    );
  }, [view]);
  // 配对自己关了（10 分钟没配上）：说一声。配上了、自己点了取消的不说（码在到点之前就没了）。
  const lastPairingEnd = useRef<number | undefined>(undefined);
  useEffect(() => {
    const endsAt = view?.pairing?.endsAt;
    const before = lastPairingEnd.current;
    if (
      before !== undefined &&
      endsAt === undefined &&
      view !== undefined &&
      Date.now() >= before - 3000
    ) {
      toast.message(t("remote.pairing.closed"));
    }
    lastPairingEnd.current = endsAt;
  }, [view, t]);
  const pausedFor = useCountdown(view?.pairing?.pausedUntil);
  // 码到点就换：倒数到 0 时马上取新码，不等下一次 3 秒的刷新。
  useEffect(() => {
    if (view?.pairing !== undefined && countdown === 0) {
      void load();
    }
  }, [countdown, load, view?.pairing]);

  if (loadError !== undefined) {
    return (
      <p className="text-xs text-danger-text" data-testid="remote-host-error">
        {loadError}
      </p>
    );
  }
  if (view === undefined) {
    return <InlineLoading />;
  }
  const sharedIds = new Set(view.shares.map((s) => s.projectId));
  const unshared = projects.filter((p) => !sharedIds.has(String(p.id)));

  return (
    <div
      className="flex flex-col gap-3 rounded-md border border-border bg-surface p-3"
      data-testid="remote-host"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-fg">{t("remote.host.title")}</span>
        <span className="text-xs text-fg-muted" data-testid="remote-host-fingerprint">
          {t("remote.host.fingerprint", { fp: shortFp(view.fingerprint) })}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs text-fg-muted" htmlFor="remote-host-name">
          {t("remote.host.name")}
        </label>
        <Input
          id="remote-host-name"
          className="w-56"
          value={name}
          data-testid="remote-host-name"
          onChange={(e) => setName(e.target.value)}
          onBlur={() => {
            if (name.trim() !== view.name) {
              void apply(() => invokeQuery("remote:set-name", { name }));
            }
          }}
        />
      </div>

      <label className="flex items-center gap-2 text-sm text-fg">
        <input
          type="checkbox"
          checked={enabledShown ?? view.enabled}
          data-testid="remote-host-enabled"
          onChange={(e) => {
            const enabled = e.target.checked;
            // 先按用户点的显示，结果回来再以结果为准。
            setEnabledShown(enabled);
            void apply(() => invokeQuery("remote:set-enabled", { enabled })).then(() =>
              setEnabledShown(undefined),
            );
          }}
        />
        {t("remote.host.enabled")}
      </label>
      <p className="text-2xs text-fg-subtle">{t("remote.host.enabledHint")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs text-fg-muted" htmlFor="remote-host-port">
          {t("remote.host.port")}
        </label>
        <Input
          id="remote-host-port"
          className="w-24"
          value={port}
          data-testid="remote-host-port"
          onChange={(e) => setPort(e.target.value)}
          onBlur={() => {
            if (port !== String(view.port)) {
              void apply(() => invokeQuery("remote:set-port", { port: Number(port) }));
            }
          }}
        />
        {view.enabled ? (
          view.listening ? (
            <Badge tone="success" data-testid="remote-host-listening">
              {t("remote.host.listening", { port: view.listeningPort ?? view.port })}
            </Badge>
          ) : (
            <Badge tone="danger" data-testid="remote-host-not-listening">
              {view.error ?? t("remote.host.notListening")}
            </Badge>
          )
        ) : null}
      </div>
      {view.enabled ? (
        <p className="text-2xs text-warning-text" data-testid="remote-host-firewall">
          {t(
            view.platform === "darwin"
              ? "remote.host.firewallMac"
              : view.platform === "linux"
                ? "remote.host.firewallLinux"
                : "remote.host.firewall",
            { port: view.listeningPort ?? view.port },
          )}
        </p>
      ) : null}
      {view.enabled && view.listening && view.addresses.length > 0 ? (
        <details className="text-2xs text-fg-muted" data-testid="remote-host-addresses">
          <summary className="cursor-pointer select-none">
            {t("remote.host.addresses", { count: view.addresses.length })}
          </summary>
          <ul className="flex flex-col gap-0.5 pl-3 pt-1">
            {view.addresses.map((a) => (
              <li key={`${a.host}|${a.port}`} className="flex flex-wrap gap-2">
                <span className="text-fg">{hostPort(a.host, a.port)}</span>
                <span>{addressLabel(t, a)}</span>
              </li>
            ))}
          </ul>
          <p className="pl-3 pt-1">{t("remote.host.addressesHint")}</p>
        </details>
      ) : null}
      {view.screenAwake ? (
        <p className="text-2xs text-fg-subtle" data-testid="remote-host-screen-awake">
          {t("remote.host.screenAwake")}
        </p>
      ) : null}
      {view.peers.some((p) => p.switches.desktop) ? <DesktopPermissionsBlock /> : null}
      <PublicAccessBlock view={view} busy={busy} apply={apply} />

      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-fg">{t("remote.shares.title")}</span>
        <p className="text-2xs text-fg-subtle">{t("remote.shares.hint")}</p>
        {view.shares.length === 0 ? (
          <p className="text-xs text-fg-muted">{t("remote.shares.empty")}</p>
        ) : null}
        {view.shares.map((share) => (
          <div
            key={share.projectId}
            className="flex flex-wrap items-center gap-2"
            data-testid={`remote-share-${share.projectId}`}
          >
            <span className="min-w-32 text-sm text-fg">
              {share.projectName}
              {share.missing ? ` ${t("remote.shares.missing")}` : ""}
            </span>
            <select
              className={selectClass}
              value={share.maxPermission}
              aria-label={t("remote.shares.maxPermission")}
              data-testid={`remote-share-${share.projectId}-permission`}
              onChange={(e) => {
                const maxPermission = e.target.value as WorkbenchPermissionLevel;
                void apply(() =>
                  invokeQuery("remote:share-set", {
                    projectId: share.projectId,
                    maxPermission,
                    shell: share.shell,
                  }),
                );
              }}
            >
              {WORKBENCH_PERMISSION_LEVELS.map((level) => (
                <option key={level} value={level}>
                  {t("remote.shares.upTo", { level: t(`workbench.permission.level.${level}`) })}
                </option>
              ))}
            </select>
            <select
              className={cn(inputVariants({}), "w-32 cursor-pointer")}
              value={share.shell}
              aria-label={t("remote.shares.shell")}
              data-testid={`remote-share-${share.projectId}-shell`}
              onChange={(e) => {
                const shell = e.target.value as RemoteShellKind;
                void apply(() =>
                  invokeQuery("remote:share-set", {
                    projectId: share.projectId,
                    maxPermission: share.maxPermission,
                    shell,
                  }),
                );
              }}
            >
              {shellsFor(view.platform).map((shell) => (
                <option key={shell} value={shell}>
                  {t(`remote.shell.${shell}`)}
                </option>
              ))}
            </select>
            <RemoteRecipesButton
              projectId={share.projectId}
              projectName={share.projectName}
              count={share.recipeCount}
              needReview={share.recipesNeedReview}
            />
            <Button
              size="sm"
              variant="ghost"
              data-testid={`remote-share-${share.projectId}-remove`}
              onClick={() =>
                void apply(() => invokeQuery("remote:share-remove", { projectId: share.projectId }))
              }
            >
              {t("remote.shares.remove")}
            </Button>
          </div>
        ))}
        {unshared.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <select
              className={cn(inputVariants({}), "w-56 cursor-pointer")}
              value={addProject}
              aria-label={t("remote.shares.pick")}
              data-testid="remote-share-pick"
              onChange={(e) => setAddProject(e.target.value)}
            >
              <option value="">{t("remote.shares.pick")}</option>
              {unshared.map((p) => (
                <option key={String(p.id)} value={String(p.id)}>
                  {p.name}
                </option>
              ))}
            </select>
            <Button
              size="sm"
              variant="secondary"
              disabled={addProject === "" || busy}
              data-testid="remote-share-add"
              onClick={() => {
                const projectId = addProject;
                setAddProject("");
                void apply(() =>
                  invokeQuery("remote:share-set", {
                    projectId,
                    maxPermission: "edit-exec",
                    shell: shellsFor(view.platform)[0] ?? "powershell",
                  }),
                );
              }}
            >
              {t("remote.shares.add")}
            </Button>
          </div>
        ) : null}
      </div>

      {view.shares.length > 0 ? <SandboxRow /> : null}

      {view.enabled && view.shares.length > 0 ? (
        <div className="flex flex-col gap-2" data-testid="remote-pairing">
          <span className="text-xs font-medium text-fg">{t("remote.pairing.title")}</span>
          {view.pairing !== undefined ? (
            <div className="flex flex-wrap items-center gap-3">
              <span
                className="font-mono text-2xl tracking-widest text-fg"
                data-testid="remote-pairing-code"
              >
                {view.pairing.code}
              </span>
              <span className="text-xs text-fg-muted" data-testid="remote-pairing-status">
                {t("remote.pairing.forProject", {
                  project: view.pairing.projectIds
                    .map((id) => view.shares.find((s) => s.projectId === id)?.projectName ?? id)
                    .join(t("remote.featureSep")),
                })}
                {view.pairing.rotatesAt >= view.pairing.endsAt
                  ? t("remote.pairing.endingIn", { seconds: countdown })
                  : t("remote.pairing.status", {
                      seconds: countdown,
                      minutes: Math.max(1, Math.ceil(closesIn / 60)),
                    })}
                {t("remote.pairing.checkFp", { fp: shortFp(view.fingerprint) })}
              </span>
              {view.pairing.pausedUntil !== undefined && pausedFor > 0 ? (
                <span className="text-xs text-warning-text" data-testid="remote-pairing-paused">
                  {t("remote.pairing.paused", { seconds: pausedFor })}
                </span>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                data-testid="remote-pairing-cancel"
                onClick={() => void apply(() => invokeQuery("remote:pairing-cancel"))}
              >
                {t("remote.pairing.cancel")}
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              {view.shares.map((share) => (
                <label
                  key={share.projectId}
                  className={cn(
                    "flex items-center gap-1 text-xs",
                    share.givenTo !== undefined ? "text-fg-subtle" : "text-fg",
                  )}
                >
                  <input
                    type="radio"
                    name="remote-pairing-pick"
                    data-testid={`remote-pairing-pick-${share.projectId}`}
                    disabled={share.givenTo !== undefined}
                    checked={pairPick.includes(share.projectId)}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setPairPick([share.projectId]);
                      }
                    }}
                  />
                  {share.projectName}
                  {share.givenTo !== undefined
                    ? t("remote.pairing.givenTo", { name: share.givenTo.name })
                    : ""}
                </label>
              ))}
              <Button
                size="sm"
                variant="primary"
                disabled={pairPick.length === 0 || busy}
                data-testid="remote-pairing-create"
                onClick={() =>
                  void apply(() => invokeQuery("remote:pairing-create", { projectIds: pairPick }))
                }
              >
                {t("remote.pairing.create")}
              </Button>
            </div>
          )}
          <p className="text-2xs text-fg-subtle">{t("remote.pairing.hint")}</p>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-fg">{t("remote.peers.title")}</span>
        {view.peers.length === 0 ? (
          <p className="text-xs text-fg-muted">{t("remote.peers.empty")}</p>
        ) : null}
        {view.peers.map((peer) => (
          <div
            key={peer.deviceId}
            className="flex flex-col gap-1 rounded-sm border border-border p-2"
            data-testid={`remote-peer-${peer.deviceId}`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm text-fg">{peer.name}</span>
              <span className="text-2xs text-fg-subtle">
                {t("remote.host.fingerprint", { fp: shortFp(peer.fingerprint) })}
              </span>
              <Badge tone={peer.online ? "success" : "neutral"}>
                {peer.online ? t("remote.state.online") : t("remote.state.offline")}
              </Badge>
              {peer.system !== undefined ? (
                <Badge tone="neutral" data-testid={`remote-peer-${peer.deviceId}-system`}>
                  {systemLabel(t, peer.system)}
                </Badge>
              ) : null}
              {peer.paused ? <Badge tone="warning">{t("remote.peers.paused")}</Badge> : null}
              {peer.missingRequired !== undefined ? (
                <p
                  className="basis-full text-2xs text-danger-text"
                  data-testid={`remote-peer-${peer.deviceId}-missing`}
                >
                  {t("remote.peers.missingRequired", {
                    features: peer.missingRequired.join(t("remote.featureSep")),
                  })}
                </p>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                data-testid={`remote-peer-${peer.deviceId}-pause`}
                onClick={() =>
                  void apply(() =>
                    invokeQuery("remote:peer-pause", {
                      deviceId: peer.deviceId,
                      paused: !peer.paused,
                    }),
                  )
                }
              >
                {peer.paused ? t("remote.peers.resume") : t("remote.peers.pause")}
              </Button>
              {peer.disconnected ? (
                <Badge tone="neutral" data-testid={`remote-peer-${peer.deviceId}-disconnected`}>
                  {t("remote.peers.disconnectedByMe")}
                </Badge>
              ) : null}
              {peer.online && !peer.disconnected ? (
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid={`remote-peer-${peer.deviceId}-disconnect`}
                  onClick={() => setDisconnectPeer({ deviceId: peer.deviceId, name: peer.name })}
                >
                  {t("remote.peers.disconnect")}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                data-testid={`remote-peer-${peer.deviceId}-remove`}
                onClick={() => setRemovePeer(peer.deviceId)}
              >
                {t("remote.peers.remove")}
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-2xs text-fg-subtle">{t("remote.peers.projects")}</span>
              {view.shares.map((share) => (
                <label
                  key={share.projectId}
                  className="flex items-center gap-1 text-xs text-fg"
                  title={
                    share.givenTo !== undefined && share.givenTo.deviceId !== peer.deviceId
                      ? t("remote.peers.givenToOther", { name: share.givenTo.name })
                      : undefined
                  }
                >
                  <input
                    type="checkbox"
                    data-testid={`remote-peer-${peer.deviceId}-project-${share.projectId}`}
                    disabled={
                      share.givenTo !== undefined && share.givenTo.deviceId !== peer.deviceId
                    }
                    checked={peer.projectIds.includes(share.projectId)}
                    aria-describedby={
                      share.givenTo !== undefined && share.givenTo.deviceId !== peer.deviceId
                        ? `given-${peer.deviceId}-${share.projectId}`
                        : undefined
                    }
                    onChange={(e) => {
                      const projectIds = e.target.checked
                        ? [...peer.projectIds, share.projectId]
                        : peer.projectIds.filter((id) => id !== share.projectId);
                      void apply(() =>
                        invokeQuery("remote:peer-set-projects", {
                          deviceId: peer.deviceId,
                          projectIds,
                        }),
                      );
                    }}
                  />
                  {share.projectName}
                  {share.givenTo !== undefined && share.givenTo.deviceId !== peer.deviceId ? (
                    <span
                      id={`given-${peer.deviceId}-${share.projectId}`}
                      className="text-fg-subtle"
                    >
                      {t("remote.pairing.givenTo", { name: share.givenTo.name })}
                    </span>
                  ) : null}
                </label>
              ))}
            </div>
            {/* §4.5：B 手里的开关，按这台电脑记，默认关；对方请求打开的也在这里，不弹窗 */}
            <div
              className="flex flex-wrap items-center gap-3"
              data-testid={`remote-peer-${peer.deviceId}-switches`}
            >
              <span className="text-2xs text-fg-subtle">{t("remote.peers.switches")}</span>
              <label
                className={cn(
                  "flex items-center gap-1 text-xs",
                  peer.canTransfer ? "text-fg" : "text-fg-subtle",
                )}
                title={peer.canTransfer ? t("remote.peers.transferHint") : undefined}
              >
                <input
                  type="checkbox"
                  data-testid={`remote-peer-${peer.deviceId}-switch-transfer`}
                  disabled={busy || (!peer.canTransfer && !peer.switches.transfer)}
                  checked={peer.switches.transfer}
                  onChange={(e) =>
                    void apply(() =>
                      invokeQuery("remote:peer-switch", {
                        deviceId: peer.deviceId,
                        name: "transfer",
                        on: e.target.checked,
                      }),
                    )
                  }
                />
                {t("remote.peers.switch.transfer")}
                {!peer.canTransfer ? (
                  <span className="text-fg-subtle">{t("remote.peers.switchUnsupported")}</span>
                ) : null}
              </label>
              <label
                className={cn(
                  "flex items-center gap-1 text-xs",
                  peer.canMirror ? "text-fg" : "text-fg-subtle",
                )}
                title={peer.canMirror ? t("remote.peers.mirrorHint") : undefined}
              >
                <input
                  type="checkbox"
                  data-testid={`remote-peer-${peer.deviceId}-switch-mirror`}
                  disabled={busy || (!peer.canMirror && !peer.switches.mirror)}
                  checked={peer.switches.mirror}
                  onChange={(e) =>
                    void apply(() =>
                      invokeQuery("remote:peer-switch", {
                        deviceId: peer.deviceId,
                        name: "mirror",
                        on: e.target.checked,
                      }),
                    )
                  }
                />
                {t("remote.peers.switch.mirror")}
                {!peer.canMirror ? (
                  <span className="text-fg-subtle">{t("remote.peers.switchUnsupported")}</span>
                ) : null}
              </label>
              <label
                className={cn(
                  "flex items-center gap-1 text-xs",
                  peer.canDesktop ? "text-fg" : "text-fg-subtle",
                )}
                title={peer.canDesktop ? t("remote.peers.desktopHint") : undefined}
              >
                <input
                  type="checkbox"
                  data-testid={`remote-peer-${peer.deviceId}-switch-desktop`}
                  disabled={busy || (!peer.canDesktop && !peer.switches.desktop)}
                  checked={peer.switches.desktop}
                  onChange={(e) =>
                    void apply(() =>
                      invokeQuery("remote:peer-switch", {
                        deviceId: peer.deviceId,
                        name: "desktop",
                        on: e.target.checked,
                      }),
                    )
                  }
                />
                {t("remote.peers.switch.desktop")}
                {!peer.canDesktop ? (
                  <span className="text-fg-subtle">{t("remote.peers.switchUnsupported")}</span>
                ) : null}
              </label>
              {peer.desktopActive ? (
                <Badge tone="warning" data-testid={`remote-peer-${peer.deviceId}-desktop-active`}>
                  {t("remote.peers.desktopActive")}
                </Badge>
              ) : null}
              {peer.switchRequests.map((request) => (
                <span
                  key={request.name}
                  className="flex flex-wrap items-center gap-1 text-xs text-warning-text"
                  data-testid={`remote-peer-${peer.deviceId}-request-${request.name}`}
                >
                  {t("remote.peers.switchRequested", {
                    name: t(`remote.peers.switch.${request.name}`),
                    by: request.by ?? peer.name,
                    time: new Date(request.at).toLocaleString(),
                  })}
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={
                      busy ||
                      (request.name === "transfer" && !peer.canTransfer) ||
                      (request.name === "mirror" && !peer.canMirror) ||
                      (request.name === "desktop" && !peer.canDesktop)
                    }
                    data-testid={`remote-peer-${peer.deviceId}-request-${request.name}-allow`}
                    onClick={() =>
                      void apply(() =>
                        invokeQuery("remote:peer-switch", {
                          deviceId: peer.deviceId,
                          name: request.name,
                          on: true,
                        }),
                      )
                    }
                  >
                    {t("remote.peers.switchAllow")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    data-testid={`remote-peer-${peer.deviceId}-request-${request.name}-dismiss`}
                    onClick={() =>
                      void apply(() =>
                        invokeQuery("remote:peer-switch-dismiss", {
                          deviceId: peer.deviceId,
                          name: request.name,
                        }),
                      )
                    }
                  >
                    {t("remote.peers.switchDismiss")}
                  </Button>
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
      <ConfirmDialog
        open={disconnectPeer !== undefined}
        onOpenChange={(open) => {
          if (!open) {
            setDisconnectPeer(undefined);
          }
        }}
        title={t("remote.peers.disconnectTitle", { device: disconnectPeer?.name ?? "" })}
        description={t("remote.peers.disconnectBody")}
        tone="primary"
        confirmLabel={t("remote.peers.disconnect")}
        onConfirm={() => {
          const target = disconnectPeer;
          setDisconnectPeer(undefined);
          if (target !== undefined) {
            void apply(() => invokeQuery("remote:peer-disconnect", { deviceId: target.deviceId }));
          }
        }}
      />
      <ConfirmDialog
        open={removePeer !== undefined}
        onOpenChange={(open) => {
          if (!open) {
            setRemovePeer(undefined);
          }
        }}
        title={t("remote.peers.removeTitle")}
        description={t("remote.peers.removeBody")}
        tone="primary"
        confirmLabel={t("remote.peers.remove")}
        onConfirm={() => {
          const deviceId = removePeer;
          setRemovePeer(undefined);
          if (deviceId !== undefined) {
            void apply(() => invokeQuery("remote:peer-remove", { deviceId }));
          }
        }}
      />
    </div>
  );
}

// ---------- 我连的设备 ----------

/**
 * 本机：远程桌面要的系统权限（十一）。Mac 的屏幕录制、辅助功能只能本机的人自己在系统设置里打开；
 * Linux Wayland 只能看、每次要选共享哪块屏。Windows 不用，什么都不显示（除非注入用不了）。
 */
function DesktopPermissionsBlock(): ReactElement | null {
  const { t } = useTranslation();
  const [status, setStatus] = useState<RemoteDesktopPermissionsView | undefined>();
  useEffect(() => {
    const load = (): void => {
      void invokeQuery("remote:desktop-permissions", {}).then((settled) => {
        if (settled.status === "success") {
          setStatus(settled.data);
        }
      });
    };
    load();
    // 在系统设置里点开以后回来能看到变了
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, []);
  if (status === undefined) {
    return null;
  }
  const open = (kind: "screen" | "accessibility"): void => {
    void invokeQuery("remote:desktop-permission-open", { kind }).then((settled) => {
      if (settled.status === "success") {
        setStatus(settled.data);
      }
    });
  };
  const lines: ReactElement[] = [];
  if (status.platform === "darwin") {
    for (const kind of ["screen", "accessibility"] as const) {
      const granted =
        kind === "screen" ? status.screen === "granted" : status.accessibility === true;
      lines.push(
        <div key={kind} className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-fg">{t(`remote.desktopPermission.${kind}`)}</span>
          <Badge
            tone={granted ? "success" : "warning"}
            data-testid={`remote-desktop-permission-${kind}`}
          >
            {t(granted ? "remote.desktopPermission.granted" : "remote.desktopPermission.missing")}
          </Badge>
          {!granted ? (
            <Button size="sm" variant="secondary" onClick={() => open(kind)}>
              {t("remote.desktopPermission.open")}
            </Button>
          ) : null}
        </div>,
      );
    }
  }
  if (status.platform === "linux" && status.wayland === true) {
    lines.push(
      <p key="wayland" className="text-2xs text-warning-text">
        {t("remote.desktopPermission.wayland")}
      </p>,
    );
  } else if (!status.canInject) {
    lines.push(
      <p key="noInject" className="text-2xs text-warning-text">
        {t("remote.desktopPermission.noInject")}
      </p>,
    );
  }
  if (lines.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-col gap-1" data-testid="remote-desktop-permissions">
      <span className="text-xs font-medium text-fg">{t("remote.desktopPermission.title")}</span>
      {lines}
      {status.platform === "darwin" ? (
        <p className="text-2xs text-fg-subtle">{t("remote.desktopPermission.macHint")}</p>
      ) : null}
    </div>
  );
}

/** 「macOS · arm64」（八）。 */
function systemLabel(
  t: (key: string) => string,
  system: { readonly platform: string; readonly arch: string },
): string {
  return `${t(`remote.system.${system.platform}`)} · ${system.arch}`;
}

/** 地址的种类、来源（七-3）。 */
function addressLabel(
  t: (key: string) => string,
  address: { readonly kind: string; readonly source?: string },
): string {
  const kind = t(`remote.devices.route.${address.kind}`);
  return address.source === "manual" || address.source === "upnp"
    ? `${kind} · ${t(`remote.address.source.${address.source}`)}`
    : kind;
}

/** 地址写成 host:port（IPv6 加方括号）。 */
function hostPort(host: string, port: number): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

/**
 * 我连的电脑：走的哪条路、哪个地址、延迟；「重新选路」；
 * 展开看对方报的地址和上次每个地址试的结果（七-3 第 5 步）。
 */
function DeviceRoutePanel({
  device,
  onView,
}: {
  readonly device: RemoteDeviceView;
  readonly onView: (view: RemoteClientView) => void;
}): ReactElement {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const attempts = device.routeAttempts?.attempts ?? [];
  const lastOf = (host: string, port: number) =>
    [...attempts].reverse().find((a) => a.host === host && a.port === port);
  // 对方报的地址，加上试过但不在列表里的（配对时填的、中转）
  const rows: {
    readonly host: string;
    readonly port: number;
    readonly kind: string;
    readonly source?: string;
  }[] = [...(device.addresses ?? [])];
  for (const a of attempts) {
    if (!rows.some((r) => r.host === a.host && r.port === a.port)) {
      rows.push({ host: a.host, port: a.port, kind: a.kind });
    }
  }
  return (
    <div className="flex flex-col gap-1" data-testid={`remote-device-${device.deviceId}-routes`}>
      <div className="flex flex-wrap items-center gap-2 text-2xs text-fg-muted">
        {device.route !== undefined && device.routeHost !== undefined ? (
          <span data-testid={`remote-device-${device.deviceId}-route-detail`}>
            {t("remote.devices.routeDetail", {
              address:
                device.route === "relay"
                  ? t("remote.devices.viaRelay", { port: device.routePort })
                  : hostPort(device.routeHost, device.routePort ?? 0),
              connect: device.routeConnectMs ?? 0,
            })}
            {device.routeRttMs !== undefined
              ? ` · ${t("remote.devices.rtt", { ms: device.routeRttMs })}`
              : ""}
          </span>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          loading={busy}
          data-testid={`remote-device-${device.deviceId}-reroute`}
          onClick={() => {
            setBusy(true);
            void act<RemoteClientResult>(
              () => invokeQuery("remote:device-reroute", { deviceId: device.deviceId }),
              t("remote.saveFailed"),
            ).then((result) => {
              setBusy(false);
              if (result !== undefined) {
                onView(result.client);
              }
            });
          }}
        >
          {t("remote.devices.reroute")}
        </Button>
      </div>
      {rows.length > 0 ? (
        <details className="text-2xs text-fg-muted">
          <summary className="cursor-pointer select-none">
            {t("remote.devices.addresses", { count: rows.length })}
          </summary>
          <ul className="flex flex-col gap-0.5 pl-3 pt-1">
            {rows.map((row) => {
              const last = lastOf(row.host, row.port);
              return (
                <li key={`${row.host}|${row.port}`} className="flex flex-wrap gap-2">
                  <span className="text-fg">
                    {row.kind === "relay"
                      ? t("remote.devices.viaRelay", { port: row.port })
                      : hostPort(row.host, row.port)}
                  </span>
                  <span>{addressLabel(t, row)}</span>
                  {last === undefined ? (
                    <span>{t("remote.devices.notTried")}</span>
                  ) : last.ok ? (
                    <span className="text-success-text">
                      {t("remote.devices.tryOk", { ms: last.ms })}
                    </span>
                  ) : (
                    <span className="text-warning-text" title={last.error}>
                      {t("remote.devices.tryFailed", { ms: last.ms })}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          {device.routeAttempts !== undefined ? (
            <p className="pl-3 pt-1">
              {t("remote.devices.triedAt", {
                time: new Date(device.routeAttempts.at).toLocaleTimeString(),
              })}
            </p>
          ) : null}
        </details>
      ) : null}
    </div>
  );
}

/** 本机：UPnP 开口子的状态；没用 UPnP 时给手动设置路由器的说明（七-3 第 4 步）。 */
function UpnpStatus({ view }: { readonly view: RemoteHostView }): ReactElement {
  const { t } = useTranslation();
  const upnp = view.upnp;
  const port = view.listeningPort ?? view.port;
  const lan = view.addresses.find((a) => a.kind === "lan" && !a.host.includes(":"));
  const manual = (
    <p className="text-2xs text-fg-subtle" data-testid="remote-host-portmap-guide">
      {t("remote.host.public.manualGuide", {
        external: view.publicAccess.port ?? port,
        lan: lan?.host ?? t("remote.host.public.thisLanIp"),
        port,
      })}
    </p>
  );
  if (!view.publicAccess.upnp) {
    return manual;
  }
  if (upnp.state === "on") {
    return (
      <p className="text-2xs text-success-text" data-testid="remote-host-upnp-state">
        {t("remote.host.public.upnpOn", { host: upnp.externalHost, port: upnp.externalPort })}
      </p>
    );
  }
  if (upnp.state === "no-public") {
    return (
      <p className="text-2xs text-warning-text" data-testid="remote-host-upnp-state">
        {t("remote.host.public.upnpNoPublic", { host: upnp.externalHost })}
      </p>
    );
  }
  if (upnp.state === "error") {
    return (
      <>
        <p className="text-2xs text-warning-text" data-testid="remote-host-upnp-state">
          {t("remote.host.public.upnpError", { error: upnp.error })}
        </p>
        {manual}
      </>
    );
  }
  return (
    <p className="text-2xs text-fg-muted" data-testid="remote-host-upnp-state">
      {t("remote.host.public.upnpWorking")}
    </p>
  );
}

/** 本机：「允许从公网连接」、被封的来源地址（七-3）。 */
function PublicAccessBlock({
  view,
  busy,
  apply,
}: {
  readonly view: RemoteHostView;
  readonly busy: boolean;
  readonly apply: (run: () => ReturnType<typeof invokeQuery>) => Promise<void>;
}): ReactElement {
  const { t } = useTranslation();
  // 先按用户点的显示，结果回来再以结果为准（和「允许别的电脑连接」一样）
  const [publicShown, setPublicShown] = useState<boolean | undefined>();
  const [upnpShown, setUpnpShown] = useState<boolean | undefined>();
  const publicOn = publicShown ?? view.publicAccess.enabled;
  const [publicHost, setPublicHost] = useState(view.publicAccess.host ?? "");
  const [publicPort, setPublicPort] = useState(
    view.publicAccess.port !== undefined ? String(view.publicAccess.port) : "",
  );
  // 存好以后以存的为准（被拒时退回原来的）。正在输入的那个框不动：先存了地址、接着在填端口时，
  // 地址存好的结果回来不能把填了一半的端口清掉。
  useEffect(() => {
    const editing = document.activeElement?.getAttribute("data-testid");
    if (editing !== "remote-host-public-host") {
      setPublicHost(view.publicAccess.host ?? "");
    }
    if (editing !== "remote-host-public-port") {
      setPublicPort(view.publicAccess.port !== undefined ? String(view.publicAccess.port) : "");
    }
  }, [view.publicAccess.host, view.publicAccess.port]);
  const saveAddress = (): void => {
    const host = publicHost.trim();
    const port = publicPort.trim();
    if (
      host === (view.publicAccess.host ?? "") &&
      port === (view.publicAccess.port !== undefined ? String(view.publicAccess.port) : "")
    ) {
      return;
    }
    void apply(() =>
      invokeQuery("remote:set-public", {
        enabled: view.publicAccess.enabled,
        host,
        port: port === "" ? null : Number(port),
      }),
    );
  };
  return (
    <div className="flex flex-col gap-1" data-testid="remote-host-public-block">
      <label className="flex items-center gap-2 text-sm text-fg">
        <input
          type="checkbox"
          checked={publicOn}
          disabled={busy}
          data-testid="remote-host-public"
          onChange={(e) => {
            const enabled = e.target.checked;
            setPublicShown(enabled);
            void apply(() => invokeQuery("remote:set-public", { enabled })).then(() =>
              setPublicShown(undefined),
            );
          }}
        />
        {t("remote.host.public.enabled")}
      </label>
      <p className="text-2xs text-fg-subtle">{t("remote.host.public.hint")}</p>
      {publicOn ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              className="w-56"
              value={publicHost}
              placeholder={t("remote.host.public.hostPlaceholder")}
              aria-label={t("remote.host.public.host")}
              data-testid="remote-host-public-host"
              onChange={(e) => setPublicHost(e.target.value)}
              onBlur={saveAddress}
            />
            <Input
              className="w-28"
              value={publicPort}
              placeholder={t("remote.host.public.portPlaceholder", {
                port: view.listeningPort ?? view.port,
              })}
              aria-label={t("remote.host.public.port")}
              data-testid="remote-host-public-port"
              onChange={(e) => setPublicPort(e.target.value)}
              onBlur={saveAddress}
            />
          </div>
          <p className="text-2xs text-fg-subtle">{t("remote.host.public.addressHint")}</p>
          <label className="flex items-center gap-2 text-xs text-fg">
            <input
              type="checkbox"
              checked={upnpShown ?? view.publicAccess.upnp}
              disabled={busy}
              data-testid="remote-host-upnp"
              onChange={(e) => {
                const upnp = e.target.checked;
                setUpnpShown(upnp);
                void apply(() => invokeQuery("remote:set-public", { enabled: true, upnp })).then(
                  () => setUpnpShown(undefined),
                );
              }}
            />
            {t("remote.host.public.upnp")}
          </label>
          <UpnpStatus view={view} />
        </>
      ) : null}
      {view.blockedSources.length > 0 ? (
        <div className="flex flex-col gap-1" data-testid="remote-host-blocked">
          <span className="text-xs text-warning-text">
            {t("remote.host.public.blockedTitle", { count: view.blockedSources.length })}
          </span>
          {view.blockedSources.map((b) => (
            <div
              key={b.address}
              className="flex flex-wrap items-center gap-2 text-2xs text-fg-muted"
            >
              <span>
                {t("remote.host.public.blocked", {
                  address: b.address,
                  fails: b.fails,
                  until: new Date(b.until).toLocaleTimeString(),
                })}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                data-testid={`remote-host-unblock-${b.address}`}
                onClick={() =>
                  void apply(() => invokeQuery("remote:unblock-source", { address: b.address }))
                }
              >
                {t("remote.host.public.unblock")}
              </Button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function stateTone(state: RemoteDeviceView["state"]): "success" | "warning" | "danger" | "neutral" {
  switch (state) {
    case "online":
      return "success";
    case "connecting":
      return "warning";
    case "key-mismatch":
    case "denied":
      return "danger";
    default:
      return "neutral";
  }
}

/** A 端：对方给本机开的一个开关。关着的可以请对方打开（每次打开设置页只请一次，免得反复点）。 */
function SwitchLine({
  device,
  name,
}: {
  readonly device: RemoteDeviceView;
  readonly name: "transfer" | "mirror" | "desktop";
}): ReactElement {
  const { t } = useTranslation();
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const on = device.switches?.[name] === true;
  return (
    <p
      className="flex flex-wrap items-center gap-2 pl-3 text-xs text-fg-muted"
      data-testid={`remote-device-${device.deviceId}-switch-${name}`}
      data-on={on ? "true" : "false"}
    >
      {t(on ? "remote.devices.switchOn" : "remote.devices.switchOff", {
        name: t(`remote.peers.switch.${name}`),
      })}
      {!on ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={state !== "idle" || device.state !== "online"}
          data-testid={`remote-device-${device.deviceId}-switch-${name}-request`}
          onClick={() => {
            setState("sending");
            void invokeQuery("remote:switch-request", { deviceId: device.deviceId, name }).then(
              (settled) => {
                if (settled.status === "success" && settled.data.ok) {
                  setState("sent");
                  return;
                }
                setState("idle");
                toast.error(
                  settled.status === "error"
                    ? settled.error.message
                    : (settled.data.error ?? t("remote.saveFailed")),
                );
              },
            );
          }}
        >
          {state === "sent"
            ? t("remote.devices.switchRequested")
            : t("remote.devices.switchRequest")}
        </Button>
      ) : null}
    </p>
  );
}

function AddDeviceForm({
  onPaired,
}: {
  readonly onPaired: (view: RemoteClientView) => void;
}): ReactElement {
  const { t } = useTranslation();
  const [found, setFound] = useState<readonly RemoteFoundView[] | undefined>();
  const [searching, setSearching] = useState(false);
  const [host, setHost] = useState("");
  const [port, setPort] = useState("47210");
  const [probe, setProbe] = useState<{ hostKey: string; fingerprint: string } | undefined>();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  // 经云服务器：填对方在服务器上的端口（对方设置 → 远程 → 云服务器里看得到）
  const [viaRelay, setViaRelay] = useState(false);
  const [relayPort, setRelayPort] = useState("");

  const search = async (): Promise<void> => {
    setSearching(true);
    const settled = await invokeQuery("remote:discover");
    setSearching(false);
    if (settled.status === "error") {
      toast.error(settled.error.message);
      return;
    }
    setFound(settled.data.found);
  };

  const check = async (address: string, portText: string): Promise<void> => {
    setProbe(undefined);
    setBusy(true);
    const settled = await invokeQuery("remote:probe", {
      host: address.trim() === "" ? "relay" : address.trim(),
      port: Number(portText) || 47210,
      ...(viaRelay ? { viaRelayPort: Number(relayPort) } : {}),
    });
    setBusy(false);
    if (settled.status === "error") {
      toast.error(settled.error.message);
      return;
    }
    if (
      !settled.data.ok ||
      settled.data.hostKey === undefined ||
      settled.data.fingerprint === undefined
    ) {
      toast.error(settled.data.error ?? t("remote.add.probeFailed"));
      return;
    }
    setProbe({ hostKey: settled.data.hostKey, fingerprint: settled.data.fingerprint });
  };

  const pair = async (): Promise<void> => {
    if (probe === undefined) {
      return;
    }
    setBusy(true);
    const result = await act<RemoteClientResult>(
      () =>
        invokeQuery("remote:pair", {
          host: host.trim() === "" ? "relay" : host.trim(),
          port: Number(port) || 47210,
          code: code.trim(),
          hostKey: probe.hostKey,
          ...(viaRelay ? { viaRelayPort: Number(relayPort) } : {}),
        }),
      t("remote.add.pairFailed"),
    );
    setBusy(false);
    if (result?.ok === true) {
      toast.success(t("remote.add.paired"));
      setProbe(undefined);
      setCode("");
      onPaired(result.client);
    }
  };

  return (
    <div
      className="flex flex-col gap-2 rounded-sm border border-border p-2"
      data-testid="remote-add"
    >
      <span className="text-xs font-medium text-fg">{t("remote.add.title")}</span>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          loading={searching}
          data-testid="remote-discover"
          onClick={() => void search()}
        >
          <Search aria-hidden size={14} />
          {t("remote.add.discover")}
        </Button>
        {found !== undefined && found.length === 0 ? (
          <span className="text-xs text-fg-muted">{t("remote.add.noneFound")}</span>
        ) : null}
      </div>
      {found?.map((item) => (
        <div
          key={item.deviceId}
          className="flex flex-wrap items-center gap-2"
          data-testid="remote-found"
        >
          <span className="text-sm text-fg">{item.name}</span>
          <span className="text-2xs text-fg-subtle">
            {item.host}:{item.port} ·{" "}
            {t("remote.host.fingerprint", { fp: shortFp(item.fingerprint) })}
          </span>
          {item.known ? <Badge tone="neutral">{t("remote.add.known")}</Badge> : null}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setHost(item.host);
              setPort(String(item.port));
              void check(item.host, String(item.port));
            }}
          >
            {t("remote.add.use")}
          </Button>
        </div>
      ))}
      <label className="flex items-center gap-2 text-xs text-fg">
        <input
          type="checkbox"
          checked={viaRelay}
          data-testid="remote-add-via-relay"
          onChange={(e) => {
            setViaRelay(e.target.checked);
            setProbe(undefined);
          }}
        />
        {t("remote.add.viaRelay")}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        {viaRelay ? (
          <Input
            className="w-48"
            placeholder={t("remote.add.relayPort")}
            value={relayPort}
            data-testid="remote-add-relay-port"
            onChange={(e) => {
              setRelayPort(e.target.value.replace(/\D/g, ""));
              setProbe(undefined);
            }}
          />
        ) : (
          <>
            <Input
              className="w-48"
              placeholder={t("remote.add.host")}
              value={host}
              data-testid="remote-add-host"
              onChange={(e) => {
                setHost(e.target.value);
                setProbe(undefined);
              }}
            />
            <Input
              className="w-24"
              value={port}
              aria-label={t("remote.host.port")}
              data-testid="remote-add-port"
              onChange={(e) => {
                setPort(e.target.value);
                setProbe(undefined);
              }}
            />
          </>
        )}
        <Button
          size="sm"
          variant="secondary"
          disabled={(viaRelay ? relayPort.trim() === "" : host.trim() === "") || busy}
          loading={busy && probe === undefined}
          data-testid="remote-add-check"
          onClick={() => void check(host, port)}
        >
          {t("remote.add.check")}
        </Button>
      </div>
      {probe !== undefined ? (
        <div className="flex flex-col gap-2" data-testid="remote-add-confirm">
          <p className="text-xs text-fg">
            {t("remote.add.confirmFingerprint", { fp: shortFp(probe.fingerprint) })}
          </p>
          <p className="break-all text-2xs text-fg-subtle" data-testid="remote-add-fingerprint">
            {probe.fingerprint}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              className="w-32 font-mono"
              placeholder={t("remote.add.code")}
              value={code}
              maxLength={6}
              data-testid="remote-add-code"
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
            />
            <Button
              size="sm"
              variant="primary"
              disabled={code.length !== 6 || busy}
              loading={busy}
              data-testid="remote-add-pair"
              onClick={() => void pair()}
            >
              {t("remote.add.pair")}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ShareMount({
  device,
  share,
  projects,
  onDone,
}: {
  readonly device: RemoteDeviceView;
  readonly share: RemotePeerShareView;
  readonly projects: readonly ProjectRegistryEntry[];
  readonly onDone: (view: RemoteClientView) => void;
}): ReactElement {
  const { t } = useTranslation();
  const [projectId, setProjectId] = useState("");
  const [label, setLabel] = useState(`${device.name}-${share.name}`.slice(0, 24));
  return (
    <div
      className="flex flex-wrap items-center gap-2 pl-3"
      data-testid={`remote-device-share-${share.projectId}`}
    >
      <span className="min-w-24 text-xs text-fg">{share.name}</span>
      <span className="text-2xs text-fg-subtle">
        {t("remote.shares.upTo", { level: t(`workbench.permission.level.${share.maxPermission}`) })}
        {" · "}
        {t(`remote.shell.${share.shell}`)}
      </span>
      {projects.length === 0 ? (
        <span
          className="text-xs text-fg-muted"
          data-testid={`remote-mount-none-${share.projectId}`}
        >
          {t("remote.workspaces.noFreeProject")}
        </span>
      ) : (
        <>
          <select
            className={cn(inputVariants({}), "w-44 cursor-pointer")}
            value={projectId}
            aria-label={t("remote.workspaces.pickProject")}
            data-testid={`remote-mount-project-${share.projectId}`}
            onChange={(e) => setProjectId(e.target.value)}
          >
            <option value="">{t("remote.workspaces.pickProject")}</option>
            {projects.map((p) => (
              <option key={String(p.id)} value={String(p.id)}>
                {p.name}
              </option>
            ))}
          </select>
          <Input
            className="w-40"
            value={label}
            aria-label={t("remote.workspaces.label")}
            data-testid={`remote-mount-label-${share.projectId}`}
            onChange={(e) => setLabel(e.target.value)}
          />
          <Button
            size="sm"
            variant="secondary"
            disabled={projectId === "" || label.trim() === ""}
            data-testid={`remote-mount-add-${share.projectId}`}
            onClick={() =>
              void act<RemoteClientResult>(
                () =>
                  invokeQuery("remote:workspace-add", {
                    projectId,
                    deviceId: device.deviceId,
                    remoteProjectId: share.projectId,
                    label,
                  }),
                t("remote.saveFailed"),
              ).then((result) => {
                if (result?.ok === true) {
                  setProjectId("");
                  onDone(result.client);
                }
              })
            }
          >
            {t("remote.workspaces.mount")}
          </Button>
        </>
      )}
    </div>
  );
}

function MyDevicesPanel(): ReactElement {
  const { t } = useTranslation();
  const projects = useProjects();
  const [view, setView] = useState<RemoteClientView | undefined>();
  const [refreshing, setRefreshing] = useState(false);
  const [removeDevice, setRemoveDevice] = useState<string | undefined>();

  const refresh = useCallback(async (): Promise<void> => {
    setRefreshing(true);
    const settled = await invokeQuery("remote:refresh");
    setRefreshing(false);
    if (settled.status === "success") {
      setView(settled.data);
    } else {
      toast.error(settled.error.message);
    }
  }, []);

  useEffect(() => {
    const load = (): void => {
      void invokeQuery("remote:client-view").then((settled) => {
        if (settled.status === "success") {
          setView(settled.data);
        }
      });
    };
    load();
    void refresh();
    // 在线状态会变（对方关了、断网了），开着这页时隔几秒看一次本机记的状态（不连网）。
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  if (view === undefined) {
    return <InlineLoading />;
  }
  return (
    <div
      className="flex flex-col gap-3 rounded-md border border-border bg-surface p-3"
      data-testid="remote-devices"
    >
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium text-fg">{t("remote.devices.title")}</span>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          loading={refreshing}
          aria-label={t("remote.devices.refresh")}
          data-testid="remote-devices-refresh"
          onClick={() => void refresh()}
        >
          <RefreshCw aria-hidden size={14} />
        </Button>
      </div>
      <p className="text-2xs text-fg-subtle">{t("remote.devices.hint")}</p>
      {view.devices.map((device) => (
        <div
          key={device.deviceId}
          className="flex flex-col gap-1 rounded-sm border border-border p-2"
          data-testid={`remote-device-${device.deviceId}`}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-fg">{device.name}</span>
            <span className="text-2xs text-fg-subtle">
              {device.host}:{device.port} ·{" "}
              {t("remote.host.fingerprint", { fp: shortFp(device.fingerprint) })}
            </span>
            <Badge
              tone={stateTone(device.state)}
              data-testid={`remote-device-${device.deviceId}-state`}
            >
              {t(`remote.state.${device.state}`)}
            </Badge>
            {device.system !== undefined ? (
              <Badge tone="neutral" data-testid={`remote-device-${device.deviceId}-system`}>
                {systemLabel(t, device.system)}
              </Badge>
            ) : null}
            {device.route !== undefined ? (
              <Badge tone="neutral" data-testid={`remote-device-${device.deviceId}-route`}>
                {t(`remote.devices.route.${device.route}`)}
              </Badge>
            ) : null}
            {device.paused === true ? (
              <Badge tone="warning">{t("remote.devices.paused")}</Badge>
            ) : null}
            {device.peerDisconnected === true ? (
              <>
                <Badge tone="warning" data-testid={`remote-device-${device.deviceId}-disconnected`}>
                  {t("remote.devices.peerDisconnected")}
                </Badge>
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid={`remote-device-${device.deviceId}-reconnect`}
                  onClick={() =>
                    void act<RemoteClientResult>(
                      () => invokeQuery("remote:device-reconnect", { deviceId: device.deviceId }),
                      t("remote.saveFailed"),
                    ).then((result) => {
                      if (result !== undefined) {
                        setView(result.client);
                      }
                    })
                  }
                >
                  {t("remote.devices.reconnect")}
                </Button>
              </>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              data-testid={`remote-device-${device.deviceId}-remove`}
              onClick={() => setRemoveDevice(device.deviceId)}
            >
              {t("remote.devices.remove")}
            </Button>
          </div>
          {device.error !== undefined && device.state !== "online" ? (
            <p className="text-2xs text-danger-text">{device.error}</p>
          ) : null}
          <DeviceRoutePanel device={device} onView={setView} />
          {device.missingRequired !== undefined ? (
            <p
              className="text-2xs text-danger-text"
              data-testid={`remote-device-${device.deviceId}-missing`}
            >
              {t(
                device.missingRequired.side === "peer"
                  ? "remote.devices.missingPeer"
                  : "remote.devices.missingSelf",
                { features: device.missingRequired.features.join(t("remote.featureSep")) },
              )}
            </p>
          ) : null}
          {device.shares?.map((share) => {
            const mounted = view.workspaces.find(
              (w) => w.deviceId === device.deviceId && w.remoteProjectId === share.projectId,
            );
            return mounted !== undefined ? (
              <p
                key={share.projectId}
                className="pl-3 text-xs text-fg-muted"
                data-testid={`remote-device-share-${share.projectId}-mounted`}
              >
                {t("remote.workspaces.mountedTo", {
                  remote: share.name,
                  project: mounted.projectName,
                })}
              </p>
            ) : (
              <ShareMount
                key={share.projectId}
                device={device}
                share={share}
                projects={projects.filter(
                  (p) => !view.workspaces.some((w) => w.projectId === String(p.id)),
                )}
                onDone={setView}
              />
            );
          })}
          {device.shares !== undefined && device.shares.length === 0 ? (
            <p className="pl-3 text-2xs text-fg-muted">{t("remote.devices.noShares")}</p>
          ) : null}
          {/* §4.5：对方给本机开的开关，本机只能看、能「请求打开」（进对方的远程面板，不弹窗） */}
          {device.switches !== undefined && device.features?.includes("transfer") === true ? (
            <SwitchLine device={device} name="transfer" />
          ) : null}
          {device.switches !== undefined && device.features?.includes("mirror") === true ? (
            <SwitchLine device={device} name="mirror" />
          ) : null}
          {device.switches !== undefined && device.features?.includes("desktop") === true ? (
            <SwitchLine device={device} name="desktop" />
          ) : null}
          {device.switches?.desktop === true && device.features?.includes("desktop") === true ? (
            <div className="pl-3">
              <Button
                size="sm"
                variant="secondary"
                data-testid={`remote-device-${device.deviceId}-desktop-open`}
                onClick={() =>
                  void act<RemoteClientResult>(
                    () => invokeQuery("remote:desktop-open", { deviceId: device.deviceId }),
                    t("remote.saveFailed"),
                  )
                }
              >
                {t("remote.devices.openDesktop")}
              </Button>
            </div>
          ) : null}
        </div>
      ))}
      <AddDeviceForm onPaired={setView} />
      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-fg">{t("remote.workspaces.title")}</span>
        <p className="text-2xs text-fg-subtle">{t("remote.workspaces.hint")}</p>
        {view.workspaces.length === 0 ? (
          <p className="text-xs text-fg-muted">{t("remote.workspaces.empty")}</p>
        ) : null}
        {view.workspaces.map((w) => (
          <div
            key={w.id}
            className="flex flex-wrap items-center gap-2"
            data-testid={`remote-workspace-${w.label}`}
          >
            <Badge tone="primary">{w.label}</Badge>
            <span className="text-xs text-fg">
              {t("remote.workspaces.line", {
                project: w.projectName,
                device: w.deviceName,
                remote: w.remoteProjectName ?? w.remoteProjectId,
              })}
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                void act<RemoteClientResult>(
                  () => invokeQuery("remote:workspace-remove", { id: w.id }),
                  t("remote.saveFailed"),
                ).then((result) => {
                  if (result !== undefined) {
                    setView(result.client);
                  }
                })
              }
            >
              {t("remote.workspaces.remove")}
            </Button>
            {w.mirror !== undefined ? (
              <p
                className="basis-full pl-2 text-2xs text-fg-muted"
                data-testid={`remote-workspace-${w.label}-mirror`}
              >
                {t("remote.workspaces.mirror", {
                  dir: w.mirror.dir,
                  files: w.mirror.files,
                  when:
                    w.mirror.lastSyncAt !== undefined
                      ? new Date(w.mirror.lastSyncAt).toLocaleString()
                      : t("remote.workspaces.mirrorNever"),
                })}
                {w.mirror.error !== undefined ? ` · ${w.mirror.error}` : ""}
              </p>
            ) : null}
          </div>
        ))}
      </div>
      <ConfirmDialog
        open={removeDevice !== undefined}
        onOpenChange={(open) => {
          if (!open) {
            setRemoveDevice(undefined);
          }
        }}
        title={t("remote.devices.removeTitle")}
        description={t("remote.devices.removeBody")}
        tone="primary"
        confirmLabel={t("remote.devices.remove")}
        onConfirm={() => {
          const deviceId = removeDevice;
          setRemoveDevice(undefined);
          if (deviceId !== undefined) {
            void act<RemoteClientResult>(
              () => invokeQuery("remote:device-remove", { deviceId }),
              t("remote.saveFailed"),
            ).then((result) => {
              if (result !== undefined) {
                setView(result.client);
              }
            });
          }
        }}
      />
    </div>
  );
}

// ---------- 云服务器中转 ----------

function RelayPanel(): ReactElement {
  const { t } = useTranslation();
  const [view, setView] = useState<RemoteRelayView | undefined>();
  const [host, setHost] = useState("");
  const [port, setPort] = useState("22");
  const [user, setUser] = useState("ffpane");
  const [listenPort, setListenPort] = useState("");
  const [probe, setProbe] = useState<{ hostKey: string; fingerprint: string } | undefined>();
  const [script, setScript] = useState<string | undefined>();
  const [publishShown, setPublishShown] = useState<boolean | undefined>();
  const [busy, setBusy] = useState(false);

  const fill = useCallback((next: RemoteRelayView): void => {
    setView(next);
    setHost(next.host ?? "");
    setPort(String(next.port));
    setUser(next.user);
    setListenPort(String(next.listenPort));
  }, []);

  useEffect(() => {
    void invokeQuery("remote:relay-view").then((settled) => {
      if (settled.status === "success") {
        fill(settled.data);
      }
    });
    const timer = setInterval(() => {
      void invokeQuery("remote:relay-view").then((settled) => {
        if (settled.status === "success") {
          setView(settled.data);
        }
      });
    }, 3000);
    return () => clearInterval(timer);
  }, [fill]);

  const save = async (publish: boolean): Promise<void> => {
    setBusy(true);
    const settled = await invokeQuery("remote:relay-set", {
      host,
      port: Number(port),
      user,
      publish,
      listenPort: Number(listenPort),
    });
    setBusy(false);
    if (settled.status === "error") {
      toast.error(settled.error.message);
      return;
    }
    if (!settled.data.ok) {
      toast.error(settled.data.error ?? t("remote.saveFailed"));
    }
    fill(settled.data.relay);
  };

  const check = async (): Promise<void> => {
    setBusy(true);
    const settled = await invokeQuery("remote:relay-probe");
    setBusy(false);
    if (settled.status === "error" || !settled.data.ok || settled.data.hostKey === undefined) {
      toast.error(
        settled.status === "error"
          ? settled.error.message
          : (settled.data.error ?? t("remote.add.probeFailed")),
      );
      return;
    }
    setProbe({ hostKey: settled.data.hostKey, fingerprint: settled.data.fingerprint ?? "" });
  };

  const trust = async (): Promise<void> => {
    if (probe === undefined) {
      return;
    }
    const settled = await invokeQuery("remote:relay-trust", { hostKey: probe.hostKey });
    if (settled.status === "success") {
      setProbe(undefined);
      fill(settled.data.relay);
    }
  };

  const showScript = async (): Promise<void> => {
    const settled = await invokeQuery("remote:relay-script");
    if (settled.status === "success") {
      setScript(settled.data.script);
      try {
        await navigator.clipboard.writeText(settled.data.script);
        toast.success(t("remote.relay.scriptCopied"));
      } catch {
        // 复制不了就只显示
      }
    }
  };

  if (view === undefined) {
    return <InlineLoading />;
  }
  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border bg-surface p-3"
      data-testid="remote-relay"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-fg">{t("remote.relay.title")}</span>
        <Badge
          tone={view.state === "online" ? "success" : view.state === "error" ? "danger" : "neutral"}
          data-testid="remote-relay-state"
        >
          {t(`remote.relay.state.${view.state}`)}
        </Badge>
      </div>
      <p className="text-2xs text-fg-subtle">{t("remote.relay.hint")}</p>
      {view.error !== undefined ? <p className="text-2xs text-danger-text">{view.error}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="w-56"
          placeholder={t("remote.relay.host")}
          value={host}
          data-testid="remote-relay-host"
          onChange={(e) => setHost(e.target.value)}
        />
        <Input
          className="w-20"
          value={port}
          aria-label={t("remote.relay.port")}
          data-testid="remote-relay-port"
          onChange={(e) => setPort(e.target.value)}
        />
        <Input
          className="w-28"
          value={user}
          aria-label={t("remote.relay.user")}
          data-testid="remote-relay-user"
          onChange={(e) => setUser(e.target.value)}
        />
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          data-testid="remote-relay-save"
          onClick={() => void save(view.publish)}
        >
          {t("remote.relay.save")}
        </Button>
      </div>
      {view.host !== undefined ? (
        view.fingerprint !== undefined ? (
          <p className="text-2xs text-fg-muted" data-testid="remote-relay-fingerprint">
            {t("remote.relay.trusted", { fp: shortFp(view.fingerprint) })}
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void check()}>
              {t("remote.relay.check")}
            </Button>
            {probe !== undefined ? (
              <>
                <span className="break-all text-2xs text-fg">
                  {t("remote.relay.confirm", { fp: probe.fingerprint })}
                </span>
                <Button size="sm" variant="primary" onClick={() => void trust()}>
                  {t("remote.relay.trust")}
                </Button>
              </>
            ) : null}
          </div>
        )
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-xs text-fg">
          <input
            type="checkbox"
            checked={publishShown ?? view.publish}
            data-testid="remote-relay-publish"
            onChange={(e) => {
              const next = e.target.checked;
              // 先按用户点的显示，保存完以结果为准
              setPublishShown(next);
              void save(next).then(() => setPublishShown(undefined));
            }}
          />
          {t("remote.relay.publish")}
        </label>
        <Input
          className="w-24"
          value={listenPort}
          aria-label={t("remote.relay.listenPort")}
          data-testid="remote-relay-listen-port"
          onChange={(e) => setListenPort(e.target.value)}
          onBlur={() => {
            if (listenPort !== String(view.listenPort)) {
              void save(view.publish);
            }
          }}
        />
        <span className="text-2xs text-fg-subtle">
          {t("remote.relay.listenPortHint", { port: view.listenPort })}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="ghost"
          data-testid="remote-relay-script"
          onClick={() => void showScript()}
        >
          {t("remote.relay.script")}
        </Button>
        <span className="text-2xs text-fg-subtle">{t("remote.relay.scriptHint")}</span>
      </div>
      {script !== undefined ? (
        <pre className="max-h-48 overflow-auto rounded-sm bg-surface-sunken p-2 text-2xs text-fg">
          {script}
        </pre>
      ) : null}
    </div>
  );
}

// ---------- 审计日志 ----------

function AuditPanel(): ReactElement {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<readonly RemoteAuditEntryView[] | undefined>();
  const load = useCallback(async (): Promise<void> => {
    const settled = await invokeQuery("remote:audit-list");
    if (settled.status === "success") {
      setEntries(settled.data.entries);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border bg-surface p-3"
      data-testid="remote-audit"
    >
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium text-fg">{t("remote.audit.title")}</span>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={t("remote.devices.refresh")}
          onClick={() => void load()}
        >
          <RefreshCw aria-hidden size={14} />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          data-testid="remote-audit-clear"
          onClick={() =>
            void invokeQuery("remote:audit-clear").then(() => {
              void load();
            })
          }
        >
          {t("remote.audit.clear")}
        </Button>
      </div>
      <p className="text-2xs text-fg-subtle">{t("remote.audit.hint")}</p>
      {entries === undefined ? (
        <InlineLoading />
      ) : entries.length === 0 ? (
        <p className="text-xs text-fg-muted">{t("remote.audit.empty")}</p>
      ) : (
        <div
          className="max-h-64 overflow-auto font-mono text-2xs text-fg-muted"
          data-testid="remote-audit-list"
        >
          {entries.map((e, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 日志只读、不重排，同一毫秒可能有多条
            <div key={`${e.at}-${i}`} className={e.ok ? "" : "text-danger-text"}>
              {new Date(e.at).toLocaleString()} · {t(`remote.audit.side.${e.side}`)} ·{" "}
              {e.deviceName ?? e.deviceId ?? ""} ·{" "}
              {e.by === "owner" ? t("remote.audit.owner") : (e.windowTitle ?? "")} · {e.op}
              {e.command !== undefined ? ` · ${e.command}` : ""}
              {e.path !== undefined ? ` · ${e.path}` : ""}
              {e.exitCode !== undefined ? ` · exit ${e.exitCode}` : ""}
              {e.error !== undefined ? ` · ${e.error}` : ""}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function RemoteSection(): ReactElement {
  const { t } = useTranslation();
  const [sessionsOpen, setSessionsOpen] = useState(false);
  return (
    <section className="flex flex-col gap-3" data-testid="settings-remote">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-medium text-fg">{t("remote.title")}</h2>
        <Button
          size="sm"
          variant="secondary"
          data-testid="remote-open-sessions"
          onClick={() => setSessionsOpen(true)}
        >
          {t("remote.session.open")}
        </Button>
      </div>
      <RemoteSessionsDialog open={sessionsOpen} onOpenChange={setSessionsOpen} />
      <p className="text-xs text-fg-muted">{t("remote.intro")}</p>
      <ThisDevicePanel />
      <MyDevicesPanel />
      <RelayPanel />
      <AuditPanel />
    </section>
  );
}
