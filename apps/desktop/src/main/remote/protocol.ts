/**
 * 远程主机：A、B 两个 FF-pane 之间的请求格式（开发计划 §3）。
 *
 * 一条 SSH 连接里，每个请求开一个 exec 通道（命令名固定 `ffpane`），
 * A 把一行 JSON 写进去再关掉输入，B 回一行 JSON 再关通道。
 * B 把收到的一切都当不可信输入：限长、逐字段检查，认不出的整条拒绝。
 */

import { isWorkbenchPermissionLevel, type WorkbenchPermissionLevel } from "@ff-pane/shared";
import { parseRequestAuth, type RequestAuth } from "./rolling-key";

/**
 * 规则号永远是 1（设计 §5.10）：2.1.x 只认 1，以后不升；要改已有操作的做法就起新的功能名。
 */
export const REMOTE_PROTOCOL_VERSION = 1;
export const REMOTE_EXEC_COMMAND = "ffpane";
/** 一个请求最多多大（写文件 2 MB 经 base64 后约 2.7 MB）。 */
export const REMOTE_REQUEST_MAX_BYTES = 4 * 1024 * 1024;
export const REMOTE_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const REMOTE_COMMAND_MAX_CHARS = 32 * 1024;
export const REMOTE_PATH_MAX_CHARS = 1024;
export const SHELL_WAIT_DEFAULT_SEC = 30;
export const SHELL_WAIT_MAX_SEC = 120;

/** 谁在调：A 那边的窗口和它的权限档（B 只认自己的上限，这里的档只会让结果更严）。 */
export interface RemoteCaller {
  readonly windowId?: string;
  readonly windowTitle?: string;
  readonly permission: WorkbenchPermissionLevel;
}

/**
 * 功能兼容：2.2.0 起只看功能名（设计 §5.10）；七-1 起每个功能带自己的小版本
 * （docs/远程多平台与联机方式计划.md §11，Tony 2026-12-12）。
 *
 * - 每个功能有「现在的版本」和「还能配合的最低版本」。打招呼时两边互报，
 *   两边范围有重叠就用重叠里最高的版本；没重叠或对方没有，这个功能不用。
 * - 功能分核心和附加。核心功能对不上（缺，或版本没重叠）就不连，两边都写要更新；
 *   附加功能对不上只是不用，照常连。哪些算核心写在下面的表里，往核心里加要 Tony 同意。
 * - 2.1.x 不报功能，当它会 REMOTE_BASELINE_FEATURES；2.2.x 只报名字不报版本，当成这些功能的版本 1。
 * - 改一个功能的做法就升它的版本；新做法还能和旧的配合，最低版本不动，不能就把最低版本升上去。
 */

/** 2.1.0、2.1.1 会的功能。它们打招呼时不报清单，没报的就当会这些。 */
export const REMOTE_BASELINE_FEATURES: readonly string[] = ["shell", "session.read", "fs", "relay"];

export interface RemoteFeatureSpec {
  readonly name: string;
  /** 现在的版本。 */
  readonly version: number;
  /** 还能配合的最低版本。 */
  readonly min: number;
  /** 核心功能：对不上就会把命令、传过去的内容处理错，所以不连、要更新。 */
  readonly core: boolean;
}

/** 本机的功能表（§11.3）。以后每加一个功能，在这里加一行。 */
export const REMOTE_FEATURE_TABLE: readonly RemoteFeatureSpec[] = [
  { name: "shell", version: 1, min: 1, core: true },
  /** 2：写文件可以带「读到的样子」，读过以后被人改了就拒绝（七-1 第 8 步，§15.2）。1 不认这个字段，照常写，所以最低版本还是 1。 */
  { name: "fs", version: 2, min: 1, core: true },
  /** 30 秒滚动密钥和时间戳（七-1 第 3 步，§4.3）。 */
  { name: "pair.rolling", version: 1, min: 1, core: true },
  /** 消息编号、只执行一次、按编号查、输出按行号取（七-1 第 5 步，§7）。 */
  { name: "msg.ack", version: 1, min: 1, core: true },
  /** 管理记录同步到 B（七-1 第 7 步，§6）。附加功能：对方没有就不同步。 */
  { name: "records.sync", version: 1, min: 1, core: false },
  /** 传文件（七-2 第 1 步，§8）：分块、断网接着传、先进收件区。附加功能：对方没有就不能传。 */
  { name: "transfer", version: 1, min: 1, core: false },
  /** 做法（七-2 第 2 步，§9.2）：B 的主人登记的、能出沙盒跑的程序（Unity 这类）。附加功能。 */
  { name: "recipe", version: 1, min: 1, core: false },
  /** 存代码（七-2 第 4 步，§6.3）：A 上留一份 B 项目源码的只读镜像。附加功能。 */
  { name: "mirror", version: 1, min: 1, core: false },
  /** 远程桌面（十，§14）：画面、键鼠两条长通道。附加功能，只给人用，AI 的工具里没有。 */
  { name: "desktop", version: 1, min: 1, core: false },
  /**
   * zsh、bash 会话（八，§10）。附加功能。没有它的 A（2.5.0 及以前）把不是 cmd 的命令行都当成 PowerShell，
   * B 不给它在 zsh / bash 里跑命令，只能用文件功能。
   */
  { name: "shell.posix", version: 1, min: 1, core: false },
  /** 地址列表（七-3 第 2 步，§5）：B 打招呼时报自己的各个地址，A 按局域网 → 公网 → 中转选路。附加功能。 */
  { name: "addrs", version: 1, min: 1, core: false },
  /** 截窗口给 AI 看（十二，§9.4）：只截做法里写死的那个窗口，回一张图。附加功能。 */
  { name: "screen.window", version: 1, min: 1, core: false },
  { name: "session.read", version: 1, min: 1, core: false },
  { name: "relay", version: 1, min: 1, core: false },
];

