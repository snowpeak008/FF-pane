/**
 * Codex CLI 命令行组装（W2.3）。
 *
 * 全部参数取自 docs/adapters/codex.md §1.2 并以本机 `codex exec --help` /
 * `codex exec resume --help`（0.147.0）复核。三条不可省的默认项：
 * - `--json`：stdout 变 JSONL 事件流，适配器的唯一输入；
 * - `-C <cwd>`：指定 Agent 工作根（**只有首轮有此参数**，见下）；
 * - `--skip-git-repo-check`：否则非 git 目录直接拒绝启动（§7.4）。
 *
 * resume 与首轮的参数集不同（0.147.0 实测 `exec resume` 的选项表里没有
 * `-C/--cd`、`--add-dir`、`-s/--sandbox`）：
 * - 工作根只能靠**子进程自身的 cwd**，故 spawn 时必须以 ctx.cwd 为 cwd，
 *   且 ctx.resume.cwd 与 ctx.cwd 不一致时应在启动前快速失败（见 adapter.ts）；
 * - 沙箱策略不继承首轮命令行（codex.md §3），须用 `-c sandbox_mode=...` 重给；
 * - `--add-dir` 无对应 `-c` 开关，resume 轮只能省略（默认 bypass 策略下无影响）。
 *
 * 提示词一律经 **stdin** 下发，不走位置参数：
 * - 首轮 `codex exec`：省略 PROMPT 位置参数 → codex「instructions are read from stdin」；
 * - resume `codex exec resume <id> -`：PROMPT 用 `-` → codex 从 stdin 读。
 * 动机（本机 Windows 11 实测）：npm 全局 codex 落地为 codex.cmd 垫片，经 cmd.exe 启动，
 * 多行位置参数会被 cmd.exe 在第一个换行处截断（见 process/windows-command.ts）；stdin
 * 不经 cmd.exe 解析，多行提示词完整送达。提示词内容由 adapter 写入子进程 stdin 后 end。
 */

import type { McpStdioServerSpec } from "../adapter.js";

/**
 * 把一组 MCP 服务端编译成 codex 的 `-c mcp_servers.*` 覆盖键值（T6.6）。
 *
 * **per-launch 覆盖，不碰 `~/.codex/config.toml`**：`-c` 的语义是"本次启动叠加这些配置"，
 * 用户全局配置里的 MCP 服务端照常生效、且分毫不动。这正是"不影响用户其他 MCP 关联"的
 * 落法——我们只往这一次启动里加一个名字，不做任何删改。
 *
 * 值按 codex `-c` 的 TOML 语义产出：字符串用 JSON.stringify（JSON 字符串是合法的 TOML
 * 基本字符串，转义规则一致），数组与内联表手工拼装。**刻意不写 `enabled` 键**：老版本
 * codex 不认识它时会因未知配置键拒绝启动，而"定义了即启用"本来就是默认行为。
 */
export function buildCodexMcpOverrides(
  servers: Readonly<Record<string, McpStdioServerSpec>>,
): Record<string, string> {
  const overrides: Record<string, string> = {};
  for (const [name, spec] of Object.entries(servers)) {
    const prefix = `mcp_servers.${name}`;
    overrides[`${prefix}.command`] = JSON.stringify(spec.command);
    if (spec.args !== undefined && spec.args.length > 0) {
      overrides[`${prefix}.args`] = `[${spec.args.map((arg) => JSON.stringify(arg)).join(", ")}]`;
    }
    if (spec.env !== undefined && Object.keys(spec.env).length > 0) {
      const entries = Object.entries(spec.env).map(
        ([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`,
      );
      overrides[`${prefix}.env`] = `{ ${entries.join(", ")} }`;
    }
    if (spec.envVars !== undefined && spec.envVars.length > 0) {
      overrides[`${prefix}.env_vars`] =
        `[${spec.envVars.map((name) => JSON.stringify(name)).join(", ")}]`;
    }
    if (spec.toolTimeoutSec !== undefined && Number.isFinite(spec.toolTimeoutSec)) {
      overrides[`${prefix}.tool_timeout_sec`] = String(
        Math.max(1, Math.floor(spec.toolTimeoutSec)),
      );
    }
  }
  return overrides;
}
