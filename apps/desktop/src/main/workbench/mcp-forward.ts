/**
 * ffpane-tools.exe 转来的一条 MCP 请求（docs/agy工具小程序计划.md §2.3）。
 * 控制通道已经按窗口令牌认出是哪个窗口；这里只按 MCP 协议回答。
 *
 * 工具给全份，不按角色筛：agy 把工具说明存在所有窗口共用的目录里，筛了会删掉别的窗口要用的。
 * 能不能用由工具自己判断，和别的接法一样。
 */

import { handleMcpMessage, type McpServerOptions } from "../../mcp/protocol";
import { WORKBENCH_MCP_SERVER_VERSION } from "../../mcp/workbench-server";
import { WORKBENCH_MCP_SERVER_NAME, WORKBENCH_MCP_TOOLS } from "../../mcp/workbench-tools";

/** result 就是要回给 agy 的那条；通知不用回，是 null。 */
export async function answerForwardedMcp(
  message: unknown,
  execute: McpServerOptions["execute"],
): Promise<
  { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: string }
> {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    return { ok: false, error: "malformed" };
  }
  const result = await handleMcpMessage(message, {
    name: WORKBENCH_MCP_SERVER_NAME,
    version: WORKBENCH_MCP_SERVER_VERSION,
    tools: WORKBENCH_MCP_TOOLS,
    execute,
  });
  return { ok: true, result };
}
