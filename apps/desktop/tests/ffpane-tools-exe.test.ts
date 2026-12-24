/**
 * ffpane-tools.exe（docs/agy工具小程序计划.md）：真的 exe 对真的控制通道。只在 Windows 上跑。
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createWindowTokenRegistry } from "@ff-pane/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  createWorkbenchControlServer,
  WORKBENCH_TOOL_MAX_REQUEST_BYTES,
  type WorkbenchControlServer,
} from "../src/main/workbench/control-channel";
import { answerForwardedMcp } from "../src/main/workbench/mcp-forward";
import type { McpServerOptions } from "../src/mcp/protocol";
import { WORKBENCH_MCP_TOOLS } from "../src/mcp/workbench-tools";

const exe = fileURLToPath(new URL("../resources/ffpane-tools.exe", import.meta.url));
const source = fileURLToPath(new URL("../resources/ffpane-tools/FfpaneTools.cs", import.meta.url));

const servers: WorkbenchControlServer[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill();
  }
  for (const server of servers.splice(0)) {
    await server.close();
  }
});

interface Reply {
  readonly id?: unknown;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly message: string };
}

function start(env: { readonly token?: string; readonly pipe?: string }) {
  const base = { ...process.env };
  delete base["FF_PANE_WINDOW_TOKEN"];
  delete base["FF_PANE_WB_PIPE"];
  const child = spawn(exe, [], {
    env: {
      ...base,
      ...(env.token !== undefined ? { FF_PANE_WINDOW_TOKEN: env.token } : {}),
      ...(env.pipe !== undefined ? { FF_PANE_WB_PIPE: env.pipe } : {}),
    },
  });
  children.push(child);
  child.stdin.on("error", () => undefined);
  const replies: Reply[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    replies.push(JSON.parse(line) as Reply);
  });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  return {
    child,
    replies,
    exited,
    send: (message: unknown) => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    reply: (id: unknown): Promise<Reply> =>
      expect
        .poll(() => replies.find((item) => item.id === id), { timeout: 10_000, interval: 20 })
        .toBeDefined()
        .then(() => replies.find((item) => item.id === id) as Reply),
  };
}

async function serve(
  execute: (
    window: string,
    ...rest: Parameters<McpServerOptions["execute"]>
  ) => ReturnType<McpServerOptions["execute"]>,
) {
  const registry = createWindowTokenRegistry();
  const token = registry.issue("win-1");
  const server = await createWorkbenchControlServer({
    tokens: registry,
    maxRequestBytes: WORKBENCH_TOOL_MAX_REQUEST_BYTES,
    onHook: () => undefined,
    onRequest: ({ windowId, type, body }) =>
      type === "mcp"
        ? answerForwardedMcp(body["message"], (name, args) => execute(windowId, name, args))
        : { ok: false, error: "unsupported" },
  });
  servers.push(server);
  return { server, token };
}

const call = (id: unknown, name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});
const textOf = (reply: Reply): string =>
  (reply.result?.["content"] as { readonly text: string }[] | undefined)?.[0]?.text ?? "";

describe.skipIf(process.platform !== "win32")("ffpane-tools.exe", () => {
  it("是用现在的源码编译的（改了源码要跑 scripts/build-ffpane-tools.mjs）", () => {
    const digest = createHash("sha256")
      .update(readFileSync(source, "utf8").replaceAll("\r\n", "\n"))
      .digest("hex");
    expect(readFileSync(exe).includes(`source-${digest}`)).toBe(true);
  });

  it("不是 FF-pane 开的窗口：一启动就退，什么都不说", async () => {
    const run = start({});
    expect(await run.exited).toBe(0);
    expect(run.replies).toEqual([]);
  });

  it("握手、列工具、调工具都由主程序回答；通知不回", async () => {
    const seen: string[] = [];
    const { server, token } = await serve(async (window, name, args) => {
      seen.push(`${window}:${name}:${String(args["text"])}`);
      return { text: "收到：图放好了 ✅" };
    });
    const run = start({ token, pipe: server.address });
    run.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    expect((await run.reply(1)).result?.["protocolVersion"]).toBe("2025-06-18");
    run.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    run.send({ jsonrpc: "2.0", id: "列", method: "tools/list" });
    expect((await run.reply("列")).result?.["tools"]).toHaveLength(WORKBENCH_MCP_TOOLS.length);
    run.send(call(2, "ffpane_whoami", { text: "你好" }));
    expect(textOf(await run.reply(2))).toBe("收到：图放好了 ✅");
    expect(seen).toEqual(["win-1:ffpane_whoami:你好"]);
    expect(run.replies).toHaveLength(3);
  });

  it("很长的中文一个字不坏", async () => {
    const { server, token } = await serve(async (_window, _name, args) => ({
      text: String(args["body"]),
    }));
    const run = start({ token, pipe: server.address });
    const body = `a${"海上生存的说明，".repeat(20_000)}`;
    run.send(call(1, "ffpane_write_brief", { body }));
    expect(textOf(await run.reply(1)) === body).toBe(true);
  });

  it("一次调用挂着等消息，别的调用照样马上回", async () => {
    let release: () => void = () => undefined;
    const { server, token } = await serve(async (_window, name) => {
      if (name === "ffpane_wait_events") {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { text: "等到了" };
      }
      return { text: "马上" };
    });
    const run = start({ token, pipe: server.address });
    run.send(call(1, "ffpane_wait_events"));
    run.send(call(2, "ffpane_whoami"));
    expect(textOf(await run.reply(2))).toBe("马上");
    expect(run.replies.some((item) => item.id === 1)).toBe(false);
    release();
    expect(textOf(await run.reply(1))).toBe("等到了");
  });

  it("FF-pane 中途关了：挂着的和后来的都回错误，对得上编号；列工具也是报错，不是空清单", async () => {
    const { server, token } = await serve(() => new Promise(() => undefined));
    const run = start({ token, pipe: server.address });
    run.send(call('a\\"1', "ffpane_wait_events", { id: 99, nested: { id: "别认成我" } }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    await servers.pop()?.close();
    expect((await run.reply('a\\"1')).error?.message).toContain("连不上 FF-pane");
    // 参数在前、编号在后也要认得
    run.child.stdin.write(
      '{"params":{"id":7,"x":["id"]},"method":"tools/list","jsonrpc":"2.0","id" : 8}\n',
    );
    const listed = await run.reply(8);
    expect(listed.error).toBeDefined();
    expect(listed.result).toBeUndefined();
    // 通知没有编号，失败也不回
    run.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    run.send(call(9, "ffpane_whoami"));
    await run.reply(9);
    expect(run.replies).toHaveLength(3);
  }, 30_000);

  it("令牌不对：回错误，不执行", async () => {
    let called = false;
    const { server } = await serve(async () => {
      called = true;
      return { text: "" };
    });
    const run = start({ token: "not-a-token", pipe: server.address });
    run.send(call(1, "ffpane_whoami"));
    expect((await run.reply(1)).error?.message).toContain("重启这个窗口");
    expect(called).toBe(false);
  });

  it("agy 关了：还挂着等消息也很快退出，不留进程", async () => {
    const { server, token } = await serve(() => new Promise(() => undefined));
    const run = start({ token, pipe: server.address });
    run.send(call(1, "ffpane_wait_events"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const from = Date.now();
    run.child.stdin.end();
    expect(await run.exited).toBe(0);
    expect(Date.now() - from).toBeLessThan(5_000);
  });
});
