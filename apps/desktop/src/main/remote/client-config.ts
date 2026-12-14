/**
 * 远程主机：A 端配置（R1.5、R1.6），存 `remote/devices.json`。
 *
 * - 我连的设备：B 的设备 ID、名字、主机钥匙和指纹、地址；
 * - 远程工作区：A 的某个项目挂上「某台设备的某个开放项目」，带一个短名字给 AI 和人叫。
 *   七-1 起永远一对一（docs/远程多平台与联机方式计划.md §3）：一个 A 项目只连一个远程项目，
 *   一个远程项目也只连一个 A 项目。旧配置里一个项目挂了好几个的，读的时候只留第一个。
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeTextAtomic } from "@ff-pane/storage";
import { type HostAddress, parseHostAddresses } from "./host-addresses";
import { isDeviceId, isValidPort } from "./host-config";
import { cleanDeviceName, fingerprintOf, remoteDir } from "./identity";

// biome-ignore lint/suspicious/noControlCharactersInRegex: 有意剔除控制字符
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export const WORKSPACE_LABEL_MAX = 24;

export interface KnownDevice {
  readonly deviceId: string;
  readonly name: string;
  /** B 的主机钥匙（OpenSSH 一行格式）。以后连接时必须是这把，不然拒绝。 */
  readonly hostKey: string;
  readonly fingerprint: string;
  readonly host: string;
  readonly port: number;
  readonly addedAt: number;
  /** 对方经云服务器接受连接时，它在服务器上开的端口（第四期）。 */
  readonly relayPort?: number;
  /** 共享密钥在系统加密存储里的编号（§4.3）；七-1 以前配对的没有，要重新配对。 */
  readonly secretRef?: string;
  /** 对方上次打招呼报的地址列表（七-3 第 2 步）；对方太旧不报就没有。 */
  readonly addresses?: readonly HostAddress[];
}

export interface RemoteWorkspace {
  readonly id: string;
  /** A 这边的项目。 */
  readonly projectId: string;
  readonly deviceId: string;
  /** B 那边开放的项目 ID。 */
  readonly remoteProjectId: string;
  readonly label: string;
}

export interface ClientConfig {
  readonly v: 1;
  readonly devices: readonly KnownDevice[];
  readonly workspaces: readonly RemoteWorkspace[];
}

export const EMPTY_CLIENT_CONFIG: ClientConfig = { v: 1, devices: [], workspaces: [] };

export function clientConfigFile(globalRoot: string): string {
  return join(remoteDir(globalRoot), "devices.json");
}

/** 地址：主机名或 IP，不带空白和奇怪字符。 */
export function isValidHost(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 253 &&
    /^[A-Za-z0-9.\-:%[\]]+$/.test(value)
  );
}

/** 工作区短名字：去控制字符、限长；不能空。 */
export function cleanWorkspaceLabel(label: string): string {
  return label.replace(CONTROL_CHARS, "").trim().slice(0, WORKSPACE_LABEL_MAX);
}

function parseDevice(raw: unknown): KnownDevice | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const hostKey = typeof r["hostKey"] === "string" ? r["hostKey"] : "";
  const fingerprint = fingerprintOf(hostKey);
  const addresses = parseHostAddresses(r["addresses"]);
  if (
    !isDeviceId(r["deviceId"]) ||
    fingerprint === undefined ||
    !isValidHost(r["host"]) ||
    !isValidPort(r["port"])
  ) {
    return undefined;
  }
  return {
    deviceId: r["deviceId"],
    name: cleanDeviceName(typeof r["name"] === "string" ? r["name"] : "", "?"),
    hostKey,
    fingerprint,
    host: r["host"],
    port: r["port"],
    addedAt: typeof r["addedAt"] === "number" ? r["addedAt"] : 0,
    ...(isValidPort(r["relayPort"]) ? { relayPort: r["relayPort"] } : {}),
    ...(typeof r["secretRef"] === "string" && r["secretRef"] !== ""
      ? { secretRef: r["secretRef"] }
      : {}),
    ...(addresses !== undefined ? { addresses } : {}),
  };
}

function parseWorkspace(raw: unknown): RemoteWorkspace | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const label = typeof r["label"] === "string" ? cleanWorkspaceLabel(r["label"]) : "";
  if (
    typeof r["id"] !== "string" ||
    typeof r["projectId"] !== "string" ||
    !isDeviceId(r["deviceId"]) ||
    typeof r["remoteProjectId"] !== "string" ||
    label === ""
  ) {
    return undefined;
  }
  return {
    id: r["id"],
    projectId: r["projectId"],
    deviceId: r["deviceId"],
    remoteProjectId: r["remoteProjectId"],
    label,
  };
}

export function parseClientConfig(text: string | undefined): ClientConfig {
  if (text === undefined) {
    return EMPTY_CLIENT_CONFIG;
  }
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const devices = Array.isArray(raw["devices"])
      ? raw["devices"].map(parseDevice).filter((d): d is KnownDevice => d !== undefined)
      : [];
    const deviceIds = new Set(devices.map((d) => d.deviceId));
    const workspaces = Array.isArray(raw["workspaces"])
      ? raw["workspaces"]
          .map(parseWorkspace)
          .filter((w): w is RemoteWorkspace => w !== undefined && deviceIds.has(w.deviceId))
      : [];
    return { v: 1, devices, workspaces: oneToOneWorkspaces(workspaces) };
  } catch {
    return EMPTY_CLIENT_CONFIG;
  }
}