/** 一台电脑的系统和芯片（八，§10：hello 里互报，界面上显示「macOS · arm64」）。 */
export interface RemoteSystemInfo {
  /** win32、darwin、linux；别的写 other。 */
  readonly platform: "win32" | "darwin" | "linux" | "other";
  /** x64、arm64 这类。 */
  readonly arch: string;
}

export function localSystemInfo(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): RemoteSystemInfo {
  return {
    platform:
      platform === "win32" || platform === "darwin" || platform === "linux" ? platform : "other",
    arch: /^[a-z0-9_]{1,16}$/.test(arch) ? arch : "other",
  };
}

/** 读对方报的系统；不像就当没报。 */
export function parseSystemInfo(raw: unknown): RemoteSystemInfo | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const platform = r["platform"];
  const arch = r["arch"];
  if (
    (platform !== "win32" &&
      platform !== "darwin" &&
      platform !== "linux" &&
      platform !== "other") ||
    typeof arch !== "string" ||
    !/^[a-z0-9_]{1,16}$/.test(arch)
  ) {
    return undefined;
  }
  return { platform, arch };
}

/** 一个功能的版本范围。 */
export interface FeatureRange {
  readonly version: number;
  readonly min: number;
}
export type FeatureVersions = Readonly<Record<string, FeatureRange>>;
/** 线上（和存盘）的样子：`{ 名字: [现在的版本, 最低版本] }`。 */
export type FeatureVersionsWire = Readonly<Record<string, readonly [number, number]>>;

/** 只报名字（2.2.x）或没报的功能，当成版本 1。 */
const LEGACY_RANGE: FeatureRange = { version: 1, min: 1 };
const FEATURE_VERSION_MAX = 10_000;

/** 本机会的功能。 */
export const REMOTE_FEATURES: readonly string[] = REMOTE_FEATURE_TABLE.map((f) => f.name);
/** 本机的核心功能：对方必须会，而且版本要能配上。 */
export const REMOTE_REQUIRED_FEATURES: readonly string[] = REMOTE_FEATURE_TABLE.filter(
  (f) => f.core,
).map((f) => f.name);
export const REMOTE_FEATURE_VERSIONS: FeatureVersions = Object.fromEntries(
  REMOTE_FEATURE_TABLE.map((f) => [f.name, { version: f.version, min: f.min }]),
);
const FEATURE_NAME = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const FEATURE_LIST_MAX = 200;

/** 本机报给对方的功能。report 为 false 时像 2.1.x 一样不报（只给 e2e 假装旧版本用）。 */
export interface LocalFeatures {
  readonly features: readonly string[];
  readonly required: readonly string[];
  /** 每个功能的版本范围；没写的当版本 1。为 undefined 时像 2.2.x 一样只报名字。 */
  readonly versions?: FeatureVersions;
  readonly report: boolean;
}

export const DEFAULT_LOCAL_FEATURES: LocalFeatures = {
  features: REMOTE_FEATURES,
  required: REMOTE_REQUIRED_FEATURES,
  versions: REMOTE_FEATURE_VERSIONS,
  report: true,
};

/** 读对方报的功能名单；不是名单（包括没报）回 undefined。 */
export function parseFeatureList(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const names = raw
    .slice(0, FEATURE_LIST_MAX)
    .filter((name): name is string => typeof name === "string" && FEATURE_NAME.test(name));
  return [...new Set(names)];
}

function isVersionNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= FEATURE_VERSION_MAX
  );
}

/**
 * 读对方报的功能版本：`{ 名字: [现在的版本, 最低版本] }`。不是对象（包括没报）回 undefined；
 * 名字不合格、版本不是正整数、最低版本比现在的还高的条目跳过。
 */
export function parseFeatureVersions(raw: unknown): FeatureVersions | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const out: Record<string, FeatureRange> = {};
  for (const [name, value] of Object.entries(raw).slice(0, FEATURE_LIST_MAX)) {
    if (!FEATURE_NAME.test(name) || !Array.isArray(value)) {
      continue;
    }
    const [version, min] = value as unknown[];
    if (isVersionNumber(version) && isVersionNumber(min) && min <= version) {
      out[name] = { version, min };
    }
  }
  return out;
}

/** 编成线上的样子：`{ 名字: [现在的版本, 最低版本] }`。 */
export function encodeFeatureVersions(versions: FeatureVersions): FeatureVersionsWire {
  return Object.fromEntries(
    Object.entries(versions).map(([name, range]) => [name, [range.version, range.min] as const]),
  );
}

/** 打招呼时带上的功能字段（已经是线上的样子）。 */
export function featureFields(local: LocalFeatures): {
  readonly features?: readonly string[];
  readonly required?: readonly string[];
  readonly featureVersions?: FeatureVersionsWire;
} {
  if (!local.report) {
    return {};
  }
  return {
    features: local.features,
    required: local.required,
    ...(local.versions !== undefined
      ? { featureVersions: encodeFeatureVersions(local.versions) }
      : {}),
  };
}

/** 两边商量好的功能。 */
export interface FeatureAgreement {
  /** 两边都会、版本也配得上的，只用这些。 */
  readonly shared: readonly string[];
  /** shared 里每个功能用哪个版本（两边范围重叠里最高的）。 */
  readonly versions: Readonly<Record<string, number>>;
  /** 本机要求、对方没有（或版本配不上）的核心功能（对方要更新）。 */
  readonly peerMissing: readonly string[];
  /** 对方要求、本机没有（或版本配不上）的核心功能（本机要更新）。 */
  readonly selfMissing: readonly string[];
  /** 两边都有、但版本范围没重叠的功能（说明里写「版本对不上」用）。 */
  readonly mismatched: readonly string[];
}

