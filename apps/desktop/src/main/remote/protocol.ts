/**
 * 远程主机：A、B 两个 FF-pane 之间的请求格式（开发计划 §3）。
 *
 * 一条 SSH 连接里，每个请求开一个 exec 通道（命令名固定 `ffpane`），
 * A 把一行 JSON 写进去再关掉输入，B 回一行 JSON 再关通道。
 * B 把收到的一切都当不可信输入：限长、逐字段检查，认不出的整条拒绝。
 */

import { isWorkbenchPermissionLevel, type WorkbenchPermissionLevel } from "@ff-pane/shared";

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
 * 功能兼容（设计 §5.10，Tony 2026-12-11）：只看功能，不看版本。
 * 两边打招呼时各报会的功能，只用两边都会的（交集），交集外的两边都不用、不显示、不提示。
 * 唯一的例外是「必需功能」：一边要求、另一边没有，就不连，并说缺哪项功能。
 */
/** 2.1.0、2.1.1 会的功能。它们打招呼时不报清单，没报的就当会这些。 */
export const REMOTE_BASELINE_FEATURES: readonly string[] = ["shell", "session.read", "fs", "relay"];
/** 本机会的功能。以后每加一个功能，在这里加一个名字。 */
export const REMOTE_FEATURES: readonly string[] = [...REMOTE_BASELINE_FEATURES];
/** 本机要求对方必须会的功能。平时是空的；往里加东西要 Tony 同意（安全漏洞、非改不可时）。 */
export const REMOTE_REQUIRED_FEATURES: readonly string[] = [];
const FEATURE_NAME = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const FEATURE_LIST_MAX = 200;

/** 本机报给对方的功能。report 为 false 时像 2.1.x 一样不报（只给 e2e 假装旧版本用）。 */
export interface LocalFeatures {
  readonly features: readonly string[];
  readonly required: readonly string[];
  readonly report: boolean;
}

export const DEFAULT_LOCAL_FEATURES: LocalFeatures = {
  features: REMOTE_FEATURES,
  required: REMOTE_REQUIRED_FEATURES,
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

/** 打招呼时带上的功能字段。 */
export function featureFields(local: LocalFeatures): {
  readonly features?: readonly string[];
  readonly required?: readonly string[];
} {
  return local.report ? { features: local.features, required: local.required } : {};
}

/** 两边商量好的功能。 */
export interface FeatureAgreement {
  /** 两边都会的，只用这些。 */
  readonly shared: readonly string[];
  /** 本机要求、对方没有的必需功能（对方要更新）。 */
  readonly peerMissing: readonly string[];
  /** 对方要求、本机没有的必需功能（本机要更新）。 */
  readonly selfMissing: readonly string[];
}

/** 对方没报清单就当它是 2.1.x。 */
export function agreeFeatures(
  local: LocalFeatures,
  theirFeatures: readonly string[] | undefined,
  theirRequired: readonly string[] | undefined,
): FeatureAgreement {
  const theirs = new Set(theirFeatures ?? REMOTE_BASELINE_FEATURES);
  const mine = new Set(local.features);
  return {
    shared: local.features.filter((f) => theirs.has(f)),
    peerMissing: local.required.filter((f) => !theirs.has(f)),
    selfMissing: (theirRequired ?? []).filter((f) => !mine.has(f)),
  };
}

/** 必需功能缺了：给人和 AI 看的说明（只说缺哪项功能，不说版本）。没缺回 undefined。 */
export function missingRequiredMessage(agreement: FeatureAgreement): string | undefined {
  if (agreement.peerMissing.length > 0) {
    return `对方的 FF-pane 缺少必需的功能（${agreement.peerMissing.join("、")}），需要在那台电脑上更新`;
  }
  if (agreement.selfMissing.length > 0) {
    return `本机的 FF-pane 缺少对方要求的功能（${agreement.selfMissing.join("、")}），需要更新本机`;
  }
  return undefined;
}

export type RemoteRequest =
  | {
      readonly op: "hello";
      readonly name: string;
      /** 会的功能；2.1.x 不报。 */
      readonly features?: readonly string[];
      /** 要求对方必须会的功能；2.1.x 不报。 */
      readonly required?: readonly string[];
    }
  | {
      readonly op: "shell.exec";
      readonly projectId: string;
      readonly command: string;
      readonly waitSec: number;
      readonly caller: RemoteCaller;
    }
  | {
      readonly op: "shell.poll";
      readonly projectId: string;
      readonly waitSec: number;
      readonly caller: RemoteCaller;
    }
  | { readonly op: "shell.interrupt"; readonly projectId: string; readonly caller: RemoteCaller }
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
    };

export type RemoteOp = RemoteRequest["op"];

/** 每个操作属于哪项功能。hello 不属于任何功能，总能用。 */
export const OP_FEATURE: Readonly<Record<Exclude<RemoteOp, "hello">, string>> = {
  "shell.exec": "shell",
  "shell.poll": "shell",
  "shell.interrupt": "shell",
  "session.read": "session.read",
  "fs.read": "fs",
  "fs.write": "fs",
  "fs.list": "fs",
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

export type ParseResult =
  | { readonly ok: true; readonly request: RemoteRequest }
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
  const op = raw["op"];
  if (op === "hello") {
    const features = parseFeatureList(raw["features"]);
    const required = parseFeatureList(raw["required"]);
    return {
      ok: true,
      request: {
        op,
        name: str(raw, "name", 200) ?? "",
        ...(features !== undefined ? { features } : {}),
        ...(required !== undefined ? { required } : {}),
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
      return { ok: true, request: { op, projectId, command, waitSec: waitSec(raw), caller } };
    }
    case "shell.poll":
      return { ok: true, request: { op, projectId, waitSec: waitSec(raw), caller } };
    case "shell.interrupt":
      return { ok: true, request: { op, projectId, caller } };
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
      return { ok: true, request: { op, projectId, path, contentBase64, caller } };
    }
    default:
      return {
        ok: false,
        code: "unsupported",
        error: `对方没有这项操作：${String(op).slice(0, 40)}`,
      };
  }
}

/** A 这边把请求编成一行。 */
export function encodeRemoteRequest(request: RemoteRequest): string {
  return JSON.stringify({ v: REMOTE_PROTOCOL_VERSION, ...request });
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
