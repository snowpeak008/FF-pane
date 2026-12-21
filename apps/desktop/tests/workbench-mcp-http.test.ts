/**
 * T11.19 第二部分：工作台 MCP 改成主进程里共用一个 HTTP 服务。
 * 鉴权、Host / Origin、协议、长调用保活、每种运行时的接法和生成的配置。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createWindowTokenRegistry } from "@ff-pane/core";
import type { WorkbenchRole } from "@ff-pane/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PtyManager } from "../src/main/terminal/manager";
import { createWorkbenchAuthRegistry } from "../src/main/workbench/auth-registry";
import { releaseWindowHooks } from "../src/main/workbench/hook-launch";
import { launchCliWindow } from "../src/main/workbench/launch-cli";
import {
  createWorkbenchMcpHttpServer,
  keepaliveFrames,
  MCP_HTTP_UNAUTHORIZED_TEXT,
  progressTokenOf,
  screenMcpHttpRequest,
} from "../src/main/workbench/mcp-http";
import {
  buildWorkbenchClaudeHttpEntry,
  buildWorkbenchCodexHttpOverrides,
} from "../src/main/workbench/mcp-server-spec";
import {
  WorkbenchMcpTempRegistry,
  writeWorkbenchClaudeMcpFile,
} from "../src/main/workbench/mcp-temp";
import {
  WORKBENCH_MCP_TRANSPORT_BY_RUNTIME,
  workbenchMcpTransportFor,
} from "../src/main/workbench/mcp-transport";
import type { LaunchCliRoute } from "../src/main/workbench/resolve-config";
import type { McpToolResult } from "../src/mcp/protocol";
import { workbenchToolCallTimeoutMs } from "../src/mcp/workbench-server";
import { WORKBENCH_MCP_TOOLS, workbenchToolsFor } from "../src/mcp/workbench-tools";
import { writePosixCliShim } from "./fake-cli";

describe("screenMcpHttpRequest", () => {
  const resolve = (token: string): string | null => (token === "good" ? "win-1" : null);
  const base = {
    method: "POST",
    path: "/mcp",
    host: "127.0.0.1:4100",
    origin: undefined,
    authorization: "Bearer good",
  };

  it("令牌对、Host 对：放行并认出窗口", () => {
    expect(screenMcpHttpRequest(base, 4100, resolve)).toEqual({ ok: true, windowId: "win-1" });
    expect(screenMcpHttpRequest({ ...base, host: "localhost:4100" }, 4100, resolve).ok).toBe(true);
  });

  it("没令牌、令牌错、作废了：401", () => {
    for (const authorization of [undefined, "", "Bearer bad", "Basic good", "Bearer"]) {
      const screen = screenMcpHttpRequest({ ...base, authorization }, 4100, resolve);
      expect(screen).toMatchObject({ ok: false, status: 401 });
    }
  });

  it("Host 不是本机这个端口、带了 Origin：403（防 DNS 重绑定）", () => {
    for (const host of [undefined, "evil.example:4100", "127.0.0.1:4101", "127.0.0.1"]) {
      expect(screenMcpHttpRequest({ ...base, host }, 4100, resolve)).toMatchObject({
        ok: false,
        status: 403,
      });
    }
    expect(
      screenMcpHttpRequest({ ...base, origin: "http://evil.example" }, 4100, resolve),
    ).toMatchObject({ ok: false, status: 403 });
  });

  it("别的路径 404；GET / DELETE 405", () => {
    expect(screenMcpHttpRequest({ ...base, path: "/other" }, 4100, resolve)).toMatchObject({
      status: 404,
    });
    expect(screenMcpHttpRequest({ ...base, method: "GET" }, 4100, resolve)).toMatchObject({
      status: 405,
    });
    expect(screenMcpHttpRequest({ ...base, method: "DELETE" }, 4100, resolve)).toMatchObject({
      status: 405,
    });
  });
});

describe("保活", () => {
  it("每次一行注释；带 progressToken 时再加一条进度通知，progress 逐次加一", () => {
    expect(keepaliveFrames(1, undefined)).toBe(": keepalive 1\n\n");
    const frames = keepaliveFrames(3, "tok-7");
    expect(frames.startsWith(": keepalive 3\n\n")).toBe(true);
    const data = frames.split("data: ")[1]?.trim() ?? "";
    expect(JSON.parse(data)).toEqual({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: "tok-7", progress: 3 },
    });
  });

  it("progressToken 只认字符串或数字", () => {
    const call = (meta: unknown) => ({
      jsonrpc: "2.0" as const,
      id: 1,
      method: "tools/call",
      params: { name: "x", _meta: meta },
    });
    expect(progressTokenOf(call({ progressToken: 2 }))).toBe(2);
    expect(progressTokenOf(call({ progressToken: "a" }))).toBe("a");
    expect(progressTokenOf(call({ progressToken: {} }))).toBeUndefined();
    expect(progressTokenOf(call(undefined))).toBeUndefined();
  });

  it("长调用的超时照 stdio 小进程：等事件按等待时长 + 20 秒，重启类 90 秒，其余 20 秒", () => {
    expect(workbenchToolCallTimeoutMs("ffpane_wait_events", { timeoutSec: 540 })).toBe(560_000);
    expect(workbenchToolCallTimeoutMs("ffpane_restart_window", {})).toBe(90_000);
    expect(workbenchToolCallTimeoutMs("ffpane_whoami", {})).toBe(20_000);
  });
});

describe("接法表", () => {
  it("默认 Claude、Codex 走 HTTP，Grok、Cursor、agy 走小进程", () => {
    expect(WORKBENCH_MCP_TRANSPORT_BY_RUNTIME).toEqual({
      "claude-code": "http",
      codex: "http",
      grok: "stdio",
      cursor: "stdio",
      agy: "stdio",
    });
    expect(workbenchMcpTransportFor("claude-code", {})).toBe("http");
    expect(workbenchMcpTransportFor("codex", {})).toBe("http");
    expect(workbenchMcpTransportFor("grok", {})).toBe("stdio");
    expect(workbenchMcpTransportFor("cursor", {})).toBe("stdio");
    expect(workbenchMcpTransportFor("agy", {})).toBe("stdio");
  });

  it("FF_PANE_MCP_TRANSPORT=stdio 全部退回小进程", () => {
    for (const runtime of ["claude-code", "codex", "grok", "cursor", "agy"] as const) {
      expect(workbenchMcpTransportFor(runtime, { FF_PANE_MCP_TRANSPORT: "stdio" })).toBe("stdio");
    }
  });
});

describe("生成的配置", () => {
  it("Claude：type http、令牌只写占位符、timeout 600 秒", () => {
    expect(buildWorkbenchClaudeHttpEntry("http://127.0.0.1:5000/mcp")).toEqual({
      type: "http",
      url: "http://127.0.0.1:5000/mcp",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 就是要写字面量占位符，由 Claude 展开
      headers: { Authorization: "Bearer ${FF_PANE_WINDOW_TOKEN}" },
      timeout: 600_000,
    });
  });

  it("Codex：-c 只有地址、环境变量名和 600 秒", () => {
    expect(buildWorkbenchCodexHttpOverrides("http://127.0.0.1:5000/mcp")).toEqual({
      "mcp_servers.ffpane-workbench.url": '"http://127.0.0.1:5000/mcp"',
      "mcp_servers.ffpane-workbench.bearer_token_env_var": '"FF_PANE_WINDOW_TOKEN"',
      "mcp_servers.ffpane-workbench.tool_timeout_sec": "600",
    });
  });

  it("Claude 临时文件：stdio 条目照旧，HTTP 条目并进去", async () => {
    const file = writeWorkbenchClaudeMcpFile(
      { "ffpane-knowledge": { command: "node", args: ["k.js"] } },
      { httpServers: { "ffpane-workbench": buildWorkbenchClaudeHttpEntry("http://x/mcp") } },
    );
    try {
      const body = JSON.parse(readFileSync(file.path, "utf8")) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      expect(body.mcpServers["ffpane-knowledge"]).toMatchObject({ type: "stdio", command: "node" });
      expect(body.mcpServers["ffpane-workbench"]).toMatchObject({
        type: "http",
        url: "http://x/mcp",
      });
    } finally {
      await file.remove();
    }
  });
});

describe("HTTP 服务", () => {
  const tokens = createWindowTokenRegistry();
  const token = tokens.issue("win-http");
  let server: Awaited<ReturnType<typeof createWorkbenchMcpHttpServer>>;
  const calls: { windowId: string; name: string }[] = [];
  const logs: string[] = [];

  beforeAll(async () => {
    server = await createWorkbenchMcpHttpServer({
      tokens,
      name: "ffpane-workbench",
      version: "1.0.0",
      tools: WORKBENCH_MCP_TOOLS,
      keepaliveMs: 25,
      log: (message) => logs.push(message),
      execute: async (windowId, name): Promise<McpToolResult> => {
        calls.push({ windowId, name });
        if (name === "ffpane_wait_events") {
          await new Promise((resolve) => setTimeout(resolve, 140));
          return { text: "events" };
        }
        return { text: `hi ${windowId}` };
      },
    });
  });

  afterAll(async () => {
    await server.close();
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        ...headers,
      },
      body: JSON.stringify(body),
    });

  it("只听本机回环，地址带随机端口", () => {
    expect(server.url).toBe(`http://127.0.0.1:${server.port}/mcp`);
    expect(server.port).toBeGreaterThan(0);
  });

  it("initialize、tools/list 回 JSON，不开会话", async () => {
    const init = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    expect(init.status).toBe(200);
    expect(init.headers.get("mcp-session-id")).toBeNull();
    expect(
      ((await init.json()) as { result: { protocolVersion: string } }).result.protocolVersion,
    ).toBe("2025-06-18");
    const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = ((await list.json()) as { result: { tools: { name: string }[] } }).result.tools;
    expect(tools.map((tool) => tool.name)).toContain("ffpane_wait_events");
  });

  it("不认识的方法（Claude、Grok 先发的 server/discover）回 -32601", async () => {
    const response = await post({ jsonrpc: "2.0", id: 3, method: "server/discover" });
    expect(((await response.json()) as { error: { code: number } }).error.code).toBe(-32601);
  });

  it("通知回 202，不带正文", async () => {
    const response = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
  });

  it("tools/call 只收 JSON 的客户端：回 JSON，按令牌认出窗口", async () => {
    const response = await post(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "ffpane_whoami", arguments: {} },
      },
      { Accept: "application/json" },
    );
    const body = (await response.json()) as { result: { content: { text: string }[] } };
    expect(body.result.content[0]?.text).toBe("hi win-http");
    expect(calls.at(-1)).toEqual({ windowId: "win-http", name: "ffpane_whoami" });
  });

  it("长调用回 SSE：期间每次一行注释加一条进度通知，最后是结果", async () => {
    const response = await post({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "ffpane_wait_events",
        arguments: { timeoutSec: 30 },
        _meta: { progressToken: 5 },
      },
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    const comments = text.match(/^: keepalive \d+$/gm) ?? [];
    expect(comments.length).toBeGreaterThanOrEqual(2);
    const events = text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
    const progress = events.filter((event) => event["method"] === "notifications/progress");
    expect(progress.length).toBe(comments.length);
    expect(progress.map((event) => (event["params"] as { progress: number }).progress)).toEqual(
      progress.map((_event, index) => index + 1),
    );
    const final = events.at(-1) as { id: number; result: { content: { text: string }[] } };
    expect(final.id).toBe(5);
    expect(final.result.content[0]?.text).toBe("events");
  });

  it("没带 progressToken：只发注释", async () => {
    const response = await post({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "ffpane_wait_events", arguments: { timeoutSec: 30 } },
    });
    const text = await response.text();
    expect(text).toMatch(/^: keepalive 1$/m);
    expect(text).not.toContain("notifications/progress");
  });

  it("令牌作废后回 401，文字叫它重启窗口；工具不执行", async () => {
    const other = tokens.issue("win-gone");
    tokens.revoke("win-gone");
    const before = calls.length;
    const response = await post(
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ffpane_whoami" } },
      { Authorization: `Bearer ${other}` },
    );
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: { message: string } }).error.message).toBe(
      MCP_HTTP_UNAUTHORIZED_TEXT,
    );
    expect(calls.length).toBe(before);
    expect(logs).toContain("unauthorized");
    expect(logs.join("\n")).not.toContain(other);
  });

  it("带 Origin 的拒绝；GET 405", async () => {
    const withOrigin = await post(
      { jsonrpc: "2.0", id: 8, method: "tools/list" },
      {
        Origin: "http://evil.example",
      },
    );
    expect(withOrigin.status).toBe(403);
    const get = await fetch(server.url, { headers: { Authorization: `Bearer ${token}` } });
    expect(get.status).toBe(405);
  });

  it("坏 JSON 回 400", async () => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: "{oops",
    });
    expect(response.status).toBe(400);
  });
});

describe("按窗口给工具（省 token）", () => {
  const names = (tools: readonly { name: string }[]) => tools.map((tool) => tool.name);

  it("没远程工作区不给两个远程工具；不是可改可跑或没登记程序不给沙盒外工具", () => {
    const none = names(workbenchToolsFor({ remote: false, runOutside: false }));
    expect(none).not.toContain("ffpane_remote");
    expect(none).not.toContain("ffpane_remote_view");
    expect(none).not.toContain("ffpane_run_outside");
    expect(none).toContain("ffpane_report");
    expect(none).toHaveLength(WORKBENCH_MCP_TOOLS.length - 3);
    expect(names(workbenchToolsFor({ remote: true, runOutside: false }))).toEqual(
      names(WORKBENCH_MCP_TOOLS).filter((name) => name !== "ffpane_run_outside"),
    );
    expect(names(workbenchToolsFor({ remote: true, runOutside: true }))).toEqual(
      names(WORKBENCH_MCP_TOOLS),
    );
  });

  it("按角色列（开场瘦身 S2）：管理专用的只给管理者，普通窗口全给", () => {
    const of = (role: WorkbenchRole) =>
      names(workbenchToolsFor({ remote: true, runOutside: true, role }));
    expect(of("none")).toEqual(names(WORKBENCH_MCP_TOOLS));
    expect(of("manager")).toEqual(
      names(WORKBENCH_MCP_TOOLS).filter((name) => name !== "ffpane_request_research"),
    );
    const managerOnly = [
      "ffpane_set_permission",
      "ffpane_set_model_effort",
      "ffpane_restart_window",
      "ffpane_broadcast",
      "ffpane_request_decision",
      "ffpane_resolve_review",
      "ffpane_set_role",
      "ffpane_open_panel",
    ];
    for (const role of ["planner", "worker", "reviewer", "supervisor", "researcher"] as const) {
      const listed = of(role);
      for (const name of managerOnly) {
        expect(listed, `${role} ${name}`).not.toContain(name);
      }
      for (const name of [
        "ffpane_report",
        "ffpane_tasks",
        "ffpane_write_status",
        "ffpane_remote",
      ]) {
        expect(listed, `${role} ${name}`).toContain(name);
      }
    }
    expect(of("worker")).toContain("ffpane_request_research");
    expect(of("worker")).toContain("ffpane_open_canvas");
    expect(of("worker")).not.toContain("ffpane_open_window");
    expect(of("worker")).not.toContain("ffpane_submit_review");
    expect(of("reviewer")).toContain("ffpane_submit_review");
    // 监管者盯窗口：开调研小窗、叫醒、看输出、在线等
    for (const name of [
      "ffpane_open_window",
      "ffpane_nudge",
      "ffpane_read_output",
      "ffpane_wait_events",
    ]) {
      expect(of("supervisor")).toContain(name);
    }
    expect(of("researcher")).not.toContain("ffpane_open_window");
    expect(of("researcher")).not.toContain("ffpane_memory_add");
  });

  it("非管理者拿到短的账本说明，只有 list 和 verdict", () => {
    const tasksOf = (role: WorkbenchRole) =>
      workbenchToolsFor({ remote: false, runOutside: false, role }).find(
        (tool) => tool.name === "ffpane_tasks",
      );
    const full = tasksOf("manager");
    const short = tasksOf("worker");
    expect(full).toEqual(WORKBENCH_MCP_TOOLS.find((tool) => tool.name === "ffpane_tasks"));
    expect(tasksOf("none")).toEqual(full);
    expect(JSON.stringify(short).length).toBeLessThan(JSON.stringify(full).length / 3);
    const schema = short?.inputSchema as { properties: { action: { enum: string[] } } } | undefined;
    const action = schema?.properties.action.enum;
    expect(action).toEqual(["list", "verdict"]);
    expect(short?.annotations).toEqual({ readOnlyHint: true });
  });

  it("tools/list 按令牌认出的窗口给清单；出错时给全部；调用不受清单限制", async () => {
    const tokens = createWindowTokenRegistry();
    const plain = tokens.issue("win-plain");
    const remote = tokens.issue("win-remote");
    const broken = tokens.issue("win-broken");
    const server = await createWorkbenchMcpHttpServer({
      tokens,
      name: "ffpane-workbench",
      version: "1.0.0",
      tools: WORKBENCH_MCP_TOOLS,
      toolsFor: async (windowId) => {
        if (windowId === "win-broken") {
          throw new Error("boom");
        }
        return workbenchToolsFor({ remote: windowId === "win-remote", runOutside: false });
      },
      execute: async (_windowId, name): Promise<McpToolResult> => ({ text: `ran ${name}` }),
    });
    const post = async (token: string, body: unknown) =>
      (await (
        await fetch(server.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(body),
        })
      ).json()) as { result: { tools?: { name: string }[]; content?: { text: string }[] } };
    const list = async (token: string) =>
      names(
        (await post(token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools ?? [],
      );
    try {
      expect(await list(plain)).not.toContain("ffpane_remote");
      expect(await list(remote)).toContain("ffpane_remote");
      expect(await list(broken)).toEqual(names(WORKBENCH_MCP_TOOLS));
      const call = await post(plain, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "ffpane_remote", arguments: {} },
      });
      expect(call.result.content?.[0]?.text).toBe("ran ffpane_remote");
      // 同一批里既列清单又调用被藏起来的工具：调用照样认
      const both = (await (
        await fetch(server.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${plain}`,
          },
          body: JSON.stringify([
            { jsonrpc: "2.0", id: 3, method: "tools/list" },
            {
              jsonrpc: "2.0",
              id: 4,
              method: "tools/call",
              params: { name: "ffpane_remote", arguments: {} },
            },
          ]),
        })
      ).json()) as { id: number; result?: { content?: { text: string }[] } }[];
      expect(both.find((r) => r.id === 4)?.result?.content?.[0]?.text).toBe("ran ffpane_remote");
    } finally {
      await server.close();
    }
  });

  it("窗口能用的工具变了（比如挂上了远程工作区）：下一次流式调用的回复里先告诉它清单变了，只说一次", async () => {
    const tokens = createWindowTokenRegistry();
    const token = tokens.issue("win-a");
    let remote = false;
    const server = await createWorkbenchMcpHttpServer({
      tokens,
      name: "ffpane-workbench",
      version: "1.0.0",
      tools: WORKBENCH_MCP_TOOLS,
      toolsFor: async () => workbenchToolsFor({ remote, runOutside: false }),
      execute: async (_windowId, name): Promise<McpToolResult> => ({ text: `ran ${name}` }),
    });
    const send = async (body: unknown, stream: boolean) =>
      (
        await fetch(server.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: stream ? "application/json, text/event-stream" : "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(body),
        })
      ).text();
    const call = {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "ffpane_tasks", arguments: {} },
    };
    try {
      const initialized = JSON.parse(
        await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, false),
      ) as { result: { capabilities: { tools: { listChanged: boolean } } } };
      expect(initialized.result.capabilities.tools.listChanged).toBe(true);
      await send({ jsonrpc: "2.0", id: 2, method: "tools/list" }, false);
      expect(await send(call, true)).not.toContain("list_changed");
      remote = true;
      const first = await send(call, true);
      expect(first).toContain("notifications/tools/list_changed");
      expect(first.indexOf("list_changed")).toBeLessThan(first.indexOf("ran ffpane_tasks"));
      expect(await send(call, true)).not.toContain("list_changed");
    } finally {
      await server.close();
    }
  });
});

describe("开窗时的接法", () => {
  const fakeBin = mkdtempSync(join(tmpdir(), "ffpane-mcp-http-launch-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "ffpane-mcp-http-proj-"));
  let restorePath: () => void = () => undefined;

  const writeShim = (name: string): void => {
    const bin = join(fakeBin, "node_modules", name, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, `${name}.js`), "process.exit(0)\n", "utf8");
    writeFileSync(
      join(fakeBin, `${name}.cmd`),
      [
        "@ECHO off",
        "SETLOCAL",
        "CALL :find_dp0",
        `IF EXIST "%dp0%\\node.exe" ( SET "_prog=%dp0%\\node.exe" ) ELSE ( SET "_prog=node" )`,
        `endLocal & "%_prog%"  "%dp0%\\node_modules\\${name}\\bin\\${name}.js" %*`,
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        "",
      ].join("\r\n"),
      "utf8",
    );
    writePosixCliShim(fakeBin, name);
  };

  beforeAll(() => {
    writeShim("claude");
    writeShim("codex");
    const key = Object.keys(process.env).find((item) => item.toUpperCase() === "PATH") ?? "PATH";
    const previous = process.env[key];
    process.env[key] = previous === undefined ? fakeBin : `${fakeBin}${delimiter}${previous}`;
    restorePath = () => {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    };
  });

  afterAll(() => {
    restorePath();
    rmSync(fakeBin, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  });

  const route: LaunchCliRoute = {
    connectionMode: "local_cli",
    configId: "cfg" as LaunchCliRoute["configId"],
    configName: "默认配置",
    model: "sonnet",
  };

  const launch = async (kind: "claude" | "codex", windowId: string, url?: string) => {
    const captured: { env: Record<string, string>; args: string[] }[] = [];
    const manager = {
      aliveCount: () => 0,
      create: (input: { env: Record<string, string>; direct: { args: readonly string[] } }) => {
        captured.push({ env: { ...input.env }, args: [...input.direct.args] });
        return { id: `term-${windowId}` };
      },
    } as unknown as PtyManager;
    const mcpRegistry = new WorkbenchMcpTempRegistry();
    await launchCliWindow(
      {
        windowId,
        projectId: "proj" as never,
        projectRoot,
        kind,
        route,
        cols: 80,
        rows: 24,
        role: "worker",
        permission: "edit",
      },
      {
        manager,
        getProvider: async () => undefined,
        revealSecret: async () => undefined,
        getMaxWorkbenchWindows: async () => 8,
        isKnowledgeToolEnabled: async () => false,
        getKnowledgeToolSettings: async () => undefined,
        indexDbFile: join(projectRoot, "index.db"),
        moduleDir: join(fakeBin, "out-main"),
        mcpRegistry,
        clampMax: (value: unknown) => (typeof value === "number" ? value : 8),
        limitErrorPrefix: "limit",
        tokenRegistry: createWindowTokenRegistry(),
        authRegistry: createWorkbenchAuthRegistry(),
        controlPipe: "\\\\.\\pipe\\ff-pane-wb-http-test",
        ...(url !== undefined ? { workbenchMcpUrl: url } : {}),
      },
    );
    releaseWindowHooks(windowId);
    const first = captured[0];
    if (first === undefined) {
      throw new Error("not launched");
    }
    return { ...first, release: () => mcpRegistry.release(windowId) };
  };

  const claudeMcp = (args: readonly string[]) => {
    const path = args[args.indexOf("--mcp-config") + 1] ?? "";
    return JSON.parse(readFileSync(path, "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
  };

  it("Claude：工作台条目是 HTTP，不开小进程；令牌只在进程环境，文件里没有", async () => {
    const run = await launch("claude", "win-claude-http", "http://127.0.0.1:5123/mcp");
    try {
      const entry = claudeMcp(run.args).mcpServers["ffpane-workbench"];
      expect(entry).toEqual(buildWorkbenchClaudeHttpEntry("http://127.0.0.1:5123/mcp"));
      const token = run.env["FF_PANE_WINDOW_TOKEN"] ?? "";
      expect(token.length).toBeGreaterThan(10);
      const path = run.args[run.args.indexOf("--mcp-config") + 1] ?? "";
      expect(readFileSync(path, "utf8")).not.toContain(token);
      expect(run.args).toContain("--strict-mcp-config");
      expect(run.args.join("\n")).not.toContain(token);
    } finally {
      await run.release();
    }
  });

  it("Codex：-c 给地址和环境变量名，没有小进程的 command", async () => {
    const run = await launch("codex", "win-codex-http", "http://127.0.0.1:5123/mcp");
    const joined = run.args.join("\n");
    expect(joined).toContain('mcp_servers.ffpane-workbench.url="http://127.0.0.1:5123/mcp"');
    expect(joined).toContain(
      'mcp_servers.ffpane-workbench.bearer_token_env_var="FF_PANE_WINDOW_TOKEN"',
    );
    expect(joined).toContain("mcp_servers.ffpane-workbench.tool_timeout_sec=600");
    expect(joined).not.toContain("mcp_servers.ffpane-workbench.command");
    expect(joined).not.toContain(run.env["FF_PANE_WINDOW_TOKEN"] ?? "<none>");
  });

  it("服务没起来（没有地址）或 FF_PANE_MCP_TRANSPORT=stdio：照旧开小进程", async () => {
    const noUrl = await launch("claude", "win-claude-nourl");
    try {
      expect(claudeMcp(noUrl.args).mcpServers["ffpane-workbench"]).toMatchObject({ type: "stdio" });
    } finally {
      await noUrl.release();
    }
    process.env["FF_PANE_MCP_TRANSPORT"] = "stdio";
    try {
      const forced = await launch("claude", "win-claude-forced", "http://127.0.0.1:5123/mcp");
      try {
        expect(claudeMcp(forced.args).mcpServers["ffpane-workbench"]).toMatchObject({
          type: "stdio",
        });
      } finally {
        await forced.release();
      }
      const codex = await launch("codex", "win-codex-forced", "http://127.0.0.1:5123/mcp");
      expect(codex.args.join("\n")).toContain("mcp_servers.ffpane-workbench.command");
      expect(codex.args.join("\n")).not.toContain("mcp_servers.ffpane-workbench.url");
    } finally {
      delete process.env["FF_PANE_MCP_TRANSPORT"];
    }
  });
});