/** 商量功能。对方没报清单就当它是 2.1.x；报了名字没报版本就当 2.2.x（全是版本 1）。 */
export function agreeFeatures(
  local: LocalFeatures,
  theirFeatures: readonly string[] | undefined,
  theirRequired: readonly string[] | undefined,
  theirVersions?: FeatureVersions,
): FeatureAgreement {
  const theirs = new Set(theirFeatures ?? REMOTE_BASELINE_FEATURES);
  const shared: string[] = [];
  const versions: Record<string, number> = {};
  const mismatched: string[] = [];
  /** 版本对不上的功能里，落后的是哪一边（落后的那边要更新）。 */
  const behind = new Map<string, "peer" | "self">();
  for (const name of local.features) {
    if (!theirs.has(name)) {
      continue;
    }
    const mine = local.versions?.[name] ?? LEGACY_RANGE;
    const other = theirVersions?.[name] ?? LEGACY_RANGE;
    const low = Math.max(mine.min, other.min);
    const high = Math.min(mine.version, other.version);
    if (low <= high) {
      shared.push(name);
      versions[name] = high;
    } else {
      mismatched.push(name);
      behind.set(name, other.version < mine.min ? "peer" : "self");
    }
  }
  const usable = new Set(shared);
  const mineCore = new Set(local.required);
  const theirCore = new Set(theirRequired ?? []);
  const peerMissing: string[] = [];
  const selfMissing: string[] = [];
  // 任何一边当核心的功能对不上都不连：对方没有的、对方版本落后的，对方要更新；反过来本机要更新。
  for (const name of new Set([...local.required, ...(theirRequired ?? [])])) {
    if (usable.has(name)) {
      continue;
    }
    const side = behind.get(name);
    if (side === "peer" || (side === undefined && !theirs.has(name) && mineCore.has(name))) {
      peerMissing.push(name);
    } else if (side === "self" || theirCore.has(name)) {
      selfMissing.push(name);
    }
  }
  return { shared, versions, peerMissing, selfMissing, mismatched };
}

/** 「缺 a、b；c 版本对不上」。 */
function describeMissing(names: readonly string[], mismatched: ReadonlySet<string>): string {
  const missing = names.filter((name) => !mismatched.has(name));
  const off = names.filter((name) => mismatched.has(name));
  return [
    ...(missing.length > 0 ? [`缺 ${missing.join("、")}`] : []),
    ...(off.length > 0 ? [`${off.join("、")} 版本对不上`] : []),
  ].join("；");
}

/** 核心功能对不上：给人和 AI 看的说明（§11.2）。都对得上回 undefined。 */
export function missingRequiredMessage(agreement: FeatureAgreement): string | undefined {
  const mismatched = new Set(agreement.mismatched);
  if (agreement.peerMissing.length > 0) {
    return `两台的远程功能差太多（${describeMissing(agreement.peerMissing, mismatched)}），要在对方那台电脑上更新 FF-pane`;
  }
  if (agreement.selfMissing.length > 0) {
    return `两台的远程功能差太多（${describeMissing(agreement.selfMissing, mismatched)}），要更新本机的 FF-pane`;
  }
  return undefined;
}

