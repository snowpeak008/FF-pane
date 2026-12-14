/**
 * 远程主机：B 端配置（R1.2），存 `remote/host.json`。
 *
 * - 允许连接开关、端口；
 * - 开放项目：B 的主人允许别的电脑连的本机项目，每个带最高权限档和命令行；
 * - 已配对的电脑：配对成功的 A，带公钥和能用哪些开放项目。
 *   七-1 起项目通道一对一（docs/远程多平台与联机方式计划.md §3）：一个开放项目只给一台电脑，
 *   后给的那台拿走（界面上先拦住）；旧配置里给了好几台的，留给最近配对的那台。
 *
 * 这里只有纯函数和读写；监听、鉴权在 host-server.ts。
 */

import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isWorkbenchPermissionLevel, type WorkbenchPermissionLevel } from "@ff-pane/shared";
import { writeTextAtomic } from "@ff-pane/storage";
import { cleanDeviceName, fingerprintOf, remoteDir } from "./identity";
import {
  encodeFeatureVersions,
  type FeatureVersionsWire,
  isRemoteSwitchName,
  parseFeatureList,
  parseFeatureVersions,
  type RemoteSwitchName,
} from "./protocol";
import { parseRecipes, type Recipe } from "./recipes";

export const DEFAULT_REMOTE_PORT = 47210;
export const REMOTE_SHELLS = ["powershell", "cmd", "zsh", "bash"] as const;
export type RemoteShell = (typeof REMOTE_SHELLS)[number];
/** zsh、bash（Mac、Linux，八）。 */
export type PosixShell = "zsh" | "bash";

export function isPosixShell(shell: string): shell is PosixShell {
  return shell === "zsh" || shell === "bash";
}

/** 每个系统能选的命令行，第一个是默认的（Mac 默认 zsh，Linux 默认 bash）。 */
export function remoteShellsFor(platform: NodeJS.Platform): readonly RemoteShell[] {
  if (platform === "win32") {
    return ["powershell", "cmd"];
  }
  return platform === "darwin" ? ["zsh", "bash"] : ["bash", "zsh"];
}

export function defaultRemoteShell(platform: NodeJS.Platform = process.platform): RemoteShell {
  return remoteShellsFor(platform)[0] ?? "powershell";
}

export interface RemoteShare {
  readonly projectId: string;
  readonly maxPermission: WorkbenchPermissionLevel;
  readonly shell: RemoteShell;
  /** B 的主人给这个项目登记的做法（§9.2）。 */
  readonly recipes?: readonly Recipe[];
}

export interface PairedPeer {
  readonly deviceId: string;
  readonly name: string;
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly pairedAt: number;
  /** 这台电脑能用的开放项目。 */
  readonly projectIds: readonly string[];
  /** 这台电脑上次打招呼报的功能（设计 §5.10）；没有就是没报过，当 2.1.x。B 重启后靠它查必需功能。 */
  readonly features?: readonly string[];
  /** 共享密钥在系统加密存储里的编号（§4.3）；七-1 以前配对的没有，要重新配对。 */
  readonly secretRef?: string;
  /** B 的主人点了断开的时间（§4.4）。在 A 那边的人点「重新连接」之前，这台的请求一律回「断开了」。 */
  readonly disconnectedAt?: number;
  /** 这台电脑上次打招呼报的功能版本（§11）；没有就是没报过，当 2.2.x 及以前（全是版本 1）。 */
  readonly featureVersions?: FeatureVersionsWire;
  /** B 的主人给这台电脑开的开关（§4.5）；没写的是关。 */
  readonly switches?: PeerSwitches;
  /** 这台电脑请 B 的主人打开的开关（进远程面板，不弹窗）；开了或主人点了「不开」就清掉。 */
  readonly switchRequests?: readonly SwitchRequest[];
}

export type PeerSwitches = Readonly<Partial<Record<RemoteSwitchName, true>>>;

export interface SwitchRequest {
  readonly name: RemoteSwitchName;
  readonly at: number;
  /** 谁请的（A 的哪个窗口，或者 A 的人）。 */
  readonly by?: string;
}

