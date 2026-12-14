/**
 * 远程主机第三期（R3.1–R3.4）：A 的 AI 窗口经工作台工具在 B 上干活。
 *
 * - `ffpane_remote_view`（只读）：workspaces（列远程工作区）、read（读文件）、list（列目录）、log（看会话记录）；
 * - `ffpane_remote`：shell（在 B 的常驻会话里执行命令）、poll（取还在跑的命令的输出）、interrupt（停止）、write（写文件）。
 * A 先按调用窗口的档拦一道，再交给 B；B 再按它给这个项目的上限拦一道（有效档取低的）。
 * 所有命令都经 FF-pane 的 SSH 发到 B，输出原文传回来。
 */

import { WORKBENCH_PERMISSION_RANK, type WorkbenchPermissionLevel } from "@ff-pane/shared";
import type { AuditLogger } from "./audit";
import {
  REMOTE_FILE_MAX_BYTES,
  type RemoteCaller,
  type RemoteOp,
  type RemoteRequest,
  type RemoteResponse,
  SHELL_WAIT_DEFAULT_SEC,
  SHELL_WAIT_MAX_SEC,
} from "./protocol";
import { type TransferRecord, transferLine } from "./transfer-runner";

export const REMOTE_TOOL_NAME = "ffpane_remote";
export const REMOTE_VIEW_TOOL_NAME = "ffpane_remote_view";
/** 读文件给 AI 时最多给多少字。 */
const READ_TEXT_MAX = 60_000;

export interface RemoteToolCaller {
  readonly id: string;
  readonly title: string;
  readonly projectId: string;
  readonly permission: WorkbenchPermissionLevel;
}

export interface RemoteWorkspaceInfo {
  readonly id: string;
  readonly label: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly remoteProjectId: string;
  readonly remoteProjectName?: string;
  readonly maxPermission?: WorkbenchPermissionLevel;
  readonly shell?: "powershell" | "cmd" | "zsh" | "bash";
  readonly state?: string;
  /** 两边都会的操作（设计 §5.10）；还没打过招呼就没有。 */
  readonly ops?: readonly RemoteOp[];
  /** 缺必需功能连不上时的说明。 */
  readonly blocked?: string;
  /** 本机的代码镜像（对方开了「存代码」，§6.3）。 */
  readonly mirror?: {
    readonly dir: string;
    readonly lastSyncAt?: number;
    readonly files: number;
    readonly skipped: number;
    readonly error?: string;
  };
}

function mirrorLine(mirror: NonNullable<RemoteWorkspaceInfo["mirror"]>, now: number): string {
  const age =
    mirror.lastSyncAt === undefined
      ? "还没同步完过"
      : `最后同步于 ${Math.max(0, Math.round((now - mirror.lastSyncAt) / 60_000))} 分钟前`;
  return `代码镜像（只读，${mirror.files} 个文件，${age}${mirror.skipped > 0 ? `，${mirror.skipped} 个大文件没进镜像` : ""}）：${mirror.dir}`;
}

/** 工具的 action 对应哪个操作。 */
const ACTION_OP: Readonly<Record<string, RemoteOp>> = {
  shell: "shell.exec",
  poll: "shell.poll",
  interrupt: "shell.interrupt",
  write: "fs.write",
  read: "fs.read",
  list: "fs.list",
  log: "session.read",
  status: "msg.status",
  send: "transfer.begin",
  fetch: "transfer.pull",
  place: "transfer.place",
  transfers: "transfer.state",
  recipe: "recipe.run",
  recipe_stop: "recipe.stop",
  recipes: "recipe.list",
  recipe_status: "recipe.status",
  screenshot: "recipe.capture",
};

/** 这个工作区能用的 action；ops 不知道时当都能用（真发出去时还会再查）。 */
function workspaceActions(workspace: RemoteWorkspaceInfo): readonly string[] {
  const ops = workspace.ops;
  return Object.keys(ACTION_OP).filter((a) => {
    const op = ACTION_OP[a];
    return ops === undefined || (op !== undefined && ops.includes(op));
  });
}

export interface RemoteToolDeps {
  readonly workspaces: (projectId: string) => Promise<readonly RemoteWorkspaceInfo[]>;
  readonly request: (
    deviceId: string,
    request: RemoteRequest,
    timeoutMs: number,
  ) => Promise<RemoteResponse>;
  readonly audit?: AuditLogger;
  readonly now: () => number;
  /** 执行者的窗口关了：它在 B 上跑着的停掉、任务转给用户定（§15.2）。 */
  readonly windowClosed?: (windowId: string) => Promise<void>;
  /** 这个窗口现在的任务和管理者在里面允许的事（§9.3）；没接上当作没有任务。 */
  readonly taskOf?: (
    projectId: string,
    windowId: string,
  ) => Promise<
    | {
        readonly id: string;
        readonly title: string;
        readonly allow?: {
          readonly recipes?: readonly string[];
          readonly fileTypes?: readonly string[];
        };
      }
    | undefined
  >;
  /** 传文件（§8）：后台传，马上回编号。 */
  readonly transfers?: {
    readonly start: (input: {
      readonly workspaceId: string;
      readonly direction: "push" | "pull";
      readonly path: string;
      readonly caller: RemoteCaller;
      readonly allowTypes?: readonly string[];
    }) => Promise<TransferRecord>;
    readonly list: (projectId: string) => Promise<readonly (TransferRecord & { rate?: number })[]>;
    readonly place: (
      id: string,
      dest: string,
      caller: RemoteCaller,
    ) => Promise<
      | { readonly ok: true; readonly placed: readonly string[] }
      | { readonly ok: false; readonly error: string; readonly code?: string }
    >;
  };
  /** 人手动停了这个窗口起的命令以后的来回确认（§15）。 */
  readonly interruptions?: {
    /** 这次调用要不要拦；prefix 是结果最前面要写的话。 */
    readonly check: (
      projectId: string,
      windowId: string,
      action: string,
    ) => Promise<{ readonly block?: string; readonly prefix: string }>;
    /** 执行者回「知道了」。 */
    readonly ack: (id: string, windowId: string) => Promise<boolean>;
  };
}

