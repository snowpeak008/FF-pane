/**
 * 远程八第 5 步（docs/远程多平台与联机方式计划.md §19）：Mac、Linux 当 A（开 AI 窗口那条路）。
 * - 从登录 shell 拿 PATH、语言环境；
 * - 没有系统 node 时用 FF-pane 自己当 node 跑钩子；
 * - Codex 中途收消息的钩子命令按 sh 写；
 * - Claude 的项目内沙盒在 Mac、Linux 上也开（不要 Windows 的内部开关和 sandboxuser 后端）。
 */

import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  importLoginShellEnv,
  loginShell,
  mergeLoginEnv,
  parseEnvBlock,
} from "../src/main/shell-env";
import {
  claudeSandboxSettings,
  judgeClaudeSandbox,
  needsClaudeSandboxGate,
  usesClaudeSandbox,
} from "../src/main/workbench/claude-sandbox";
import { electronNodeShim, electronNodeShimContent } from "../src/main/workbench/electron-node";
import { codexMidTurnHookConfig } from "../src/main/workbench/hook-launch";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("从登录 shell 拿 PATH", () => {
  it("只认两个标记中间的 KEY=VALUE；前后的打招呼文字不要", () => {
    const out = [
      "Welcome to zsh!",
      "__FFPANE_ENV_START__",
      "PATH=/opt/homebrew/bin:/usr/bin:/bin",
      "LANG=zh_CN.UTF-8",
      "  continued line of a multi-line value",
      "BAD KEY=x",
      "__FFPANE_ENV_END__",
      "bye",
    ].join("\n");
    expect(parseEnvBlock(out)).toEqual({
      PATH: "/opt/homebrew/bin:/usr/bin:/bin",
      LANG: "zh_CN.UTF-8",
    });
    expect(parseEnvBlock("没有标记")).toEqual({});
  });

  it("PATH 用登录 shell 的，原来有它没有的目录接在后面；已经有 LANG 的不动", () => {
    expect(
      mergeLoginEnv(
        { PATH: "/usr/bin:/bin:/Applications/FF-pane.app/x", LANG: "en_US.UTF-8" },
        { PATH: "/opt/homebrew/bin:/usr/bin:/bin", LANG: "zh_CN.UTF-8", LC_ALL: "zh_CN.UTF-8" },
      ),
    ).toEqual({
      PATH: "/opt/homebrew/bin:/usr/bin:/bin:/Applications/FF-pane.app/x",
      LC_ALL: "zh_CN.UTF-8",
    });
    expect(mergeLoginEnv({ PATH: "/a:/b" }, { PATH: "/a:/b" })).toEqual({});
    expect(mergeLoginEnv({ PATH: "/a" }, {})).toEqual({});
  });

  it("用哪个 shell：$SHELL；没有时 Mac 用 zsh、Linux 用 bash；Windows 什么都不做", async () => {
    expect(loginShell({ SHELL: "/usr/local/bin/fish" }, "darwin")).toBe("/usr/local/bin/fish");
    expect(loginShell({}, "darwin")).toBe("/bin/zsh");
    expect(loginShell({ SHELL: "zsh" }, "linux")).toBe("/bin/bash");
    const before = process.env["PATH"];
    await importLoginShellEnv("win32");
    expect(process.env["PATH"]).toBe(before);
  });
});

describe("没有系统 node 时用 FF-pane 自己当 node", () => {
  it("小脚本只在执行那一下设 ELECTRON_RUN_AS_NODE，路径带引号", () => {
    expect(electronNodeShimContent("/Applications/FF-pane.app/Contents/MacOS/FF-pane")).toBe(
      "#!/bin/sh\n# FF-pane：没有系统 node 时用 FF-pane 自己当 node 跑钩子脚本\nELECTRON_RUN_AS_NODE=1 exec '/Applications/FF-pane.app/Contents/MacOS/FF-pane' \"$@\"\n",
    );
    expect(electronNodeShimContent("/tmp/it's/app")).toContain(`'/tmp/it'\\''s/app'`);
  });

  it("写到给的目录、能执行；Windows 不写", () => {
    const dir = mkdtempSync(join(tmpdir(), "ffpane-shim-"));
    dirs.push(dir);
    const file = electronNodeShim("darwin", "/x/FF-pane", dir);
    expect(file).toBe(join(dir, "ffpane-node"));
    expect(readFileSync(file as string, "utf8")).toContain("exec '/x/FF-pane'");
    if (process.platform !== "win32") {
      expect(statSync(file as string).mode & 0o111).not.toBe(0);
    }
    expect(electronNodeShim("win32", "/x/FF-pane", dir)).toBeUndefined();
  });
});

describe("Codex 中途收消息的钩子命令", () => {
  it("Windows 照旧（PowerShell 的 &）；Mac、Linux 是 sh 的单引号", () => {
    const win = codexMidTurnHookConfig("C:/n/node.exe", "C:/h.mjs", "win32")["hooks.PostToolUse"];
    expect(win).toContain('command="& \\"C:/n/node.exe\\" \\"C:/h.mjs\\" CodexPostToolUse"');
    const mac = codexMidTurnHookConfig(
      "/Users/a/.aiworkbench/bin/ffpane-node",
      "/App/h.mjs",
      "darwin",
    )["hooks.PostToolUse"];
    expect(mac).toContain("'/Users/a/.aiworkbench/bin/ffpane-node' '/App/h.mjs' CodexPostToolUse");
    expect(mac).not.toContain("&");
  });
});

describe("Claude 的项目内沙盒（Mac、Linux）", () => {
  it("可改可跑命令的 Claude 窗口在 Mac、Linux 上也开；内部开关只 Windows 要", () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      expect(usesClaudeSandbox({ runtime: "claude-code", permission: "edit-exec", platform })).toBe(
        true,
      );
    }
    expect(
      usesClaudeSandbox({ runtime: "claude-code", permission: "edit-exec", platform: "freebsd" }),
    ).toBe(false);
    expect(
      usesClaudeSandbox({ runtime: "codex", permission: "edit-exec", platform: "darwin" }),
    ).toBe(false);
    expect(needsClaudeSandboxGate("win32")).toBe(true);
    expect(needsClaudeSandboxGate("darwin")).toBe(false);
  });

  it("沙盒设置：Mac、Linux 不带 Windows 的 sandboxuser 后端", () => {
    const mac = claudeSandboxSettings({ outsideDirs: ["/Users/a/shared"], platform: "darwin" });
    expect(mac["windows"]).toBeUndefined();
    expect(mac).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: { allowWrite: ["/Users/a/shared"] },
    });
    expect(claudeSandboxSettings({ outsideDirs: [], platform: "win32" })["windows"]).toEqual({
      backend: "sandboxuser",
    });
  });

  it("开窗前的检查：Mac 不看版本；Linux 缺 bwrap、socat 说怎么装；Windows 照旧", () => {
    expect(judgeClaudeSandbox({ version: "2.0.1", installed: true, platform: "darwin" })).toEqual({
      ok: true,
    });
    const linux = judgeClaudeSandbox({ version: undefined, installed: false, platform: "linux" });
    expect(linux).toMatchObject({ ok: false, reason: "not-installed" });
    expect(linux.ok ? "" : linux.message).toContain("sudo apt install bubblewrap socat");
    expect(
      judgeClaudeSandbox({ version: "2.1.302", installed: true, platform: "win32" }),
    ).toMatchObject({
      ok: false,
      reason: "version",
    });
  });
});