/** 从公网连过来（七-3，§5）。没写就是关。 */
export interface PublicAccess {
  /** 「允许从公网连接」：关着时公网来源直接断。 */
  readonly enabled: boolean;
  /** B 的主人填的公网地址（域名或 IP），打招呼时报给对方。 */
  readonly host?: string;
  /** 路由器上对外的端口（端口映射可以和本机端口不一样）；没写就是本机端口。 */
  readonly port?: number;
  /** 用 UPnP 让路由器自己开口子（七-3 第 4 步），默认关。 */
  readonly upnp?: boolean;
}

export interface HostConfig {
  readonly v: 1;
  readonly enabled: boolean;
  readonly port: number;
  readonly shares: readonly RemoteShare[];
  readonly peers: readonly PairedPeer[];
  readonly publicAccess?: PublicAccess;
}

export const EMPTY_HOST_CONFIG: HostConfig = {
  v: 1,
  enabled: false,
  port: DEFAULT_REMOTE_PORT,
  shares: [],
  peers: [],
};

export function hostConfigFile(globalRoot: string): string {
  return join(remoteDir(globalRoot), "host.json");
}

export function isRemoteShell(value: unknown): value is RemoteShell {
  return typeof value === "string" && (REMOTE_SHELLS as readonly string[]).includes(value);
}

export function isValidPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1024 && value <= 65535;
}

/** 设备 ID 的样子（FF-pane 自己生成的 UUID；别的拒绝，免得拿怪字符串当用户名）。 */
export function isDeviceId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f-]{8,64}$/i.test(value);
}

function parseShare(raw: unknown): RemoteShare | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  if (typeof r["projectId"] !== "string" || r["projectId"] === "") {
    return undefined;
  }
  return {
    projectId: r["projectId"],
    maxPermission: isWorkbenchPermissionLevel(r["maxPermission"])
      ? r["maxPermission"]
      : "read-only",
    shell: isRemoteShell(r["shell"]) ? r["shell"] : defaultRemoteShell(),
    ...(Array.isArray(r["recipes"]) && r["recipes"].length > 0
      ? { recipes: parseRecipes(r["recipes"]) }
      : {}),
  };
}

function parsePeer(raw: unknown): PairedPeer | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const publicKey = typeof r["publicKey"] === "string" ? r["publicKey"] : "";
  const fingerprint = fingerprintOf(publicKey);
  if (!isDeviceId(r["deviceId"]) || fingerprint === undefined) {
    return undefined;
  }
  const features = parseFeatureList(r["features"]);
  const versions = parseFeatureVersions(r["featureVersions"]);
  return {
    deviceId: r["deviceId"],
    name: cleanDeviceName(typeof r["name"] === "string" ? r["name"] : "", "?"),
    publicKey,
    fingerprint,
    pairedAt: typeof r["pairedAt"] === "number" ? r["pairedAt"] : 0,
    projectIds: Array.isArray(r["projectIds"])
      ? r["projectIds"].filter((id): id is string => typeof id === "string")
      : [],
    ...(features !== undefined ? { features } : {}),
    ...(versions !== undefined ? { featureVersions: encodeFeatureVersions(versions) } : {}),
    ...(typeof r["secretRef"] === "string" && r["secretRef"] !== ""
      ? { secretRef: r["secretRef"] }
      : {}),
    ...(typeof r["disconnectedAt"] === "number" ? { disconnectedAt: r["disconnectedAt"] } : {}),
    ...parseSwitches(r["switches"], r["switchRequests"]),
  };
}

function parseSwitches(
  rawSwitches: unknown,
  rawRequests: unknown,
): { switches?: PeerSwitches; switchRequests?: readonly SwitchRequest[] } {
  const switches: Partial<Record<RemoteSwitchName, true>> = {};
  if (typeof rawSwitches === "object" && rawSwitches !== null) {
    for (const [name, on] of Object.entries(rawSwitches)) {
      if (isRemoteSwitchName(name) && on === true) {
        switches[name] = true;
      }
    }
  }
  const requests = Array.isArray(rawRequests)
    ? rawRequests.flatMap((item): SwitchRequest[] => {
        if (typeof item !== "object" || item === null) {
          return [];
        }
        const r = item as Record<string, unknown>;
        return isRemoteSwitchName(r["name"]) && typeof r["at"] === "number"
          ? [
              {
                name: r["name"],
                at: r["at"],
                ...(typeof r["by"] === "string" ? { by: r["by"].slice(0, 200) } : {}),
              },
            ]
          : [];
      })
    : [];
  return {
    ...(Object.keys(switches).length > 0 ? { switches } : {}),
    ...(requests.length > 0 ? { switchRequests: requests } : {}),
  };
}

