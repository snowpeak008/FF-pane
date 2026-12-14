/**
 * 远程主机：主进程里的总接线（R1.5–R1.8）。
 *
 * 一个 FF-pane 同时可以是 B（开着「允许连接」，内置 SSH 服务在听）和 A（连别的设备）。
 * 配置文件、身份、连接池、配对码、暂停状态都在这里；IPC 处理在 remote-main.ts。
 */

import { stat } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import type {
  RemoteClientView,
  RemoteDeviceView,
  RemoteFoundView,
  RemoteHostView,
  RemoteInboxView,
  RemoteMissingRequiredView,
  RemotePeerShareView,
  RemoteRecipeRunView,
  RemoteRecipeView,
  RemoteRecordsView,
  RemoteRelayView,
  RemoteSwitchesView,
  RemoteTransferView,
} from "../../shared-ipc/contracts";
import { type AuditLogger, auditFile, createAuditLogger, readAuditEntries } from "./audit";
import {
  type ConnectTarget,
  type LocalIdentity,
  openConnection,
  pairWithDevice,
  probeHostKey,
  RemoteDevicePool,
} from "./client";
import {
  addWorkspace,
  type ClientConfig,
  clientConfigFile,
  type KnownDevice,
  readClientConfig,
  withDevice,
  withDeviceAddresses,
  withDeviceName,
  withDeviceRelayPort,
  withoutDevice,
  withoutWorkspace,
  writeClientConfig,
} from "./client-config";
import { DesktopHost, type DesktopHostDeps } from "./desktop-host";
import {
  DESKTOP_INPUT_COMMAND,
  DESKTOP_VIDEO_COMMAND,
  type DesktopStreamKind,
  encodeStreamHello,
} from "./desktop-protocol";
import {
  type DiscoveryResponder,
  discoverDevices,
  discoveryPort,
  startDiscoveryResponder,
} from "./discovery";
import {
  type HostAddress,
  localAddresses,
  parseHostAddresses,
  sameAddresses,
} from "./host-addresses";
import {
  type HostConfig,
  hostConfigFile,
  isDeviceId,
  isRemoteShell,
  type PairedPeer,
  type PublicAccess,
  projectOwner,
  publicEnabled,
  type RemoteShare,
  readHostConfig,
  remoteShellsFor,
  withEnabled,
  withoutPeer,
  withoutShare,
  withoutSwitchRequest,
  withPeer,
  withPeerDisconnected,
  withPeerFeatures,
  withPeerName,
  withPeerProjects,
  withPeerSwitch,
  withPort,
  withPublicAccess,
  withRecipes,
  withShare,
  withSwitchRequest,
  writeHostConfig,
} from "./host-config";
import {
  type ApprovedRequest,
  createHostHandler,
  DISCONNECTED_BY_OWNER,
  type HostExecutor,
  type SharedProject,
} from "./host-handler";
import { type HostServerHandle, startHostServer } from "./host-server";
import type { HostSessions } from "./host-sessions";
import {
  type DeviceIdentity,
  fingerprintOf,
  identityFile,
  type KeyVault,
  loadOrCreateIdentity,
  renameIdentity,
} from "./identity";
import {
  checkInterruptions,
  decisionOf,
  howText,
  INTERRUPT_CHOICES,
  type InterruptBridge,
  type InterruptHow,
  InterruptionBook,
} from "./interruptions";
import { MirrorSyncer, mirrorManifest, mirrorReadable } from "./mirror";
import { MsgLedger } from "./msg-ledger";
import { type NetworkWatch, watchNetwork } from "./network-watch";
import { PairingCodes } from "./pairing";
import {
  agreeFeatures,
  DEFAULT_LOCAL_FEATURES,
  type FeatureAgreement,
  featureFields,
  type LocalFeatures,
  localSystemInfo,
  missingRequiredMessage,
  OP_FEATURE,
  opsForFeatures,
  parseFeatureList,
  parseFeatureVersions,
  parseSystemInfo,
  type RecipeRequest,
  type RemoteCaller,
  type RemoteRequest,
  type RemoteResponse,
  type RemoteSwitchName,
  type RemoteSystemInfo,
  remoteError,
} from "./protocol";
import { RecipeRunner, type RecipeRunView } from "./recipe-runner";
import { findRecipe, RECIPE_TEMPLATES, type Recipe, recipeError } from "./recipes";
import {
  ackOwnerNotes,
  addOwnerNote,
  appendRecords,
  findRecordsFolder,
  listOwnerNotes,
  listRecordsFolders,
  markRecordsSynced,
  putRecordsChunk,
  type RecordsResult,
  recordsRoot,
  recordsSizes,
} from "./records-store";
import { RecordsSyncer } from "./records-sync";
import { readRemoteRecords } from "./records-view";
import {
  openRelayTunnel,
  probeRelayHostKey,
  type RelayConfig,
  RelayPublisher,
  readRelayConfig,
  relayConfigFile,
  relayReady,
  relayServerScript,
  writeRelayConfig,
} from "./relay";
import { newMsgId, ReadHashes, sendReliably } from "./reliable";
import type { RemoteToolDeps, RemoteWorkspaceInfo } from "./remote-tool";
import { checkRequestAuth, newPairSecret, type RequestAuth } from "./rolling-key";
import {
  type PickedRoute,
  pickRoute,
  type RouteAttempt,
  type RouteCandidate,
  RouteConnectError,
  type RouteKind,
  routeRank,
  routeTiers,
} from "./route-picker";
import { SourceGuard } from "./source-guard";
import type { Client, ClientChannel } from "./ssh2-lib";
import { createTransferHost, TransferQuota, transferQuotaFile } from "./transfer-host";
import { type TransferRecord, TransferRunner } from "./transfer-runner";
import { cancelInbox, chunkSha, listInbox, readFileChunk } from "./transfer-store";
import { type SsdpAnswer, UpnpMapper } from "./upnp";
import type { CaptureWindow } from "./window-capture";

/** 只经云服务器连的设备，局域网地址处填这个。 */
export const RELAY_ONLY_HOST = "relay";
/** 走的不是局域网时，隔多久试一次更好的路（七-3）。 */
export const ROUTE_UPGRADE_MS = 2 * 60 * 1000;
/** 本机网络变了以后，打招呼等多久没回就算这条连接不通了。 */
export const NETWORK_CHECK_TIMEOUT_MS = 5000;

/** 一台设备这次走的路（七-3）。 */
interface RouteInfo {
  readonly kind: RouteKind;
  readonly host: string;
  readonly port: number;
  /** 连上花了多久。 */
  readonly connectMs: number;
  /** 打招呼来回多久（延迟）。 */
  readonly rttMs?: number;
  readonly at: number;
}

export interface RemoteServiceOptions {
  readonly globalRoot: string;
  readonly vault: KeyVault;
  readonly listProjects: () => Promise<readonly SharedProject[]>;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  /** 测试用：绑定地址（默认所有网卡）。 */
  readonly bindHost?: string;
  readonly discoveryPort?: number;
  /** 界面要刷新时（连上、断开、配对成功）。 */
  readonly onChanged?: () => void;
  /** 本机会的功能（设计 §5.10）；缺省是这个版本的全部功能。e2e 用它假装旧版本。 */
  readonly features?: LocalFeatures;
  /** 弱网重发前等多久（§7）；测试用短的。 */
  readonly retryDelays?: readonly number[];
  /** 传文件断网暂停后多久再试（毫秒，测试用）。 */
  readonly transferRetryMs?: number;
  /** 传文件一块多大（字节，测试用）。 */
  readonly transferChunkBytes?: number;
  /** 代码镜像多久同步一次（毫秒，测试用）。 */
  readonly mirrorIntervalMs?: number;
  /** AI 起的做法多久查一次（毫秒，测试用）。 */
  readonly recipeWatchMs?: number;
  /** 七-3：每层等多久算不通、多久试一次更好的路、多久看一次本机网络（毫秒，测试用）。 */
  readonly routeTimeouts?: Partial<Record<RouteKind, number>>;
  readonly routeUpgradeMs?: number;
  readonly networkPollMs?: number;
  /** 不让屏幕熄灭（Electron 的 powerSaveBlocker；十）。没给就不管。 */
  readonly powerBlocker?: { readonly start: () => number; readonly stop: (id: number) => void };
  /** 远程桌面 B 端的截屏、注入（十第 2、4 步；测试里换成假的）。 */
  readonly desktopDeps?: Pick<DesktopHostDeps, "screens" | "attachVideo" | "attachInput">;
  /** 截窗口给 AI 看（十二，§9.4）：按做法里写的标题截一个窗口。没给就不能截。 */
  readonly captureWindow?: CaptureWindow;
  /** 测试用：怎么找路由器（UPnP）。 */
  readonly upnpDiscover?: () => Promise<readonly SsdpAnswer[]>;
  /** 做法怎么起进程、查内存（测试用）。 */
  readonly recipeRunner?: Partial<
    Pick<
      ConstructorParameters<typeof RecipeRunner>[0],
      "spawnProcess" | "killTree" | "freeMemory" | "watchMs" | "minuteMs"
    >
  >;
}

/** A 端：对方的主人断开了（§4.4）。 */
export const PEER_DISCONNECTED_MESSAGE =
  "对方（B 的主人）断开了连接：要你这边的人在 FF-pane 的设置 → 远程里点「重新连接」，AI 不能自己连回去";

/** 七-1 以前配对的，没有共享密钥（§4.3）。 */
export const OLD_PAIRING_MESSAGE =
  "这两台电脑是旧版 FF-pane 配对的，没有共享密钥：在对方的 FF-pane 上生成配对码，在本机设置 → 远程 → 添加设备里用这个码重新配对一次";

/** 重新配对时对方认得这台电脑、没用上配对码（§4.3）。 */
export const ALREADY_KNOWN_MESSAGE =
  "对方已经认得这台电脑，这次没用上配对码：要重新配对，先在对方 FF-pane 的「已配对的电脑」里移除这台，再生成配对码";

interface HelloInfo {
  readonly name: string;
  readonly paused: boolean;
  readonly shares: readonly RemotePeerShareView[];
  /** 两边商量好的功能。 */
  readonly agreement: FeatureAgreement;
  /** 对方给本机开的开关（§4.5）；对方没报就没有。 */
  readonly switches?: RemoteSwitchesView;
  /** 对方的系统和芯片（八）；旧版不报。 */
  readonly system?: RemoteSystemInfo;
}

function peerSystemField(system: RemoteSystemInfo | undefined): {
  readonly system?: RemoteSystemInfo;
} {
  return system !== undefined ? { system } : {};
}

function parseSwitchesView(raw: unknown): RemoteSwitchesView | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  return {
    transfer: r["transfer"] === true,
    mirror: r["mirror"] === true,
    desktop: r["desktop"] === true,
  };
}

/** 必需功能缺了给界面的结构（界面自己按语言写字）。 */
function missingView(agreement: FeatureAgreement): RemoteMissingRequiredView | undefined {
  if (agreement.peerMissing.length > 0) {
    return { side: "peer", features: agreement.peerMissing };
  }
  if (agreement.selfMissing.length > 0) {
    return { side: "self", features: agreement.selfMissing };
  }
  return undefined;
}

function serialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => undefined);
    return next;
  };
}

function parseShares(raw: unknown): RemotePeerShareView[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: RemotePeerShareView[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const r = item as Record<string, unknown>;
    if (typeof r["projectId"] === "string" && typeof r["name"] === "string") {
      out.push({
        projectId: r["projectId"],
        name: r["name"].slice(0, 200),
        maxPermission:
          r["maxPermission"] === "edit" ||
          r["maxPermission"] === "edit-exec" ||
          r["maxPermission"] === "yolo"
            ? r["maxPermission"]
            : "read-only",
        shell: isRemoteShell(r["shell"]) ? r["shell"] : "powershell",
      });
    }
  }
  return out;
}

export class RemoteService {
  private identity: DeviceIdentity | undefined;
  private server: HostServerHandle | undefined;
  private serverError: string | undefined;
  /** 「允许从公网连接」和公网地址（七-3）：每次读写 B 的配置时记下，连接进来、打招呼时同步查。 */
  private publicAccess: PublicAccess | undefined;
  private get publicAllowed(): boolean {
    return this.publicAccess?.enabled === true;
  }
  /** 按来源地址防乱试（七-3）：只在内存里，B 重启就清掉。 */
  private readonly guard = new SourceGuard(() => this.now());
  /** 远程桌面 B 端（十）：谁在看、两条通道。 */
  readonly desktop: DesktopHost;
  /** 远程桌面 A 端的窗口（十第 3 步，要 Electron，由 remote-main 接上）。 */
  private desktopViewers: { show(deviceId: string): Promise<void>; closeAll(): void } | undefined;
  /** 开着「远控电脑」时不让屏幕熄灭、不让睡眠（§14.6）。 */
  private powerBlockId: number | undefined;
  /** 配对过的电脑打招呼时报的系统（八，只在内存里）。 */
  private readonly peerSystems = new Map<string, RemoteSystemInfo>();
  /** UPnP 端口映射（七-3 第 4 步），B 的主人打开才用。在构造函数里建（要用 options）。 */
  private readonly upnp: UpnpMapper;
  private responder: DiscoveryResponder | undefined;
  private readonly pairing: PairingCodes;
  private readonly paused = new Set<string>();
  private readonly notes = new Map<string, string[]>();
  private readonly hellos = new Map<string, HelloInfo>();
  /** 共享密钥（§4.3）：B 端按配对的电脑、A 端按设备，从系统加密存储读出来后记在内存里。 */
  private readonly peerSecrets = new Map<string, string>();
  private readonly deviceSecrets = new Map<string, string>();
  /** B 端消息账（§7）：带编号的消息只执行一次，重启后也认得。 */
  private ledger: MsgLedger | undefined;
  /** A 端：消息序号、每个（设备、项目）下次从第几行取输出、每台设备最后在线的时间。 */
  private msgSeq = 0;
  private readonly pollFrom = new Map<string, number>();
  /** A 端：每个窗口读到的每个远程文件的样子（§15.2：写的时候自动带上）。 */
  private readonly readHashes = new ReadHashes();
  private readonly lastOnline = new Map<string, number>();
  private readonly lastState = new Map<string, string>();
  /** A 端：人手动停了 AI 起的命令以后的来回确认（§15）。 */
  private readonly interruptions: InterruptionBook;
  private interruptBridge: InterruptBridge | undefined;
  /** A 端：每个（设备、对方项目）上正在跑的命令是哪个 AI 窗口起的（人起的不记）。 */
  private readonly aiRunning = new Map<
    string,
    {
      readonly windowId: string;
      readonly windowTitle: string;
      readonly command: string;
      readonly at: number;
    }
  >();