export type RemoteRequest =
  | {
      readonly op: "hello";
      readonly name: string;
      /** 会的功能；2.1.x 不报。 */
      readonly features?: readonly string[];
      /** 要求对方必须会的功能（核心功能）；2.1.x 不报。 */
      readonly required?: readonly string[];
      /** 每个功能的版本范围，线上的样子 `{ 名字: [现在的版本, 最低版本] }`；2.2.x 及以前不报。 */
      readonly featureVersions?: FeatureVersionsWire;
      /** A 这边的人点了「重新连接」（§4.4：B 的主人断开后，只有人点了才连回去）。 */
      readonly manualReconnect?: true;
      /** 这台电脑的系统和芯片（八，§10）；旧版不报。 */
      readonly system?: RemoteSystemInfo;
    }
  | {
      readonly op: "shell.exec";
      readonly projectId: string;
      readonly command: string;
      readonly waitSec: number;
      readonly caller: RemoteCaller;
      /** 消息编号（§7）：同一个编号只执行一次。2.2.x 不带。 */
      readonly msgId?: string;
    }
  | {
      readonly op: "shell.poll";
      readonly projectId: string;
      readonly waitSec: number;
      readonly caller: RemoteCaller;
      /** 从第几行输出开始取（§7：回复丢了可以按同一个行号再取一次）。不带就是「上次给过以后的」。 */
      readonly from?: number;
    }
  | {
      readonly op: "shell.interrupt";
      readonly projectId: string;
      readonly caller: RemoteCaller;
      readonly msgId?: string;
    }
  | {
      /** 管理记录：整个文件的一块（§6）。 */
      readonly op: "records.put";
      readonly projectId: string;
      readonly path: string;
      readonly offset: number;
      readonly dataBase64: string;
      /** 整个文件的大小和 SHA-256（最后一块到了 B 核对）。 */
      readonly size: number;
      readonly sha256: string;
      readonly caller: RemoteCaller;
      readonly msgId?: string;
    }
  | {
      /** 管理记录：只在末尾追加（B 上的文件必须正好 offset 字节）。 */
      readonly op: "records.append";
      readonly projectId: string;
      readonly path: string;
      readonly offset: number;
      readonly dataBase64: string;
      readonly caller: RemoteCaller;
      readonly msgId?: string;
    }
  | {
      /** 管理记录：B 上已有哪些、各多大（A 重连后先问一次）。 */
      readonly op: "records.state";
      readonly projectId: string;
      readonly caller: RemoteCaller;
    }
  | {
      /** 管理记录：这一轮同步完了（B 记下最后同步时间）。 */
      readonly op: "records.done";
      readonly projectId: string;
      readonly caller: RemoteCaller;
    }
  | {
      /** B 的主人还没送到的留言（§6.4）。 */
      readonly op: "records.notes";
      readonly projectId: string;
      readonly caller: RemoteCaller;
    }
  | {
      /** A 把这些留言送到管理者那里了。 */
      readonly op: "records.notes-ack";
      readonly projectId: string;
      readonly ids: readonly string[];
      readonly caller: RemoteCaller;
      readonly msgId?: string;
    }
  | {
      /** 按编号查一条消息执行了没有（§7.2）。 */
      readonly op: "msg.status";
      readonly projectId: string;
      readonly msgId: string;
      readonly caller: RemoteCaller;
    }
  | {
      readonly op: "fs.read";
      readonly projectId: string;
      readonly path: string;
      readonly caller: RemoteCaller;
    }
  | {
      readonly op: "fs.write";
      readonly projectId: string;
      readonly path: string;
      readonly contentBase64: string;
      readonly caller: RemoteCaller;
      readonly msgId?: string;
      /** 写的这个窗口上次读到的这个文件的 SHA-256；文件现在不是这个样子就拒绝（§15.2）。 */
      readonly expectSha256?: string;
    }
  | {
      readonly op: "session.read";
      readonly projectId: string;
      readonly after: number;
      readonly caller: RemoteCaller;
    }
  | {
      readonly op: "fs.list";
      readonly projectId: string;
      readonly path: string;
      readonly caller: RemoteCaller;
    }
  | {
      /** 传文件 A→B：开始（同一个编号再来一次就是接着传，回每个文件收到多少字节，§8）。 */
      readonly op: "transfer.begin";
      readonly projectId: string;
      readonly transferId: string;
      readonly files: readonly TransferFileWire[];
      readonly caller: RemoteCaller;
      /** A 的管理者在任务里允许传的可执行文件类型（§9.3）。 */
      readonly allowTypes?: readonly string[];
    }
  | {
      /** 传文件 A→B：一块。位置要正好接上；位置对不上 B 回现在收到哪了。 */
      readonly op: "transfer.chunk";
      readonly projectId: string;
      readonly transferId: string;
      readonly fileIndex: number;
      readonly offset: number;
      readonly dataBase64: string;
      readonly sha256: string;
      readonly caller: RemoteCaller;
    }
  | {
      /** 传文件 A→B：都传完了，B 核对每个文件。 */
      readonly op: "transfer.finish";
      readonly projectId: string;
      readonly transferId: string;
      readonly caller: RemoteCaller;
    }
  | {
      /** 传文件：B 上这次传输现在什么样。 */
      readonly op: "transfer.state";
      readonly projectId: string;
      readonly transferId: string;
      readonly caller: RemoteCaller;
    }
  | {
      /** 传文件：取消（B 删掉收件区里这次的东西）。 */
      readonly op: "transfer.cancel";
      readonly projectId: string;
      readonly transferId: string;
      readonly caller: RemoteCaller;
    }
  | {
      /** 传文件：从 B 的收件区放进项目（按执行者的档，和写文件一样，§8.2）。 */
      readonly op: "transfer.place";
      readonly projectId: string;
      readonly transferId: string;
      /** 放到项目里哪个目录（相对项目根，"." 是项目根）。 */
      readonly dest: string;
      readonly caller: RemoteCaller;
      readonly msgId?: string;
    }
  | {
      /** 传文件 B→A：要 B 项目里的一个文件或目录，B 回文件清单（大小、校验）。 */
      readonly op: "transfer.pull";
      readonly projectId: string;
      readonly transferId: string;
      readonly path: string;
      readonly caller: RemoteCaller;
    }
  | {
      /** 传文件 B→A：取一个文件的一块（path 相对 B 项目根）。 */
      readonly op: "transfer.read";
      readonly projectId: string;
      readonly path: string;
      readonly offset: number;
      readonly length: number;
      readonly caller: RemoteCaller;
    }
  | {
      /** 存代码（§6.3）：要进镜像的文件清单（路径、大小、修改时间）。 */
      readonly op: "mirror.list";
      readonly projectId: string;
      readonly caller: RemoteCaller;
    }
  | {
      /** 存代码：取清单里一个文件的一块。 */
      readonly op: "mirror.read";
      readonly projectId: string;
      readonly path: string;
      readonly offset: number;
      readonly length: number;
      readonly caller: RemoteCaller;
    }
  | {
      /** 做法（§9.2）：这个项目登记了哪些做法、AI 能填哪些参数。 */
      readonly op: "recipe.list";
      readonly projectId: string;
      readonly caller: RemoteCaller;
    }
  | {
      /** 按做法跑一次（不经 shell，参数由 B 按做法拼）；最多等 waitSec 秒，没跑完回「还在跑」和编号。 */
      readonly op: "recipe.run";
      readonly projectId: string;
      readonly recipe: string;
      readonly params: Readonly<Record<string, string>>;
      readonly waitSec: number;
      readonly caller: RemoteCaller;
      readonly msgId?: string;
    }
  | {
      /** 按编号查一次做法跑得怎样；最多等 waitSec 秒。 */
      readonly op: "recipe.status";
      readonly projectId: string;
      readonly runId: string;
      readonly waitSec: number;
      readonly caller: RemoteCaller;
    }
  | {
      /** 停掉一次做法（结束整个进程树）。 */
      readonly op: "recipe.stop";
      readonly projectId: string;
      readonly runId: string;
      readonly caller: RemoteCaller;
      readonly msgId?: string;
    }
  | {
      /** 截做法里写死的那个窗口（十二，§9.4）：B 只截标题对得上的那一个，回一张图。 */
      readonly op: "recipe.capture";
      readonly projectId: string;
      readonly recipe: string;
      readonly caller: RemoteCaller;
    }
  | {
      /** A 请 B 的主人打开一个开关（§4.5）：只进 B 的远程面板，不弹窗。 */
      readonly op: "switch.request";
      readonly projectId: string;
      readonly name: RemoteSwitchName;
      readonly caller: RemoteCaller;
    };

