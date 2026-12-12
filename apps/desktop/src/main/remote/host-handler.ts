/**
 * 远程主机：B 端处理 A 发来的请求。每次现读配置：电脑被移除、项目被收回、改了上限都立即生效。
 * 第一期只有 hello；会话和文件操作（第二期）由注入的执行器处理。
 */

import { minPermissionLevel, type WorkbenchPermissionLevel } from "@ff-pane/shared";
import type { AuditLogger } from "./audit";
import type { HostConfig, PairedPeer, RemoteShare } from "./host-config";
import { peerShares, sameFeatures, sameFeatureVersions } from "./host-config";
import type { ConnectionOrigin } from "./host-server";
import {
  agreeFeatures,
  DEFAULT_LOCAL_FEATURES,
  type FeatureVersionsWire,
  featureFields,
  type LocalFeatures,
  missingRequiredMessage,
  OP_FEATURE,
  parseFeatureVersions,
  type RemoteRequest,
  type RemoteResponse,
  remoteError,
} from "./protocol";

export interface SharedProject {
  readonly id: string;
  readonly name: string;
  readonly rootPath: string;
}

/** 一个已核准的操作：哪台电脑、哪个项目、有效档。 */
export interface ApprovedRequest {
  readonly peer: PairedPeer;
  readonly share: RemoteShare;
  readonly project: SharedProject;
  /** min（A 报的档，B 的上限）。 */
  readonly permission: WorkbenchPermissionLevel;
  readonly origin: ConnectionOrigin;
}

/** 第二期接上：命令会话和文件操作。没接时这些操作回「还没开放」。 */
export type HostExecutor = (
  approved: ApprovedRequest,
  request: Exclude<RemoteRequest, { op: "hello" }>,
) => Promise<RemoteResponse>;

export interface HostHandlerDeps {
  readonly readConfig: () => Promise<HostConfig>;
  readonly updatePeerName: (deviceId: string, name: string) => Promise<void>;
  readonly listProjects: () => Promise<readonly SharedProject[]>;
  readonly self: () => { readonly deviceId: string; readonly name: string };
  /** B 的主人点了暂停（对这台电脑）。 */
  readonly isPaused: (deviceId: string) => boolean;
  /** 给这台电脑攒着的提示（比如 B 的主人手动执行过的命令），取一次清一次。 */
  readonly takeNotes?: (deviceId: string) => readonly string[];
  readonly execute?: HostExecutor;
  /** 本机经云服务器接受连接时在服务器上开的端口（告诉对方，第四期）。 */
  readonly relayPort?: () => number | undefined;
  readonly audit?: AuditLogger;
  readonly now: () => number;
  /** 本机会的功能（设计 §5.10）；缺省是这个版本的全部功能。 */
  readonly features?: () => LocalFeatures;
  /** 记下这台电脑打招呼报的功能（undefined = 没报，当 2.1.x）。 */
  readonly updatePeerFeatures?: (
    deviceId: string,
    features: readonly string[] | undefined,
    featureVersions?: FeatureVersionsWire,
  ) => Promise<void>;
}

function withNotes(response: RemoteResponse, notes: readonly string[]): RemoteResponse {
  if (notes.length === 0) {
    return response;
  }
  return { ...response, notes: [...(response.notes ?? []), ...notes] } as RemoteResponse;
}

