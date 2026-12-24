/**
 * 工作台 MCP sidecar（T10.7a）。
 * 手写 stdio JSON-RPC，协议层复用 protocol.ts。
 * 启动时读取 FF_PANE_WINDOW_TOKEN 与 FF_PANE_WB_PIPE。
 * 令牌仍是字面量 ${FF_PANE_WINDOW_TOKEN}、或只到了一半时，每次工具调用都返回明确错误。
 * 两个都没有：不是 FF-pane 开的窗口（见 launchedOutsideFfPane），直接退出。
 * 工具本身转发到主进程控制通道，本进程不做授权判断。
 */

import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { FF_PANE_WB_PIPE_ENV, FF_PANE_WINDOW_TOKEN_ENV } from "@ff-pane/core";
import { clampWaitSeconds } from "../main/workbench/online-hub";
import { handleMcpLine, type McpServerOptions, type McpToolResult, toolImagesOf } from "./protocol";
import { WORKBENCH_MCP_SERVER_NAME, WORKBENCH_MCP_TOOLS } from "./workbench-tools";

export const WORKBENCH_MCP_SERVER_VERSION = "1.0.0";
const CALL_TIMEOUT_MS = 20_000;
/**
 * 要等窗口重启完的工具：主进程最多等 60 秒重启生效（改模型）或 20 秒看清屏幕上的模型（重启），
 * 按 20 秒算总是先超时，管理者看到「控制通道超时」以为没做，再调一次又重启一遍。
 */
const RELAUNCH_CALL_TIMEOUT_MS = 90_000;
const RELAUNCH_TOOLS: ReadonlySet<string> = new Set([
  "ffpane_restart_window",
  "ffpane_set_model_effort",
  "ffpane_set_permission",
]);

export const WINDOW_TOKEN_LITERAL = `\${${FF_PANE_WINDOW_TOKEN_ENV}}`;
export const PIPE_LITERAL = `\${${FF_PANE_WB_PIPE_ENV}}`;

/**
 * 一次工具调用最多等主进程多久（stdio 小进程和主进程里的 HTTP 服务共用，T11.19）。
 * 挂着等事件的工具按它自己的等待时长放宽，多留 20 秒给主进程回结果。
 */
export function workbenchToolCallTimeoutMs(
  name: string,
  args: Readonly<Record<string, unknown>>,
): number {
  if (name === "ffpane_wait_events") {
    return (clampWaitSeconds(args["timeoutSec"]) + 20) * 1000;
  }
  // 写知识库要现做嵌入（本地 Ollama 第一次要先加载模型），20 秒常常不够；
  // 超时了 AI 以为没写成会再写一遍，所以给足。
  if (name === "ffpane_knowledge") {
    return RELAUNCH_CALL_TIMEOUT_MS;
  }
  return RELAUNCH_TOOLS.has(name) ? RELAUNCH_CALL_TIMEOUT_MS : CALL_TIMEOUT_MS;
}

/**
 * 不在 FF-pane 的窗口里：令牌和管道名一个都没有。
 * agy 的插件是全局的，Antigravity 桌面版、用户自己在终端里开的 agy 也会把它拉起来。在那里每个工具都用不了，
 * 却一直占着内存和 FF-pane.exe，装新版本时安装程序说「FF-pane 正在运行」（2026-12-24 现场）。
 *
 * 要一启动就退，不能先握手报「没有工具」再退：agy 会据此删掉公共目录
 * `~/.gemini/antigravity-cli/mcp/` 里的工具说明，正开着的 FF-pane agy 窗口就用不了工具了
 * （2026-12-24 实测 agy 1.6.4；一启动就退的不删，也不会反复拉起）。
 */
export function launchedOutsideFfPane(env: NodeJS.ProcessEnv): boolean {
  return (env[FF_PANE_WINDOW_TOKEN_ENV] ?? "") === "" && (env[FF_PANE_WB_PIPE_ENV] ?? "") === "";
}

