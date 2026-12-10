/**
 * 远程主机：A、B 两个 FF-pane 之间的请求格式（开发计划 §3）。
 *
 * 一条 SSH 连接里，每个请求开一个 exec 通道（命令名固定 `ffpane`），
 * A 把一行 JSON 写进去再关掉输入，B 回一行 JSON 再关通道。
 * B 把收到的一切都当不可信输入：限长、逐字段检查，认不出的整条拒绝。
 */

import { isWorkbenchPermissionLevel, type WorkbenchPermissionLevel } from "@ff-pane/shared";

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

export type RemoteRequest =
  | { readonly op: "hello"; readonly name: string }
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

export type RemoteErrorCode =
  | "bad-request"
  | "no-project"
  | "denied"
  | "paused"
  | "busy"
  | "not-found"
  | "too-large"
  | "sandbox-unavailable"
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
  | { readonly ok: false; readonly error: string };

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
    return { ok: true, request: { op, name: str(raw, "name", 200) ?? "" } };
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
      return { ok: false, error: `不认识的操作：${String(op).slice(0, 40)}` };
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
