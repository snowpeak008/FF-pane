/**
 * 工作台权限：等级 → CLI 参数映射表（T10.5）。
 * 风格同 provider-injection：映射即数据，无散落 switch。
 *
 * 诚实说明：Windows 上这是 CLI 规则 + 本软件裁决，不是操作系统级隔离。
 * Codex workspace-write 无法单独禁止命令执行（与 edit / edit-exec 的差异主要靠审批策略）。
 */

import type { WorkbenchPermissionLevel } from "@ff-pane/shared";

/** 映射适用的交互式 CLI。 */
export type WorkbenchPermissionCli = "claude-code" | "codex" | "grok" | "cursor" | "agy";

/** 单条等级 × CLI 映射。 */
export interface WorkbenchPermissionMapping {
  readonly level: WorkbenchPermissionLevel;
  readonly cli: WorkbenchPermissionCli;
  /**
   * 新开会话 argv 片段（不含可执行文件名）。
   * 禁止把窗口令牌放进此处。
   */
  readonly freshArgs: readonly string[];
  /**
   * 续接会话 argv 片段。
   * Codex：沙箱/审批不随 resume 继承，须用 `-c` 重给（或 bypass 旗标）。
   */
  readonly resumeArgs: readonly string[];
  /** 人类可读备注（文档 / UI 诚实说明）。 */
  readonly notes?: string;
}

/**
 * Claude 的命令工具。Windows 上 2.1.302 只给 PowerShell、不给 Bash（init.tools 实测），
 * 所以两个都要列；只禁 Bash 时 acceptEdits 会自动批准 PowerShell 写文件（实测写成功）。
 */
export const CLAUDE_COMMAND_TOOL_NAMES = ["Bash", "PowerShell"] as const;

/**
 * Claude 只读：禁写工具 + 命令工具。
 * 工具名以 2.1.220 `--disallowedTools` 空格分隔为准。2.1.220 起没有 MultiEdit，
 * 写进来只会让 CLI 每次启动提示「matches no known tool」，所以不列。
 */
export const CLAUDE_READ_ONLY_DISALLOWED_TOOLS = [
  "Edit",
  "Write",
  "NotebookEdit",
  ...CLAUDE_COMMAND_TOOL_NAMES,
] as const;

/** Claude 可改文件：禁命令工具（命令仍不可自动跑）。 */
export const CLAUDE_EDIT_DISALLOWED_TOOLS = [...CLAUDE_COMMAND_TOOL_NAMES] as const;

/**
 * 权限 → CLI 参数映射表。
 *
 * 窗口不弹权限确认（Tony 2026-12-12，docs/窗口不弹权限确认计划.md）：除全放开外每一档都不问人，
 * 档里放行的直接做，档外的直接拒并告诉 AI 原因。
 * - Claude：`--permission-mode dontAsk`（没预先放行的一律拒）。放行清单（读写路径、上网、技能、
 *   命令工具）跟窗口有关，由桌面端 `claude-no-ask.ts` 拼进 `--allowedTools`；这里只放模式和禁用的工具。
 * - Codex：所有档 `-a never`。edit 和 edit-exec 在 Codex 上因此一样（workspace-write 本来就禁不了命令）。
 */