export function workbenchCredentialError(env: NodeJS.ProcessEnv): string | undefined {
  const token = env[FF_PANE_WINDOW_TOKEN_ENV] ?? "";
  const pipe = env[FF_PANE_WB_PIPE_ENV] ?? "";
  if (token.length === 0 || token === WINDOW_TOKEN_LITERAL) {
    return `窗口令牌未展开（空值或字面量 ${"$"}{FF_PANE_WINDOW_TOKEN}）。请重启该窗口；若重启后仍如此，说明当前 CLI 版本不会展开 MCP 环境变量。`;
  }
  if (pipe.length === 0 || pipe === PIPE_LITERAL) {
    return `控制通道未展开（空值或字面量 ${"$"}{FF_PANE_WB_PIPE}）。请重启该窗口；若重启后仍如此，说明当前 CLI 版本不会展开 MCP 环境变量。`;
  }
  return undefined;
}

export function callControlTool(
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
    socket.on("timeout", () => {
      finish({ text: "控制通道超时。请稍后重试。", isError: true });
    });
    socket.on("error", () => {
      finish({ text: "控制通道断开，工具没有执行。请重启该窗口后再试。", isError: true });
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }
      const line = buffer.slice(0, newline).trim();
      try {
        const parsed = JSON.parse(line) as {
          readonly ok?: unknown;
          readonly result?: {
            readonly text?: unknown;
            readonly isError?: unknown;
            readonly images?: unknown;
          };
        };
        if (parsed.ok !== true) {
          finish({ text: "控制通道拒绝了这次工具调用。", isError: true });
          return;
        }
        const text = typeof parsed.result?.text === "string" ? parsed.result.text : "";
        const images = toolImagesOf(parsed.result?.images);
        finish({
          text: text.length > 0 ? text : "工具没有返回内容。",
          ...(parsed.result?.isError === true ? { isError: true } : {}),
          ...(images.length > 0 ? { images } : {}),
        });
      } catch {
        finish({ text: "控制通道返回了无法解析的内容。", isError: true });
      }
    });
    socket.on("connect", () => {
      const line = `${JSON.stringify({
        v: 1,
        type: "tool",
        token,
        name,
        arguments: args,
      })}\n`;
      socket.write(line);
    });
  });
}

export function createWorkbenchMcpOptions(
  env: NodeJS.ProcessEnv,
  invoke: (name: string, args: Readonly<Record<string, unknown>>) => Promise<McpToolResult> = (
    name,
    args,
  ) => {
    const pipe = env[FF_PANE_WB_PIPE_ENV] ?? "";
    const token = env[FF_PANE_WINDOW_TOKEN_ENV] ?? "";
    return callControlTool(pipe, token, name, args, workbenchToolCallTimeoutMs(name, args));
  },
): McpServerOptions {
  const credentialError = workbenchCredentialError(env);
  return {
    name: WORKBENCH_MCP_SERVER_NAME,
    version: WORKBENCH_MCP_SERVER_VERSION,
    tools: WORKBENCH_MCP_TOOLS,
    execute: async (name, args) => {
      if (credentialError !== undefined) {
        return { text: credentialError, isError: true };
      }
      try {
        return await invoke(name, args);
      } catch {
        return { text: "控制通道断开，工具没有执行。请重启该窗口后再试。", isError: true };
      }
    },
  };
}

function invokedDirectly(): boolean {
  const entry = (process.argv[1] ?? "").replaceAll("\\", "/");
  return (
    entry.endsWith("/workbench-mcp.js") ||
    entry.endsWith("/workbench-mcp.ts") ||
    entry.endsWith("/workbench-server.js") ||
    entry.endsWith("/workbench-server.ts")
  );
}

function main(): void {
  if (launchedOutsideFfPane(process.env)) {
    process.stderr.write("FF-pane tools only work in windows opened by FF-pane; exiting.\n");
    process.exit(0);
  }
  const options = createWorkbenchMcpOptions(process.env);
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
