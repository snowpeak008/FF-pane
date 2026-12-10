/**
 * 外链 MCP sidecar（`links-mcp.js`）：由 Antigravity（或 agy）通过外链插件拉起，stdio JSON-RPC。
 * 计划 docs/外链总设计与Antigravity接入计划.md §3.1：第二期只读工具，第三期加领任务和回报。
 *
 * 这个小进程不做任何授权判断，也不读项目文件：每次工具调用都现读口令文件
 * （参数 1 是口令文件路径），再经本机管道转给 FF-pane 主进程，范围和日志都在主进程那边。
 * 口令文件不在（FF-pane 没在运行）或管道连不上，工具返回明确的说明，不抛、不挂。
 */

import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import {
  LINKS_MCP_SERVER_NAME,
  LINKS_MCP_SERVER_VERSION,
  LINKS_MCP_TOOLS,
  linksCallTimeoutMs,
  readLinksEndpoint,
} from "../main/external-links/links-protocol";
import { handleMcpLine, type McpServerOptions, type McpToolResult } from "./protocol";

const CALL_TIMEOUT_MS = 20_000;
const NOT_RUNNING_TEXT = "FF-pane 没有在运行（或还没启动完）。请先打开 FF-pane，再重试这个工具。";

export function callLinksChannel(
  pipePath: string,
  token: string,
  name: string,
  args: Readonly<Record<string, unknown>>,
  timeoutMs = CALL_TIMEOUT_MS,
): Promise<McpToolResult> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    const finish = (result: McpToolResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(result);
    };
    const socket = createConnection(pipePath);
    socket.setTimeout(timeoutMs);
    socket.on("timeout", () =>
      finish({ text: "FF-pane 没有及时回应，请稍后重试。", isError: true }),
    );
    socket.on("error", () => finish({ text: NOT_RUNNING_TEXT, isError: true }));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }
      try {
        const parsed = JSON.parse(buffer.slice(0, newline)) as {
          readonly ok?: unknown;
          readonly error?: unknown;
          readonly result?: { readonly text?: unknown; readonly isError?: unknown };
        };
        if (parsed.ok !== true) {
          finish({
            text:
              parsed.error === "unauthorized"
                ? "FF-pane 重新启动过，接入口令已更新。请重试一次这个工具。"
                : "FF-pane 拒绝了这次调用。",
            isError: true,
          });
          return;
        }
        const text = typeof parsed.result?.text === "string" ? parsed.result.text : "";
        finish({
          text: text.length > 0 ? text : "工具没有返回内容。",
          ...(parsed.result?.isError === true ? { isError: true } : {}),
        });
      } catch {
        finish({ text: "FF-pane 返回了无法解析的内容。", isError: true });
      }
    });
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ v: 1, type: "tool", token, name, arguments: args })}\n`);
    });
  });
}

export function createLinksMcpOptions(
  endpointFile: string | undefined,
  call: typeof callLinksChannel = callLinksChannel,
): McpServerOptions {
  return {
    name: LINKS_MCP_SERVER_NAME,
    version: LINKS_MCP_SERVER_VERSION,
    tools: LINKS_MCP_TOOLS,
    execute: async (name, args) => {
      if (endpointFile === undefined || endpointFile === "") {
        return { text: "外链插件缺少口令文件路径，请在 FF-pane 设置里重新添加。", isError: true };
      }
      // 每次现读：FF-pane 重启后管道名和令牌都会换。
      const endpoint = await readLinksEndpoint(endpointFile);
      if (endpoint === undefined) {
        return { text: NOT_RUNNING_TEXT, isError: true };
      }
      return await call(endpoint.pipe, endpoint.token, name, args, linksCallTimeoutMs(name, args));
    },
  };
}

function invokedDirectly(): boolean {
  const entry = (process.argv[1] ?? "").replaceAll("\\", "/");
  return (
    entry.endsWith("/links-mcp.js") ||
    entry.endsWith("/links-mcp.ts") ||
    entry.endsWith("/links-server.js") ||
    entry.endsWith("/links-server.ts")
  );
}

function main(): void {
  const options = createLinksMcpOptions(process.argv[2]);
  const rl = createInterface({ input: process.stdin });
  let queue: Promise<void> = Promise.resolve();
  rl.on("line", (line) => {
    queue = queue.then(async () => {
      const response = await handleMcpLine(line, options);
      if (response !== null) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    });
  });
  rl.on("close", () => {
    void queue.finally(() => {
      process.exit(0);
    });
  });
}

if (invokedDirectly()) {
  main();
}