export const WORKBENCH_PERMISSION_MAPPINGS: readonly WorkbenchPermissionMapping[] = [
  // —— Claude ——
  {
    level: "read-only",
    cli: "claude-code",
    freshArgs: [
      "--permission-mode",
      "dontAsk",
      "--disallowedTools",
      ...CLAUDE_READ_ONLY_DISALLOWED_TOOLS,
    ],
    resumeArgs: [
      "--permission-mode",
      "dontAsk",
      "--disallowedTools",
      ...CLAUDE_READ_ONLY_DISALLOWED_TOOLS,
    ],
    notes:
      "以前用 plan 模式，做完计划要人批准；改成 dontAsk 后不问，写文件、跑命令的工具直接禁掉（监管者保留命令工具，只有 Claude 认得的只看命令能跑）。",
  },
  {
    level: "edit",
    cli: "claude-code",
    freshArgs: [
      "--permission-mode",
      "dontAsk",
      "--disallowedTools",
      ...CLAUDE_EDIT_DISALLOWED_TOOLS,
    ],
    resumeArgs: [
      "--permission-mode",
      "dontAsk",
      "--disallowedTools",
      ...CLAUDE_EDIT_DISALLOWED_TOOLS,
    ],
    notes: "改文件靠桌面端按路径放行（项目和项目外可写目录），其余地方直接拒。",
  },
  {
    level: "edit-exec",
    cli: "claude-code",
    freshArgs: ["--permission-mode", "dontAsk"],
    resumeArgs: ["--permission-mode", "dontAsk"],
    notes:
      "T11.20：Windows 上另加 Claude 自带沙盒（--settings 的 sandbox 段、内部开关、--allowedTools PowerShell,Bash，见 apps/desktop 的 claude-sandbox.ts），命令不问、只能写项目和允许的目录。没有沙盒的平台不放行命令工具，只有 Claude 认得的只看命令能跑，其余直接拒。",
  },
  {
    level: "yolo",
    cli: "claude-code",
    freshArgs: ["--dangerously-skip-permissions"],
    resumeArgs: ["--dangerously-skip-permissions"],
    notes:
      "T11.20：启动确认画面由 FF-pane 的 --settings（skipDangerousModePermissionPrompt）跳过，不靠用户设置。只在 Tony 指定时开。",
  },
  // —— Codex ——
  {
    level: "read-only",
    cli: "codex",
    freshArgs: ["-s", "read-only", "-a", "never"],
    resumeArgs: ["-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"'],
    notes:
      "read-only 下命令执行亦受沙箱限制；无法做到「只读文件但自由跑命令」。审批明写 never，不靠用户自己的 config.toml。",
  },
  {
    level: "edit",
    cli: "codex",
    freshArgs: ["-s", "workspace-write", "-a", "never"],
    resumeArgs: ["-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"'],
    notes:
      "workspace-write 无法单独禁止 shell。以前靠 on-request 每条命令问人；窗口不弹确认（2026-12-12）后改 never，和 edit-exec 一样。",
  },
  {
    level: "edit-exec",
    cli: "codex",
    freshArgs: ["-s", "workspace-write", "-a", "never"],
    resumeArgs: ["-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"'],
    notes: "仍非 OS 隔离；never 表示 CLI 不再询问命令审批。",
  },
  {
    level: "yolo",
    cli: "codex",
    // T11.8（Tony 2026-11-07）：全部权限也不写项目外。不审批、能联网，但用 workspace-write 沙盒；
    // Windows 上 0.166 实测往项目外写返回「拒绝访问」。项目外可写目录由启动时另传 writable_roots。
    freshArgs: [
      "-s",
      "workspace-write",
      "-a",
      "never",
      "-c",
      "sandbox_workspace_write.network_access=true",
    ],
    resumeArgs: [
      "-c",
      'sandbox_mode="workspace-write"',
      "-c",
      'approval_policy="never"',
      "-c",
      "sandbox_workspace_write.network_access=true",
    ],
    notes:
      "T11.8 起不再用 --dangerously-bypass-approvals-and-sandbox：不审批、能联网，写入限在项目和 writable_roots。",
  },
  // —— Grok（交互式 grok 1.0.13；新开与续接同一组参数）——
  {
    level: "read-only",
    cli: "grok",
    freshArgs: ["--permission-mode", "plan"],
    resumeArgs: ["--permission-mode", "plan"],
  },
  {
    level: "edit",
    cli: "grok",
    freshArgs: ["--permission-mode", "acceptEdits"],
    resumeArgs: ["--permission-mode", "acceptEdits"],
    notes: "acceptEdits 自动接受文件修改；命令仍由 Grok 询问。",
  },
  {
    level: "edit-exec",
    cli: "grok",
    freshArgs: ["--permission-mode", "acceptEdits"],
    resumeArgs: ["--permission-mode", "acceptEdits"],
    notes: "Grok 没有单独的「可改且可跑命令」档，与 edit 相同，命令仍询问。",
  },
  {
    level: "yolo",
    cli: "grok",
    freshArgs: ["--always-approve"],
    resumeArgs: ["--always-approve"],
  },
  // —— Cursor（交互式 cursor-agent 2026.11.05；新开和续接都是 --resume，同一组参数）——
  {
    level: "read-only",
    cli: "cursor",
    freshArgs: ["--mode", "plan"],
    resumeArgs: ["--mode", "plan"],
    notes: "plan：只读规划，不改文件、不跑命令。",
  },
  {
    level: "edit",
    cli: "cursor",
    freshArgs: [],
    resumeArgs: [],
    notes: "不加参数：改文件直接改，命令按用户自己的 Cursor 设置询问。",
  },
  {
    level: "edit-exec",
    cli: "cursor",
    freshArgs: ["--force"],
    resumeArgs: ["--force"],
    notes:
      "Cursor 没有只放行命令的一档。不加参数时每条命令都弹确认，管理者派的执行窗口会一直卡着（真机），所以同 Codex 这一档不再询问；项目外写入仍由 preToolUse 钩子拦。",
  },
  {
    level: "yolo",
    cli: "cursor",
    freshArgs: ["--force"],
    resumeArgs: ["--force"],
    notes: "--force：全部放行。项目外写入仍由 preToolUse 钩子拦（T11.8）。",
  },
  // —— agy（Antigravity CLI 1.5.18；新开和续接同一组参数）——
  // 取值为 `--mode accept-edits | auto | plan`（2026-11-28 `agy --help` 实测）。
  // 命令放行靠 PreToolUse 钩子回 auto_approve（allow 不行，实测），见 agy-hook-config.ts。
  // 窗口不弹确认（2026-12-12）：只读、可改两档会问人的动作（命令、读项目外、写文件）都由钩子按档裁决，
  // 回 auto_approve 或 deny，不留给 agy 去问（`apps/desktop/src/mcp/workbench-hook.ts` 的 agyPreToolUseOutput）。
  // 实测 agy 1.5.29：plan 模式下钩子回 auto_approve 时 write_file 照样写成功，所以只读档的「不写」也靠钩子拒。
  {
    level: "read-only",
    cli: "agy",
    freshArgs: ["--mode", "plan"],
    resumeArgs: ["--mode", "plan"],
    notes:
      "plan：只读规划。改文件、跑命令由钩子直接拒，读项目外由钩子按允许的目录放行或拒，都不问人。",
  },
  {
    level: "edit",
    cli: "agy",
    freshArgs: ["--mode", "accept-edits"],
    resumeArgs: ["--mode", "accept-edits"],
    notes: "accept-edits：改文件自动接受（项目外可写目录由钩子放行）；命令由钩子直接拒，不问人。",
  },
  {
    level: "edit-exec",
    cli: "agy",
    freshArgs: ["--mode", "accept-edits", "--dangerously-skip-permissions"],
    resumeArgs: ["--mode", "accept-edits", "--dangerously-skip-permissions"],
    notes:
      "agy 没有只放行命令的一档。不加 --dangerously-skip-permissions 时每条命令都弹确认，管理者派的执行窗口会一直卡着（同 Cursor 真机）。项目外写入、读项目外仍由 PreToolUse 钩子拦；钩子 deny 在 skip-permissions 下照样生效（2026-12-12 agy 1.5.29 实测）。",
  },
  {
    level: "yolo",
    cli: "agy",
    freshArgs: ["--dangerously-skip-permissions"],
    resumeArgs: ["--dangerously-skip-permissions"],
    notes: "--dangerously-skip-permissions：全部放行。项目外写入仍由 PreToolUse 钩子拦（T11.8）。",
  },
];

const MAPPING_INDEX = new Map<string, WorkbenchPermissionMapping>(
  WORKBENCH_PERMISSION_MAPPINGS.map((row) => [`${row.cli}::${row.level}`, row]),
);

/** 查表；缺行抛错（表应穷尽 4×3）。 */
export function getPermissionMapping(
  cli: WorkbenchPermissionCli,
  level: WorkbenchPermissionLevel,
): WorkbenchPermissionMapping {
  const row = MAPPING_INDEX.get(`${cli}::${level}`);
  if (row === undefined) {
    throw new Error(`missing workbench permission mapping: ${cli} × ${level}`);
  }
  return row;
}

/** 解析指定等级的 argv 片段（新开 / 续接）。 */
export function resolvePermissionCliArgs(input: {
  readonly cli: WorkbenchPermissionCli;
  readonly level: WorkbenchPermissionLevel;
  readonly resume?: boolean;
}): readonly string[] {
  const row = getPermissionMapping(input.cli, input.level);
  return input.resume === true ? row.resumeArgs : row.freshArgs;
}