/** B 手里、按已配对的电脑记的开关（§4.5）。项目通道和远控电脑另外管。 */
export const REMOTE_SWITCH_NAMES = ["transfer", "mirror", "desktop"] as const;
export type RemoteSwitchName = (typeof REMOTE_SWITCH_NAMES)[number];

export function isRemoteSwitchName(value: unknown): value is RemoteSwitchName {
  return typeof value === "string" && (REMOTE_SWITCH_NAMES as readonly string[]).includes(value);
}

/** 传文件的清单里一个文件（线上的样子）。 */
export interface TransferFileWire {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

/** 传文件一块最多多大（原始字节）。 */
export const TRANSFER_READ_MAX_BYTES = 2 * 1024 * 1024;

export type RemoteOp = RemoteRequest["op"];

/** 每个操作属于哪项功能。hello 不属于任何功能，总能用。 */
export const OP_FEATURE: Readonly<Record<Exclude<RemoteOp, "hello">, string>> = {
  "shell.exec": "shell",
  "shell.poll": "shell",
  "shell.interrupt": "shell",
  "msg.status": "msg.ack",
  "records.put": "records.sync",
  "records.append": "records.sync",
  "records.state": "records.sync",
  "records.done": "records.sync",
  "records.notes": "records.sync",
  "records.notes-ack": "records.sync",
  "session.read": "session.read",
  "fs.read": "fs",
  "fs.write": "fs",
  "fs.list": "fs",
  "transfer.begin": "transfer",
  "transfer.chunk": "transfer",
  "transfer.finish": "transfer",
  "transfer.state": "transfer",
  "transfer.cancel": "transfer",
  "transfer.place": "transfer",
  "transfer.pull": "transfer",
  "transfer.read": "transfer",
  "switch.request": "transfer",
  "recipe.list": "recipe",
  "recipe.run": "recipe",
  "recipe.status": "recipe",
  "recipe.stop": "recipe",
  "recipe.capture": "screen.window",
  "mirror.list": "mirror",
  "mirror.read": "mirror",
};

/** 在这些功能下能用的操作（给 AI 看工作区能做什么）。 */
export function opsForFeatures(features: readonly string[]): readonly RemoteOp[] {
  const have = new Set(features);
  return (Object.keys(OP_FEATURE) as Exclude<RemoteOp, "hello">[]).filter((op) =>
    have.has(OP_FEATURE[op]),
  );
}

export type RemoteErrorCode =
  | "bad-request"
  | "no-project"
  | "denied"
  | "paused"
  | "busy"
  | "not-found"
  | "too-large"
  | "sandbox-unavailable"
  /** 这项操作不在两边都会的功能里（或对方不认识）。 */
  | "unsupported"
  /** 一边缺另一边要求的必需功能。 */
  | "missing-required"
  /** 两台电脑的时间差太多（§4.3）。 */
  | "clock"
  /** B 的主人点了断开（§4.4）：A 不自动连回，要 A 这边的人点「重新连接」。 */
  | "disconnected"
  /** 管理记录：B 上的文件和 A 以为的不一样（A 整个重送）。 */
  | "mismatch"
  /** 写文件：文件在你读过以后被别人改了（§15.2），先重新读。 */
  | "conflict"
  /** A 本机用：发出去了，但连接断了、回复丢了（不是 B 回的），可以用同一个编号重发。 */
  | "transport"
  /** A 本机用：一开始就连不上（对方离线）。 */
  | "offline"
  /** A 本机用：重发几次都没等到确认，可能执行了也可能没执行（§7.2）。 */
  | "unconfirmed"
  | "failed";

export type RemoteResponse =
  | ({ readonly ok: true; readonly notes?: readonly string[] } & Record<string, unknown>)
  | {
      readonly ok: false;
      readonly code: RemoteErrorCode;
      readonly error: string;
      readonly notes?: readonly string[];
    };

export function remoteError(code: RemoteErrorCode, error: string): RemoteResponse {
  return { ok: false, code, error };
}

function str(raw: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = raw[key];
  return typeof value === "string" && value.length <= max ? value : undefined;
}

function waitSec(raw: Record<string, unknown>): number {
  const value = raw["waitSec"];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return SHELL_WAIT_DEFAULT_SEC;
  }
  return Math.min(SHELL_WAIT_MAX_SEC, Math.max(0, Math.floor(value)));
}

function parseCaller(raw: unknown): RemoteCaller | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  if (!isWorkbenchPermissionLevel(r["permission"])) {
    return undefined;
  }
  const windowId = str(r, "windowId", 128);
  const windowTitle = str(r, "windowTitle", 200);
  return {
    permission: r["permission"],
    ...(windowId !== undefined ? { windowId } : {}),
    ...(windowTitle !== undefined ? { windowTitle } : {}),
  };
}