/** 给模型看的图（MCP 的 image 内容）。 */
export interface ToolImage {
  /** base64。 */
  readonly data: string;
  readonly mimeType: string;
}

export interface RemoteToolResult {
  readonly text: string;
  readonly isError?: boolean;
  /** 截窗口回的图（十二）。 */
  readonly images?: readonly ToolImage[];
}

/** 截图最多多大（base64 的字数）：B 那边压到 3 MB 以内，这里再挡一下。 */
const SHOT_MAX_BASE64 = 4.5 * 1024 * 1024;

const fail = (text: string): RemoteToolResult => ({ text, isError: true });

function str(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

function waitSec(args: Record<string, unknown>): number {
  const value = args["waitSec"];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return SHELL_WAIT_DEFAULT_SEC;
  }
  return Math.min(SHELL_WAIT_MAX_SEC, Math.max(0, Math.floor(value)));
}

/** 对方的命令行怎么叫（八：多了 zsh、bash）。 */
const SHELL_NAME: Readonly<Record<"powershell" | "cmd" | "zsh" | "bash", string>> = {
  powershell: "PowerShell",
  cmd: "cmd",
  zsh: "zsh",
  bash: "bash",
};

const LEVEL_NAME: Readonly<Record<WorkbenchPermissionLevel, string>> = {
  "read-only": "只读",
  edit: "可改文件",
  "edit-exec": "可改+跑命令",
  yolo: "全放开",
};

function pickWorkspace(
  list: readonly RemoteWorkspaceInfo[],
  wanted: string | undefined,
): RemoteWorkspaceInfo | string {
  if (list.length === 0) {
    return "这个项目没有挂远程工作区。请用户在 FF-pane 的设置 → 远程里把对方开放的项目挂到本项目上。";
  }
  if (wanted === undefined || wanted.trim() === "") {
    if (list.length === 1 && list[0] !== undefined) {
      return list[0];
    }
    return `这个项目挂了 ${list.length} 个远程工作区，要用 workspace 指明是哪个：${list.map((w) => w.label).join("、")}`;
  }
  const key = wanted.trim().toLowerCase();
  const found = list.find((w) => w.label.toLowerCase() === key || w.id === wanted);
  return found ?? `没有叫「${wanted}」的远程工作区。有：${list.map((w) => w.label).join("、")}`;
}

function notesText(response: RemoteResponse): string {
  const notes = response.notes ?? [];
  return notes.length === 0 ? "" : `\n\n【对方的提示】\n${notes.map((n) => `- ${n}`).join("\n")}`;
}

function errorText(
  response: Extract<RemoteResponse, { ok: false }>,
  workspace: RemoteWorkspaceInfo,
): string {
  const hint: Partial<Record<typeof response.code, string>> = {
    paused: "等对方恢复后再试；可以先做别的。",
    denied: "这是权限问题，不要换着法子绕过；需要的话告诉管理者或用户。",
    busy: "上一条命令还在跑，用 action=poll 取输出，或者 action=interrupt 停掉。",
    "sandbox-unavailable": "对方没装沙盒，告诉用户请对方在设置 → 远程里安装沙盒。",
    unsupported: "换一种做法（比如用别的 action），不要反复重试这一个。",
    "missing-required": "这台设备现在用不了，告诉用户。",
  };
  return `在「${workspace.label}」（${workspace.deviceName}）上没做成：${response.error}${
    hint[response.code] !== undefined ? `\n${hint[response.code]}` : ""
  }${notesText(response)}`;
}

function shellText(response: Record<string, unknown>, workspace: RemoteWorkspaceInfo): string {
  const status = response["status"] === "running" ? "还在跑" : "结束";
  const code = typeof response["exitCode"] === "number" ? `，退出码 ${response["exitCode"]}` : "";
  const cwd = typeof response["cwd"] === "string" ? `，当前目录 ${response["cwd"]}` : "";
  const mode =
    response["mode"] === "sandbox" ? "沙盒里" : response["mode"] === "full" ? "全放开" : "";
  const head = `[${workspace.label}｜${mode}｜${status}${code}${cwd}]`;
  const output = typeof response["output"] === "string" ? response["output"] : "";
  const tail =
    response["status"] === "running"
      ? "\n（命令还在跑。过一会儿用 action=poll 取后面的输出；要停就用 action=interrupt。）"
      : "";
  const clipped = response["truncated"] === true ? "\n（输出太长，中间省略了一段。）" : "";
  return `${head}\n${output === "" ? "（没有输出）" : output}${clipped}${tail}`;
}

