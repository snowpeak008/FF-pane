/**
 * Claude 窗口不弹权限确认（Tony 2026-12-12，docs/窗口不弹权限确认计划.md）。纯函数，开窗时用。
 *
 * 除全放开外每一档都是 `--permission-mode dontAsk`：预先放行的直接做，其余直接拒，AI 收到拒绝原因。
 * 这里拼出每一档要放行的东西，交给 `--allowedTools`：
 * - 读：项目、项目外可写目录、FF-pane 自己挂给窗口的目录（技能库、技能和手册的挂载目录）。
 *   `Read(<路径>/**)` 同时管 Read、Grep、Glob（2026-12-12 Claude 2.1.330 实测）。
 * - 写（可改、可改可跑）：项目和允许写的目录，`Edit(<路径>/**)`、`Write(<路径>/**)`。
 *   项目目录里写也要这条：dontAsk 下工作目录不会自动放行写（实测）。
 * - 所有档：上网查资料（WebSearch、WebFetch，Tony 定）、技能（Skill，没有它挂上的技能用不了）。
 * 命令工具（可改可跑 + 沙盒）由 claude-sandbox.ts 另给；工作台等 MCP 工具由调用方给。
 *
 * 路径写法：Claude 把 Windows 路径当成 `/d/WorkWork/...`，规则里绝对路径要写成 `//d/WorkWork/...`
 * （盘符小写，实测中文路径也认）。路径里有括号或逗号时规则写不出来，跳过（那里的读写会被拒，不会问人）。
 */

import type { WorkbenchPermissionLevel } from "@ff-pane/shared";

/** 所有不是全放开的档都放行：上网查资料和技能。 */
export const CLAUDE_ALWAYS_ALLOWED_TOOLS: readonly string[] = ["WebSearch", "WebFetch", "Skill"];

/**
 * Windows 或 POSIX 绝对路径 → Claude 权限规则里的绝对路径（`//d/a/b`）。
 * 不是绝对路径、或含规则写不了的字符时返回 undefined。
 */
export function claudeRulePath(dir: string): string | undefined {
  const trimmed = dir.trim().replace(/[\\/]+$/, "");
  if (trimmed === "" || /[(),]/.test(trimmed)) {
    return undefined;
  }
  const drive = /^([A-Za-z]):[\\/]?(.*)$/.exec(trimmed);
  if (drive !== null) {
    const letter = (drive[1] ?? "").toLowerCase();
    const rest = (drive[2] ?? "").replace(/\\/g, "/").replace(/\/+/g, "/");
    return rest === "" ? `//${letter}` : `//${letter}/${rest}`;
  }
  if (trimmed.startsWith("/")) {
    return `/${trimmed.replace(/\/+/g, "/")}`;
  }
  return undefined;
}

function uniqueRules(tool: string, dirs: readonly string[]): string[] {
  const seen = new Set<string>();
  const rules: string[] = [];
  for (const dir of dirs) {
    const path = claudeRulePath(dir);
    if (path === undefined) {
      continue;
    }
    const key = path.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    rules.push(`${tool}(${path}/**)`);
  }
  return rules;
}

/**
 * 这一档要预先放行的工具和路径规则。全放开返回空（全放开本来就不问）。
 * writeDirs：能写的目录（项目在第一个，和写入钩子的 FF_PANE_WRITE_ROOTS 同一份）；
 * readDirs：只读的额外目录（挂载目录之类），能写的目录本身也能读，不用重复给。
 */
export function claudeNoAskAllowedTools(input: {
  readonly permission: WorkbenchPermissionLevel;
  readonly writeDirs: readonly string[];
  readonly readDirs?: readonly string[];
}): string[] {
  if (input.permission === "yolo") {
    return [];
  }
  const canWrite = input.permission === "edit" || input.permission === "edit-exec";
  return [
    ...uniqueRules("Read", [...input.writeDirs, ...(input.readDirs ?? [])]),
    ...(canWrite ? uniqueRules("Edit", input.writeDirs) : []),
    ...(canWrite ? uniqueRules("Write", input.writeDirs) : []),
    ...CLAUDE_ALWAYS_ALLOWED_TOOLS,
  ];
}

/** 写进窗口 `--settings` 的不问人设置：抓网页前不再先去 claude.ai 查域名（本机连不上时会直接失败）。 */
export const CLAUDE_NO_ASK_SETTINGS: Readonly<Record<string, unknown>> = {
  skipWebFetchPreflight: true,
};