/** 消息编号的样子：A 的设备 ID、通道、序号、随机数拼起来（§7.2）。 */
const MSG_ID = /^[A-Za-z0-9._:-]{8,160}$/;

export function isMsgId(value: unknown): value is string {
  return typeof value === "string" && MSG_ID.test(value);
}

function msgIdOf(raw: Record<string, unknown>): { readonly msgId?: string } {
  const id = raw["msgId"];
  return isMsgId(id) ? { msgId: id } : {};
}

/** 会改东西的操作：要带编号、只执行一次（§7.2）。 */
export const MUTATING_OPS: ReadonlySet<RemoteOp> = new Set([
  "shell.exec",
  "shell.interrupt",
  "fs.write",
  "records.put",
  "records.append",
  "records.notes-ack",
  "transfer.place",
  "recipe.run",
  "recipe.stop",
]);

export type MirrorRequest = Extract<RemoteRequest, { op: `mirror.${string}` }>;

/** 存代码的操作（§6.3）：要 B 开了这台电脑的「存代码」开关。 */
export function isMirrorRequest(request: RemoteRequest): request is MirrorRequest {
  return request.op.startsWith("mirror.");
}

export type RecipeRequest = Extract<RemoteRequest, { op: `recipe.${string}` }>;

/** 做法的操作（§9.2）。 */
export function isRecipeRequest(request: RemoteRequest): request is RecipeRequest {
  return request.op.startsWith("recipe.");
}

export type TransferRequest = Extract<RemoteRequest, { op: `transfer.${string}` }>;

/** 传文件的操作（§8）：要 B 开了这台电脑的「传文件」开关。 */
export function isTransferRequest(request: RemoteRequest): request is TransferRequest {
  return request.op.startsWith("transfer.");
}

/** 管理记录同步的操作（不是执行者的操作，不受档位和暂停管）。 */
export function isRecordsOp(op: RemoteOp): boolean {
  return op.startsWith("records.");
}

export type ParseResult =
  | {
      readonly ok: true;
      readonly request: RemoteRequest;
      /** 请求带的时间和滚动密钥（§4.3）；2.2.x 及以前不带。 */
      readonly auth?: RequestAuth;
    }
  | { readonly ok: false; readonly error: string; readonly code?: RemoteErrorCode };

/** 解析 A 发来的一个请求。 */
export function parseRemoteRequest(text: string): ParseResult {
  if (text.length > REMOTE_REQUEST_MAX_BYTES) {
    return { ok: false, error: "请求太大" };
  }
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: "请求不是 JSON 对象" };
    }
    raw = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, error: "请求不是 JSON" };
  }
  if (raw["v"] !== REMOTE_PROTOCOL_VERSION) {
    return {
      ok: false,
      error: `协议版本对不上（要 ${REMOTE_PROTOCOL_VERSION}），两边 FF-pane 请装同一个版本`,
    };
  }
  const parsed = parseRequestObject(raw);
  if (!parsed.ok) {
    return parsed;
  }
  const auth = parseRequestAuth(raw["auth"]);
  return auth !== undefined ? { ...parsed, auth } : parsed;
}