/** 执行 ffpane_remote / ffpane_remote_view。 */
export async function executeRemoteTool(
  name: string,
  caller: RemoteToolCaller,
  args: Record<string, unknown>,
  deps: RemoteToolDeps,
): Promise<RemoteToolResult> {
  const action = str(args, "action") ?? "";
  // §15：人手动停了这个窗口起的命令。先回「知道了」才能接着改东西；用户定之前不能跑命令。
  if (name === REMOTE_TOOL_NAME && action === "ack") {
    const id = str(args, "interruption")?.trim() ?? "";
    if (id === "" || deps.interruptions === undefined) {
      return fail("ack 要带 interruption（结果里给的中断编号）");
    }
    return (await deps.interruptions.ack(id, caller.id))
      ? {
          text: `知道了，已记下（中断编号 ${id}）。可以接着读文件、写文件；跑命令要等用户决定（选「重跑」以后才行）。先把情况汇报给管理者。`,
        }
      : fail(`没有这个中断编号，或者不是你的：${id}`);
  }
  const gate =
    deps.interruptions === undefined
      ? { prefix: "" }
      : await deps.interruptions.check(caller.projectId, caller.id, action);
  if (gate.block !== undefined) {
    return fail(gate.block);
  }
  const result = await runRemoteTool(name, caller, args, deps);
  return gate.prefix === "" ? result : { ...result, text: `${gate.prefix}\n\n${result.text}` };
}