/** 一对一：每个 A 项目、每个远程项目（设备 + 对方项目）都只留第一个。 */
export function oneToOneWorkspaces(
  workspaces: readonly RemoteWorkspace[],
): readonly RemoteWorkspace[] {
  const projects = new Set<string>();
  const remotes = new Set<string>();
  const out: RemoteWorkspace[] = [];
  for (const w of workspaces) {
    const remote = `${w.deviceId}|${w.remoteProjectId}`;
    if (projects.has(w.projectId) || remotes.has(remote)) {
      continue;
    }
    projects.add(w.projectId);
    remotes.add(remote);
    out.push(w);
  }
  return out;
}

/** 登记（或更新）一台设备。同一台换了地址就更新地址；钥匙变了由调用方先确认过。 */
export function withDevice(config: ClientConfig, device: KnownDevice): ClientConfig {
  return {
    ...config,
    devices: [...config.devices.filter((d) => d.deviceId !== device.deviceId), device],
  };
}

export function withDeviceAddress(
  config: ClientConfig,
  deviceId: string,
  host: string,
  port: number,
): ClientConfig {
  return {
    ...config,
    devices: config.devices.map((d) => (d.deviceId === deviceId ? { ...d, host, port } : d)),
  };
}

/** 对方报来的地址列表（七-3 第 2 步）。 */
export function withDeviceAddresses(
  config: ClientConfig,
  deviceId: string,
  addresses: readonly HostAddress[],
): ClientConfig {
  return {
    ...config,
    devices: config.devices.map((d) => (d.deviceId === deviceId ? { ...d, addresses } : d)),
  };
}

export function withDeviceRelayPort(
  config: ClientConfig,
  deviceId: string,
  relayPort: number | undefined,
): ClientConfig {
  return {
    ...config,
    devices: config.devices.map((d) => {
      if (d.deviceId !== deviceId) {
        return d;
      }
      const { relayPort: _old, ...rest } = d;
      return relayPort === undefined ? rest : { ...rest, relayPort };
    }),
  };
}

export function withDeviceName(config: ClientConfig, deviceId: string, name: string): ClientConfig {
  return {
    ...config,
    devices: config.devices.map((d) =>
      d.deviceId === deviceId ? { ...d, name: cleanDeviceName(name, d.name) } : d,
    ),
  };
}

/** 移除设备，连同挂在它上面的工作区。 */
export function withoutDevice(config: ClientConfig, deviceId: string): ClientConfig {
  return {
    ...config,
    devices: config.devices.filter((d) => d.deviceId !== deviceId),
    workspaces: config.workspaces.filter((w) => w.deviceId !== deviceId),
  };
}

export type AddWorkspaceResult =
  | { readonly ok: true; readonly config: ClientConfig; readonly workspace: RemoteWorkspace }
  | { readonly ok: false; readonly error: string };

/** 挂一个远程工作区。同一个项目里短名字不能重；同一个开放项目不重复挂。 */
export function addWorkspace(
  config: ClientConfig,
  input: {
    readonly projectId: string;
    readonly deviceId: string;
    readonly remoteProjectId: string;
    readonly label: string;
  },
  makeId: () => string = randomUUID,
): AddWorkspaceResult {
  const label = cleanWorkspaceLabel(input.label);
  if (label === "") {
    return { ok: false, error: "工作区要有个名字" };
  }
  if (!config.devices.some((d) => d.deviceId === input.deviceId)) {
    return { ok: false, error: "没有这台设备" };
  }
  const sameRemote = config.workspaces.find(
    (w) => w.deviceId === input.deviceId && w.remoteProjectId === input.remoteProjectId,
  );
  if (sameRemote !== undefined) {
    return {
      ok: false,
      error:
        sameRemote.projectId === input.projectId
          ? "这个远程项目已经连在这个项目上了"
          : "这个远程项目已经连在本机另一个项目上了：一个远程项目只能连一个项目，先把那边的断开",
    };
  }
  if (config.workspaces.some((w) => w.projectId === input.projectId)) {
    return {
      ok: false,
      error: "这个项目已经连着一个远程项目了：一个项目只能连一个远程项目，先把原来的断开",
    };
  }
  const workspace: RemoteWorkspace = {
    id: makeId(),
    projectId: input.projectId,
    deviceId: input.deviceId,
    remoteProjectId: input.remoteProjectId,
    label,
  };
  return {
    ok: true,
    config: { ...config, workspaces: [...config.workspaces, workspace] },
    workspace,
  };
}

export function withoutWorkspace(config: ClientConfig, id: string): ClientConfig {
  return { ...config, workspaces: config.workspaces.filter((w) => w.id !== id) };
}

/** 一个项目的远程工作区。 */
export function projectWorkspaces(
  config: ClientConfig,
  projectId: string,
): readonly RemoteWorkspace[] {
  return config.workspaces.filter((w) => w.projectId === projectId);
}

export async function readClientConfig(file: string): Promise<ClientConfig> {
  try {
    return parseClientConfig(await readFile(file, "utf8"));
  } catch {
    return EMPTY_CLIENT_CONFIG;
  }
}

export async function writeClientConfig(file: string, config: ClientConfig): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeTextAtomic(file, `${JSON.stringify(config, null, 2)}\n`);
}