function parseRequestObject(raw: Record<string, unknown>): ParseResult {
  const op = raw["op"];
  if (op === "hello") {
    const features = parseFeatureList(raw["features"]);
    const required = parseFeatureList(raw["required"]);
    const versions = parseFeatureVersions(raw["featureVersions"]);
    return {
      ok: true,
      request: {
        op,
        name: str(raw, "name", 200) ?? "",
        ...(features !== undefined ? { features } : {}),
        ...(required !== undefined ? { required } : {}),
        ...(versions !== undefined ? { featureVersions: encodeFeatureVersions(versions) } : {}),
        ...(raw["manualReconnect"] === true ? { manualReconnect: true as const } : {}),
        ...(parseSystemInfo(raw["system"]) !== undefined
          ? { system: parseSystemInfo(raw["system"]) as RemoteSystemInfo }
          : {}),
      },
    };
  }
  if (typeof op !== "string" || !Object.hasOwn(OP_FEATURE, op)) {
    return {
      ok: false,
      code: "unsupported",
      error: `对方没有这项操作：${String(op).slice(0, 40)}`,
    };
  }
  const projectId = str(raw, "projectId", 200);
  const caller = parseCaller(raw["caller"]);
  if (projectId === undefined || projectId === "" || caller === undefined) {
    return { ok: false, error: "缺项目或调用者" };
  }
  switch (op) {
    case "shell.exec": {
      const command = str(raw, "command", REMOTE_COMMAND_MAX_CHARS);
      if (command === undefined || command.trim() === "") {
        return { ok: false, error: `命令不能空，最长 ${REMOTE_COMMAND_MAX_CHARS} 个字` };
      }
      return {
        ok: true,
        request: { op, projectId, command, waitSec: waitSec(raw), caller, ...msgIdOf(raw) },
      };
    }
    case "shell.poll": {
      const from = raw["from"];
      return {
        ok: true,
        request: {
          op,
          projectId,
          waitSec: waitSec(raw),
          caller,
          ...(typeof from === "number" && Number.isSafeInteger(from) && from >= 0 ? { from } : {}),
        },
      };
    }
    case "shell.interrupt":
      return { ok: true, request: { op, projectId, caller, ...msgIdOf(raw) } };
    case "records.put":
    case "records.append": {
      const path = str(raw, "path", REMOTE_PATH_MAX_CHARS);
      const offset = raw["offset"];
      const dataBase64 = str(raw, "dataBase64", REMOTE_REQUEST_MAX_BYTES);
      if (
        path === undefined ||
        path === "" ||
        dataBase64 === undefined ||
        typeof offset !== "number" ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      ) {
        return { ok: false, error: "缺路径、位置或内容" };
      }
      if (op === "records.append") {
        return {
          ok: true,
          request: { op, projectId, path, offset, dataBase64, caller, ...msgIdOf(raw) },
        };
      }
      const size = raw["size"];
      const sha256 = str(raw, "sha256", 64);
      if (
        typeof size !== "number" ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        sha256 === undefined ||
        !/^[0-9a-f]{64}$/.test(sha256)
      ) {
        return { ok: false, error: "缺文件大小或校验" };
      }
      return {
        ok: true,
        request: { op, projectId, path, offset, dataBase64, size, sha256, caller, ...msgIdOf(raw) },
      };
    }
    case "records.state":
    case "records.done":
    case "records.notes":
      return { ok: true, request: { op, projectId, caller } };
    case "records.notes-ack": {
      const ids = Array.isArray(raw["ids"])
        ? raw["ids"]
            .slice(0, 200)
            .filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(id))
        : [];
      return { ok: true, request: { op, projectId, ids, caller, ...msgIdOf(raw) } };
    }
    case "msg.status": {
      const id = msgIdOf(raw).msgId;
      if (id === undefined) {
        return { ok: false, error: "缺消息编号" };
      }
      return { ok: true, request: { op, projectId, msgId: id, caller } };
    }
    case "session.read": {
      const after = raw["after"];
      return {
        ok: true,
        request: {
          op,
          projectId,
          after: typeof after === "number" && Number.isFinite(after) ? Math.max(0, after) : 0,
          caller,
        },
      };
    }
    case "fs.read":
    case "fs.list": {
      const path = str(raw, "path", REMOTE_PATH_MAX_CHARS) ?? (op === "fs.list" ? "." : undefined);
      if (path === undefined || path === "") {
        return { ok: false, error: "缺路径" };
      }
      return { ok: true, request: { op, projectId, path, caller } };
    }
    case "fs.write": {
      const path = str(raw, "path", REMOTE_PATH_MAX_CHARS);
      const contentBase64 = str(raw, "contentBase64", REMOTE_REQUEST_MAX_BYTES);
      if (path === undefined || path === "" || contentBase64 === undefined) {
        return { ok: false, error: "缺路径或内容" };
      }
      if (Buffer.byteLength(contentBase64, "base64") > REMOTE_FILE_MAX_BYTES) {
        return { ok: false, error: `文件太大，最多 ${REMOTE_FILE_MAX_BYTES / 1024 / 1024} MB` };
      }
      const expect = str(raw, "expectSha256", 64);
      return {
        ok: true,
        request: {
          op,
          projectId,
          path,
          contentBase64,
          caller,
          ...msgIdOf(raw),
          ...(expect !== undefined && /^[0-9a-f]{64}$/.test(expect)
            ? { expectSha256: expect }
            : {}),
        },
      };
    }
    case "transfer.begin":
    case "transfer.chunk":
    case "transfer.finish":
    case "transfer.state":
    case "transfer.cancel":
    case "transfer.place":
    case "transfer.pull":
      return parseTransfer(op, raw, projectId, caller);
    case "transfer.read": {
      const path = str(raw, "path", REMOTE_PATH_MAX_CHARS);
      const offset = raw["offset"];
      const length = raw["length"];
      if (
        path === undefined ||
        path === "" ||
        !isCount(offset) ||
        !isCount(length) ||
        length === 0 ||
        length > TRANSFER_READ_MAX_BYTES
      ) {
        return { ok: false, error: "缺路径、位置或长度" };
      }
      return { ok: true, request: { op, projectId, path, offset, length, caller } };
    }
    case "mirror.list":
      return { ok: true, request: { op, projectId, caller } };
    case "mirror.read": {
      const path = str(raw, "path", REMOTE_PATH_MAX_CHARS);
      const offset = raw["offset"];
      const length = raw["length"];
      if (
        path === undefined ||
        path === "" ||
        !isCount(offset) ||
        !isCount(length) ||
        length === 0 ||
        length > TRANSFER_READ_MAX_BYTES
      ) {
        return { ok: false, error: "缺路径、位置或长度" };
      }
      return { ok: true, request: { op, projectId, path, offset, length, caller } };
    }
    case "recipe.list":
      return { ok: true, request: { op, projectId, caller } };
    case "recipe.run": {
      const recipe = str(raw, "recipe", 200);
      const rawParams = raw["params"];
      if (recipe === undefined || recipe.trim() === "") {
        return { ok: false, error: "缺做法的名字" };
      }
      const params: Record<string, string> = {};
      if (typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams)) {
        for (const [key, value] of Object.entries(rawParams).slice(0, 40)) {
          if (
            typeof value === "string" &&
            value.length <= 2000 &&
            /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key)
          ) {
            params[key] = value;
          } else {
            return {
              ok: false,
              error: `参数 ${key.slice(0, 40)} 不对（名字是字母、数字、下划线，值是字符串）`,
            };
          }
        }
      }
      return {
        ok: true,
        request: { op, projectId, recipe, params, waitSec: waitSec(raw), caller, ...msgIdOf(raw) },
      };
    }
    case "recipe.capture": {
      const recipe = str(raw, "recipe", 200);
      if (recipe === undefined || recipe.trim() === "") {
        return { ok: false, error: "缺做法的名字" };
      }
      return { ok: true, request: { op, projectId, recipe, caller } };
    }
    case "recipe.status":
    case "recipe.stop": {
      const runId = str(raw, "runId", 80);
      if (runId === undefined || !/^run-[a-z0-9-]{3,60}$/.test(runId)) {
        return { ok: false, error: "缺做法的运行编号" };
      }
      return op === "recipe.status"
        ? { ok: true, request: { op, projectId, runId, waitSec: waitSec(raw), caller } }
        : { ok: true, request: { op, projectId, runId, caller, ...msgIdOf(raw) } };
    }
    case "switch.request": {
      const name = raw["name"];
      if (!isRemoteSwitchName(name)) {
        return { ok: false, error: "没有这个开关" };
      }
      return { ok: true, request: { op, projectId, name, caller } };
    }
    default:
      return {
        ok: false,
        code: "unsupported",
        error: `对方没有这项操作：${String(op).slice(0, 40)}`,
      };
  }
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const TRANSFER_ID = /^t-[a-z0-9-]{4,48}$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** 一次传输的清单最多多少个文件。 */
const TRANSFER_FILES_MAX = 10_000;