  setInterruptBridge(bridge: InterruptBridge): void {
    this.interruptBridge = bridge;
    // 上次没定完的（A 重启了，请用户决定的那件事只在内存里）：重新请用户决定
    void this.reissueDecisions().catch(() => undefined);
  }

  private async reissueDecisions(): Promise<void> {
    const bridge = this.interruptBridge;
    if (bridge === undefined) {
      return;
    }
    for (const item of await this.interruptions.pending()) {
      const what = `执行者「${item.windowTitle}」${item.taskTitle !== undefined ? `在任务「${item.taskTitle}」里` : ""}在 ${item.deviceName} 上起的「${item.command.slice(0, 120)}」`;
      const decisionId = await bridge
        .requestDecision({
          projectId: item.projectId,
          question: `${what}${item.how === undefined ? "被你停了" : howText(item.how)}，接下来怎么办？`,
          options: INTERRUPT_CHOICES,
          onAnswer: (choice) => {
            void this.interruptions.decide(item.id, decisionOf(choice));
          },
        })
        .catch(() => undefined);
      if (decisionId !== undefined) {
        await this.interruptions.setDecisionId(item.id, decisionId);
      }
    }
  }

  /** A 端：B 的主人留言送到管理者那里（工作台起来以后接上，§6.4）。 */
  private ownerNoteDelivery:
    | ((input: {
        readonly projectId: string;
        readonly text: string;
        readonly deviceName: string;
      }) => Promise<{ readonly ok: boolean }>)
    | undefined;

  setOwnerNoteDelivery(
    deliver: (input: {
      readonly projectId: string;
      readonly text: string;
      readonly deviceName: string;
    }) => Promise<{ readonly ok: boolean }>,
  ): void {
    this.ownerNoteDelivery = deliver;
  }

  /** A 端：把管理记录同步到 B（§6），每 5 秒一轮。 */
  private readonly recordsSyncer: RecordsSyncer;
  private recordsTimer: NodeJS.Timeout | undefined;
  /** A 端：对方的主人断开了的设备（§4.4）。在这边的人点「重新连接」之前不再连。 */
  private readonly peerDisconnected = new Set<string>();
  private readonly features: LocalFeatures;
  /** 连接断过、要重新打招呼的设备。 */
  private readonly staleHellos = new Set<string>();
  private readonly hostQueue = serialQueue();
  private readonly clientQueue = serialQueue();
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  readonly pool: RemoteDevicePool;
  readonly audit: AuditLogger;
  private executor: HostExecutor | undefined;
  /** A 端：后台传文件（§8）。 */
  readonly transfers: TransferRunner;
  /** B 端：按做法跑的程序（§9.2）。 */
  readonly recipeRunner: RecipeRunner;
  /** A 端：对方项目的代码镜像（§6.3）。 */
  readonly mirrors: MirrorSyncer;
  /** A 端：AI 窗口在 B 上按做法起的、还没跑完的（§15.2：被外部结束、窗口被关时要知道是谁的）。 */
  private readonly recipeWatch = new Map<
    string,
    {
      readonly deviceId: string;
      readonly remoteProjectId: string;
      readonly windowId: string;
      readonly windowTitle: string;
      readonly recipeName: string;
      readonly startedAt: number;
    }
  >();
  private readonly recipeSettled = new Set<string>();
  private recipeWatchTimer: NodeJS.Timeout | undefined;
  private mirrorTimer: NodeJS.Timeout | undefined;
  private readonly transferQuota: TransferQuota;

  constructor(private readonly options: RemoteServiceOptions) {
    this.features = options.features ?? DEFAULT_LOCAL_FEATURES;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((message) => console.log(`[remote] ${message}`));
    this.pairing = new PairingCodes(this.now);
    this.audit = createAuditLogger(auditFile(options.globalRoot));
    this.interruptions = new InterruptionBook(
      join(options.globalRoot, "remote", "interruptions.json"),
    );
    this.recordsSyncer = new RecordsSyncer({
      targets: () => this.recordsTargets(),
      canSync: (deviceId) =>
        !this.peerDisconnected.has(deviceId) &&
        // 还没打过招呼的先让它试（request 里会先打招呼）；打过招呼的要两边都会 records.sync
        (this.hellos.get(deviceId)?.agreement.shared.includes("records.sync") ?? true),
      request: (deviceId, request) => this.request(deviceId, request),
      manifestDir: join(options.globalRoot, "remote", "records-sync"),
      now: this.now,
      log: this.log,
      deliverNote: async (input) => {
        const deliver = this.ownerNoteDelivery;
        if (deliver === undefined) {
          return false;
        }
        const result = await deliver(input);
        return result.ok;
      },
    });
    this.transferQuota = new TransferQuota(transferQuotaFile(options.globalRoot), this.now);
    this.mirrors = new MirrorSyncer({
      root: join(options.globalRoot, "remote", "mirror"),
      targets: () => this.mirrorTargets(),
      request: (deviceId, request, timeoutMs) => this.request(deviceId, request, timeoutMs),
      now: this.now,
      log: this.log,
      ...(options.onChanged !== undefined ? { onChanged: options.onChanged } : {}),
    });
    this.recipeRunner = new RecipeRunner({
      now: this.now,
      log: this.log,
      desktopInUse: () => this.desktopInUse(),
      ...(options.recipeRunner ?? {}),
      onProtectedTouched: async ({ projectId, recipeId, runId, changed }) => {
        await this.updateHost((c) =>
          withRecipes(c, projectId, (list) =>
            list.map((r) =>
              r.id === recipeId ? { ...r, needsReview: { at: this.now(), runId, changed } } : r,
            ),
          ),
        );
        this.options.onChanged?.();
      },
      ...(options.onChanged !== undefined ? { onChanged: options.onChanged } : {}),
    });
    this.transfers = new TransferRunner({
      file: join(options.globalRoot, "remote", "transfers.json"),
      request: (deviceId, request, timeoutMs) => this.request(deviceId, request, timeoutMs),
      projectRoot: async (projectId) =>
        (await this.options.listProjects()).find((p) => p.id === projectId)?.rootPath,
      deviceName: async (deviceId) =>
        (await readClientConfig(this.clientFile)).devices.find((d) => d.deviceId === deviceId)
          ?.name ?? deviceId,
      now: this.now,
      log: this.log,
      ...(options.onChanged !== undefined ? { onChanged: options.onChanged } : {}),
      ...(options.transferRetryMs !== undefined ? { retryMs: options.transferRetryMs } : {}),
      ...(options.transferChunkBytes !== undefined
        ? { chunkBytes: options.transferChunkBytes }
        : {}),
    });
    this.pool = new RemoteDevicePool({
      identity: () => {
        const me = this.me();
        return { deviceId: me.deviceId, privateKey: me.privateKey };
      },
      now: this.now,
      secretOf: (deviceId) => this.deviceSecret(deviceId),
      onStatus: (deviceId, status) => {
        // 最后在线的时间：连上时、从在线掉下来时记一下（对方离线时告诉 AI 是几分钟前）。
        const before = this.lastState.get(deviceId);
        this.lastState.set(deviceId, status.state);
        if (status.state === "online" || before === "online") {
          this.lastOnline.set(deviceId, this.now());
        }
        // 断过的连接，对方可能换了版本：下次用之前重新打招呼，重新商量功能。
        if (status.state !== "online") {
          this.staleHellos.add(deviceId);
          this.recordsSyncer?.invalidate(deviceId);
        }
        this.options.onChanged?.();
      },
      open: (device, identity) => this.openDevice(device, identity),
      // 打招呼来回多久，当作这条路的延迟（七-3）
      onRoundTrip: (deviceId, request, ms) => {
        const route = this.routes.get(deviceId);
        if (request.op === "hello" && route !== undefined) {
          this.routes.set(deviceId, { ...route, rttMs: ms });
        }
      },
    });
    this.desktop = new DesktopHost({
      now: () => this.now(),
      checkAuth: async (deviceId, auth) => {
        if (auth === undefined) {
          return "远程桌面要带滚动密钥：两边要重新配对一次";
        }
        const secret = await this.peerSecret(deviceId);
        if (secret === undefined) {
          return OLD_PAIRING_MESSAGE;
        }
        const check = checkRequestAuth(secret, auth, this.now(), 0);
        return check.ok ? undefined : check.error;
      },
      allowed: async (peer) => {
        const current = (await readHostConfig(this.hostFile)).peers.find(
          (p) => p.deviceId === peer.deviceId,
        );
        if (current === undefined || current.publicKey !== peer.publicKey) {
          return "这台电脑已经被对方移除";
        }
        if (current.disconnectedAt !== undefined) {
          return DISCONNECTED_BY_OWNER;
        }
        if (!this.peerAgreement(current).shared.includes("desktop")) {
          return "两边的 FF-pane 有一边不会远程桌面，要先更新";
        }
        if (current.switches?.desktop !== true) {
          return "对方（B 的主人）没给这台电脑开「远控电脑」：请对方在 FF-pane 的设置 → 远程里打开（可以点「请求打开」）";
        }
        return undefined;
      },
      audit: (peer, event) => {
        void this.audit({
          at: this.now(),
          side: "host",
          deviceId: peer.deviceId,
          deviceName: peer.name,
          by: "remote",
          op: event === "start" ? "desktop.start" : "desktop.end",
          ok: true,
        });
      },
      onChanged: () => this.options.onChanged?.(),
      ...(options.desktopDeps?.screens !== undefined
        ? { screens: options.desktopDeps.screens }
        : {}),
      ...(options.desktopDeps?.attachVideo !== undefined
        ? { attachVideo: options.desktopDeps.attachVideo }
        : {}),
      ...(options.desktopDeps?.attachInput !== undefined
        ? { attachInput: options.desktopDeps.attachInput }
        : {}),
    });
    this.upnp = new UpnpMapper({
      log: (message) => this.log(message),
      onState: () => this.options.onChanged?.(),
      ...(options.upnpDiscover !== undefined ? { discover: options.upnpDiscover } : {}),
    });
    this.publisher = new RelayPublisher({
      config: () => this.readRelay(),
      privateKey: () => this.me().privateKey,
      accept: (stream) => {
        if (this.server !== undefined) {
          this.server.injectSocket(stream);
        } else {
          stream.destroy();
        }
      },
      log: this.log,
      onState: () => this.options.onChanged?.(),
    });
  }

  // ---------- 第四期：云服务器中转 ----------

  private readonly publisher: RelayPublisher;
  private publishedPort: number | undefined;
  /** 每台设备这次走的是哪条路（七-3：哪层、哪个地址、连上花了多久、打招呼来回多久）。 */
  private readonly routes = new Map<string, RouteInfo>();
  /** 每台设备上次选路时每个地址试的结果（设备面板里展开看）。 */
  private readonly routeAttempts = new Map<
    string,
    { readonly at: number; readonly attempts: readonly RouteAttempt[] }
  >();
  /** 正在试更好的路的设备（同一台不同时试两次）。 */
  private readonly upgrading = new Set<string>();
  private routeTimer: NodeJS.Timeout | undefined;
  private networkWatch: NetworkWatch | undefined;

  private get relayFile(): string {
    return relayConfigFile(this.options.globalRoot);
  }

  readRelay(): Promise<RelayConfig> {
    return readRelayConfig(this.relayFile, this.me().deviceId);
  }

  async updateRelay(fn: (config: RelayConfig) => RelayConfig): Promise<RelayConfig> {
    const next = fn(await this.readRelay());
    await writeRelayConfig(this.relayFile, next);
    this.publishedPort = next.listenPort;
    // 只有开着「允许连接」时才经服务器接受连接
    if (this.server !== undefined) {
      this.publisher.restart();
    } else {
      this.publisher.stop();
    }
    return next;
  }

  relayState(): { readonly state: string; readonly error?: string } {
    return {
      state: this.publisher.state,
      ...(this.publisher.error !== undefined ? { error: this.publisher.error } : {}),
    };
  }

  route(deviceId: string): RouteKind | undefined {
    return this.routes.get(deviceId)?.kind;
  }

  async relayView(): Promise<RemoteRelayView> {
    const config = await this.readRelay();
    const fingerprint = config.hostKey !== undefined ? fingerprintOf(config.hostKey) : undefined;
    return {
      ...(config.host !== undefined ? { host: config.host } : {}),
      port: config.port,
      user: config.user,
      ...(fingerprint !== undefined ? { fingerprint } : {}),
      publish: config.publish,
      listenPort: config.listenPort,
      state: this.publisher.state,
      ...(this.publisher.error !== undefined ? { error: this.publisher.error } : {}),
    };
  }

  /** 改服务器设置。地址、端口变了，之前核对的服务器指纹作废。 */
  async setRelay(input: {
    readonly host: string;
    readonly port: number;
    readonly user: string;
    readonly publish: boolean;
    readonly listenPort: number;
  }): Promise<void> {
    await this.updateRelay((c) => {
      const host = input.host.trim();
      const sameServer = c.host === host && c.port === input.port;
      const { hostKey: _old, host: _h, ...rest } = c;
      return {
        ...rest,
        ...(host !== "" ? { host } : {}),
        port: input.port,
        user: input.user,
        publish: input.publish,
        listenPort: input.listenPort,
        ...(sameServer && c.hostKey !== undefined ? { hostKey: c.hostKey } : {}),
      };
    });
  }

  async probeRelay(): Promise<{ hostKey: string; fingerprint: string }> {
    const config = await this.readRelay();
    if (config.host === undefined) {
      throw new Error("先填服务器地址");
    }
    return probeRelayHostKey(config.host, config.port);
  }

  async trustRelay(hostKey: string): Promise<void> {
    if (fingerprintOf(hostKey) === undefined) {
      throw new Error("服务器的钥匙认不出来");
    }
    await this.updateRelay((c) => ({ ...c, hostKey: hostKey.trim() }));
  }

  /** 本机这把钥匙在服务器上的设置脚本。 */
  async relayScript(): Promise<string> {
    const config = await this.readRelay();
    const devices = (await readClientConfig(this.clientFile)).devices;
    const openPorts = [
      ...new Set(devices.map((d) => d.relayPort).filter((p): p is number => p !== undefined)),
    ];
    return relayServerScript({
      user: config.user,
      publicKey: this.me().publicKey,
      deviceName: this.me().name,
      ...(config.publish ? { listenPort: config.listenPort } : {}),
      openPorts,
    });
  }