export function createHostHandler(deps: HostHandlerDeps) {
  return async (
    peerAtLogin: PairedPeer,
    request: RemoteRequest,
    origin: ConnectionOrigin,
  ): Promise<RemoteResponse> => {
    const config = await deps.readConfig();
    const peer = config.peers.find((p) => p.deviceId === peerAtLogin.deviceId);
    if (peer === undefined || peer.publicKey !== peerAtLogin.publicKey) {
      return remoteError("denied", "这台电脑已经被对方移除");
    }
    const local = deps.features?.() ?? DEFAULT_LOCAL_FEATURES;
    if (request.op === "hello") {
      if (request.name.trim() !== "" && request.name !== peer.name) {
        await deps.updatePeerName(peer.deviceId, request.name);
      }
      if (
        !sameFeatures(request.features, peer.features) ||
        !sameFeatureVersions(request.featureVersions, peer.featureVersions)
      ) {
        await deps.updatePeerFeatures?.(peer.deviceId, request.features, request.featureVersions);
      }
      const projects = await deps.listProjects();
      const names = new Map(projects.map((p) => [p.id, p.name]));
      const self = deps.self();
      return {
        ok: true,
        deviceId: self.deviceId,
        name: self.name,
        paused: deps.isPaused(peer.deviceId),
        ...featureFields(local),
        ...(deps.relayPort?.() !== undefined ? { relayPort: deps.relayPort() } : {}),
        shares: peerShares(config, peer)
          .filter((s) => names.has(s.projectId))
          .map((s) => ({
            projectId: s.projectId,
            name: names.get(s.projectId),
            maxPermission: s.maxPermission,
            shell: s.shell,
          })),
      };
    }
    const audit = (ok: boolean, error?: string): void => {
      void deps.audit?.({
        at: deps.now(),
        side: "host",
        deviceId: peer.deviceId,
        deviceName: peer.name,
        ...(request.caller.windowId !== undefined ? { windowId: request.caller.windowId } : {}),
        ...(request.caller.windowTitle !== undefined
          ? { windowTitle: request.caller.windowTitle }
          : {}),
        by: "remote",
        projectId: request.projectId,
        op: request.op,
        ...(request.op === "shell.exec" ? { command: request.command } : {}),
        ...("path" in request ? { path: request.path } : {}),
        ok,
        ...(error !== undefined ? { error } : {}),
      });
    };
    // 功能兼容：只做两边都会的（这台电脑上次报的功能，没报过当 2.1.x）；缺必需功能就不做。
    // 回复是给 A 看的，所以缺的说成「本机（A）缺少对方（B）要求的功能」。
    const agreement = agreeFeatures(
      local,
      peer.features,
      undefined,
      parseFeatureVersions(peer.featureVersions),
    );
    const missing = missingRequiredMessage({
      ...agreement,
      peerMissing: [],
      selfMissing: agreement.peerMissing,
    });
    if (missing !== undefined) {
      audit(false, missing);
      return remoteError("missing-required", missing);
    }
    if (!agreement.shared.includes(OP_FEATURE[request.op])) {
      audit(false, "没有这项操作");
      return remoteError("unsupported", "这个工作区没有这项操作");
    }
    const share = peerShares(config, peer).find((s) => s.projectId === request.projectId);
    const project = (await deps.listProjects()).find((p) => p.id === request.projectId);
    if (share === undefined || project === undefined) {
      audit(false, "没开放这个项目");
      return remoteError("no-project", "对方没给这台电脑开放这个项目（或者已经收回）");
    }
    // 暂停时拦执行和写；看会话记录、读文件、列目录照常。
    const readOnlyOp =
      request.op === "session.read" || request.op === "fs.read" || request.op === "fs.list";
    if (!readOnlyOp && deps.isPaused(peer.deviceId)) {
      audit(false, "暂停中");
      return withNotes(
        remoteError("paused", "对方（B 的主人）暂停了远程操作，等对方恢复后再试"),
        deps.takeNotes?.(peer.deviceId) ?? [],
      );
    }
    if (deps.execute === undefined) {
      audit(false, "还没开放");
      return remoteError("failed", "对方的 FF-pane 还不支持这个操作");
    }
    const approved: ApprovedRequest = {
      peer,
      share,
      project,
      permission: minPermissionLevel(request.caller.permission, share.maxPermission),
      origin,
    };
    const response = await deps.execute(approved, request);
    return withNotes(response, deps.takeNotes?.(peer.deviceId) ?? []);
  };
}