/** 这台电脑的这个开关开着没有。 */
export function switchOn(peer: PairedPeer, name: RemoteSwitchName): boolean {
  return peer.switches?.[name] === true;
}

/** B 的主人开、关一个开关。开了就清掉这个开关的请求。 */
export function withPeerSwitch(
  config: HostConfig,
  deviceId: string,
  name: RemoteSwitchName,
  on: boolean,
): HostConfig {
  return {
    ...config,
    peers: config.peers.map((p) => {
      if (p.deviceId !== deviceId) {
        return p;
      }
      const { switches: oldSwitches, switchRequests: oldRequests, ...rest } = p;
      const switches: Partial<Record<RemoteSwitchName, true>> = { ...oldSwitches };
      if (on) {
        switches[name] = true;
      } else {
        delete switches[name];
      }
      const requests = (oldRequests ?? []).filter((r) => !on || r.name !== name);
      return {
        ...rest,
        ...(Object.keys(switches).length > 0 ? { switches } : {}),
        ...(requests.length > 0 ? { switchRequests: requests } : {}),
      };
    }),
  };
}

/** A 请 B 的主人打开开关：同一个开关只留最新的一条；已经开着的不记。 */
export function withSwitchRequest(
  config: HostConfig,
  deviceId: string,
  request: SwitchRequest,
): HostConfig {
  return {
    ...config,
    peers: config.peers.map((p) => {
      if (p.deviceId !== deviceId || switchOn(p, request.name)) {
        return p;
      }
      return {
        ...p,
        switchRequests: [
          ...(p.switchRequests ?? []).filter((r) => r.name !== request.name),
          request,
        ],
      };
    }),
  };
}

/** B 的主人点了「不开」：清掉这个请求。 */
export function withoutSwitchRequest(
  config: HostConfig,
  deviceId: string,
  name: RemoteSwitchName,
): HostConfig {
  return {
    ...config,
    peers: config.peers.map((p) => {
      if (p.deviceId !== deviceId) {
        return p;
      }
      const { switchRequests: old, ...rest } = p;
      const requests = (old ?? []).filter((r) => r.name !== name);
      return requests.length > 0 ? { ...rest, switchRequests: requests } : rest;
    }),
  };
}

export function parseHostConfig(text: string | undefined): HostConfig {
  if (text === undefined) {
    return EMPTY_HOST_CONFIG;
  }
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const shares = Array.isArray(raw["shares"])
      ? raw["shares"].map(parseShare).filter((s): s is RemoteShare => s !== undefined)
      : [];
    const peers = Array.isArray(raw["peers"])
      ? raw["peers"].map(parsePeer).filter((p): p is PairedPeer => p !== undefined)
      : [];
    const publicAccess = parsePublicAccess(raw["publicAccess"]);
    return {
      v: 1,
      enabled: raw["enabled"] === true,
      port: isValidPort(raw["port"]) ? raw["port"] : DEFAULT_REMOTE_PORT,
      shares: dedupeBy(shares, (s) => s.projectId),
      peers: oneProjectOnePeer(dedupeBy(peers, (p) => p.deviceId)),
      ...(publicAccess !== undefined ? { publicAccess } : {}),
    };
  } catch {
    return EMPTY_HOST_CONFIG;
  }
}

/** 一个开放项目只留给一台电脑：给了好几台的，留给最近配对的那台。 */
function oneProjectOnePeer(peers: readonly PairedPeer[]): PairedPeer[] {
  const owner = new Map<string, PairedPeer>();
  for (const peer of peers) {
    for (const projectId of peer.projectIds) {
      const before = owner.get(projectId);
      if (before === undefined || peer.pairedAt > before.pairedAt) {
        owner.set(projectId, peer);
      }
    }
  }
  return peers.map((p) => ({
    ...p,
    projectIds: p.projectIds.filter((id) => owner.get(id) === p),
  }));
}