  /**
   * 连一台设备（七-3 第 3 步）：按局域网 → Tailscale → 公网 → 中转一层层试，同一层的地址一起试，
   * 谁先通用谁（route-picker.ts）。记下走的哪条路，和每个地址试的结果。
   */
  private async openDevice(device: KnownDevice, identity: LocalIdentity): Promise<Client> {
    const relay = await this.readRelay();
    const tiers = routeTiers(device, {
      canRelay: device.relayPort !== undefined && relayReady(relay),
      relayOnlyHost: RELAY_ONLY_HOST,
    });
    if (tiers.length === 0) {
      throw new Error("这台设备没有能直连的地址，本机也没配好云服务器中转");
    }
    try {
      const picked = await this.pickDeviceRoute(device, identity, tiers);
      this.noteRoute(device.deviceId, picked);
      return picked.client;
    } catch (error) {
      if (error instanceof RouteConnectError) {
        this.routeAttempts.set(device.deviceId, { at: this.now(), attempts: error.attempts });
      }
      throw error;
    }
  }

  private pickDeviceRoute(
    device: KnownDevice,
    identity: LocalIdentity,
    tiers: readonly (readonly RouteCandidate[])[],
  ): Promise<PickedRoute<Client>> {
    return pickRoute(
      tiers,
      async (candidate, timeoutMs) => {
        if (candidate.kind === "relay") {
          const relay = await this.readRelay();
          if (!relayReady(relay)) {
            throw new Error("本机还没配好云服务器（地址、核对过的服务器指纹）");
          }
          const stream = await openRelayTunnel(relay, identity.privateKey, candidate.port);
          return openConnection({ host: "relay", port: candidate.port, sock: stream }, identity, {
            expectedHostKey: device.hostKey,
            timeoutMs,
          });
        }
        return openConnection({ host: candidate.host, port: candidate.port }, identity, {
          expectedHostKey: device.hostKey,
          timeoutMs,
        });
      },
      (client) => client.end(),
      ...(this.options.routeTimeouts !== undefined
        ? [{ timeouts: this.options.routeTimeouts }]
        : []),
    );
  }

  private noteRoute(deviceId: string, picked: PickedRoute<Client>): void {
    const before = this.routes.get(deviceId);
    this.routes.set(deviceId, {
      kind: picked.candidate.kind,
      host: picked.candidate.host,
      port: picked.candidate.port,
      connectMs: picked.ms,
      at: this.now(),
    });
    this.routeAttempts.set(deviceId, { at: this.now(), attempts: picked.attempts });
    if (
      before !== undefined &&
      (before.kind !== picked.candidate.kind || before.host !== picked.candidate.host)
    ) {
      this.log(
        `换路：${deviceId.slice(0, 8)} ${before.kind} ${before.host} → ${picked.candidate.kind} ${picked.candidate.host}`,
      );
    }
  }

  /**
   * 试更好的路（七-3 第 3 步）：走的不是局域网时，试比现在好的那几层，通了就换过去。
   * 旧连接上还在等的请求等完再关，同一个消息编号照样只执行一次。
   */
  async upgradeRoute(deviceId: string): Promise<boolean> {
    const current = this.routes.get(deviceId);
    if (
      current === undefined ||
      current.kind === "lan" ||
      !this.pool.connected(deviceId) ||
      this.upgrading.has(deviceId) ||
      this.peerDisconnected.has(deviceId)
    ) {
      return false;
    }
    const device = (await readClientConfig(this.clientFile)).devices.find(
      (d) => d.deviceId === deviceId,
    );
    if (device === undefined) {
      return false;
    }
    const relay = await this.readRelay();
    const better = routeTiers(device, {
      canRelay: device.relayPort !== undefined && relayReady(relay),
      relayOnlyHost: RELAY_ONLY_HOST,
    }).filter((tier) => routeRank(tier[0]?.kind ?? "relay") < routeRank(current.kind));
    if (better.length === 0) {
      return false;
    }
    this.upgrading.add(deviceId);
    try {
      const picked = await this.pickDeviceRoute(device, this.me(), better);
      if (this.routes.get(deviceId) !== current) {
        // 试的时候连接已经换过了（断了重连、点了重新选路）：这条不要了
        picked.client.end();
        return false;
      }
      this.pool.replace(deviceId, picked.client);
      this.noteRoute(deviceId, picked);
      this.options.onChanged?.();
      return true;
    } catch {
      return false;
    } finally {
      this.upgrading.delete(deviceId);
    }
  }

  /**
   * 本机网络变了（换 Wi-Fi、开热点、插拔网线，七-3 第 3 步）：连着的设备马上打个招呼，
   * 5 秒没回就硬断、重新选路（正在等的请求用同一个编号走新路重发）；回了就试试有没有更好的路。
   */
  async onNetworkChanged(): Promise<void> {
    const devices = (await readClientConfig(this.clientFile)).devices;
    await Promise.all(
      devices
        .filter((d) => this.pool.connected(d.deviceId))
        .map(async (device) => {
          const response = await this.hello(device, false, NETWORK_CHECK_TIMEOUT_MS).catch(
            () => undefined,
          );
          if (response === undefined || (!response.ok && response.code === "transport")) {
            this.log(`本机网络变了，${device.name} 的连接不通了，重新选路`);
            this.pool.drop(device.deviceId);
            this.options.onChanged?.();
            return;
          }
          await this.upgradeRoute(device.deviceId);
        }),
    );
  }

  /** 最后一次远程桌面键鼠生效的时间（十，§15：有人在远程桌面上操作时带界面的做法先不开）。 */
  private desktopInputActivity: (() => number) | undefined;

  setDesktopInputActivity(read: () => number): void {
    this.desktopInputActivity = read;
  }

  /** 最近 30 秒有没有人在远程桌面上操作本机（§15.2）。 */
  desktopInUse(now: number = this.now()): boolean {
    const last = this.desktopInputActivity?.() ?? 0;
    return last > 0 && now - last < 30_000;
  }

  /** 接上 A 端的远程桌面窗口（十第 3 步）。 */
  setDesktopViewers(viewers: { show(deviceId: string): Promise<void>; closeAll(): void }): void {
    this.desktopViewers = viewers;
  }

  /** A 端：开（或拿到前面）这台设备的远程桌面窗口。只给人点，AI 的工具里没有（§14.1）。 */
  async showDesktop(deviceId: string): Promise<void> {
    if (this.desktopViewers === undefined) {
      throw new Error("这个 FF-pane 开不了远程桌面窗口");
    }
    await this.desktopViewers.show(deviceId);
  }

  /**
   * A 端：开远程桌面的一条长通道（十）。先打过招呼、两边都会 desktop 才开；
   * B 没开「远控电脑」时 B 在通道上回一句为什么再关掉。
   */
  async openDesktopStream(
    deviceId: string,
    kind: DesktopStreamKind,
    screen?: string,
  ): Promise<ClientChannel> {
    const device = (await readClientConfig(this.clientFile)).devices.find(
      (d) => d.deviceId === deviceId,
    );
    if (device === undefined) {
      throw new Error("没有登记这台设备");
    }
    if (this.peerDisconnected.has(deviceId)) {
      throw new Error(PEER_DISCONNECTED_MESSAGE);
    }
    if (this.needsHello(deviceId)) {
      const hello = await this.hello(device);
      if (!hello.ok) {
        throw new Error(hello.error);
      }
    }
    if (this.hellos.get(deviceId)?.agreement.shared.includes("desktop") !== true) {
      throw new Error("对方的 FF-pane 不会远程桌面，要先更新");
    }
    return this.pool.stream(
      device,
      kind === "video" ? DESKTOP_VIDEO_COMMAND : DESKTOP_INPUT_COMMAND,
      (auth) =>
        encodeStreamHello({
          ...(auth !== undefined ? { auth } : {}),
          ...(screen !== undefined ? { screen } : {}),
        }),
    );
  }

  /** 「重新选路」：断开现在的连接，下次用时按顺序重新试。 */
  async rerouteDevice(deviceId: string): Promise<void> {
    const device = (await readClientConfig(this.clientFile)).devices.find(
      (d) => d.deviceId === deviceId,
    );
    if (device === undefined) {
      throw new Error("没有登记这台设备");
    }
    this.pool.drop(deviceId);
    this.routes.delete(deviceId);
    await this.hello(device);
  }

  /** 经云服务器连对方（配对前核对指纹、配对时用）。 */
  private async relayTarget(relayPort: number): Promise<ConnectTarget> {
    const relay = await this.readRelay();
    if (!relayReady(relay)) {
      throw new Error("本机还没配好云服务器（地址、核对过的服务器指纹）");
    }
    const stream = await openRelayTunnel(relay, this.me().privateKey, relayPort);
    return { host: "relay", port: relayPort, sock: stream };
  }

  private get hostFile(): string {
    return hostConfigFile(this.options.globalRoot);
  }

  private get clientFile(): string {
    return clientConfigFile(this.options.globalRoot);
  }

  get auditLogFile(): string {
    return auditFile(this.options.globalRoot);
  }

  me(): DeviceIdentity {
    if (this.identity === undefined) {
      throw new Error("远程主机还没准备好");
    }
    return this.identity;
  }

  /** 第二期接上命令会话和文件操作。 */
  setExecutor(executor: HostExecutor): void {
    this.executor = executor;
  }

  /** 第二期：B 端的命令会话（断开、移除时一起关）。 */
  private sessions: HostSessions | undefined;

  attachSessions(sessions: HostSessions): void {
    this.sessions = sessions;
    this.executor = sessions.execute;
  }

  get hostSessions(): HostSessions | undefined {
    return this.sessions;
  }

  /** A 端：有远程工作区的项目，要同步管理记录的目标。 */
  private async recordsTargets() {
    const config = await readClientConfig(this.clientFile);
    if (config.workspaces.length === 0) {
      return [];
    }
    const roots = new Map((await this.options.listProjects()).map((p) => [p.id, p.rootPath]));
    const names = new Map(config.devices.map((d) => [d.deviceId, d.name]));
    return config.workspaces.flatMap((w) => {
      const projectRoot = roots.get(w.projectId);
      return projectRoot === undefined
        ? []
        : [
            {
              deviceId: w.deviceId,
              projectId: w.projectId,
              projectRoot,
              remoteProjectId: w.remoteProjectId,
              deviceName: names.get(w.deviceId) ?? w.deviceId,
            },
          ];
    });
  }

  /** B 端：本机项目的「远程开发记录」（A 同步来的管理记录 + 这台 A 在本机的操作，§6.2）。 */
  async recordsView(projectId: string): Promise<RemoteRecordsView> {
    const project = (await this.options.listProjects()).find((p) => p.id === projectId);
    if (project === undefined) {
      return { folders: [] };
    }
    const audit = await readAuditEntries(this.auditLogFile, 2000).catch(() => []);
    return readRemoteRecords(project.rootPath, projectId, audit);
  }

  /** B 端：这个项目有没有别的电脑同步来的记录（只看目录，便宜）。 */
  async hasRecords(projectId: string): Promise<boolean> {
    const project = (await this.options.listProjects()).find((p) => p.id === projectId);
    return project === undefined ? false : (await listRecordsFolders(project.rootPath)).length > 0;
  }

