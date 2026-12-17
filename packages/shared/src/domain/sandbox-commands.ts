/**
 * 沙盒外能跑的程序（Tony 2026-12-12 定，docs/音乐音效现场问题修复计划.md §7A）。
 *
 * 可改可跑档的命令都在沙盒账户里跑，有的事在沙盒里做不了（MuseScore 要用 Tony 账户下的 Muse Sounds，
 * asyncio 的测试要本机回环）。Tony 不让整个窗口出沙盒（出了沙盒 AI 会自己乱做），而是**写清楚哪些能出去**：
 * 用户在项目卡片里登记程序，存 projects.json，AI 改不了。AI 用 `ffpane_run_outside` 请 FF-pane 以用户本人的
 * 账户跑这些程序（不经 shell），别的命令照旧在沙盒里。
 */

import type { WorkbenchPermissionLevel } from "./workbench-permission.js";

/**
 * 哪些档能用沙盒外程序（工具清单、角色说明、调用三处共用）。
 * 全放开也要给：Codex 的全放开仍在 workspace-write 沙盒里（T11.8），命令照样用沙盒账户跑。
 * 2026-12-17 现场：清单只给了可改可跑，管理者开的 GPT 全放开窗口看不到工具，Unity 授权被拒。
 */
export function offersRunOutside(permission: WorkbenchPermissionLevel | undefined): boolean {
  return permission === "edit-exec" || permission === "yolo";
}

/** 一条最长多少字。 */
export const SANDBOX_OUTSIDE_COMMAND_MAX = 260;

/** 不收的字符：拼命令、重定向、通配、换行、引号。登记的是一个程序，不是一段命令。 */
const FORBIDDEN = /[;&|<>`$\r\n"'*?]/;

/** 带路径的必须是绝对路径（FF-pane 的工作目录不是项目，相对路径没有意义）。 */
function hasPath(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function isAbsoluteProgram(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\\\");
}

/** 去空、去重（不分大小写）；不合法的单独返回，给界面报错用。 */
export function cleanSandboxOutsideCommands(commands: readonly string[]): {
  readonly commands: readonly string[];
  readonly invalid: readonly string[];
} {
  const seen = new Set<string>();
  const out: string[] = [];
  const invalid: string[] = [];
  for (const raw of commands) {
    const value = raw.trim();
    if (value === "") {
      continue;
    }
    if (
      value.length > SANDBOX_OUTSIDE_COMMAND_MAX ||
      FORBIDDEN.test(value) ||
      (hasPath(value) && !isAbsoluteProgram(value)) ||
      (!hasPath(value) && /\s/.test(value))
    ) {
      invalid.push(value);
      continue;
    }
    const key = value.replace(/\\/g, "/").toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(value);
    }
  }
  return { commands: out, invalid };
}

/** 告诉 AI 哪些程序能在沙盒外跑、怎么跑（接在角色说明后面）。没有登记返回 undefined。 */
export function sandboxOutsideCommandsNote(commands: readonly string[]): string | undefined {
  if (commands.length === 0) {
    return undefined;
  }
  const list = commands.map((command) => `\`${command}\``).join("、");
  return [
    "## 沙盒外的程序",
    "",
    `沙盒账户里跑的命令用不了用户账户下的授权和东西。用户登记了这几个程序可以在沙盒外（以用户本人的账户）跑：${list}。`,
    "- 只有任务确实需要、沙盒里做不成时才用（比如要用用户账户下装的音源、要用户账户授权的 Unity、要本机网络端口的测试）。",
    "- 用 `ffpane_run_outside` 跑：command 写登记的那一项原样，参数放 args 数组，cwd 写项目或项目外可写目录里的目录。不经 shell，不能拼命令。",
    "- 跑得久的先返回 jobId，用 `ffpane_run_outside` 带 jobId 接着等。",
    "- 名单外的事在沙盒里做不了，就做完其余再 `ffpane_report` 说明，别想办法绕出沙盒。",
  ].join("\n");
}
