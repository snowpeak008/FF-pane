/**
 * T10.4 交互式 CLI 参数组装快照单测。
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  assertSecretAbsent,
  buildInteractiveClaudeArgs,
  buildInteractiveCodexArgs,
  CODEX_SESSION_MEMORY_OFF,
} from "../src/main/workbench/cli-args";
import { assertLaunchCliIpcSafe, WorkbenchCliLaunchError } from "../src/main/workbench/launch-cli";
import {
  WorkbenchMcpTempRegistry,
  writeWorkbenchClaudeMcpFile,
} from "../src/main/workbench/mcp-temp";

describe("buildInteractiveClaudeArgs", () => {
  it("只读档放行工作台协作工具；监管者只读档不禁命令工具，也不加前缀放行规则", () => {
    const plain = buildInteractiveClaudeArgs({
      permission: "read-only",
      mcpConfigPath: "C:\\tmp\\mcp.json",
      allowedTools: ["mcp__ffpane-workbench"],
      initialPrompt: "开工",
    });
    expect(plain).toContain("Bash");
    expect(plain).toContain("PowerShell");
    const allowAt = plain.indexOf("--allowedTools");
    expect(plain.slice(allowAt, allowAt + 3)).toEqual([
      "--allowedTools",
      "mcp__ffpane-workbench",
      "--mcp-config",
    ]);
    expect(plain.at(-1)).toBe("开工");

    const supervisor = buildInteractiveClaudeArgs({
      permission: "read-only",
      mcpConfigPath: "C:\\tmp\\mcp.json",
      allowedTools: ["mcp__ffpane-workbench"],
      readOnlyShell: true,
    });
    expect(supervisor).not.toContain("Bash");
    expect(supervisor).not.toContain("PowerShell");
    expect(supervisor).toContain("dontAsk");
    expect(supervisor).toContain("Edit");
    expect(supervisor).toContain("Write");
    expect(supervisor.some((arg) => arg.startsWith("Bash(") || arg.startsWith("PowerShell("))).toBe(
      false,
    );

    const editSupervisor = buildInteractiveClaudeArgs({
      permission: "edit",
      mcpConfigPath: "C:\\tmp\\mcp.json",
      readOnlyShell: true,
    });
    expect(editSupervisor).not.toContain("--allowedTools");
    expect(editSupervisor).toContain("Bash");
    expect(editSupervisor).toContain("PowerShell");

    expect(buildInteractiveClaudeArgs({ allowedTools: ["mcp__x"] })).not.toContain(
      "--allowedTools",
    );
  });

  it("没有编号时只打开选择器，不接最近一条", () => {
    const args = buildInteractiveClaudeArgs({ resumePicker: true });
    expect(args).toEqual(["--resume"]);
    expect(args).not.toContain("--continue");
    expect(args).not.toContain("--session-id");
  });

  it("新开：session-id + model + effort + mcp strict", () => {
    expect(
      buildInteractiveClaudeArgs({
        sessionId: "11111111-1111-4111-8111-111111111111",
        model: "sonnet",
        effort: "high",
        mcpConfigPath: "C:\\tmp\\mcp.json",
        initialPrompt: "hello",
      }),
    ).toMatchInlineSnapshot(`
      [
        "--session-id",
        "11111111-1111-4111-8111-111111111111",
        "--model",
        "sonnet",
        "--effort",
        "high",
        "--mcp-config",
        "C:\\tmp\\mcp.json",
        "--strict-mcp-config",
        "hello",
      ]
    `);
  });

  it("续接：resume + 重传 mcp", () => {
    expect(
      buildInteractiveClaudeArgs({
        resumeSessionId: "11111111-1111-4111-8111-111111111111",
        model: "sonnet",
        mcpConfigPath: "C:\\tmp\\mcp.json",
      }),
    ).toEqual([
      "--resume",
      "11111111-1111-4111-8111-111111111111",
      "--model",
      "sonnet",
      "--mcp-config",
      "C:\\tmp\\mcp.json",
      "--strict-mcp-config",
    ]);
  });

  it("local 无模型无 effort 时只带 session-id", () => {
    expect(
      buildInteractiveClaudeArgs({
        sessionId: "11111111-1111-4111-8111-111111111111",
      }),
    ).toEqual(["--session-id", "11111111-1111-4111-8111-111111111111"]);
  });

  it("新开与续接都带 --append-system-prompt-file", () => {
    const file = "C:\\tmp\\role.md";
    const fresh = buildInteractiveClaudeArgs({
      sessionId: "11111111-1111-4111-8111-111111111111",
      appendSystemPromptFile: file,
      initialPrompt: "hello",
    });
    expect(fresh.slice(-3)).toEqual(["--append-system-prompt-file", file, "hello"]);
    const resumed = buildInteractiveClaudeArgs({
      resumeSessionId: "11111111-1111-4111-8111-111111111111",
      appendSystemPromptFile: file,
    });
    expect(resumed.slice(-2)).toEqual(["--append-system-prompt-file", file]);
  });

  it("read-only 权限：dontAsk（不问人，不再用要批准计划的 plan）+ disallowedTools；续接同样带上", () => {
    const fresh = buildInteractiveClaudeArgs({
      sessionId: "11111111-1111-4111-8111-111111111111",
      permission: "read-only",
    });
    expect(fresh).toContain("--permission-mode");
    expect(fresh).toContain("dontAsk");
    expect(fresh).not.toContain("plan");
    expect(fresh).toContain("--disallowedTools");
    expect(fresh).toContain("Bash");
    const resumed = buildInteractiveClaudeArgs({
      resumeSessionId: "11111111-1111-4111-8111-111111111111",
      permission: "yolo",
    });
    expect(resumed).toContain("--dangerously-skip-permissions");
  });
});

const MEMORY_OFF = CODEX_SESSION_MEMORY_OFF.flatMap((override) => ["-c", override]);

describe("buildInteractiveCodexArgs", () => {
  it("新开和续接都只对本次会话关掉 Codex 全局记忆，盖过同名覆盖", () => {
    for (const resume of [false, true]) {
      const args = buildInteractiveCodexArgs({
        cwd: "D:\\repo",
        resume,
        configOverrides: { "features.memories": "true" },
      });
      for (const override of CODEX_SESSION_MEMORY_OFF) {
        expect(args[args.indexOf(override) - 1]).toBe("-c");
      }
      expect(args.indexOf("features.memories=false")).toBeGreaterThan(
        args.indexOf("features.memories=true"),
      );
    }
  });

  it("新开：-C + model + overrides", () => {
    expect(
      buildInteractiveCodexArgs({
        cwd: "D:\\repo",
        model: "gpt-5",
        configOverrides: {
          model_reasoning_effort: JSON.stringify("medium"),
          "mcp_servers.ffpane.command": JSON.stringify("node"),
        },
        initialPrompt: "hi",
      }),
    ).toMatchInlineSnapshot(`
      [
        "-C",
        "D:\\repo",
        "-m",
        "gpt-5",
        "-c",
        "model_reasoning_effort="medium"",
        "-c",
        "mcp_servers.ffpane.command="node"",
        "-c",
        "features.memories=false",
        "-c",
        "memories.use_memories=false",
        "-c",
        "memories.generate_memories=false",
        "hi",
      ]
    `);
  });

  it("T11.7：内联 hooks 排在最后，免审核参数单独一个", () => {
    const args = buildInteractiveCodexArgs({
      cwd: "D:\\repo",
      configOverrides: { model_reasoning_effort: JSON.stringify("low") },
      extraConfig: { "hooks.PostToolUse": "[]" },
      bypassHookTrust: true,
      initialPrompt: "hi",
    });
    expect(args.filter((arg) => arg === "hooks.PostToolUse=[]")).toHaveLength(1);
    expect(args.indexOf("hooks.PostToolUse=[]")).toBeGreaterThan(
      args.indexOf('model_reasoning_effort="low"'),
    );
    expect(args).toContain("--dangerously-bypass-hook-trust");
    // 开场白仍在最后
    expect(args.at(-1)).toBe("hi");
  });

  it("新开与续接都追加 developer_instructions，不覆盖已有 -c", () => {
    const text = "角色说明\n第二行";
    const fresh = buildInteractiveCodexArgs({
      cwd: "D:\\repo",
      configOverrides: { sandbox_mode: JSON.stringify("read-only") },
      developerInstructions: text,
      initialPrompt: "hi",
    });
    expect(fresh).toContain("-c");
    expect(fresh).toContain('sandbox_mode="read-only"');
    const flag = `developer_instructions=${JSON.stringify(text)}`;
    expect(fresh.slice(-3)).toEqual(["-c", flag, "hi"]);
    const resumed = buildInteractiveCodexArgs({
      cwd: "D:\\repo",
      resume: true,
      resumeSessionId: "abc",
      developerInstructions: text,
    });
    expect(resumed.slice(0, 4)).toEqual(["resume", "abc", "-C", "D:\\repo"]);
    expect(resumed.slice(-2)).toEqual(["-c", flag]);
  });

  it("续接精确 id", () => {
    expect(
      buildInteractiveCodexArgs({
        cwd: "D:\\repo",
        resume: true,
        resumeSessionId: "019fd7dc-9d5d-77e2-90aa-6ba82b6ff3f2",
      }),
    ).toEqual(["resume", "019fd7dc-9d5d-77e2-90aa-6ba82b6ff3f2", "-C", "D:\\repo", ...MEMORY_OFF]);
  });

  it("续接无 id 打开选择器（不加 --last）", () => {
    expect(
      buildInteractiveCodexArgs({
        cwd: "D:\\repo",
        resume: true,
      }),
    ).toEqual(["resume", "-C", "D:\\repo", ...MEMORY_OFF]);
  });

  it("权限：新开 -s/-a；续接改 -c sandbox_mode / approval_policy", () => {
    expect(
      buildInteractiveCodexArgs({
        cwd: "D:\\repo",
        permission: "edit",
      }),
    ).toEqual(["-C", "D:\\repo", "-s", "workspace-write", "-a", "never", ...MEMORY_OFF]);
    // 窗口不弹确认：只读档也明写 never，不靠用户自己的 config.toml
    expect(
      buildInteractiveCodexArgs({
        cwd: "D:\\repo",
        permission: "read-only",
      }),
    ).toEqual(["-C", "D:\\repo", "-s", "read-only", "-a", "never", ...MEMORY_OFF]);
    expect(
      buildInteractiveCodexArgs({
        cwd: "D:\\repo",
        resume: true,
        resumeSessionId: "abc",
        permission: "edit-exec",
      }),
    ).toEqual([
      "resume",
      "abc",
      "-C",
      "D:\\repo",
      "-c",
      'sandbox_mode="workspace-write"',
      "-c",
      'approval_policy="never"',
      ...MEMORY_OFF,
    ]);
  });
});

describe("assertLaunchCliIpcSafe prompt limit", () => {
  it("超长 initialPrompt 拒绝", async () => {
    const { MAX_INITIAL_PROMPT_CHARS } = await import("../src/main/workbench/launch-cli");
    expect(() =>
      assertLaunchCliIpcSafe({
        windowId: "w",
        initialPrompt: "x".repeat(MAX_INITIAL_PROMPT_CHARS + 1),
      }),
    ).toThrow(/initialPrompt exceeds/);
  });
});

describe("secret redline", () => {
  it("密钥不得出现在 args", () => {
    expect(() =>
      assertSecretAbsent("sk-secret-value", ["--model", "sonnet", "sk-secret-value"]),
    ).toThrow(/密钥/);
  });

  it("临时 MCP 文件不含密钥且可清理", async () => {
    const secret = "sk-should-not-leak";
    const file = writeWorkbenchClaudeMcpFile({
      ffpane: {
        command: "node",
        args: ["server.js"],
        env: { FF_PANE_TOKEN: "not-a-provider-key" },
      },
    });
    const text = readFileSync(file.path, "utf8");
    assertSecretAbsent(secret, [text, ...Object.values({ a: file.path })]);
    expect(text).not.toContain(secret);
    const registry = new WorkbenchMcpTempRegistry();
    registry.track("win-1", file);
    await registry.release("win-1");
    expect(() => readFileSync(file.path, "utf8")).toThrow();
  });
});

describe("assertLaunchCliIpcSafe", () => {
  it("拒绝 renderer 传入的 args/env/executable", () => {
    expect(() => assertLaunchCliIpcSafe({ windowId: "w", args: ["x"] })).toThrow(
      WorkbenchCliLaunchError,
    );
    expect(() => assertLaunchCliIpcSafe({ windowId: "w", env: { A: "1" } })).toThrow(
      /rejects field "env"/,
    );
    expect(() => assertLaunchCliIpcSafe({ windowId: "w", executable: "claude" })).toThrow(
      /executable/,
    );
    expect(() =>
      assertLaunchCliIpcSafe({
        windowId: "w",
        projectId: "p",
        projectRoot: "D:\\x",
        profileId: "prof",
        cols: 80,
        rows: 24,
      }),
    ).not.toThrow();
  });

  it("拒绝 renderer 伪造 parentWindowId / openedBy", () => {
    expect(() => assertLaunchCliIpcSafe({ windowId: "w", parentWindowId: "manager" })).toThrow(
      /parentWindowId/,
    );
    expect(() => assertLaunchCliIpcSafe({ windowId: "w", openedBy: "user" })).toThrow(/openedBy/);
  });
});

describe("MCP temp token redline", () => {
  it("临时 MCP 文件只含占位符，不含令牌明文", async () => {
    const { injectTokenIntoMcpServers, FF_PANE_WINDOW_TOKEN_ENV } = await import("@ff-pane/core");
    const token = "b".repeat(64);
    const servers = injectTokenIntoMcpServers(
      {
        ffpane: {
          command: "node",
          args: ["server.js"],
          env: { OTHER: "ok" },
        },
      },
      token,
      "claude-env-expand",
    );
    const file = writeWorkbenchClaudeMcpFile(servers);
    try {
      const text = readFileSync(file.path, "utf8");
      expect(text).toContain(`\${${FF_PANE_WINDOW_TOKEN_ENV}}`);
      expect(text).not.toContain(token);
      expect(file.directory).toMatch(/ff-pane-wb-mcp-[0-9a-f]{16}-/i);
    } finally {
      await file.remove();
    }
  });
});

describe("T10.6' hook argv", () => {
  it("Claude --settings；Codex 只带 notify，不含 hooks 与 bypass", () => {
    expect(
      buildInteractiveClaudeArgs({
        sessionId: "11111111-1111-4111-8111-111111111111",
        settingsFile: "C:\\tmp\\claude-settings.json",
      }),
    ).toEqual([
      "--session-id",
      "11111111-1111-4111-8111-111111111111",
      "--settings",
      "C:\\tmp\\claude-settings.json",
    ]);

    const nodePath = "C:\\Program Files\\nodejs\\node.exe";
    const scriptPath = "C:\\用户\\workbench-hook.mjs";
    const codex = buildInteractiveCodexArgs({
      cwd: "C:\\proj",
      resume: true,
      resumeSessionId: "sess-1",
      notifyArgv: [nodePath, scriptPath],
    });
    expect(codex[0]).toBe("resume");
    expect(codex[1]).toBe("sess-1");
    const notify = codex.find((arg) => arg.startsWith("notify=")) ?? "";
    expect(JSON.parse(notify.slice("notify=".length))).toEqual([nodePath, scriptPath]);
    const joined = codex.join("\n");
    expect(joined).not.toMatch(/cmd\.exe|powershell|\.cmd|\.bat|\/bin\/sh/i);
    expect(joined).not.toContain("--dangerously-bypass-hook-trust");
    expect(joined).not.toContain("features.hooks");
    expect(joined).not.toContain("hooks.");
    expect(joined).not.toContain("FF_PANE_WINDOW_TOKEN");
  });
});
