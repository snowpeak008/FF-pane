/**
 * 远程主机：B 端处理 A 发来的请求。每次现读配置：电脑被移除、项目被收回、改了上限都立即生效。
 * 第一期只有 hello；会话和文件操作（第二期）由注入的执行器处理。
 */

import { minPermissionLevel, type WorkbenchPermissionLevel } from "@ff-pane/shared";
import type { AuditLogger } from "./audit";
import type { HostAddress } from "./host-addresses";
import type { HostConfig, PairedPeer, RemoteShare } from "./host-config";
import {
  isPosixShell,
  peerShares,
  sameFeatures,
  sameFeatureVersions,
  switchOn,
} from "./host-config";
import type { ConnectionOrigin } from "./host-server";
import type { MsgLedger } from "./msg-ledger";
import {
  agreeFeatures,
  DEFAULT_LOCAL_FEATURES,
  type FeatureVersionsWire,
  featureFields,
  isMirrorRequest,
  isRecipeRequest,
  isTransferRequest,
  type LocalFeatures,
  localSystemInfo,
  type MirrorRequest,
  MUTATING_OPS,
  missingRequiredMessage,
  OP_FEATURE,
  parseFeatureVersions,
  REMOTE_SWITCH_NAMES,
  type RecipeRequest,
  type RemoteRequest,
  type RemoteResponse,
  type RemoteSystemInfo,
  remoteError,
  type TransferRequest,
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
  /** 本机能被连到的地址（七-3 第 2 步，打招呼时报给对方）。 */
  readonly addresses?: () => readonly HostAddress[];
  /** 记下对方报的系统（八，只在内存里，界面上显示）。 */
  readonly notePeerSystem?: (deviceId: string, system: RemoteSystemInfo) => void;
  readonly audit?: AuditLogger;
  readonly now: () => number;
  /** 本机会的功能（设计 §5.10）；缺省是这个版本的全部功能。 */
  readonly features?: () => LocalFeatures;
  /** 记下这台电脑打招呼报的功能（undefined = 没报，当 2.1.x）。 */
  /** 管理记录同步（§6）：A 同步过来的任务账本、线程、说明存到本机项目的 .ffpane/remote/ 下。 */
  readonly records?: (
    peer: PairedPeer,
    project: SharedProject,
    request: Extract<RemoteRequest, { op: `records.${string}` }>,
  ) => Promise<RemoteResponse>;
  /** A 那边的人点了「重新连接」：清掉「主人断开了」（§4.4）。 */
  readonly clearDisconnected?: (deviceId: string) => Promise<void>;
  /** 传文件（§8）：收件区、分块、B→A 取文件。transfer.place 不走这里，走执行器（和写文件一样）。 */
  readonly transfer?: (
    approved: ApprovedRequest,
    request: Exclude<TransferRequest, { op: "transfer.place" }>,
  ) => Promise<RemoteResponse>;
  /** 存代码（§6.3）：镜像的文件清单、取文件。开关在这里先查过。 */
  readonly mirror?: (approved: ApprovedRequest, request: MirrorRequest) => Promise<RemoteResponse>;
  /** 做法（§9.2）：列、按做法跑、查、停。档位在里面核对（跑、停要可改+跑命令）。 */
  readonly recipe?: (approved: ApprovedRequest, request: RecipeRequest) => Promise<RemoteResponse>;
  /** A 请 B 的主人打开开关（§4.5）：记进远程面板，不弹窗。 */
  readonly requestSwitch?: (
    peer: PairedPeer,
    name: (typeof REMOTE_SWITCH_NAMES)[number],
    by: string | undefined,
  ) => Promise<void>;
  /** 消息账（§7）：带编号的消息只执行一次、能按编号查。 */
  readonly ledger?: Pick<MsgLedger, "run" | "status">;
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

/** B 的主人断开了（回给 A 和 A 的 AI 看）。 */
export const DISCONNECTED_BY_OWNER =
  "对方（B 的主人）断开了连接：要你这边的人在 FF-pane 的设置 → 远程里点「重新连接」，AI 不能自己连回去";

/** 多久以内同一条命令再跑算「刚跑过」（只提醒，照样执行）。 */
const RECENT_COMMAND_MS = 5 * 60 * 1000;

export function createHostHandler(deps: HostHandlerDeps) {
  const recentCommands = new Map<string, { readonly command: string; readonly at: number }>();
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
    // §4.4：B 的主人断开了这台。只有 A 那边的人点了「重新连接」的 hello 能连回来，别的一律拒绝。
    if (peer.disconnectedAt !== undefined) {
      if (request.op === "hello" && request.manualReconnect === true) {
        await deps.clearDisconnected?.(peer.deviceId);
      } else {
        return remoteError("disconnected", DISCONNECTED_BY_OWNER);
      }
    }
    if (request.op === "hello") {
      if (request.system !== undefined) {
        deps.notePeerSystem?.(peer.deviceId, request.system);
      }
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
        // B 给这台电脑开的开关（§4.5）：A 那边看得到，关着的可以「请求打开」
        switches: Object.fromEntries(
          REMOTE_SWITCH_NAMES.map((name) => [name, switchOn(peer, name)]),
        ),
        ...featureFields(local),
        ...(deps.relayPort?.() !== undefined ? { relayPort: deps.relayPort() } : {}),
        ...(deps.addresses !== undefined ? { addresses: deps.addresses() } : {}),
        system: localSystemInfo(),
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
    // 八：A 不会 shell.posix（2.5.0 及以前）会把 zsh / bash 当成 PowerShell 写命令，不给它跑
    if (
      isPosixShell(share.shell) &&
      (request.op === "shell.exec" ||
        request.op === "shell.poll" ||
        request.op === "shell.interrupt") &&
      !agreement.shared.includes("shell.posix")
    ) {
      audit(false, "A 太旧，不会 zsh / bash");
      return remoteError(
        "unsupported",
        `对方（B）的这个项目用 ${share.shell} 跑命令，本机（A）的 FF-pane 太旧，会把它当成 PowerShell：先更新本机的 FF-pane。看文件、写文件照常能用`,
      );
    }
    // 管理记录同步（§6）：不是执行者的操作，不受档位和暂停管；带编号的只执行一次。
    if (
      request.op === "records.put" ||
      request.op === "records.append" ||
      request.op === "records.state" ||
      request.op === "records.done" ||
      request.op === "records.notes" ||
      request.op === "records.notes-ack"
    ) {
      const records = deps.records;
      if (records === undefined) {
        return remoteError("unsupported", "对方的 FF-pane 不收管理记录");
      }
      const msgId = "msgId" in request ? request.msgId : undefined;
      return msgId !== undefined && deps.ledger !== undefined
        ? deps.ledger.run(`${peer.deviceId}|${msgId}`, () => records(peer, project, request))
        : records(peer, project, request);
    }
    // 按编号查（§7.2）：只读，由消息账回。
    if (request.op === "msg.status") {
      if (deps.ledger === undefined) {
        return remoteError("unsupported", "对方的 FF-pane 没有消息账");
      }
      // 消息账按电脑分开：一台 A 查不到、也重放不了另一台 A 的消息
      const entry = deps.ledger.status(`${peer.deviceId}|${request.msgId}`);
      return entry === undefined
        ? {
            ok: true,
            msgId: request.msgId,
            state: "unknown",
            note: "B 没收到过这条消息（或者已经超过 24 小时）：可以当它没执行",
          }
        : {
            ok: true,
            msgId: request.msgId,
            state: entry.state,
            at: entry.at,
            ...(entry.response !== undefined ? { result: entry.response } : {}),
          };
    }
    // A 请 B 的主人打开开关（§4.5）：只记下来，B 的主人在远程面板里看到，自己决定。
    if (request.op === "switch.request") {
      if (switchOn(peer, request.name)) {
        return { ok: true, already: true };
      }
      await deps.requestSwitch?.(peer, request.name, request.caller.windowTitle);
      audit(true);
      return { ok: true, requested: true };
    }
    const approved: ApprovedRequest = {
      peer,
      share,
      project,
      permission: minPermissionLevel(request.caller.permission, share.maxPermission),
      origin,
    };
    // 传文件（§8）：B 的主人没开这台电脑的「传文件」开关就一律不收、不给。关掉开关正在传的也马上停。
    if (isTransferRequest(request)) {
      if (!switchOn(peer, "transfer")) {
        audit(false, "传文件开关关着");
        return remoteError(
          "denied",
          "对方（B 的主人）没给这台电脑开「传文件」：要传就请对方在 FF-pane 的设置 → 远程里打开（可以在传输栏里点「请求打开」，请求会出现在对方的远程面板里）",
        );
      }
      const quiet = request.op === "transfer.state" || request.op === "transfer.cancel";
      if (!quiet && deps.isPaused(peer.deviceId)) {
        audit(false, "暂停中");
        return remoteError("paused", "对方（B 的主人）暂停了远程操作，等对方恢复后再传");
      }
      if (request.op !== "transfer.place") {
        if (deps.transfer === undefined) {
          return remoteError("unsupported", "对方的 FF-pane 不收文件");
        }
        return deps.transfer(approved, request);
      }
    }
    // 存代码（§6.3）：B 的主人没开「存代码」就不给（A 收到拒绝会把本机的镜像删掉）。只读，暂停时照常。
    if (isMirrorRequest(request)) {
      if (!switchOn(peer, "mirror")) {
        return remoteError(
          "denied",
          "对方（B 的主人）没给这台电脑开「存代码」，本机不能留对方项目的镜像",
        );
      }
      return deps.mirror === undefined
        ? remoteError("unsupported", "对方的 FF-pane 不给镜像")
        : deps.mirror(approved, request);
    }
    // 做法（§9.2）：暂停时不能起、不能停（停也算动手）；列、查照常。带编号的只执行一次。
    if (isRecipeRequest(request)) {
      if (
        (request.op === "recipe.run" ||
          request.op === "recipe.stop" ||
          request.op === "recipe.capture") &&
        deps.isPaused(peer.deviceId)
      ) {
        audit(false, "暂停中");
        return remoteError("paused", "对方（B 的主人）暂停了远程操作，等对方恢复后再试");
      }
      const recipe = deps.recipe;
      if (recipe === undefined) {
        return remoteError("unsupported", "对方的 FF-pane 没有做法");
      }
      const msgId = "msgId" in request ? request.msgId : undefined;
      const response =
        msgId !== undefined && deps.ledger !== undefined && MUTATING_OPS.has(request.op)
          ? await deps.ledger.run(`${peer.deviceId}|${msgId}`, () => recipe(approved, request))
          : await recipe(approved, request);
      return withNotes(response, deps.takeNotes?.(peer.deviceId) ?? []);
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
    const execute = deps.execute;
    const run = async (): Promise<RemoteResponse> => {
      const notes: string[] = [];
      if (request.op === "shell.exec") {
        // §7.2：AI 自己又调了一次同样的命令，算新编号，照样执行，但提醒它刚跑过。
        const key = `${peer.deviceId}|${request.projectId}`;
        const last = recentCommands.get(key);
        const at = deps.now();
        if (
          last !== undefined &&
          last.command === request.command &&
          at - last.at < RECENT_COMMAND_MS
        ) {
          notes.push(
            `这条命令 ${Math.max(1, Math.round((at - last.at) / 1000))} 秒前刚在这里跑过（那是另一条消息），这次照样执行了`,
          );
        }
        recentCommands.set(key, { command: request.command, at });
      }
      const response = await execute(approved, request);
      return withNotes(response, notes);
    };
    // §7：会改东西、带编号的消息，同一个编号只执行一次。
    const msgId = "msgId" in request ? request.msgId : undefined;
    const response =
      msgId !== undefined && deps.ledger !== undefined && MUTATING_OPS.has(request.op)
        ? await deps.ledger.run(`${peer.deviceId}|${msgId}`, run)
        : await run();
    return withNotes(response, deps.takeNotes?.(peer.deviceId) ?? []);
  };
}