async function runRemoteTool(
  name: string,
  caller: RemoteToolCaller,
  args: Record<string, unknown>,
  deps: RemoteToolDeps,
): Promise<RemoteToolResult> {
  const action = str(args, "action") ?? "";
  const viewActions = [
    "workspaces",
    "read",
    "list",
    "log",
    "status",
    "transfers",
    "recipes",
    "recipe_status",
  ];
  const doActions = [
    "shell",
    "poll",
    "interrupt",
    "write",
    "send",
    "fetch",
    "place",
    "recipe",
    "recipe_stop",
    "screenshot",
  ];
  if (
    name === REMOTE_VIEW_TOOL_NAME ? !viewActions.includes(action) : !doActions.includes(action)
  ) {
    return fail(
      name === REMOTE_VIEW_TOOL_NAME
        ? `action 要是 ${viewActions.join("、")} 之一`
        : `action 要是 ${doActions.join("、")} 之一（看文件、列目录、看记录用 ${REMOTE_VIEW_TOOL_NAME}）`,
    );
  }
  const list = await deps.workspaces(caller.projectId);
  if (action === "workspaces") {
    if (list.length === 0) {
      return { text: pickWorkspace(list, undefined) as string };
    }
    return {
      text: [
        `本项目的远程工作区（你的窗口是「${LEVEL_NAME[caller.permission]}」档，在对方那里取你的档和对方上限里低的那个）：`,
        ...list.map(
          (w) =>
            `- ${w.label}：${w.deviceName} 上的「${w.remoteProjectName ?? w.remoteProjectId}」${
              w.maxPermission !== undefined ? `，对方上限「${LEVEL_NAME[w.maxPermission]}」` : ""
            }${w.shell !== undefined ? `，命令行 ${SHELL_NAME[w.shell]}` : ""}${
              w.state !== undefined ? `，${w.state === "online" ? "在线" : "现在连不上"}` : ""
            }${w.mirror !== undefined ? `\n  ${mirrorLine(w.mirror, deps.now())}` : ""}${
              w.blocked !== undefined
                ? `，用不了：${w.blocked}`
                : workspaceActions(w).length < Object.keys(ACTION_OP).length
                  ? `，能用的 action：${workspaceActions(w).join("、")}`
                  : ""
            }`,
        ),
      ].join("\n"),
    };
  }
  const picked = pickWorkspace(list, str(args, "workspace"));
  if (typeof picked === "string") {
    return fail(picked);
  }
  const workspace = picked;
  if (workspace.blocked !== undefined) {
    return fail(
      `「${workspace.label}」（${workspace.deviceName}）现在用不了：${workspace.blocked}`,
    );
  }
  if (!workspaceActions(workspace).includes(action)) {
    return fail(
      `「${workspace.label}」没有这项操作（${action}）。能用的 action：${workspaceActions(workspace).join("、")}`,
    );
  }
  const rank = WORKBENCH_PERMISSION_RANK[caller.permission];
  const remoteCaller = {
    windowId: caller.id,
    windowTitle: caller.title,
    permission: caller.permission,
  };
  const send = async (request: RemoteRequest, timeoutMs: number): Promise<RemoteResponse> => {
    const response = await deps.request(workspace.deviceId, request, timeoutMs);
    void deps.audit?.({
      at: deps.now(),
      side: "client",
      deviceId: workspace.deviceId,
      deviceName: workspace.deviceName,
      windowId: caller.id,
      windowTitle: caller.title,
      projectId: workspace.remoteProjectId,
      op: request.op,
      ...(request.op === "shell.exec" ? { command: request.command } : {}),
      ...("path" in request ? { path: request.path } : {}),
      ...(response.ok && typeof response["exitCode"] === "number"
        ? { exitCode: response["exitCode"] as number }
        : {}),
      ok: response.ok,
      ...(response.ok ? {} : { error: response.error }),
    });
    return response;
  };
  const projectId = workspace.remoteProjectId;

  if (action === "send" || action === "fetch" || action === "place" || action === "transfers") {
    return runTransferAction(action, args, caller, workspace, remoteCaller, deps);
  }
  if (
    action === "recipe" ||
    action === "recipe_stop" ||
    action === "recipes" ||
    action === "recipe_status" ||
    action === "screenshot"
  ) {
    return runRecipeAction(action, args, caller, workspace, deps, (request, timeoutMs) =>
      send(request, timeoutMs),
    );
  }

  switch (action) {
    case "read":
    case "list": {
      const path = str(args, "path") ?? (action === "list" ? "." : undefined);
      if (path === undefined || path.trim() === "") {
        return fail("要给 path（相对对方项目根目录）");
      }
      const response = await send(
        action === "read"
          ? { op: "fs.read", projectId, path, caller: remoteCaller }
          : { op: "fs.list", projectId, path, caller: remoteCaller },
        30_000,
      );
      if (!response.ok) {
        return fail(errorText(response, workspace));
      }
      if (action === "list") {
        const entries = Array.isArray(response["entries"])
          ? (response["entries"] as { name: string; type: string; size?: number }[])
          : [];
        const lines = entries.map((e) =>
          e.type === "dir"
            ? `${e.name}/`
            : e.size !== undefined
              ? `${e.name}  (${e.size} 字节)`
              : e.name,
        );
        return {
          text: `[${workspace.label}] ${String(response["path"] ?? path)}\n${lines.join("\n") || "（空）"}${
            response["truncated"] === true ? "\n（太多了，只列了前 500 个）" : ""
          }${notesText(response)}`,
        };
      }
      if (response["encoding"] === "base64") {
        return {
          text: `[${workspace.label}] ${path}：二进制文件，${String(response["size"])} 字节，不显示内容。${notesText(response)}`,
        };
      }
      const content = typeof response["content"] === "string" ? response["content"] : "";
      const clipped =
        content.length > READ_TEXT_MAX
          ? `${content.slice(0, READ_TEXT_MAX)}\n…（文件太长，只给了前 ${READ_TEXT_MAX} 字）`
          : content;
      return { text: `[${workspace.label}] ${path}\n${clipped}${notesText(response)}` };
    }
    case "status": {
      // §7.2：没等到确认的消息，按编号查一次执行了没有。
      const msgId = str(args, "msgId");
      if (msgId === undefined || msgId.trim() === "") {
        return fail("status 要带 msgId（没等到确认时结果里给的消息编号）");
      }
      const response = await send(
        { op: "msg.status", projectId, msgId: msgId.trim(), caller: remoteCaller },
        30_000,
      );
      if (!response.ok) {
        return fail(errorText(response, workspace));
      }
      const state = String(response["state"] ?? "unknown");
      const stateText =
        state === "done"
          ? "执行完了"
          : state === "running" || state === "received"
            ? "收到了，还在执行"
            : "B 没收到过（或者超过 24 小时了），可以当它没执行";
      const result = response["result"] as Record<string, unknown> | undefined;
      const resultText =
        result === undefined
          ? ""
          : result["ok"] === true
            ? `\n当时的结果：${typeof result["output"] === "string" ? result["output"] : JSON.stringify(result).slice(0, 2000)}`
            : `\n当时的结果：没做成：${String(result["error"] ?? "")}`;
      return {
        text: `[${workspace.label}] 消息 ${msgId}：${stateText}${resultText}${notesText(response)}`,
      };
    }
    case "log": {
      const after = typeof args["after"] === "number" ? args["after"] : 0;
      const response = await send(
        { op: "session.read", projectId, after, caller: remoteCaller },
        30_000,
      );
      if (!response.ok) {
        return fail(errorText(response, workspace));
      }
      const events = Array.isArray(response["events"])
        ? (response["events"] as {
            seq: number;
            kind: string;
            text: string;
            by?: string;
            who?: string;
          }[])
        : [];
      const lines = events
        .slice(-200)
        .map((e) =>
          e.kind === "cmd"
            ? `> ${e.by === "owner" ? "（对方主人）" : `（${e.who ?? "远程"}）`}${e.text}`
            : e.kind === "done"
              ? `（结束，退出码 ${e.text}）`
              : e.text,
        );
      const last = events.at(-1)?.seq;
      return {
        text: `[${workspace.label}] 会话记录${last !== undefined ? `（到第 ${last} 条，下次用 after=${last} 只看新的）` : ""}\n${
          lines.join("\n") || "（还没有记录）"
        }${notesText(response)}`,
      };
    }
    case "write": {
      if (rank < WORKBENCH_PERMISSION_RANK.edit) {
        return fail("你的窗口是只读档，不能写对方的文件。");
      }
      const path = str(args, "path");
      const content = str(args, "content");
      if (path === undefined || path.trim() === "" || content === undefined) {
        return fail("要给 path 和 content");
      }
      const data =
        args["base64"] === true ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
      if (data.length > REMOTE_FILE_MAX_BYTES) {
        return fail(`文件太大，最多 ${REMOTE_FILE_MAX_BYTES / 1024 / 1024} MB`);
      }
      const response = await send(
        {
          op: "fs.write",
          projectId,
          path,
          contentBase64: data.toString("base64"),
          caller: remoteCaller,
        },
        60_000,
      );
      if (!response.ok) {
        return fail(errorText(response, workspace));
      }
      return {
        text: `[${workspace.label}] 已写 ${path}（${data.length} 字节）${notesText(response)}`,
      };
    }
    case "shell":
    case "poll":
    case "interrupt": {
      if (rank < WORKBENCH_PERMISSION_RANK["edit-exec"]) {
        return fail(
          `你的窗口是「${LEVEL_NAME[caller.permission]}」档，不能在对方那里跑命令（要「可改+跑命令」或以上）。`,
        );
      }
      if (action === "shell") {
        const command = str(args, "command");
        if (command === undefined || command.trim() === "") {
          return fail("要给 command");
        }
        const wait = waitSec(args);
        const response = await send(
          { op: "shell.exec", projectId, command, waitSec: wait, caller: remoteCaller },
          (wait + 20) * 1000,
        );
        return response.ok
          ? { text: shellText(response, workspace) + notesText(response) }
          : fail(errorText(response, workspace));
      }
      if (action === "poll") {
        const wait = waitSec(args);
        const response = await send(
          { op: "shell.poll", projectId, waitSec: wait, caller: remoteCaller },
          (wait + 20) * 1000,
        );
        return response.ok
          ? { text: shellText(response, workspace) + notesText(response) }
          : fail(errorText(response, workspace));
      }
      const response = await send(
        { op: "shell.interrupt", projectId, caller: remoteCaller },
        90_000,
      );
      return response.ok
        ? {
            text: `[${workspace.label}] ${String(response["note"] ?? "已停止")}${notesText(response)}`,
          }
        : fail(errorText(response, workspace));
    }
    default:
      return fail("不认识的 action");
  }
}