function parseTransferFiles(raw: unknown): readonly TransferFileWire[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > TRANSFER_FILES_MAX) {
    return undefined;
  }
  const out: TransferFileWire[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      return undefined;
    }
    const r = item as Record<string, unknown>;
    const path = str(r, "path", REMOTE_PATH_MAX_CHARS);
    const sha256 = str(r, "sha256", 64);
    const size = r["size"];
    if (path === undefined || !isCount(size) || sha256 === undefined || !SHA256.test(sha256)) {
      return undefined;
    }
    out.push({ path, size, sha256 });
  }
  return out;
}

function parseTransfer(
  op:
    | "transfer.begin"
    | "transfer.chunk"
    | "transfer.finish"
    | "transfer.state"
    | "transfer.cancel"
    | "transfer.place"
    | "transfer.pull",
  raw: Record<string, unknown>,
  projectId: string,
  caller: RemoteCaller,
): ParseResult {
  const transferId = raw["transferId"];
  if (typeof transferId !== "string" || !TRANSFER_ID.test(transferId)) {
    return { ok: false, error: "缺传输编号" };
  }
  switch (op) {
    case "transfer.begin": {
      const files = parseTransferFiles(raw["files"]);
      if (files === undefined) {
        return { ok: false, error: `文件清单不对（1 到 ${TRANSFER_FILES_MAX} 个文件）` };
      }
      const allow = Array.isArray(raw["allowTypes"])
        ? raw["allowTypes"]
            .filter(
              (ext): ext is string => typeof ext === "string" && /^\.[a-z0-9]{1,10}$/.test(ext),
            )
            .slice(0, 20)
        : [];
      return {
        ok: true,
        request: {
          op,
          projectId,
          transferId,
          files,
          caller,
          ...(allow.length > 0 ? { allowTypes: allow } : {}),
        },
      };
    }
    case "transfer.chunk": {
      const fileIndex = raw["fileIndex"];
      const offset = raw["offset"];
      const dataBase64 = str(raw, "dataBase64", REMOTE_REQUEST_MAX_BYTES);
      const sha256 = str(raw, "sha256", 64);
      if (
        !isCount(fileIndex) ||
        !isCount(offset) ||
        dataBase64 === undefined ||
        sha256 === undefined ||
        !SHA256.test(sha256)
      ) {
        return { ok: false, error: "缺文件、位置、内容或校验" };
      }
      return {
        ok: true,
        request: { op, projectId, transferId, fileIndex, offset, dataBase64, sha256, caller },
      };
    }
    case "transfer.place": {
      const dest = str(raw, "dest", REMOTE_PATH_MAX_CHARS);
      if (dest === undefined || dest.trim() === "") {
        return { ok: false, error: "缺放到哪个目录" };
      }
      return { ok: true, request: { op, projectId, transferId, dest, caller, ...msgIdOf(raw) } };
    }
    case "transfer.pull": {
      const path = str(raw, "path", REMOTE_PATH_MAX_CHARS);
      if (path === undefined || path.trim() === "") {
        return { ok: false, error: "缺路径" };
      }
      return { ok: true, request: { op, projectId, transferId, path, caller } };
    }
    default:
      return { ok: true, request: { op, projectId, transferId, caller } };
  }
}

/**
 * 配对那条连接上，A 向 B 要共享密钥（§4.3）。它不是项目操作，不进 RemoteRequest；
 * B 只在刚用配对码登录的那条连接上回 `{ ok: true, secret }`。
 */
export const PAIR_SECRET_OP = "pair.secret";

export function encodePairSecretRequest(): string {
  return JSON.stringify({ v: REMOTE_PROTOCOL_VERSION, op: PAIR_SECRET_OP });
}

/** B 先看一眼是不是要共享密钥（只看短的请求）。 */
export function isPairSecretRequest(text: string): boolean {
  if (text.length > 200) {
    return false;
  }
  try {
    const parsed = JSON.parse(text) as { v?: unknown; op?: unknown } | null;
    return parsed?.v === REMOTE_PROTOCOL_VERSION && parsed.op === PAIR_SECRET_OP;
  } catch {
    return false;
  }
}

/** A 这边把请求编成一行；有共享密钥时带上时间和滚动密钥。 */
export function encodeRemoteRequest(request: RemoteRequest, auth?: RequestAuth): string {
  return JSON.stringify({
    v: REMOTE_PROTOCOL_VERSION,
    ...request,
    ...(auth !== undefined ? { auth } : {}),
  });
}

/** A 这边解析 B 的回复。 */
export function parseRemoteResponse(text: string): RemoteResponse {
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as { ok?: unknown }).ok === "boolean"
    ) {
      return parsed as RemoteResponse;
    }
  } catch {
    // 落到下面
  }
  return remoteError("failed", "对方的回复认不出来");
}
