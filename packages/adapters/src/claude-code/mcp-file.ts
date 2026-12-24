/**
 * 每轮 MCP 配置文件的落盘与清理（T6.6）。
 *
 * Claude Code 经 `--mcp-config <path>` 接受一份 `{ "mcpServers": {...} }` 的 JSON。
 * 三条约束，与 gemini 的 policy-file 同一套纪律：
 *
 * 1. **写系统临时目录、用完即删，绝不改用户的 `~/.claude.json`**。注入是本轮的事，
 *    不该在用户的持久配置里留下任何痕迹——用户在别处跑 claude 时的 MCP 关联必须
 *    与从未装过本产品时一模一样。
 * 2. **逐轮一份独立文件**（mkdtemp 保证目录唯一）。多轮并发时共用一份文件会互相
 *    覆盖，且清理时会删掉别的轮次正在用的配置。
 * 3. **同步创建**：AgentAdapter.startTurn 必须同步返回句柄，配置文件是启动参数的
 *    一部分，等不了异步 IO。文件仅数百字节，同步写无实际开销。
 */

/// <reference types="node" />

import type { McpStdioServerSpec } from "../adapter.js";

/** 配置文件名。 */
export const CLAUDE_MCP_FILE_NAME = "ff-pane-mcp.json";

/**
 * 把服务端表编译成 Claude Code 的 `--mcp-config` 文件内容。
 * 纯函数，便于单测比对（形状错了 claude 只会静默不加载该服务器）。
 */
export function buildClaudeMcpConfig(
  servers: Readonly<Record<string, McpStdioServerSpec>>,
): string {
  const mcpServers: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(servers)) {
    mcpServers[name] = {
      // type 显式写 stdio：新版 claude 的配置支持 http/sse，缺省虽为 stdio，
      // 但写明才不至于随将来的默认值变化而漂移。
      type: "stdio",
      command: spec.command,
      args: [...(spec.args ?? [])],
      ...(spec.env !== undefined && Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
    };
  }
  return JSON.stringify({ mcpServers }, null, 2);
}