  /** B 端：B 的主人在「远程开发记录」里给那台 A 的管理者留言（§6.4）。A 下次同步时取走。 */
  async addRecordsNote(projectId: string, folder: string, text: string): Promise<void> {
    const project = (await this.options.listProjects()).find((p) => p.id === projectId);
    if (project === undefined || !/^[^\\/:*?"<>|]+$/.test(folder) || folder.includes("..")) {
      throw new Error("没有这个项目或这份记录");
    }
    await addOwnerNote(recordsRoot(project.rootPath, folder), text, this.now());
    this.options.onChanged?.();
  }

  /** B 端：收 A 同步来的管理记录（§6）。 */
  private async receiveRecords(
    peer: PairedPeer,
    project: { readonly rootPath: string },
    request: Extract<RemoteRequest, { op: `records.${string}` }>,
  ): Promise<RemoteResponse> {
    const root = recordsRoot(
      project.rootPath,
      await findRecordsFolder(project.rootPath, peer.name, peer.deviceId),
    );
    const answer = (result: RecordsResult): RemoteResponse =>
      result.ok
        ? { ok: true, size: result.size }
        : {
            ok: false,
            code:
              result.reason === "mismatch"
                ? "mismatch"
                : result.reason === "too-large"
                  ? "too-large"
                  : result.reason === "bad"
                    ? "bad-request"
                    : "failed",
            error: result.error,
          };
    switch (request.op) {
      case "records.state":
        return { ok: true, sizes: await recordsSizes(root) };
      case "records.done":
        await markRecordsSynced(root, {
          lastSyncAt: this.now(),
          deviceName: peer.name,
          deviceId: peer.deviceId,
        });
        this.options.onChanged?.();
        return { ok: true };
      case "records.put":
        return answer(
          await putRecordsChunk(root, {
            path: request.path,
            offset: request.offset,
            data: Buffer.from(request.dataBase64, "base64"),
            size: request.size,
            sha256: request.sha256,
          }),
        );
      case "records.append":
        return answer(
          await appendRecords(root, {
            path: request.path,
            offset: request.offset,
            data: Buffer.from(request.dataBase64, "base64"),
          }),
        );
      case "records.notes":
        return {
          ok: true,
          ownerNotes: (await listOwnerNotes(root))
            .filter((note) => !note.delivered)
            .map((note) => ({ id: note.id, at: note.at, text: note.text })),
        };
      case "records.notes-ack":
        await ackOwnerNotes(root, request.ids, this.now());
        this.options.onChanged?.();
        return { ok: true };
    }
  }

  async start(): Promise<void> {
    this.identity = await loadOrCreateIdentity({
      file: identityFile(this.options.globalRoot),
      vault: this.options.vault,
      now: this.now,
    });
    this.ledger = await MsgLedger.open(
      join(this.options.globalRoot, "remote", "msg-ledger.jsonl"),
      this.now,
    ).catch((error: unknown) => {
      this.log(`消息账打不开（带编号的消息不能防重复执行）：${String(error)}`);
      return undefined;
    });
    const config = await readHostConfig(this.hostFile);
    if (config.enabled) {
      await this.startServer(config);
    }
    this.recordsTimer = setInterval(() => {
      void this.recordsSyncer.tick();
    }, 5000);
    this.recordsTimer.unref?.();
    void this.transfers.resume();
    this.mirrorTimer = setInterval(() => {
      void this.mirrorTick();
    }, this.options.mirrorIntervalMs ?? 60_000);
    this.mirrorTimer.unref?.();
    this.recipeWatchTimer = setInterval(() => {
      void this.pollRecipeWatch();
    }, this.options.recipeWatchMs ?? 15_000);
    this.recipeWatchTimer.unref?.();
    // 七-3：走的不是局域网时隔一阵试试更好的路；本机网络变了马上查
    this.routeTimer = setInterval(() => {
      void this.upgradeAllRoutes();
    }, this.options.routeUpgradeMs ?? ROUTE_UPGRADE_MS);
    this.routeTimer.unref?.();
    this.networkWatch = watchNetwork(() => void this.onNetworkChanged(), {
      ...(this.options.networkPollMs !== undefined
        ? { intervalMs: this.options.networkPollMs }
        : {}),
    });
  }

  private async upgradeAllRoutes(): Promise<void> {
    for (const deviceId of [...this.routes.keys()]) {
      await this.upgradeRoute(deviceId);
    }
  }

  /** A 端：AI 起的做法跑完了没有、是不是被外部结束了（§15.2）。 */
  private async pollRecipeWatch(): Promise<void> {
    for (const [runId, watch] of [...this.recipeWatch]) {
      if (this.pool.status(watch.deviceId).state !== "online") {
        continue;
      }
      const response = await this.request(watch.deviceId, {
        op: "recipe.status",
        projectId: watch.remoteProjectId,
        runId,
        waitSec: 0,
        caller: { permission: "read-only", windowTitle: "FF-pane" },
      }).catch(() => undefined);
      if (response !== undefined && !response.ok && response.code === "not-found") {
        // B 重启过：那时在跑的已经停了，不再盯
        this.recipeWatch.delete(runId);
      }
    }
  }

  /** A 端：看到一次做法的结果：跑完了就不再盯；被外部结束的走来回确认。 */
  private async observeRecipeRun(
    deviceId: string,
    remoteProjectId: string,
    caller: { readonly windowId?: string; readonly windowTitle?: string },
    run: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (run === undefined || typeof run["runId"] !== "string") {
      return;
    }
    const runId = run["runId"];
    const status = String(run["status"] ?? "");
    if (status === "running") {
      if (caller.windowId !== undefined && !this.recipeWatch.has(runId)) {
        this.recipeWatch.set(runId, {
          deviceId,
          remoteProjectId,
          windowId: caller.windowId,
          windowTitle: caller.windowTitle ?? caller.windowId,
          recipeName: String(run["recipeName"] ?? ""),
          startedAt: typeof run["startedAt"] === "number" ? run["startedAt"] : this.now(),
        });
      }
      return;
    }
    const watch = this.recipeWatch.get(runId);
    this.recipeWatch.delete(runId);
    const external =
      status === "external-ended" || (status === "stopped" && run["byOwner"] === true);
    const windowId = watch?.windowId ?? caller.windowId;
    if (!external || windowId === undefined || this.recipeSettled.has(runId)) {
      return;
    }
    this.recipeSettled.add(runId);
    const workspace = (await readClientConfig(this.clientFile)).workspaces.find(
      (w) => w.deviceId === deviceId && w.remoteProjectId === remoteProjectId,
    );
    if (workspace === undefined) {
      return;
    }
    await this.registerInterruption(
      { deviceId, projectId: workspace.projectId },
      {
        windowId,
        windowTitle: watch?.windowTitle ?? caller.windowTitle ?? windowId,
        command: `做法「${watch?.recipeName ?? String(run["recipeName"] ?? "")}」${
          run["desktopInUse"] === true ? "（当时有人正在用远程桌面操作那台电脑）" : ""
        }`,
      },
      "external",
    );
  }

  /** A 端：这个窗口在 B 上还有什么在跑（人关窗口之前先说清楚，§15.2）。 */
  async windowBusy(
    projectId: string,
    windowId: string,
  ): Promise<
    readonly {
      readonly what: string;
      readonly deviceName: string;
      readonly startedAt: number;
      readonly taskTitle?: string;
    }[]
  > {
    const config = await readClientConfig(this.clientFile);
    const names = new Map(config.devices.map((d) => [d.deviceId, d.name]));
    const mine = new Set(
      config.workspaces
        .filter((w) => w.projectId === projectId)
        .map((w) => `${w.deviceId}|${w.remoteProjectId}`),
    );
    const task = await this.interruptBridge
      ?.taskOfWindow({ projectId, windowId })
      .catch(() => undefined);
    const out: { what: string; deviceName: string; startedAt: number; taskTitle?: string }[] = [];
    for (const [key, running] of this.aiRunning) {
      if (running.windowId === windowId && mine.has(key)) {
        out.push({
          what: running.command,
          deviceName: names.get(key.split("|")[0] ?? "") ?? "",
          startedAt: running.at,
          ...(task !== undefined ? { taskTitle: task.title } : {}),
        });
      }
    }
    for (const watch of this.recipeWatch.values()) {
      if (watch.windowId === windowId && mine.has(`${watch.deviceId}|${watch.remoteProjectId}`)) {
        out.push({
          what: `做法「${watch.recipeName}」`,
          deviceName: names.get(watch.deviceId) ?? watch.deviceId,
          startedAt: watch.startedAt,
          ...(task !== undefined ? { taskTitle: task.title } : {}),
        });
      }
    }
    return out;
  }

  /**
   * A 端：执行者的窗口关了（人关的、或者管理者关的）：它在 B 上跑着的命令、做法停掉，
   * 记成中断、任务转给用户定（§15.2）。
   */
  async windowClosed(windowId: string): Promise<void> {
    const config = await readClientConfig(this.clientFile);
    const projectOf = (deviceId: string, remoteProjectId: string) =>
      config.workspaces.find(
        (w) => w.deviceId === deviceId && w.remoteProjectId === remoteProjectId,
      )?.projectId;
    for (const [key, running] of [...this.aiRunning]) {
      if (running.windowId !== windowId) {
        continue;
      }
      const [deviceId = "", remoteProjectId = ""] = key.split("|");
      const projectId = projectOf(deviceId, remoteProjectId);
      const response = await this.request(deviceId, {
        op: "shell.interrupt",
        projectId: remoteProjectId,
        caller: this.humanCaller(),
      }).catch(() => undefined);
      this.aiRunning.delete(key);
      if (response?.ok === true && projectId !== undefined) {
        await this.registerInterruption({ deviceId, projectId }, running, "window-closed");
      }
    }
    for (const [runId, watch] of [...this.recipeWatch]) {
      if (watch.windowId !== windowId) {
        continue;
      }
      this.recipeWatch.delete(runId);
      this.recipeSettled.add(runId);
      const projectId = projectOf(watch.deviceId, watch.remoteProjectId);
      const response = await this.request(watch.deviceId, {
        op: "recipe.stop",
        projectId: watch.remoteProjectId,
        runId,
        caller: this.humanCaller(),
      }).catch(() => undefined);
      if (response?.ok === true && projectId !== undefined) {
        await this.registerInterruption(
          { deviceId: watch.deviceId, projectId },
          { windowId, windowTitle: watch.windowTitle, command: `做法「${watch.recipeName}」` },
          "window-closed",
        );
      }
    }
  }

  /** A 端：同步一轮代码镜像（还没打过招呼的设备先打一次，才知道对方开没开「存代码」）。 */
  async mirrorTick(): Promise<void> {
    const config = await readClientConfig(this.clientFile);
    for (const deviceId of new Set(config.workspaces.map((w) => w.deviceId))) {
      const device = config.devices.find((d) => d.deviceId === deviceId);
      if (
        device !== undefined &&
        this.needsHello(deviceId) &&
        !this.peerDisconnected.has(deviceId)
      ) {
        await this.hello(device).catch(() => undefined);
      }
    }
    await this.mirrors.tick();
  }

  /** A 端：要不要留镜像的工作区（对方开没开「存代码」、两边会不会）。 */
  private async mirrorTargets() {
    const config = await readClientConfig(this.clientFile);
    return config.workspaces.map((w) => {
      const hello = this.hellos.get(w.deviceId);
      const allowed =
        hello === undefined || this.staleHellos.has(w.deviceId)
          ? undefined
          : hello.switches?.mirror === true && hello.agreement.shared.includes("mirror")
            ? true
            : hello.switches !== undefined
              ? false
              : undefined;
      return {
        workspaceId: w.id,
        label: w.label,
        deviceId: w.deviceId,
        remoteProjectId: w.remoteProjectId,
        allowed,
      };
    });
  }

  private async startServer(config: HostConfig): Promise<void> {
    await this.stopServer();
    this.publicAccess = config.publicAccess;
    const identity = this.me();
    const handle = createHostHandler({
      ...(this.ledger !== undefined ? { ledger: this.ledger } : {}),
      records: (peer, project, request) => this.receiveRecords(peer, project, request),
      transfer: createTransferHost({
        quota: this.transferQuota,
        audit: this.audit,
        now: this.now,
        ...(this.options.onChanged !== undefined ? { onChanged: this.options.onChanged } : {}),
      }),
      recipe: (approved, request) => this.handleRecipe(approved, request),
      mirror: async (approved, request) => {
        if (request.op === "mirror.list") {
          const manifest = await mirrorManifest(approved.project.rootPath);
          return { ok: true, ...manifest };
        }
        const full = await mirrorReadable(approved.project.rootPath, request.path);
        if (full === undefined) {
          return remoteError("denied", "这个文件不在镜像里");
        }
        const info = await stat(full);
        const data = await readFileChunk(full, request.offset, request.length);
        return {
          ok: true,
          dataBase64: data.toString("base64"),
          sha256: chunkSha(data),
          size: info.size,
        };
      },
      requestSwitch: async (peer, name, by) => {
        await this.updateHost((c) =>
          withSwitchRequest(c, peer.deviceId, {
            name,
            at: this.now(),
            ...(by !== undefined ? { by } : {}),
          }),
        );
        this.options.onChanged?.();
      },
      clearDisconnected: async (deviceId) => {
        await this.updateHost((c) => withPeerDisconnected(c, deviceId, undefined));
        this.options.onChanged?.();
      },
      readConfig: () => readHostConfig(this.hostFile),
      updatePeerName: (deviceId, name) =>
        this.updateHost((c) => withPeerName(c, deviceId, name)).then(() => undefined),
      listProjects: this.options.listProjects,
      self: () => ({ deviceId: this.me().deviceId, name: this.me().name }),
      isPaused: (deviceId) => this.paused.has(deviceId),
      takeNotes: (deviceId) => {
        const list = this.notes.get(deviceId) ?? [];
        this.notes.delete(deviceId);
        return list;
      },
      execute: (approved, request) =>
        this.executor !== undefined
          ? this.executor(approved, request)
          : Promise.resolve({
              ok: false,
              code: "failed",
              error: "对方的 FF-pane 还不支持这个操作",
            } as RemoteResponse),
      audit: this.audit,
      now: this.now,
      relayPort: () => (this.publisher.state === "online" ? this.publishedPort : undefined),
      addresses: () => this.localAddressList(config.port),
      notePeerSystem: (deviceId, system) => {
        this.peerSystems.set(deviceId, system);
      },
      features: () => this.features,
      updatePeerFeatures: (deviceId, features, featureVersions) =>
        this.updateHost((c) => withPeerFeatures(c, deviceId, features, featureVersions)).then(
          () => undefined,
        ),
    });
    this.publishedPort = (await this.readRelay()).listenPort;
    try {
      this.server = await startHostServer(
        {
          port: config.port,
          ...(this.options.bindHost !== undefined ? { host: this.options.bindHost } : {}),
        },
        {
          hostKey: identity.privateKey,
          readConfig: () => readHostConfig(this.hostFile),
          pairing: this.pairing,
          onPaired: async (event) => {
            // 配对成功：生成共享密钥，存进系统加密存储，等 A 在这条连接上来要（§4.3）。
            const secret = newPairSecret();
            const secretRef = await this.options.vault.storeSecret(secret);
            const before = (await readHostConfig(this.hostFile)).peers.find(
              (p) => p.deviceId === event.deviceId,
            );
            const next = await this.updateHost((c) =>
              withPeer(c, { ...event, name: "?", pairedAt: this.now(), secretRef }),
            );
            if (before?.secretRef !== undefined && before.secretRef !== secretRef) {
              await this.options.vault.forgetSecret?.(before.secretRef);
            }
            this.peerSecrets.set(event.deviceId, secret);
            this.options.onChanged?.();
            return next.peers.find((p) => p.deviceId === event.deviceId);
          },
          pairSecret: (deviceId) => this.peerSecret(deviceId),
          checkAuth: (peer, request, auth, lastTs) =>
            this.checkAuth(peer.deviceId, request, auth, lastTs),
          allowPublic: () => this.publicAllowed,
          openStream: (open) => this.desktop.open(open),
          guard: this.guard,
          handle,
          log: this.log,
          onConnectionsChanged: () => this.options.onChanged?.(),
        },
      );
      this.serverError = undefined;
      this.responder = startDiscoveryResponder(
        () => ({
          deviceId: this.me().deviceId,
          name: this.me().name,
          port: this.server?.port ?? config.port,
          fingerprint: this.me().fingerprint,
        }),
        { port: this.options.discoveryPort ?? discoveryPort(), log: this.log },
      );
      this.log(`允许连接：在端口 ${this.server.port} 上听`);
      this.publisher.start();
      this.syncUpnp();
      this.syncPowerBlock();
    } catch (error) {
      this.server = undefined;
      const message = error instanceof Error ? error.message : String(error);
      this.serverError = /EADDRINUSE/.test(message)
        ? `端口 ${config.port} 被别的程序占了，换一个端口`
        : `没能开始监听：${message}`;
      this.log(this.serverError);
    }
  }

  private async stopServer(): Promise<void> {
    this.publisher.stop();
    this.desktop.closeAll();
    // 关掉「允许连接」时把路由器上的口子删掉
    await this.cleanupForQuit();
    this.responder?.close();
    this.responder = undefined;
    const server = this.server;
    this.server = undefined;
    await server?.close();
  }

  private updateHost(fn: (config: HostConfig) => HostConfig): Promise<HostConfig> {
    return this.hostQueue(async () => {
      const next = fn(await readHostConfig(this.hostFile));
      await writeHostConfig(this.hostFile, next);
      this.publicAccess = next.publicAccess;
      return next;
    });
  }

  private updateClient(fn: (config: ClientConfig) => ClientConfig): Promise<ClientConfig> {
    return this.clientQueue(async () => {
      const next = fn(await readClientConfig(this.clientFile));
      await writeClientConfig(this.clientFile, next);
      return next;
    });
  }

  readHostConfig(): Promise<HostConfig> {
    return readHostConfig(this.hostFile);
  }

  readClientConfig(): Promise<ClientConfig> {
    return readClientConfig(this.clientFile);
  }

  // ---------- B 端 ----------

  async hostView(): Promise<RemoteHostView> {
    const config = await readHostConfig(this.hostFile);
    const projects = await this.options.listProjects();
    const names = new Map(projects.map((p) => [p.id, p.name]));
    const online = new Set(this.server?.connectedPeers() ?? []);
    const me = this.me();
    const pairing = this.pairing.current();
    return {
      platform: process.platform,
      deviceId: me.deviceId,
      name: me.name,
      fingerprint: me.fingerprint,
      enabled: config.enabled,
      port: config.port,
      publicAccess: {
        enabled: publicEnabled(config),
        ...(config.publicAccess?.host !== undefined ? { host: config.publicAccess.host } : {}),
        ...(config.publicAccess?.port !== undefined ? { port: config.publicAccess.port } : {}),
        upnp: config.publicAccess?.upnp === true,
      },
      upnp: this.upnp.state,
      addresses: this.localAddressList(config.port),
      blockedSources: this.guard.blocked(),
      screenAwake: this.keepsScreenAwake(),
      listening: this.server !== undefined,
      ...(this.server !== undefined ? { listeningPort: this.server.port } : {}),
      ...(this.serverError !== undefined && config.enabled ? { error: this.serverError } : {}),
      shares: config.shares.map((s) => ({
        projectId: s.projectId,
        projectName: names.get(s.projectId) ?? s.projectId,
        missing: !names.has(s.projectId),
        maxPermission: s.maxPermission,
        shell: s.shell,
        recipeCount: s.recipes?.length ?? 0,
        recipesNeedReview: s.recipes?.filter((r) => r.needsReview !== undefined).length ?? 0,
        ...(projectOwner(config, s.projectId) !== undefined
          ? {
              givenTo: {
                deviceId: projectOwner(config, s.projectId)?.deviceId ?? "",
                name: projectOwner(config, s.projectId)?.name ?? "",
              },
            }
          : {}),
      })),
      peers: config.peers.map((p) => ({
        deviceId: p.deviceId,
        name: p.name,
        fingerprint: p.fingerprint,
        pairedAt: p.pairedAt,
        projectIds: p.projectIds,
        online: online.has(p.deviceId),
        paused: this.paused.has(p.deviceId),
        disconnected: p.disconnectedAt !== undefined,
        ...this.peerMissing(p),
        switches: {
          transfer: p.switches?.transfer === true,
          mirror: p.switches?.mirror === true,
          desktop: p.switches?.desktop === true,
        },
        switchRequests: p.switchRequests ?? [],
        canTransfer: this.peerAgreement(p).shared.includes("transfer"),
        canMirror: this.peerAgreement(p).shared.includes("mirror"),
        canDesktop: this.peerAgreement(p).shared.includes("desktop"),
        desktopActive: this.desktop.viewers().some((v) => v.deviceId === p.deviceId),
        ...peerSystemField(this.peerSystems.get(p.deviceId)),
      })),
      ...(pairing !== undefined ? { pairing } : {}),
    };
  }

  async setName(name: string): Promise<void> {
    this.identity = await renameIdentity(identityFile(this.options.globalRoot), this.me(), name);
  }

  async setEnabled(enabled: boolean): Promise<void> {
    const config = await this.updateHost((c) => withEnabled(c, enabled));
    if (enabled) {
      await this.startServer(config);
    } else {
      this.pairing.cancel();
      await this.stopServer();
    }
  }

  /** 「允许从公网连接」和公网地址（七-3，§5）。关掉时公网来的连接马上断。 */
  async setPublicAccess(input: {
    readonly enabled: boolean;
    readonly host?: string;
    readonly port?: number | null;
    readonly upnp?: boolean;
  }): Promise<void> {
    await this.updateHost((c) => withPublicAccess(c, input));
    if (!input.enabled) {
      this.server?.disconnectOrigin("public");
    }
    this.syncUpnp();
    this.options.onChanged?.();
  }

  /**
   * 开着「允许连接」、有电脑开了「远控电脑」时不让屏幕熄灭、不让睡眠（§14.6）；都没有了就恢复。
   * 只影响 FF-pane 开着的时候，不改系统设置。
   */
  private syncPowerBlock(): void {
    const blocker = this.options.powerBlocker;
    if (blocker === undefined) {
      return;
    }
    void readHostConfig(this.hostFile).then((config) => {
      const want =
        this.server !== undefined && config.peers.some((p) => p.switches?.desktop === true);
      if (want && this.powerBlockId === undefined) {
        this.powerBlockId = blocker.start();
      } else if (!want && this.powerBlockId !== undefined) {
        blocker.stop(this.powerBlockId);
        this.powerBlockId = undefined;
      }
      this.options.onChanged?.();
    });
  }

  /** 屏幕会不会自己熄灭（给设置页写明）。 */
  keepsScreenAwake(): boolean {
    return this.powerBlockId !== undefined;
  }

  /** 退出前有没有要收拾的（路由器上用 UPnP 开的口子）。 */
  hasQuitCleanup(): boolean {
    return this.upnp.state.state !== "off";
  }

  /** 退出前删掉路由器上的口子：最多等 3 秒，路由器不回就算了（口子到期自己没）。 */
  async cleanupForQuit(): Promise<void> {
    if (this.upnp.state.state === "off") {
      return;
    }
    await Promise.race([
      this.upnp.stop(),
      new Promise((resolve) => setTimeout(resolve, 3000).unref?.()),
    ]);
  }

  /** 开着「允许连接」「允许从公网连接」和 UPnP 时在路由器上开口子，不然删掉。 */
  private syncUpnp(): void {
    const access = this.publicAccess;
    if (this.server !== undefined && access?.enabled === true && access.upnp === true) {
      void this.upnp.start(this.server.port);
    } else if (this.upnp.state.state !== "off") {
      void this.upnp.stop();
    }
  }

  /** 本机能被连到的地址（七-3 第 2 步）：打招呼时报给对方，设置里也显示。 */
  localAddressList(configPort: number): readonly HostAddress[] {
    const access = this.publicAccess;
    const upnp = this.upnp.state;
    return localAddresses(networkInterfaces(), {
      port: this.server?.port ?? configPort,
      publicEnabled: access?.enabled === true,
      ...(access?.host !== undefined ? { publicHost: access.host } : {}),
      ...(access?.port !== undefined ? { publicPort: access.port } : {}),
      ...(upnp.state === "on"
        ? { upnp: { host: upnp.externalHost, port: upnp.externalPort } }
        : {}),
    });
  }

  /** B 的主人点了「解封」。 */
  unblockSource(address: string): boolean {
    return this.guard.unblock(address);
  }

  async setPort(port: number): Promise<void> {
    const config = await this.updateHost((c) => withPort(c, port));
    if (config.enabled) {
      await this.startServer(config);
    }
  }

  async setShare(share: RemoteShare): Promise<void> {
    const projects = await this.options.listProjects();
    if (!projects.some((p) => p.id === share.projectId)) {
      throw new Error("没有这个项目");
    }
    // 八：只能选这个系统上有的命令行（Windows 上 PowerShell、cmd，Mac、Linux 上 zsh、bash）
    if (!remoteShellsFor(process.platform).includes(share.shell)) {
      throw new Error(`这台电脑上没有 ${share.shell} 会话`);
    }
    await this.updateHost((c) => withShare(c, share));
  }

  async removeShare(projectId: string): Promise<void> {
    await this.updateHost((c) => withoutShare(c, projectId));
  }

  async createPairing(projectIds: readonly string[]): Promise<void> {
    const config = await readHostConfig(this.hostFile);
    if (!config.enabled || this.server === undefined) {
      throw new Error("先打开「允许别的电脑连接」");
    }
    const shared = new Set(config.shares.map((s) => s.projectId));
    const chosen = [...new Set(projectIds)].filter((id) => shared.has(id));
    if (chosen.length !== 1) {
      throw new Error("一次配对给对方一个项目（项目对项目，一对一）");
    }
    const owner = projectOwner(config, chosen[0] as string);
    if (owner !== undefined) {
      throw new Error(
        `这个项目已经给了 ${owner.name}（一个项目只给一台电脑）：要给新的电脑，先在「已配对的电脑」里把它从那台拿下来`,
      );
    }
    this.pairing.create(chosen);
  }

  cancelPairing(): void {
    this.pairing.cancel();
  }

  async removePeer(deviceId: string): Promise<void> {
    this.recipeRunner.stopDevice(deviceId, "B 的主人移除了这台电脑，已经停了");
    await this.sessions?.closePeer(deviceId);
    const removed = (await readHostConfig(this.hostFile)).peers.find(
      (p) => p.deviceId === deviceId,
    );
    await this.updateHost((c) => withoutPeer(c, deviceId));
    this.peerSecrets.delete(deviceId);
    if (removed?.secretRef !== undefined) {
      await this.options.vault.forgetSecret?.(removed.secretRef);
    }
    this.paused.delete(deviceId);
    this.desktop.closePeer(deviceId);
    this.server?.disconnectPeer(deviceId);
  }

  async setPeerProjects(deviceId: string, projectIds: readonly string[]): Promise<void> {
    await this.updateHost((c) => withPeerProjects(c, deviceId, projectIds));
  }

  setPeerPaused(deviceId: string, paused: boolean): void {
    if (paused) {
      this.paused.add(deviceId);
    } else {
      this.paused.delete(deviceId);
    }
    this.options.onChanged?.();
  }

  /**
   * B 的主人点了断开（§4.4）：记下来（重启后也算数），停掉这台在本机跑的命令，断开连接。
   * 之后这台的请求一律回「断开了」，直到 A 那边的人点「重新连接」。
   */
  async disconnectPeer(deviceId: string): Promise<void> {
    await this.updateHost((c) => withPeerDisconnected(c, deviceId, this.now()));
    // §9.4：B 点断开，这台电脑按做法起的程序（Unity 这些）立刻停
    this.recipeRunner.stopDevice(deviceId, "B 的主人断开了这台电脑，已经停了");
    await this.sessions?.closePeer(deviceId);
    this.desktop.closePeer(deviceId);
    this.server?.disconnectPeer(deviceId);
    this.options.onChanged?.();
  }

  /**
   * B 的主人开、关给这台电脑的开关（§4.5），马上生效：关掉「传文件」，正在传的下一块就被拒。
   */
  async setPeerSwitch(deviceId: string, name: RemoteSwitchName, on: boolean): Promise<void> {
    const config = await readHostConfig(this.hostFile);
    const peer = config.peers.find((p) => p.deviceId === deviceId);
    if (peer === undefined) {
      throw new Error("没有这台电脑");
    }
    if (on && name === "transfer" && !this.peerAgreement(peer).shared.includes("transfer")) {
      throw new Error("对方的 FF-pane 不支持传文件，要先更新");
    }
    if (on && name === "mirror" && !this.peerAgreement(peer).shared.includes("mirror")) {
      throw new Error("对方的 FF-pane 不支持存代码，要先更新");
    }
    if (on && name === "desktop" && !this.peerAgreement(peer).shared.includes("desktop")) {
      throw new Error("对方的 FF-pane 不支持远程桌面，要先更新");
    }
    await this.updateHost((c) => withPeerSwitch(c, deviceId, name, on));
    // 关掉「远控电脑」：正在看的画面马上断（§4.5）
    if (name === "desktop" && !on) {
      this.desktop.closePeer(deviceId);
    }
    this.syncPowerBlock();
    this.options.onChanged?.();
  }

  /** B 的主人点了「不开」：清掉这台电脑的请求。 */
  async dismissSwitchRequest(deviceId: string, name: RemoteSwitchName): Promise<void> {
    await this.updateHost((c) => withoutSwitchRequest(c, deviceId, name));
    this.options.onChanged?.();
  }

  /** B 端：本机项目的收件区里别的电脑传来的东西（开放给别的电脑的项目才看）。 */
  async inboxView(): Promise<readonly RemoteInboxView[]> {
    const config = await readHostConfig(this.hostFile);
    const projects = await this.options.listProjects();
    const out: RemoteInboxView[] = [];
    for (const share of config.shares) {
      const project = projects.find((p) => p.id === share.projectId);
      if (project === undefined) {
        continue;
      }
      for (const meta of await listInbox(project.rootPath).catch(() => [])) {
        out.push({
          id: meta.id,
          projectId: project.id,
          projectName: project.name,
          fromName: meta.from.name,
          fileCount: meta.files.length,
          total: meta.files.reduce((sum, f) => sum + f.size, 0),
          firstPath: meta.files[0]?.path ?? "",
          status: meta.status,
          createdAt: meta.createdAt,
          updatedAt: meta.updatedAt,
          ...(meta.placedTo !== undefined ? { placedTo: meta.placedTo } : {}),
        });
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, 200);
  }

  /** B 端：B 的主人在传输栏里取消（清掉）收件区里的一次。 */
  async cancelInbox(projectId: string, id: string): Promise<void> {
    const project = (await this.options.listProjects()).find((p) => p.id === projectId);
    if (project === undefined || !/^t-[a-z0-9-]{4,48}$/.test(id)) {
      throw new Error("没有这个项目或这次传输");
    }
    await cancelInbox(project.rootPath, id, this.now());
    this.options.onChanged?.();
  }

  // ---------- B 端：做法（§9.2） ----------

  private recipeRunView(run: RecipeRunView): RemoteRecipeRunView {
    return {
      runId: run.runId,
      projectId: run.projectId,
      recipeName: run.recipeName,
      deviceName: run.deviceName,
      by: run.by,
      startedAt: run.startedAt,
      ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
      status: run.status,
      ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
      ...(run.error !== undefined ? { error: run.error } : {}),
      taskDir: run.taskDir,
      ...(run.changed !== undefined ? { changed: run.changed } : {}),
      ...(run.byOwner === true ? { byOwner: true } : {}),
    };
  }

  /** B 的主人：这个开放项目的做法、最近跑过的、模板。 */
  async recipesView(projectId: string): Promise<{
    recipes: readonly RemoteRecipeView[];
    runs: readonly RemoteRecipeRunView[];
    templates: typeof RECIPE_TEMPLATES;
  }> {
    const share = (await readHostConfig(this.hostFile)).shares.find(
      (s) => s.projectId === projectId,
    );
    return {
      recipes: share?.recipes ?? [],
      runs: this.recipeRunner
        .list(projectId)
        .slice(0, 30)
        .map((r) => this.recipeRunView(r)),
      templates: RECIPE_TEMPLATES,
    };
  }

  /** B 的主人保存一个做法（新的或改的）。改了的做法不清「要看过」的标记。 */
  async saveRecipe(projectId: string, recipe: Recipe): Promise<void> {
    const config = await readHostConfig(this.hostFile);
    const share = config.shares.find((s) => s.projectId === projectId);
    if (share === undefined) {
      throw new Error("这个项目没开放");
    }
    const before = share.recipes?.find((r) => r.id === recipe.id);
    const { needsReview: _ignored, ...clean } = recipe;
    const next: Recipe =
      before?.needsReview !== undefined ? { ...clean, needsReview: before.needsReview } : clean;
    const error = recipeError(next);
    if (error !== undefined) {
      throw new Error(error);
    }
    if (
      (share.recipes ?? []).some(
        (r) => r.id !== next.id && r.name.trim().toLowerCase() === next.name.trim().toLowerCase(),
      )
    ) {
      throw new Error("已经有同名的做法了");
    }
    await this.updateHost((c) =>
      withRecipes(c, projectId, (list) =>
        list.some((r) => r.id === next.id)
          ? list.map((r) => (r.id === next.id ? next : r))
          : [...list, next],
      ),
    );
    this.options.onChanged?.();
  }

  async deleteRecipe(projectId: string, id: string): Promise<void> {
    await this.updateHost((c) =>
      withRecipes(c, projectId, (list) => list.filter((r) => r.id !== id)),
    );
    this.options.onChanged?.();
  }

  /** B 的主人看过了碰保护目录的那次：这个做法能再用。 */
  async recipeReviewed(projectId: string, id: string): Promise<void> {
    await this.updateHost((c) =>
      withRecipes(c, projectId, (list) =>
        list.map((r) => {
          if (r.id !== id) {
            return r;
          }
          const { needsReview: _done, ...rest } = r;
          return rest;
        }),
      ),
    );
    this.options.onChanged?.();
  }

  /** B 端处理 A 发来的做法请求。 */
  private async handleRecipe(
    approved: ApprovedRequest,
    request: RecipeRequest,
  ): Promise<RemoteResponse> {
    const share = (await readHostConfig(this.hostFile)).shares.find(
      (s) => s.projectId === approved.project.id,
    );
    const recipes = share?.recipes ?? [];
    const who = request.caller.windowTitle ?? request.caller.windowId ?? approved.peer.name;
    const audit = (ok: boolean, extra: { command?: string; error?: string; exitCode?: number }) => {
      void this.audit({
        at: this.now(),
        side: "host",
        deviceId: approved.peer.deviceId,
        deviceName: approved.peer.name,
        ...(request.caller.windowId !== undefined ? { windowId: request.caller.windowId } : {}),
        windowTitle: who,
        by: "remote",
        projectId: approved.project.id,
        op: request.op,
        ...extra,
        ok,
      });
    };
    const runResponse = async (run: RecipeRunView): Promise<RemoteResponse> => ({
      ok: true,
      run: this.recipeRunView(run),
      output: run.output.slice(-12_000),
      files: run.finishedAt !== undefined ? await this.recipeRunner.taskFiles(run.runId) : [],
    });
    const mine = (runId: string): RecipeRunView | undefined => {
      const run = this.recipeRunner.get(runId);
      return run !== undefined &&
        run.deviceId === approved.peer.deviceId &&
        run.projectId === approved.project.id
        ? run
        : undefined;
    };
    const canRun = ["edit-exec", "yolo"].includes(approved.permission);
    switch (request.op) {
      case "recipe.list":
        return {
          ok: true,
          recipes: recipes.map((r) => ({
            name: r.name,
            params: r.params.map((p) => ({
              name: p.name,
              pattern: p.pattern,
              ...(p.required === true ? { required: true } : {}),
              ...(p.description !== undefined ? { description: p.description } : {}),
            })),
            ...(r.lock !== undefined ? { lock: r.lock } : {}),
            maxMinutes: r.maxMinutes,
            ...(r.minFreeMemoryGb !== undefined ? { minFreeMemoryGb: r.minFreeMemoryGb } : {}),
            protectsDirs: r.protectedDirs.length,
            ...(r.needsReview !== undefined ? { needsReview: true } : {}),
            ...(r.captureWindow !== undefined ? { capture: true } : {}),
          })),
        };
      case "recipe.run": {
        if (!canRun) {
          audit(false, { error: "权限不够" });
          return remoteError(
            "denied",
            `权限不够：按做法跑程序要「可改+跑命令」，你在对方这个项目上的有效档是「${approved.permission}」`,
          );
        }
        const recipe = findRecipe(recipes, request.recipe);
        if (recipe === undefined) {
          audit(false, { command: request.recipe, error: "没有这个做法" });
          return remoteError(
            "not-found",
            `对方没登记「${request.recipe}」这个做法。登记了的：${recipes.map((r) => r.name).join("、") || "（没有）"}。没登记的跑不了，要的话汇报给管理者，请用户让 B 的主人登记`,
          );
        }
        // §15.2：有人在远程桌面上操作这台电脑（30 秒内有输入）时，带界面的做法先不开
        if (recipe.gui === true && this.desktopInUse()) {
          audit(false, { command: recipe.name, error: "用户正在操作桌面" });
          return remoteError(
            "busy",
            `用户正在用远程桌面操作这台电脑，带界面的做法「${recipe.name}」先不开：等用户停下（30 秒没操作）再跑。不带界面的做法照常能跑`,
          );
        }
        const started = await this.recipeRunner.start({
          recipe,
          project: approved.project,
          device: { deviceId: approved.peer.deviceId, name: approved.peer.name },
          by: who,
          values: request.params,
        });
        audit(started.ok, {
          command: `${recipe.name} ${JSON.stringify(request.params)}`,
          ...(started.ok ? {} : { error: started.error }),
        });
        if (!started.ok) {
          return remoteError(started.code, started.error);
        }
        const run = await this.recipeRunner.wait(started.run.runId, request.waitSec * 1000);
        return runResponse(run ?? started.run);
      }
      case "recipe.status": {
        const run = mine(request.runId);
        if (run === undefined) {
          return remoteError(
            "not-found",
            "没有这次运行（编号不对，或者 B 的 FF-pane 重启过，那时在跑的已经停了）",
          );
        }
        return runResponse(
          (await this.recipeRunner.wait(run.runId, request.waitSec * 1000)) ?? run,
        );
      }
      case "recipe.stop": {
        if (!canRun) {
          return remoteError("denied", "权限不够：停做法要「可改+跑命令」");
        }
        const run = mine(request.runId);
        if (run === undefined) {
          return remoteError("not-found", "没有这次运行");
        }
        const stopped = this.recipeRunner.stop(run.runId, `被 ${who} 停了`);
        audit(true, { command: `停 ${run.recipeName}` });
        return runResponse(stopped ?? run);
      }
      case "recipe.capture": {
        // 十二（§9.4）：和按做法跑一样的规矩：要「可改+跑命令」；只截做法里写死的那个窗口
        if (!canRun) {
          audit(false, { command: `截窗口 ${request.recipe}`, error: "权限不够" });
          return remoteError(
            "denied",
            `权限不够：截窗口要「可改+跑命令」，你在对方这个项目上的有效档是「${approved.permission}」`,
          );
        }
        const recipe = findRecipe(recipes, request.recipe);
        if (recipe === undefined) {
          audit(false, { command: `截窗口 ${request.recipe}`, error: "没有这个做法" });
          return remoteError(
            "not-found",
            `对方没登记「${request.recipe}」这个做法。登记了的：${recipes.map((r) => r.name).join("、") || "（没有）"}`,
          );
        }
        if (recipe.captureWindow === undefined) {
          audit(false, { command: `截窗口 ${recipe.name}`, error: "做法里没写截哪个窗口" });
          return remoteError(
            "denied",
            `做法「${recipe.name}」没写要截哪个窗口：只能截做法里写死的窗口。要的话汇报给管理者，请用户让 B 的主人在做法里填「截窗口」`,
          );
        }
        const capture = this.options.captureWindow;
        if (capture === undefined) {
          return remoteError("unsupported", "对方的 FF-pane 截不了窗口");
        }
        const shot = await capture(recipe.captureWindow);
        audit(shot.ok, {
          command: `截窗口 ${recipe.name}${shot.ok ? `：${shot.shot.title}` : ""}`,
          ...(shot.ok ? {} : { error: shot.error }),
        });
        return shot.ok
          ? { ok: true, recipeName: recipe.name, image: shot.shot }
          : remoteError(shot.code, shot.error);
      }
    }
  }

  isPeerPaused(deviceId: string): boolean {
    return this.paused.has(deviceId);
  }

  /** 给某台电脑攒一句提示，附在它下一次请求的结果里。 */
  addNote(deviceId: string, note: string): void {
    const list = this.notes.get(deviceId) ?? [];
    list.push(note);
    this.notes.set(deviceId, list.slice(-20));
  }

  peer(deviceId: string): Promise<PairedPeer | undefined> {
    return readHostConfig(this.hostFile).then((c) => c.peers.find((p) => p.deviceId === deviceId));
  }

  // ---------- A 端 ----------

  private deviceView(device: KnownDevice): RemoteDeviceView {
    const status = this.pool.status(device.deviceId);
    const hello = this.hellos.get(device.deviceId);
    const missing = hello !== undefined ? missingView(hello.agreement) : undefined;
    const route = this.routes.get(device.deviceId);
    const attempts = this.routeAttempts.get(device.deviceId);
    return {
      deviceId: device.deviceId,
      name: device.name,
      fingerprint: device.fingerprint,
      host: device.host,
      port: device.port,
      state: status.state,
      ...(status.error !== undefined ? { error: status.error } : {}),
      ...(route !== undefined && status.state === "online"
        ? {
            route: route.kind,
            routeHost: route.host,
            routePort: route.port,
            routeConnectMs: route.connectMs,
            ...(route.rttMs !== undefined ? { routeRttMs: route.rttMs } : {}),
          }
        : {}),
      ...(device.addresses !== undefined ? { addresses: device.addresses } : {}),
      ...(attempts !== undefined
        ? {
            routeAttempts: {
              at: attempts.at,
              attempts: attempts.attempts.map((a) => ({
                kind: a.candidate.kind,
                host: a.candidate.host,
                port: a.candidate.port,
                ok: a.ok,
                ms: a.ms,
                ...(a.error !== undefined ? { error: a.error } : {}),
              })),
            },
          }
        : {}),
      ...(this.peerDisconnected.has(device.deviceId) ? { peerDisconnected: true } : {}),
      ...(device.relayPort !== undefined ? { relayPort: device.relayPort } : {}),
      ...(hello !== undefined
        ? { shares: hello.shares, paused: hello.paused, features: hello.agreement.shared }
        : {}),
      ...(missing !== undefined ? { missingRequired: missing } : {}),
      ...(hello?.switches !== undefined ? { switches: hello.switches } : {}),
      ...(hello?.system !== undefined ? { system: hello.system } : {}),
    };
  }

  private needsHello(deviceId: string): boolean {
    return !this.hellos.has(deviceId) || this.staleHellos.has(deviceId);
  }

  /** B 端：配对的电脑的共享密钥（没有就是七-1 以前配对的）。 */
  private async peerSecret(deviceId: string): Promise<string | undefined> {
    const cached = this.peerSecrets.get(deviceId);
    if (cached !== undefined) {
      return cached;
    }
    const ref = (await readHostConfig(this.hostFile)).peers.find(
      (p) => p.deviceId === deviceId,
    )?.secretRef;
    if (ref === undefined) {
      return undefined;
    }
    const secret = await this.options.vault.revealSecret(ref).catch(() => undefined);
    if (secret !== undefined) {
      this.peerSecrets.set(deviceId, secret);
    }
    return secret;
  }

  /** A 端：设备的共享密钥（没有就是七-1 以前配对的，或对方是 2.2.x）。 */
  private async deviceSecret(deviceId: string): Promise<string | undefined> {
    const cached = this.deviceSecrets.get(deviceId);
    if (cached !== undefined) {
      return cached;
    }
    const ref = (await readClientConfig(this.clientFile)).devices.find(
      (d) => d.deviceId === deviceId,
    )?.secretRef;
    if (ref === undefined) {
      return undefined;
    }
    const secret = await this.options.vault.revealSecret(ref).catch(() => undefined);
    if (secret !== undefined) {
      this.deviceSecrets.set(deviceId, secret);
    }
    return secret;
  }

  /**
   * B 端核对请求带的时间和滚动密钥（§4.3）。回 undefined 放行。
   * - 没带：hello 放行（旧版也要能打招呼，才知道要更新）；不会 pair.rolling 的旧版交给后面，
   *   功能商量会说要更新；会的却没带（旧配对，没有共享密钥）就拒绝，说要重新配对。
   * - 带了：核对时间差、密钥、同一连接上不往回走。
   */
  private async checkAuth(
    deviceId: string,
    request: RemoteRequest,
    auth: RequestAuth | undefined,
    lastTs: number,
  ): Promise<RemoteResponse | undefined> {
    if (auth === undefined) {
      if (request.op === "hello") {
        return undefined;
      }
      const peer = (await readHostConfig(this.hostFile)).peers.find((p) => p.deviceId === deviceId);
      return peer?.features?.includes("pair.rolling") === true
        ? { ok: false, code: "denied", error: OLD_PAIRING_MESSAGE }
        : undefined;
    }
    const secret = await this.peerSecret(deviceId);
    if (secret === undefined) {
      return { ok: false, code: "denied", error: OLD_PAIRING_MESSAGE };
    }
    const check = checkRequestAuth(secret, auth, this.now(), lastTs);
    return check.ok ? undefined : { ok: false, code: check.code, error: check.error };
  }

  /** B 端：和这台电脑商量好的功能（按它上次报的）。 */
  private peerAgreement(peer: PairedPeer): FeatureAgreement {
    return agreeFeatures(
      this.features,
      peer.features,
      undefined,
      parseFeatureVersions(peer.featureVersions),
    );
  }

  /** B 端：这台电脑缺不缺本机要求的必需功能（按它上次报的功能）。 */
  private peerMissing(peer: PairedPeer): { missingRequired?: readonly string[] } {
    const missing = agreeFeatures(
      this.features,
      peer.features,
      undefined,
      parseFeatureVersions(peer.featureVersions),
    ).peerMissing;
    return missing.length > 0 ? { missingRequired: missing } : {};
  }

  /** A 端：从对方打招呼的回复里读出功能，和本机商量。 */
  private agreementFrom(response: Record<string, unknown>): FeatureAgreement {
    return agreeFeatures(
      this.features,
      parseFeatureList(response["features"]),
      parseFeatureList(response["required"]),
      parseFeatureVersions(response["featureVersions"]),
    );
  }

  async clientView(): Promise<RemoteClientView> {
    const config = await readClientConfig(this.clientFile);
    const mirrors = await this.mirrorStatuses();
    const projects = await this.options.listProjects();
    const names = new Map(projects.map((p) => [p.id, p.name]));
    const devices = new Map(config.devices.map((d) => [d.deviceId, d]));
    return {
      devices: config.devices.map((d) => this.deviceView(d)),
      workspaces: config.workspaces.map((w) => {
        const remoteName = this.hellos
          .get(w.deviceId)
          ?.shares.find((s) => s.projectId === w.remoteProjectId)?.name;
        return {
          id: w.id,
          projectId: w.projectId,
          projectName: names.get(w.projectId) ?? w.projectId,
          deviceId: w.deviceId,
          deviceName: devices.get(w.deviceId)?.name ?? w.deviceId,
          remoteProjectId: w.remoteProjectId,
          ...(remoteName !== undefined ? { remoteProjectName: remoteName } : {}),
          label: w.label,
          ...((m) => (m !== undefined ? { mirror: m } : {}))(mirrors.get(w.id)),
        };
      }),
    };
  }

  /** A 端：每个工作区的代码镜像现在什么样。 */
  private async mirrorStatuses() {
    const out = new Map<string, NonNullable<RemoteWorkspaceInfo["mirror"]>>();
    for (const target of await this.mirrorTargets()) {
      const status = await this.mirrors.status(target).catch(() => undefined);
      if (status !== undefined) {
        const { workspaceId: _id, ...rest } = status;
        out.set(target.workspaceId, rest);
      }
    }
    return out;
  }

  /** 向一台设备打个招呼，更新它开放给我的项目和暂停状态。 */
  async hello(
    device: KnownDevice,
    manualReconnect = false,
    timeoutMs?: number,
  ): Promise<RemoteResponse> {
    if (!manualReconnect && this.peerDisconnected.has(device.deviceId)) {
      return { ok: false, code: "disconnected", error: PEER_DISCONNECTED_MESSAGE };
    }
    const response = await this.pool.request(
      device,
      {
        op: "hello",
        name: this.me().name,
        ...featureFields(this.features),
        ...(manualReconnect ? { manualReconnect: true as const } : {}),
        system: localSystemInfo(),
      },
      timeoutMs,
    );
    this.notePeerDisconnected(device.deviceId, response);
    if (response.ok) {
      const name = typeof response["name"] === "string" ? response["name"] : device.name;
      const switches = parseSwitchesView(response["switches"]);
      const mirrorBefore = this.hellos.get(device.deviceId)?.switches?.mirror;
      this.staleHellos.delete(device.deviceId);
      const system = parseSystemInfo(response["system"]);
      this.hellos.set(device.deviceId, {
        name,
        paused: response["paused"] === true,
        shares: parseShares(response["shares"]),
        agreement: this.agreementFrom(response),
        ...(switches !== undefined ? { switches } : {}),
        ...(system !== undefined ? { system } : {}),
      });
      if (name !== device.name) {
        await this.updateClient((c) => withDeviceName(c, device.deviceId, name));
      }
      // 对方开、关了「存代码」：马上同步或删掉镜像，不等下一轮
      if (switches !== undefined && mirrorBefore !== switches.mirror) {
        void this.mirrors.tick();
      }
      const relayPort =
        typeof response["relayPort"] === "number" ? response["relayPort"] : undefined;
      if (relayPort !== undefined && relayPort !== device.relayPort) {
        await this.updateClient((c) => withDeviceRelayPort(c, device.deviceId, relayPort));
      }
      // 对方的地址列表（七-3 第 2 步）：变了才写
      const addresses = parseHostAddresses(response["addresses"]);
      if (addresses !== undefined && !sameAddresses(addresses, device.addresses)) {
        await this.updateClient((c) => withDeviceAddresses(c, device.deviceId, addresses));
      }
    }
    return response;
  }

  /** 对方说它的主人断开了：记下来、断开连接，之后不再自己连（§4.4）。 */
  private notePeerDisconnected(deviceId: string, response: RemoteResponse): void {
    if (!response.ok && response.code === "disconnected") {
      if (!this.peerDisconnected.has(deviceId)) {
        this.peerDisconnected.add(deviceId);
        this.pool.disconnect(deviceId);
        this.options.onChanged?.();
      }
    } else if (response.ok) {
      this.peerDisconnected.delete(deviceId);
    }
  }

  /** A 这边的人点了「重新连接」（§4.4）：不用配对码。 */
  async reconnect(deviceId: string): Promise<void> {
    const device = (await readClientConfig(this.clientFile)).devices.find(
      (d) => d.deviceId === deviceId,
    );
    if (device === undefined) {
      throw new Error("没有登记这台设备");
    }
    this.pool.disconnect(deviceId);
    const response = await this.hello(device, true);
    if (!response.ok) {
      throw new Error(response.error);
    }
    this.peerDisconnected.delete(deviceId);
    this.options.onChanged?.();
  }

  async refresh(): Promise<void> {
    const config = await readClientConfig(this.clientFile);
    await Promise.all(config.devices.map((d) => this.hello(d)));
  }

  async discover(): Promise<readonly RemoteFoundView[]> {
    const config = await readClientConfig(this.clientFile);
    const known = new Set(config.devices.map((d) => d.deviceId));
    const myId = this.me().deviceId;
    const found = await discoverDevices({ port: this.options.discoveryPort ?? discoveryPort() });
    return found
      .filter((f) => f.deviceId !== myId)
      .map((f) => ({ ...f, known: known.has(f.deviceId) }));
  }

  async probe(
    host: string,
    port: number,
    viaRelayPort?: number,
  ): Promise<{ hostKey: string; fingerprint: string }> {
    return probeHostKey(
      viaRelayPort !== undefined ? await this.relayTarget(viaRelayPort) : { host, port },
    );
  }

  /** 配对。成功后登记设备并记下它开放给我的项目。 */
  async pair(input: {
    readonly host: string;
    readonly port: number;
    readonly code: string;
    readonly hostKey: string;
    /** 经云服务器配对：对方在服务器上的端口。 */
    readonly viaRelayPort?: number;
  }): Promise<KnownDevice> {
    const fingerprint = fingerprintOf(input.hostKey);
    if (fingerprint === undefined) {
      throw new Error("对方的钥匙认不出来");
    }
    const me = this.me();
    const target =
      input.viaRelayPort !== undefined
        ? await this.relayTarget(input.viaRelayPort)
        : { host: input.host, port: input.port };
    const { response, secret } = await pairWithDevice(
      target,
      { deviceId: me.deviceId, privateKey: me.privateKey },
      {
        expectedHostKey: input.hostKey,
        code: input.code.trim(),
        myName: me.name,
        features: featureFields(this.features),
        now: this.now,
      },
    );
    if (!response.ok) {
      throw new Error(response.error);
    }
    const deviceId = response["deviceId"];
    if (!isDeviceId(deviceId)) {
      throw new Error("对方没报设备 ID");
    }
    // 对方会滚动密钥却没给共享密钥：它认得这台电脑的钥匙、直接放进来了，配对码没用上（§4.3）。
    // 不登记、不动原来的密钥，说清楚怎么办。
    if (secret === undefined && this.agreementFrom(response).shared.includes("pair.rolling")) {
      throw new Error(ALREADY_KNOWN_MESSAGE);
    }
    const device: KnownDevice = {
      deviceId,
      name: typeof response["name"] === "string" ? response["name"].slice(0, 40) : input.host,
      hostKey: input.hostKey.trim(),
      fingerprint,
      host: input.viaRelayPort !== undefined ? RELAY_ONLY_HOST : input.host,
      port: input.viaRelayPort !== undefined ? input.viaRelayPort : input.port,
      addedAt: this.now(),
      ...(input.viaRelayPort !== undefined ? { relayPort: input.viaRelayPort } : {}),
      // 对方是 2.2.x 时没有共享密钥：照样登记，功能商量会说要更新对方。
      ...(secret !== undefined ? { secretRef: await this.options.vault.storeSecret(secret) } : {}),
    };
    this.pool.disconnect(deviceId);
    const before = (await readClientConfig(this.clientFile)).devices.find(
      (d) => d.deviceId === deviceId,
    );
    await this.updateClient((c) => withDevice(c, device));
    if (
      before?.secretRef !== undefined &&
      device.secretRef !== undefined &&
      before.secretRef !== device.secretRef
    ) {
      await this.options.vault.forgetSecret?.(before.secretRef);
    }
    if (secret !== undefined) {
      this.deviceSecrets.set(deviceId, secret);
    } else {
      this.deviceSecrets.delete(deviceId);
    }
    this.hellos.set(deviceId, {
      name: device.name,
      paused: response["paused"] === true,
      shares: parseShares(response["shares"]),
      agreement: this.agreementFrom(response),
    });
    void this.audit({
      at: this.now(),
      side: "client",
      deviceId,
      deviceName: device.name,
      op: "pair",
      ok: true,
    });
    // 配对用的是一条临时连接；接着用连接池打个招呼，之后就一直用这条。
    await this.hello(device);
    return device;
  }

  async removeDevice(deviceId: string): Promise<void> {
    this.pool.disconnect(deviceId);
    this.hellos.delete(deviceId);
    const removed = (await readClientConfig(this.clientFile)).devices.find(
      (d) => d.deviceId === deviceId,
    );
    await this.updateClient((c) => withoutDevice(c, deviceId));
    this.deviceSecrets.delete(deviceId);
    if (removed?.secretRef !== undefined) {
      await this.options.vault.forgetSecret?.(removed.secretRef);
    }
  }

  async addWorkspace(input: {
    readonly projectId: string;
    readonly deviceId: string;
    readonly remoteProjectId: string;
    readonly label: string;
  }): Promise<void> {
    const projects = await this.options.listProjects();
    if (!projects.some((p) => p.id === input.projectId)) {
      throw new Error("没有这个项目");
    }
    let error: string | undefined;
    await this.updateClient((c) => {
      const result = addWorkspace(c, input);
      if (!result.ok) {
        error = result.error;
        return c;
      }
      return result.config;
    });
    if (error !== undefined) {
      throw new Error(error);
    }
  }

  async removeWorkspace(id: string): Promise<void> {
    await this.updateClient((c) => withoutWorkspace(c, id));
  }

  /** A 端发请求（第三期的工作台工具用）。 */
  async request(
    deviceId: string,
    request: RemoteRequest,
    timeoutMs?: number,
  ): Promise<RemoteResponse> {
    const device = (await readClientConfig(this.clientFile)).devices.find(
      (d) => d.deviceId === deviceId,
    );
    if (device === undefined) {
      return { ok: false, code: "failed", error: "没有登记这台设备" };
    }
    if (request.op !== "hello") {
      // 功能兼容（设计 §5.10）：先打过招呼才知道两边都会什么；只发两边都会的。
      if (this.needsHello(deviceId)) {
        const hello = await this.hello(device);
        if (!hello.ok) {
          return hello;
        }
      }
      const agreement = this.hellos.get(deviceId)?.agreement;
      if (agreement !== undefined) {
        const missing = missingRequiredMessage(agreement);
        if (missing !== undefined) {
          return { ok: false, code: "missing-required", error: missing };
        }
        if (
          agreement.shared.includes("pair.rolling") &&
          (await this.deviceSecret(deviceId)) === undefined
        ) {
          return { ok: false, code: "denied", error: OLD_PAIRING_MESSAGE };
        }
        if (!agreement.shared.includes(OP_FEATURE[request.op])) {
          return { ok: false, code: "unsupported", error: "这个工作区没有这项操作" };
        }
      }
    }
    // §4.4：对方的主人断开了：不自己连回去，马上告诉 AI。
    if (this.peerDisconnected.has(deviceId)) {
      return { ok: false, code: "disconnected", error: PEER_DISCONNECTED_MESSAGE };
    }
    // §7：弱网下用同一个编号重发；只有两边都会 msg.ack 才给编号、按行号取输出。
    const ack = this.hellos.get(deviceId)?.agreement.shared.includes("msg.ack") === true;
    const channel = "projectId" in request ? request.projectId : "";
    const key = `${deviceId}|${channel}`;
    // 按行号取输出：每个窗口（界面上的人算一个）各记各的，不拿别人的行号去取
    const pollKey = `${key}|${"caller" in request ? (request.caller.windowId ?? "human") : ""}`;
    const from = this.pollFrom.get(pollKey);
    const outgoing: RemoteRequest =
      ack && request.op === "shell.poll" && request.from === undefined && from !== undefined
        ? { ...request, from }
        : // §15.2：这个窗口读过这个文件，写的时候带上读到的样子；读过以后被人改了 B 会拒绝。
          this.readHashes.outgoing(deviceId, request);
    const response = await sendReliably(outgoing, {
      send: (r) => this.pool.request(device, r, timeoutMs),
      // 不主动断开：断了的连接池会自己丢掉、下次重连；半死的连接靠心跳（10 秒 × 3）发现。
      // 主动断开会把同一台设备上别的、正在等回复的请求一起掐掉（§7）。
      reset: () => {},
      ack,
      makeMsgId: () => {
        this.msgSeq += 1;
        return newMsgId(this.me().deviceId, channel, this.msgSeq);
      },
      ...(this.options.retryDelays !== undefined ? { delays: this.options.retryDelays } : {}),
    });
    this.notePeerDisconnected(deviceId, response);
    this.readHashes.observe(deviceId, request, response);
    // §15.2：AI 按做法起的，记下是谁的；跑完、被外部结束的在这里看到
    if (
      response.ok &&
      (request.op === "recipe.run" ||
        request.op === "recipe.status" ||
        request.op === "recipe.stop")
    ) {
      await this.observeRecipeRun(
        deviceId,
        request.projectId,
        request.op === "recipe.run" ? request.caller : {},
        response["run"] as Record<string, unknown> | undefined,
      );
    }
    // §15：记下正在跑的命令是哪个 AI 窗口起的（人在界面上停的时候要知道停的是谁的）
    // 只在命令真的起了、或者真的结束了的时候改；别的窗口被拒（「还在跑」）不动它。
    if (request.op === "shell.exec" && response.ok) {
      if (request.caller.windowId !== undefined && response["status"] === "running") {
        this.aiRunning.set(key, {
          windowId: request.caller.windowId,
          windowTitle: request.caller.windowTitle ?? request.caller.windowId,
          command: request.command,
          at: this.now(),
        });
      } else {
        // 人起的命令、或者马上跑完了：现在跑着的不是 AI 的
        this.aiRunning.delete(key);
      }
    } else if (
      (request.op === "shell.poll" && response.ok && response["status"] === "done") ||
      (request.op === "shell.interrupt" && response.ok)
    ) {
      this.aiRunning.delete(key);
    }
    if (
      response.ok &&
      (request.op === "shell.exec" || request.op === "shell.poll") &&
      typeof response["next"] === "number"
    ) {
      this.pollFrom.set(pollKey, response["next"]);
    }
    if (!response.ok && response.code === "offline") {
      const at = this.lastOnline.get(deviceId);
      const ago =
        at === undefined
          ? "这次启动以后还没连上过"
          : `${Math.max(1, Math.round((this.now() - at) / 60_000))} 分钟前还在线`;
      return { ...response, error: `对方离线（${ago}）：${response.error}` };
    }
    return response;
  }

  /** 第三期：某个本机项目的远程工作区（给 AI 工具和角色说明）。没打过招呼的设备先打一次。 */
  async workspaceInfos(projectId: string): Promise<readonly RemoteWorkspaceInfo[]> {
    const config = await readClientConfig(this.clientFile);
    const mirrors = await this.mirrorStatuses();
    const mine = config.workspaces.filter((w) => w.projectId === projectId);
    const devices = new Map(config.devices.map((d) => [d.deviceId, d]));
    for (const deviceId of new Set(mine.map((w) => w.deviceId))) {
      const device = devices.get(deviceId);
      if (device !== undefined && this.needsHello(deviceId)) {
        await this.hello(device).catch(() => undefined);
      }
    }
    return mine.map((w) => {
      const hello = this.hellos.get(w.deviceId);
      const share = hello?.shares.find((s) => s.projectId === w.remoteProjectId);
      const missing = hello !== undefined ? missingRequiredMessage(hello.agreement) : undefined;
      return {
        id: w.id,
        label: w.label,
        deviceId: w.deviceId,
        deviceName: devices.get(w.deviceId)?.name ?? w.deviceId,
        remoteProjectId: w.remoteProjectId,
        ...(share !== undefined
          ? {
              remoteProjectName: share.name,
              maxPermission: share.maxPermission,
              shell: share.shell,
            }
          : {}),
        state: this.pool.status(w.deviceId).state,
        ...(hello !== undefined ? { ops: opsForFeatures(hello.agreement.shared) } : {}),
        ...(missing !== undefined ? { blocked: missing } : {}),
        ...((m) => (m !== undefined ? { mirror: m } : {}))(mirrors.get(w.id)),
      };
    });
  }

  /** 第三期：给工作台工具用的依赖。 */
  toolDeps(): RemoteToolDeps {
    return {
      workspaces: (projectId) => this.workspaceInfos(projectId),
      request: (deviceId, request, timeoutMs) => this.request(deviceId, request, timeoutMs),
      interruptions: {
        check: async (projectId, windowId, action) => {
          const items = await this.interruptions.forWindow(projectId, windowId);
          if (items.length === 0) {
            return { prefix: "" };
          }
          const task = await this.interruptBridge
            ?.taskOfWindow({ projectId, windowId })
            .catch(() => undefined);
          return checkInterruptions(items, action, task);
        },
        ack: async (id, windowId) => (await this.interruptions.ack(id, windowId)) !== undefined,
      },
      taskOf: async (projectId, windowId) =>
        this.interruptBridge?.taskOfWindow({ projectId, windowId }).catch(() => undefined),
      windowClosed: (windowId) => this.windowClosed(windowId),
      transfers: {
        start: (input) => this.startTransfer(input),
        list: async (projectId) =>
          (await this.transfers.list()).filter((r) => r.projectId === projectId),
        place: (id, dest, caller) => this.transfers.place(id, dest, caller),
      },
      audit: this.audit,
      now: this.now,
    };
  }

  /** A 端：传输一栏（本机发起的）。 */
  async transfersView(): Promise<readonly RemoteTransferView[]> {
    const config = await readClientConfig(this.clientFile);
    const devices = new Map(config.devices.map((d) => [d.deviceId, d.name]));
    const labels = new Map(config.workspaces.map((w) => [w.id, w.label]));
    return (await this.transfers.list()).map((r) => ({
      id: r.id,
      direction: r.direction,
      deviceName: devices.get(r.deviceId) ?? r.deviceId,
      workspaceLabel: labels.get(r.workspaceId) ?? r.workspaceId,
      source: r.source,
      fileCount: r.files.length,
      total: r.total,
      done: r.done,
      ...(r.rate !== undefined ? { rate: r.rate } : {}),
      status: r.status,
      ...(r.error !== undefined ? { error: r.error } : {}),
      by: r.caller.windowTitle ?? r.caller.windowId ?? "",
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      ...(r.placedTo !== undefined ? { placedTo: r.placedTo } : {}),
    }));
  }

  /** A 端：发起一次传输（AI 工具用）。马上回编号，后台传。 */
  async startTransfer(input: {
    readonly workspaceId: string;
    readonly direction: "push" | "pull";
    readonly path: string;
    readonly caller: RemoteCaller;
    readonly allowTypes?: readonly string[];
  }): Promise<TransferRecord> {
    const target = await this.workspaceTarget(input.workspaceId);
    // 开关在 B 那边随时会改：先打个招呼拿到现在的样子，关着就马上告诉 AI，不登记一条注定失败的
    const device = (await readClientConfig(this.clientFile)).devices.find(
      (d) => d.deviceId === target.deviceId,
    );
    if (device !== undefined) {
      const hello = await this.hello(device);
      if (hello.ok && this.hellos.get(device.deviceId)?.switches?.transfer === false) {
        throw new Error(
          `对方（${device.name} 的主人）没给本机开「传文件」。不要换着法子绕过（比如拆成很多次写文件）；告诉管理者或用户，请用户在 FF-pane 的设置 → 远程里点「请求打开」`,
        );
      }
    }
    return this.transfers.start({
      direction: input.direction,
      workspaceId: input.workspaceId,
      deviceId: target.deviceId,
      projectId: target.projectId,
      remoteProjectId: target.remoteProjectId,
      path: input.path,
      caller: input.caller,
      ...(input.allowTypes !== undefined ? { allowTypes: input.allowTypes } : {}),
    });
  }

  /** A 端：请对方的主人打开开关（§4.5）。对方面板里出现请求，不弹窗。 */
  async requestSwitch(
    deviceId: string,
    name: RemoteSwitchName,
    by?: string,
  ): Promise<{ readonly already: boolean }> {
    const config = await readClientConfig(this.clientFile);
    const workspace = config.workspaces.find((w) => w.deviceId === deviceId);
    const projectId = workspace?.remoteProjectId ?? this.hellos.get(deviceId)?.shares[0]?.projectId;
    if (projectId === undefined) {
      throw new Error("对方还没给本机开放项目，先配对、挂上远程工作区");
    }
    const response = await this.request(deviceId, {
      op: "switch.request",
      projectId,
      name,
      caller: { ...this.humanCaller(), ...(by !== undefined ? { windowTitle: by } : {}) },
    });
    if (!response.ok) {
      throw new Error(response.error);
    }
    return { already: response["already"] === true };
  }

  /** A 端：找远程工作区对应的设备和对方项目。 */
  private async workspaceTarget(
    workspaceId: string,
  ): Promise<{ deviceId: string; remoteProjectId: string; label: string; projectId: string }> {
    const config = await readClientConfig(this.clientFile);
    const workspace = config.workspaces.find((w) => w.id === workspaceId);
    if (workspace === undefined) {
      throw new Error("没有这个远程工作区");
    }
    return {
      deviceId: workspace.deviceId,
      remoteProjectId: workspace.remoteProjectId,
      label: workspace.label,
      projectId: workspace.projectId,
    };
  }

  /** A 端：停之前先说清楚停的是什么（§15.2）：是哪个执行者、哪个任务、多久以前起的。人起的不说。 */
  async clientInterruptPreview(workspaceId: string): Promise<{
    readonly ai?: {
      readonly windowTitle: string;
      readonly command: string;
      readonly startedAt: number;
      readonly taskTitle?: string;
    };
  }> {
    const target = await this.workspaceTarget(workspaceId);
    const running = this.aiRunning.get(`${target.deviceId}|${target.remoteProjectId}`);
    if (running === undefined) {
      return {};
    }
    const task = await this.interruptBridge
      ?.taskOfWindow({ projectId: target.projectId, windowId: running.windowId })
      .catch(() => undefined);
    return {
      ai: {
        windowTitle: running.windowTitle,
        command: running.command,
        startedAt: running.at,
        ...(task !== undefined ? { taskTitle: task.title } : {}),
      },
    };
  }

  /** A 端：人停了 AI 起的命令（§15.2）：记下来、任务转给用户定、告诉管理者。 */
  private async registerInterruption(
    target: { readonly deviceId: string; readonly projectId: string },
    running: { readonly windowId: string; readonly windowTitle: string; readonly command: string },
    how?: InterruptHow,
  ): Promise<void> {
    const bridge = this.interruptBridge;
    const task = await bridge
      ?.taskOfWindow({ projectId: target.projectId, windowId: running.windowId })
      .catch(() => undefined);
    const deviceName =
      (await readClientConfig(this.clientFile)).devices.find((d) => d.deviceId === target.deviceId)
        ?.name ?? target.deviceId;
    const at = this.now();
    const id = `i-${at.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    await this.interruptions.add({
      id,
      at,
      projectId: target.projectId,
      windowId: running.windowId,
      windowTitle: running.windowTitle,
      deviceName,
      command: running.command,
      ...(how !== undefined ? { how } : {}),
      ...(task !== undefined ? { taskId: task.id, taskTitle: task.title } : {}),
      acked: false,
      decision: "pending",
    });
    if (bridge === undefined) {
      return;
    }
    const what = `执行者「${running.windowTitle}」${task !== undefined ? `在任务「${task.title}」里` : ""}在 ${deviceName} 上起的「${running.command.slice(0, 120)}」`;
    const happened = howText(how);
    const reason =
      how === "external" ? "被外部结束" : how === "window-closed" ? "窗口被关" : "被用户中断";
    if (task !== undefined) {
      await bridge
        .markTaskInterrupted({
          projectId: target.projectId,
          taskId: task.id,
          note: `${reason}：${what}${happened}（中断编号 ${id}），等用户决定：${INTERRUPT_CHOICES.join(" / ")}`,
        })
        .catch(() => undefined);
    }
    await bridge
      .notifyManager({
        projectId: target.projectId,
        fromTitle: "用户",
        text: `${what}${happened}（中断编号 ${id}）。已经请用户决定（${INTERRUPT_CHOICES.join(" / ")}），定之前这个执行者在这个任务里不能再跑命令；用户的决定会再告诉你。`,
      })
      .catch(() => false);
    const decisionId = await bridge
      .requestDecision({
        projectId: target.projectId,
        question: `${what}${how === undefined ? "被你停了" : happened}，接下来怎么办？`,
        options: INTERRUPT_CHOICES,
        onAnswer: (choice) => {
          void this.interruptions.decide(id, decisionOf(choice));
        },
      })
      .catch(() => undefined);
    if (decisionId !== undefined) {
      await this.interruptions.setDecisionId(id, decisionId);
    }
  }

  /** A 端的人在界面上敲命令、看会话时用的身份：档报全放开，由 B 的上限说了算。 */
  private humanCaller() {
    return { permission: "yolo" as const, windowTitle: `${this.me().name} 的人（界面）` };
  }

  async clientSession(workspaceId: string, after: number): Promise<RemoteResponse> {
    const target = await this.workspaceTarget(workspaceId);
    return this.request(target.deviceId, {
      op: "session.read",
      projectId: target.remoteProjectId,
      after,
      caller: this.humanCaller(),
    });
  }

  async clientRun(workspaceId: string, command: string): Promise<RemoteResponse> {
    const target = await this.workspaceTarget(workspaceId);
    const response = await this.request(target.deviceId, {
      op: "shell.exec",
      projectId: target.remoteProjectId,
      command,
      waitSec: 0,
      caller: this.humanCaller(),
    });
    void this.audit({
      at: this.now(),
      side: "client",
      deviceId: target.deviceId,
      windowTitle: "（界面）",
      projectId: target.remoteProjectId,
      op: "shell.exec",
      command,
      ok: response.ok,
      ...(response.ok ? {} : { error: response.error }),
    });
    return response;
  }

  async clientInterrupt(workspaceId: string, expectStartedAt?: number): Promise<RemoteResponse> {
    const target = await this.workspaceTarget(workspaceId);
    const running = this.aiRunning.get(`${target.deviceId}|${target.remoteProjectId}`);
    // §15.2：人看到的是那一条才停；这期间换成别的命令（或者那条已经跑完）就不停，让人重新看
    if (expectStartedAt !== undefined && running?.at !== expectStartedAt) {
      return {
        ok: false,
        code: "busy",
        error: "要停的那条命令已经跑完或换了一条，没停：再点一次停止，看清楚现在跑的是谁的",
      };
    }
    const response = await this.request(target.deviceId, {
      op: "shell.interrupt",
      projectId: target.remoteProjectId,
      caller: this.humanCaller(),
    });
    if (response.ok && running !== undefined) {
      await this.registerInterruption(target, running);
    }
    return response;
  }

  async close(): Promise<void> {
    this.desktopViewers?.closeAll();
    if (this.recordsTimer !== undefined) {
      clearInterval(this.recordsTimer);
    }
    if (this.routeTimer !== undefined) {
      clearInterval(this.routeTimer);
    }
    this.networkWatch?.stop();
    this.transfers.close();
    if (this.recipeWatchTimer !== undefined) {
      clearInterval(this.recipeWatchTimer);
    }
    if (this.mirrorTimer !== undefined) {
      clearInterval(this.mirrorTimer);
    }
    await this.recipeRunner.dispose();
    this.publisher.stop();
    await this.sessions?.close();
    this.pool.close();
    await this.stopServer();
  }
}