/** 把这些项目从别的电脑那里拿走（一对一）。 */
function takeFromOthers(
  peers: readonly PairedPeer[],
  deviceId: string,
  projectIds: readonly string[],
): PairedPeer[] {
  const taken = new Set(projectIds);
  return peers.map((p) =>
    p.deviceId === deviceId ? p : { ...p, projectIds: p.projectIds.filter((id) => !taken.has(id)) },
  );
}

/** 这个开放项目给了哪台电脑（一对一，最多一台）。 */
export function projectOwner(config: HostConfig, projectId: string): PairedPeer | undefined {
  return config.peers.find((p) => p.projectIds.includes(projectId));
}

function dedupeBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const k = key(item);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(item);
    }
  }
  return out;
}

/** 路由器对外的端口：1 到 65535 都行（可以映射成 443 这类）。 */
export function isPublicPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** 公网地址：域名或 IP，不带空白和奇怪字符。 */
export function isPublicHost(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 253 &&
    /^[A-Za-z0-9.\-:[\]]+$/.test(value)
  );
}

function parsePublicAccess(raw: unknown): PublicAccess | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  return {
    enabled: r["enabled"] === true,
    ...(isPublicHost(r["host"]) ? { host: r["host"] } : {}),
    ...(isPublicPort(r["port"]) ? { port: r["port"] } : {}),
    ...(r["upnp"] === true ? { upnp: true } : {}),
  };
}

export function publicEnabled(config: HostConfig): boolean {
  return config.publicAccess?.enabled === true;
}

/**
 * 改公网设置。host：不给是不动，空字符串是清掉；port：不给是不动，null 是清掉（用本机端口）；
 * upnp：不给是不动。
 */