const RECIPE_STATUS_TEXT: Readonly<Record<string, string>> = {
  running: "还在跑",
  exited: "跑完了",
  "failed-to-start": "没起来",
  timeout: "超时，已结束整个进程树",
  stopped: "被停了",
  "touched-protected": "碰了保护的目录，已经停了",
  "external-ended": "被外部结束了（不是自己跑完的）",
};

/** 做法（§9.2）：列、跑、查、停。只能用对方登记过的做法，参数只能填登记过的、格式对的。 */
async function runRecipeAction(
  action: "recipe" | "recipe_stop" | "recipes" | "recipe_status" | "screenshot",
  args: Record<string, unknown>,
  caller: RemoteToolCaller,
  workspace: RemoteWorkspaceInfo,
  deps: RemoteToolDeps,
  send: (request: RemoteRequest, timeoutMs: number) => Promise<RemoteResponse>,
): Promise<RemoteToolResult> {
  const projectId = workspace.remoteProjectId;
  const remoteCaller = {
    windowId: caller.id,
    windowTitle: caller.title,
    permission: caller.permission,
  };
  if (action === "recipes") {
    const response = await send({ op: "recipe.list", projectId, caller: remoteCaller }, 30_000);
    if (!response.ok) {
      return fail(errorText(response, workspace));
    }
    const list = (Array.isArray(response["recipes"]) ? response["recipes"] : []) as {
      name: string;
      params: { name: string; pattern: string; required?: boolean; description?: string }[];
      lock?: string;
      maxMinutes: number;
      minFreeMemoryGb?: number;
      protectsDirs: number;
      needsReview?: boolean;
      capture?: boolean;
    }[];
    if (list.length === 0) {
      return {
        text: `[${workspace.label}] 对方没给这个项目登记做法：出沙盒的事（比如跑 Unity）做不了。要的话汇报给管理者，请用户让 B 的主人登记。${notesText(response)}`,
      };
    }
    return {
      text: `[${workspace.label}] 对方登记的做法（只能用这些；固定参数由对方定好，你只能填下面的参数）：\n${list
        .map(
          (r) =>
            `- ${r.name}：${
              r.params.length === 0
                ? "不用填参数"
                : `参数 ${r.params
                    .map(
                      (p) =>
                        `${p.name}${p.required === true ? "（必填）" : ""} 格式 ${p.pattern}${p.description !== undefined ? `，${p.description}` : ""}`,
                    )
                    .join("；")}`
            }；最长 ${r.maxMinutes} 分钟${r.lock !== undefined ? `，要拿「${r.lock}」锁（同一台电脑一次一个）` : ""}${
              r.minFreeMemoryGb !== undefined ? `，要 ${r.minFreeMemoryGb} GB 可用内存` : ""
            }${r.protectsDirs > 0 ? `，有 ${r.protectsDirs} 个保护的目录（碰了会被停）` : ""}${
              r.capture === true
                ? `，能截它的窗口（${REMOTE_TOOL_NAME} 的 screenshot，只截对方定好的那个窗口）`
                : ""
            }${r.needsReview === true ? "。现在用不了：上次碰了保护的目录，等对方的主人看过" : ""}`,
        )
        .join("\n")}${notesText(response)}`,
    };
  }
  const runText = (response: Record<string, unknown>): string => {
    const run = response["run"] as {
      runId: string;
      recipeName: string;
      status: string;
      exitCode?: number;
      error?: string;
      taskDir: string;
      changed?: string[];
      startedAt: number;
      finishedAt?: number;
      byOwner?: boolean;
    };
    const files = (Array.isArray(response["files"]) ? response["files"] : []) as {
      path: string;
      size: number;
    }[];
    const output = typeof response["output"] === "string" ? response["output"] : "";
    const minutes = Math.max(
      0,
      Math.round(((run.finishedAt ?? Date.now()) - run.startedAt) / 60_000),
    );
    return [
      `[${workspace.label}] 做法「${run.recipeName}」（编号 ${run.runId}）：${
        run.byOwner === true ? "被 B 的主人停了" : (RECIPE_STATUS_TEXT[run.status] ?? run.status)
      }${run.exitCode !== undefined ? `，退出码 ${run.exitCode}` : ""}，${minutes} 分钟`,
      ...(run.error !== undefined ? [run.error] : []),
      ...(run.changed !== undefined
        ? [
            `变了的文件：${run.changed.slice(0, 10).join("、")}`,
            "不要再跑这个做法，先汇报给管理者。",
          ]
        : []),
      `任务目录：${run.taskDir}（日志、结果都在这里；用 ffpane_remote_view 的 read 看，或者 ffpane_remote 的 fetch 取回来）`,
      ...(files.length > 0
        ? [`任务目录里的文件：${files.map((f) => `${f.path}（${f.size} 字节）`).join("、")}`]
        : []),
      ...(output.trim() !== "" ? ["输出的最后一段：", output] : []),
      ...(run.status === "running"
        ? [
            `还在跑：不用干等，过一会儿用 ffpane_remote_view，action=recipe_status、runId=${run.runId} 查；要停用 ffpane_remote 的 recipe_stop。`,
          ]
        : []),
    ].join("\n");
  };
  if (action === "recipe_status") {
    const runId = str(args, "runId")?.trim() ?? "";
    if (runId === "") {
      return fail("recipe_status 要带 runId（跑做法时回的编号）");
    }
    const wait = waitSec(args);
    const response = await send(
      { op: "recipe.status", projectId, runId, waitSec: wait, caller: remoteCaller },
      (wait + 20) * 1000,
    );
    return response.ok
      ? { text: runText(response) + notesText(response) }
      : fail(errorText(response, workspace));
  }
  if (WORKBENCH_PERMISSION_RANK[caller.permission] < WORKBENCH_PERMISSION_RANK["edit-exec"]) {
    return fail(
      `你的窗口是「${LEVEL_NAME[caller.permission]}」档，不能按做法跑程序（要「可改+跑命令」或以上）。`,
    );
  }
  if (action === "recipe_stop") {
    const runId = str(args, "runId")?.trim() ?? "";
    if (runId === "") {
      return fail("recipe_stop 要带 runId");
    }
    const response = await send(
      { op: "recipe.stop", projectId, runId, caller: remoteCaller },
      60_000,
    );
    return response.ok
      ? { text: runText(response) + notesText(response) }
      : fail(errorText(response, workspace));
  }
  const name = str(args, "recipe")?.trim() ?? "";
  if (name === "") {
    return fail(`${action} 要带 recipe（做法的名字，用 ffpane_remote_view 的 recipes 看有哪些）`);
  }
  // §9.3：执行者只能用自己当前任务里管理者允许的做法；不问人、不弹窗，直接拒并让它汇报
  const task = await deps.taskOf?.(caller.projectId, caller.id);
  const allowed = (task?.allow?.recipes ?? []).map((r) => r.trim().toLowerCase());
  if (!allowed.includes(name.toLowerCase())) {
    return fail(
      task === undefined
        ? `你现在没有派给你的任务：按做法跑程序要管理者在任务里允许（ffpane_tasks 的 allow）。不要换着法子绕过，汇报给管理者。`
        : `你的任务「${task.title}」（${task.id}）没有允许做法「${name}」${
            allowed.length > 0 ? `（允许的：${task.allow?.recipes?.join("、")}）` : ""
          }。要的话汇报给管理者，请它在任务里允许；不要换着法子绕过。`,
    );
  }
  if (action === "screenshot") {
    const response = await send(
      { op: "recipe.capture", projectId, recipe: name, caller: remoteCaller },
      60_000,
    );
    if (!response.ok) {
      return fail(errorText(response, workspace));
    }
    const image = response["image"] as Record<string, unknown> | undefined;
    const data = image?.["data"];
    const mimeType = image?.["mimeType"];
    if (
      typeof data !== "string" ||
      data.length === 0 ||
      data.length > SHOT_MAX_BASE64 ||
      (mimeType !== "image/jpeg" && mimeType !== "image/png")
    ) {
      return fail(`[${workspace.label}] 对方回的截图不对（空的或者太大）`);
    }
    const title = typeof image?.["title"] === "string" ? image["title"] : "";
    const size =
      typeof image?.["width"] === "number" && typeof image?.["height"] === "number"
        ? `，${image["width"]}×${image["height"]}`
        : "";
    return {
      text: `[${workspace.label}] 按做法「${name}」截的窗口「${title.slice(0, 200)}」${size}：${notesText(response)}`,
      images: [{ data, mimeType }],
    };
  }
  const raw = args["params"];
  const params: Record<string, string> = {};
  if (raw !== undefined) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return fail('params 要是一个对象，比如 {"testFilter": "Sea.Tests"}');
    }
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value !== "string") {
        return fail(`参数 ${key} 的值要是字符串`);
      }
      params[key] = value;
    }
  }
  const wait = waitSec(args);
  const response = await send(
    { op: "recipe.run", projectId, recipe: name, params, waitSec: wait, caller: remoteCaller },
    (wait + 30) * 1000,
  );
  return response.ok
    ? { text: runText(response) + notesText(response) }
    : fail(errorText(response, workspace));
}

