/**
 * Mac、Linux 上没有系统 node 时，用 FF-pane 自己当 node 跑钩子脚本（远程八，§19 第 5 步）。
 *
 * Mac 不自带 node；只装了 Claude 原生版的人 PATH 上没有 node，钩子（轮次信号、项目外写入检查）就装不上。
 * Electron 设了 ELECTRON_RUN_AS_NODE 就是一个 node。这里写一个小脚本 `ffpane-node`，
 * 只在执行它的那一下设这个变量（不放进 CLI 的环境：会漏给 AI 跑的命令，比如 VS Code 的 code 命令就会坏）。
 * 放在 ~/.aiworkbench/bin（本人目录，别人改不了）。Windows 不用（钩子要求 PATH 上有 node.exe）。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** sh 的单引号字符串。 */
function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function electronNodeShimContent(execPath: string): string {
  return `#!/bin/sh\n# FF-pane：没有系统 node 时用 FF-pane 自己当 node 跑钩子脚本\nELECTRON_RUN_AS_NODE=1 exec ${quote(execPath)} "$@"\n`;
}

/** 写好（内容变了才重写）并返回路径；Windows 或写不了时返回 undefined。 */
export function electronNodeShim(
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
  dir: string = join(homedir(), ".aiworkbench", "bin"),
): string | undefined {
  if (platform === "win32") {
    return undefined;
  }
  const file = join(dir, "ffpane-node");
  const content = electronNodeShimContent(execPath);
  try {
    mkdirSync(dir, { recursive: true });
    if (!existsSync(file) || readFileSync(file, "utf8") !== content) {
      writeFileSync(file, content, { mode: 0o755 });
    }
    chmodSync(file, 0o755);
    return file;
  } catch {
    return undefined;
  }
}