export function withPublicAccess(
  config: HostConfig,
  input: {
    readonly enabled: boolean;
    readonly host?: string;
    readonly port?: number | null;
    readonly upnp?: boolean;
  },
): HostConfig {
  const host = input.host !== undefined ? input.host.trim() : (config.publicAccess?.host ?? "");
  if (host !== "" && !isPublicHost(host)) {
    throw new Error(`公网地址只能填域名或 IP：${host}`);
  }
  if (input.port !== undefined && input.port !== null && !isPublicPort(input.port)) {
    throw new Error(`对外端口要在 1 到 65535 之间：${String(input.port)}`);
  }
  const port = input.port === undefined ? config.publicAccess?.port : (input.port ?? undefined);
  const upnp = input.upnp ?? config.publicAccess?.upnp === true;
  return {
    ...config,
    publicAccess: {
      enabled: input.enabled,
      ...(host !== "" ? { host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(upnp ? { upnp: true } : {}),
    },
  };
}

export function withEnabled(config: HostConfig, enabled: boolean): HostConfig {
  return { ...config, enabled };
}

export function withPort(config: HostConfig, port: number): HostConfig {
  if (!isValidPort(port)) {
    throw new Error(`端口要在 1024 到 65535 之间：${String(port)}`);
  }
  return { ...config, port };
}

/** 新增或改一个开放项目（没带做法时留着原来的做法）。 */
export function withShare(config: HostConfig, share: RemoteShare): HostConfig {
  const others = config.shares.filter((s) => s.projectId !== share.projectId);
  const index = config.shares.findIndex((s) => s.projectId === share.projectId);
  const before = config.shares[index];
  const shares = [...others];
  shares.splice(
    index < 0 ? shares.length : index,
    0,
    share.recipes === undefined && before?.recipes !== undefined
      ? { ...share, recipes: before.recipes }
      : share,
  );
  return { ...config, shares };
}

/** 改一个开放项目的做法（fn 拿到原来的，回新的）。 */
export function withRecipes(
  config: HostConfig,
  projectId: string,
  fn: (recipes: readonly Recipe[]) => readonly Recipe[],
): HostConfig {
  return {
    ...config,
    shares: config.shares.map((s) => {
      if (s.projectId !== projectId) {
        return s;
      }
      const { recipes: old, ...rest } = s;
      const next = fn(old ?? []);
      return next.length > 0 ? { ...rest, recipes: next } : rest;
    }),
  };
}

/** 收回一个开放项目：所有已配对电脑都不能再用它。 */
export function withoutShare(config: HostConfig, projectId: string): HostConfig {
  return {
    ...config,
    shares: config.shares.filter((s) => s.projectId !== projectId),
    peers: config.peers.map((p) => ({
      ...p,
      projectIds: p.projectIds.filter((id) => id !== projectId),
    })),
  };
}

/** 配对成功：登记（同一台重新配对就替换钥匙、合并项目）。 */
export function withPeer(config: HostConfig, peer: PairedPeer): HostConfig {
  const shared = new Set(config.shares.map((s) => s.projectId));
  const previous = config.peers.find((p) => p.deviceId === peer.deviceId);
  const projectIds = [...new Set([...(previous?.projectIds ?? []), ...peer.projectIds])].filter(
    (id) => shared.has(id),
  );
  return {
    ...config,
    peers: [
      ...takeFromOthers(
        config.peers.filter((p) => p.deviceId !== peer.deviceId),
        peer.deviceId,
        projectIds,
      ),
      { ...peer, projectIds },
    ],
  };
}

/** 记下（或清掉）「B 的主人断开了这台」。 */
export function withPeerDisconnected(
  config: HostConfig,
  deviceId: string,
  at: number | undefined,
): HostConfig {
  return {
    ...config,
    peers: config.peers.map((p) => {
      if (p.deviceId !== deviceId) {
        return p;
      }
      const { disconnectedAt: _old, ...rest } = p;
      return at === undefined ? rest : { ...rest, disconnectedAt: at };
    }),
  };
}

export function withoutPeer(config: HostConfig, deviceId: string): HostConfig {
  return { ...config, peers: config.peers.filter((p) => p.deviceId !== deviceId) };
}

export function withPeerProjects(
  config: HostConfig,
  deviceId: string,
  projectIds: readonly string[],
): HostConfig {
  const shared = new Set(config.shares.map((s) => s.projectId));
  const chosen = [...new Set(projectIds)].filter((id) => shared.has(id));
  return {
    ...config,
    peers: takeFromOthers(config.peers, deviceId, chosen).map((p) =>
      p.deviceId === deviceId ? { ...p, projectIds: chosen } : p,
    ),
  };
}

export function withPeerName(config: HostConfig, deviceId: string, name: string): HostConfig {
  return {
    ...config,
    peers: config.peers.map((p) =>
      p.deviceId === deviceId ? { ...p, name: cleanDeviceName(name, p.name) } : p,
    ),
  };
}

/** 记下这台电脑这次打招呼报的功能和版本（undefined = 没报：名字没报当 2.1.x，版本没报当 2.2.x）。 */
export function withPeerFeatures(
  config: HostConfig,
  deviceId: string,
  features: readonly string[] | undefined,
  featureVersions?: FeatureVersionsWire,
): HostConfig {
  return {
    ...config,
    peers: config.peers.map((p) => {
      if (p.deviceId !== deviceId) {
        return p;
      }
      const { features: _old, featureVersions: _oldVersions, ...rest } = p;
      return {
        ...rest,
        ...(features !== undefined ? { features } : {}),
        ...(featureVersions !== undefined ? { featureVersions } : {}),
      };
    }),
  };
}

/** 两份功能版本是不是一样（undefined 只和 undefined 一样）。 */
export function sameFeatureVersions(
  a: FeatureVersionsWire | undefined,
  b: FeatureVersionsWire | undefined,
): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => a[key]?.[0] === b[key]?.[0] && a[key]?.[1] === b[key]?.[1])
  );
}

/** 两份功能名单是不是一样（undefined 只和 undefined 一样）。 */
export function sameFeatures(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return a.length === b.length && a.every((f, i) => f === b[i]);
}

/** 这台电脑能用的开放项目（开放项目被收回的不算）。 */
export function peerShares(config: HostConfig, peer: PairedPeer): readonly RemoteShare[] {
  const allowed = new Set(peer.projectIds);
  return config.shares.filter((s) => allowed.has(s.projectId));
}

export async function readHostConfig(file: string): Promise<HostConfig> {
  try {
    return parseHostConfig(await readFile(file, "utf8"));
  } catch {
    return EMPTY_HOST_CONFIG;
  }
}

export async function writeHostConfig(file: string, config: HostConfig): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeTextAtomic(file, `${JSON.stringify(config, null, 2)}\n`);
}
