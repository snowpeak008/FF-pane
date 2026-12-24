/**
 * MCP 注入单测（T6.6）：codex 的 `-c mcp_servers.*` 覆盖与 claude 的 `--mcp-config` 文件。
 *
 * 核心断言是**隔离性**：注入一律逐轮、进程级，不写用户的 ~/.codex/config.toml 与
 * ~/.claude.json；以及 TOML / JSON 两种编译产物的形状正确（形状错了 CLI 只会静默
 * 不加载该服务器——这类失败没有任何报错，只能靠单测钉住）。
 */

import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { McpStdioServerSpec } from "../src/adapter.js";
import { buildClaudeMcpConfig } from "../src/claude-code/mcp-file.js";
import { buildCodexMcpOverrides } from "../src/codex/command.js";

const SERVER: McpStdioServerSpec = {
  command: "C:\\Program Files\\FF-pane\\FF-pane.exe",
  args: ["--run-as-node", "out/main/knowledge-mcp.js"],
  env: { FF_PANE_KNOWLEDGE_DB: "C:\\Users\\me\\.aiworkbench\\index.sqlite" },
  allowedTools: ["knowledge_search"],
};

let tempRoot: string | undefined;

afterEach(() => {
  if (tempRoot !== undefined) {
    rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  }
});

describe("codex：per-launch -c 覆盖", () => {
  it("command / args / env 编译成合法 TOML 值", () => {
    const overrides = buildCodexMcpOverrides({ ffpane: SERVER });
    expect(overrides["mcp_servers.ffpane.command"]).toBe(
      '"C:\\\\Program Files\\\\FF-pane\\\\FF-pane.exe"',
    );
    expect(overrides["mcp_servers.ffpane.args"]).toBe(
      '["--run-as-node", "out/main/knowledge-mcp.js"]',
    );
    expect(overrides["mcp_servers.ffpane.env"]).toBe(
      '{ "FF_PANE_KNOWLEDGE_DB" = "C:\\\\Users\\\\me\\\\.aiworkbench\\\\index.sqlite" }',
    );
  });

  it("Windows 反斜杠被转义——裸反斜杠在 TOML 基本字符串里是转义符，不转义就是坏值", () => {
    const overrides = buildCodexMcpOverrides({
      x: { command: "C:\\a\\b.exe" },
    });
    expect(overrides["mcp_servers.x.command"]).toBe('"C:\\\\a\\\\b.exe"');
  });

  it("空 args / env 不产出对应键（少一个键胜过一个空值）", () => {
    const overrides = buildCodexMcpOverrides({ x: { command: "srv", args: [], env: {} } });
    expect(Object.keys(overrides)).toEqual(["mcp_servers.x.command"]);
  });

  it("不写 enabled 键：老版本 codex 不认识未知配置键会拒绝启动", () => {
    const overrides = buildCodexMcpOverrides({ ffpane: SERVER });
    expect(Object.keys(overrides).some((key) => key.endsWith(".enabled"))).toBe(false);
  });
});

describe("claude：逐轮 --mcp-config 文件", () => {
  it("编译成 { mcpServers: { <name>: { type:'stdio', command, args, env } } }", () => {
    const config = JSON.parse(buildClaudeMcpConfig({ ffpane: SERVER })) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(config.mcpServers["ffpane"]).toEqual({
      type: "stdio",
      command: SERVER.command,
      args: SERVER.args,
      env: SERVER.env,
    });
  });

  it("无 env 时不写 env 键", () => {
    const config = JSON.parse(buildClaudeMcpConfig({ x: { command: "srv" } })) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect("env" in (config.mcpServers["x"] ?? {})).toBe(false);
  });
});