/** 传文件（§8）：发、取、放进项目、查。大文件不让 AI 干等：发起后马上回编号。 */
async function runTransferAction(
  action: "send" | "fetch" | "place" | "transfers",
  args: Record<string, unknown>,
  caller: RemoteToolCaller,
  workspace: RemoteWorkspaceInfo,
  remoteCaller: RemoteCaller,
  deps: RemoteToolDeps,
): Promise<RemoteToolResult> {
  const transfers = deps.transfers;
  if (transfers === undefined) {
    return fail("这个 FF-pane 没有传文件功能");
  }
  // 本机的操作记录（§8.4：每次传输两边都记）
  const audit = (op: string, path: string, ok: boolean, error?: string): void => {
    void deps.audit?.({
      at: deps.now(),
      side: "client",
      deviceId: workspace.deviceId,
      deviceName: workspace.deviceName,
      windowId: caller.id,
      windowTitle: caller.title,
      projectId: workspace.remoteProjectId,
      op,
      path,
      ok,
      ...(error !== undefined ? { error } : {}),
    });
  };
  if (action === "transfers") {
    const id = str(args, "id")?.trim();
    const list = (await transfers.list(caller.projectId)).filter(
      (r) => r.workspaceId === workspace.id && (id === undefined || id === "" || r.id === id),
    );
    if (id !== undefined && id !== "" && list.length === 0) {
      return fail(`没有这次传输：${id}`);
    }
    if (list.length === 0) {
      return { text: `[${workspace.label}] 还没有传过文件` };
    }
    const head = list[0];
    const next =
      head !== undefined && id !== undefined && id !== ""
        ? head.status === "arrived"
          ? "\n到收件区了：要放进项目用 ffpane_remote，action=place、id、dest（放到项目里哪个目录）。"
          : head.status === "sending" || head.status === "queued" || head.status === "verifying"
            ? "\n还在传，过一会儿再查；不用干等，先做别的。"
            : head.status === "waiting"
              ? "\n断网或对方暂停了，连上以后会自己接着传，不用重新发起。"
              : ""
        : "";
    return {
      text: `[${workspace.label}] 传输（新的在前）：\n${list
        .slice(0, 20)
        .map((r) => `- ${transferLine(r)}`)
        .join("\n")}${next}`,
    };
  }
  if (WORKBENCH_PERMISSION_RANK[caller.permission] < WORKBENCH_PERMISSION_RANK.edit) {
    return fail(
      `你的窗口是「${LEVEL_NAME[caller.permission]}」档，不能传文件（要「可改文件」或以上）。`,
    );
  }
  if (action === "place") {
    const id = str(args, "id")?.trim() ?? "";
    const dest = str(args, "dest")?.trim() ?? "";
    if (id === "" || dest === "") {
      return fail("place 要带 id（传输编号）和 dest（放到项目里哪个目录，项目根写 .）");
    }
    const record = (await transfers.list(caller.projectId)).find((r) => r.id === id);
    if (record === undefined || record.workspaceId !== workspace.id) {
      return fail(`这个工作区没有这次传输：${id}`);
    }
    const result = await transfers.place(id, dest, remoteCaller);
    audit("transfer.place", `${id} → ${dest}`, result.ok, result.ok ? undefined : result.error);
    if (!result.ok) {
      return fail(
        `没放进去：${result.error}${result.code === "denied" ? "\n这是权限问题，不要换着法子绕过。" : ""}`,
      );
    }
    const where =
      record.direction === "push" ? `对方（${workspace.deviceName}）的项目` : "本机项目";
    return {
      text: `[${workspace.label}] 已放进${where}：\n${result.placed
        .slice(0, 50)
        .map((p) => `- ${p}`)
        .join("\n")}${result.placed.length > 50 ? `\n…共 ${result.placed.length} 个文件` : ""}`,
    };
  }
  const path = str(args, "path")?.trim() ?? "";
  if (path === "") {
    return fail(
      action === "send"
        ? "send 要带 path（本机项目里的文件或目录，相对本机项目根）"
        : "fetch 要带 path（对方项目里的文件或目录，相对对方项目根）",
    );
  }
  try {
    // §9.3：可执行文件只有当前任务里允许的类型能传
    const allowTypes = (await deps.taskOf?.(caller.projectId, caller.id))?.allow?.fileTypes;
    const record = await transfers.start({
      workspaceId: workspace.id,
      direction: action === "send" ? "push" : "pull",
      path,
      caller: remoteCaller,
      ...(allowTypes !== undefined && allowTypes.length > 0 ? { allowTypes } : {}),
    });
    audit(action === "send" ? "transfer.begin" : "transfer.pull", `${record.id} ${path}`, true);
    return {
      text: `[${workspace.label}] 已开始传（后台传，不用等）：${transferLine(record)}\n先进${
        action === "send" ? "对方" : "本机"
      }项目的收件区（.ffpane/transfer/in/${record.id}/），不会动项目里的文件。用 ${REMOTE_VIEW_TOOL_NAME}，action=transfers、id=${record.id} 查进度；到了收件区再用 action=place 放进项目。`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    audit(action === "send" ? "transfer.begin" : "transfer.pull", path, false, message);
    return fail(`没能开始传：${message}`);
  }
}

/** 窗口的项目挂了远程工作区时，接在角色说明后面的一段（R3.2、R3.3）。 */
export function remoteRoleNote(list: readonly RemoteWorkspaceInfo[]): string | undefined {
  if (list.length === 0) {
    return undefined;
  }
  return [
    "## 远程工作区",
    "",
    "这个项目有一部分在别的电脑上（对方也装了 FF-pane，对方的主人同意过）。工作区：",
    ...list.map(
      (w) => `- ${w.label}：${w.deviceName} 上的「${w.remoteProjectName ?? w.remoteProjectId}」`,
    ),
    "",
    `- 你自带的执行命令、改文件工具只作用于本机。要动对方电脑上的东西，一律用工作台工具：看文件、列目录、看会话记录用 ${REMOTE_VIEW_TOOL_NAME}；跑命令、写文件用 ${REMOTE_TOOL_NAME}。不要在本机建同名文件冒充。`,
    `- 命令在对方的一个常驻会话里跑（${[...new Set(list.map((w) => SHELL_NAME[w.shell ?? "powershell"]))].join("、")}，按对方的命令行写命令；zsh、bash 里标准输出和标准错误合在一起），当前目录和变量会保留；长命令先返回「还在跑」，用 poll 取后面的输出。`,
    "- 在对方那里能做什么，取你窗口的档和对方给这个项目的上限里低的那个。被拒、对方暂停了，照结果里说的办，不要换着法子绕过。",
    ...list.flatMap((w) =>
      w.mirror !== undefined
        ? [
            `- 「${w.label}」在本机有一份对方项目的只读镜像：${w.mirror.dir}。读代码、搜代码先在镜像里用你自带的工具（快），镜像可能比对方晚一会儿（${REMOTE_VIEW_TOOL_NAME} 的 workspaces 写着最后同步的时间），要最新的用 read。镜像只读，不要在里面改；改对方的文件一律用 ${REMOTE_TOOL_NAME} 的 write。`,
          ]
        : [],
    ),
    "- 对方的主人可能手动操作过（结果里的【对方的提示】会写），动手前先看一眼现状。",
    "- 管理者派活时在任务里写明在哪个工作区做；汇报时写明在哪个工作区改了什么。",
    `- 管理者：派要出沙盒的活（跑 Unity 这类）或要传可执行文件时，先用 ${REMOTE_VIEW_TOOL_NAME} 的 recipes 看清每个做法的风险（占哪把锁、最长多久、要多少内存、保护哪些目录），再用 ffpane_tasks 的 allow 在那条任务里写明允许哪些做法、哪些文件类型；执行者只能用自己当前任务里允许的。`,
    `- 必须出沙盒的事（比如跑 Unity）只能用对方登记的「做法」：${REMOTE_VIEW_TOOL_NAME} 的 recipes 看有哪些，${REMOTE_TOOL_NAME} 的 recipe 跑（只能填登记过的参数），recipe_status 查。不要用 shell 自己去跑这些程序。只能用你当前任务里管理者允许的做法，没允许的会被拒，要用就汇报给管理者。碰了保护的目录会被停，停了就汇报，不要再跑。`,
    `- 要看对方程序的画面（比如 Unity 编辑器），用 ${REMOTE_TOOL_NAME} 的 screenshot（recipe 写做法的名字）：只能截做法里对方定好的那个窗口，规矩和按做法跑一样（任务里要允许这个做法）。`,
    `- 大文件、二进制文件、整个目录用传文件：${REMOTE_TOOL_NAME} 的 send（本机 → 对方）、fetch（对方 → 本机），后台传、马上回编号；先进收件区，用 ${REMOTE_VIEW_TOOL_NAME} 的 transfers 查，到了再用 place 放进项目。要对方的主人开了「传文件」才能传；可执行文件（.exe、.dll、.bat、.ps1、.sh 这类）不收。`,
  ].join("\n");
}
