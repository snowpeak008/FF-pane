/**
 * 窗口不弹权限确认（Tony 2026-12-12，docs/窗口不弹权限确认计划.md）：Claude 每档预先放行的东西。
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CLAUDE_NO_ASK_SETTINGS,
  claudeNoAskAllowedTools,
  claudeRulePath,
} from "../src/main/workbench/claude-no-ask";
import { buildInteractiveClaudeArgs } from "../src/main/workbench/cli-args";
import { prepareWindowHooks, releaseWindowHooks } from "../src/main/workbench/hook-launch";

describe("claudeRulePath", () => {
  it("Windows 路径写成 //盘符小写/…，中文照留；POSIX 绝对路径前面再加一个 /", () => {
    expect(claudeRulePath("D:\\WorkWork\\gamedesign\\项目2--海上生存")).toBe(
      "//d/WorkWork/gamedesign/项目2--海上生存",
    );
    expect(claudeRulePath("C:\\Users\\me\\AppData\\Local\\Temp\\")).toBe(
      "//c/Users/me/AppData/Local/Temp",
    );
    expect(claudeRulePath("F:/workwork/tools")).toBe("//f/workwork/tools");
    expect(claudeRulePath("/home/me/proj")).toBe("//home/me/proj");
  });

  it("相对路径、带括号或逗号的写不成规则", () => {
    expect(claudeRulePath("proj")).toBeUndefined();
    expect(claudeRulePath("D:\\a (1)")).toBeUndefined();
    expect(claudeRulePath("D:\\a,b")).toBeUndefined();
    expect(claudeRulePath("")).toBeUndefined();
  });
});

describe("claudeNoAskAllowedTools", () => {
  const writeDirs = ["D:\\proj", "C:\\Temp", "F:\\tools"];
  const readDirs = ["C:\\Users\\me\\.aiworkbench\\skills"];

  it("只读：能读项目、允许的目录、挂载目录；能上网和用技能；不放行写", () => {
    const tools = claudeNoAskAllowedTools({ permission: "read-only", writeDirs, readDirs });
    expect(tools).toEqual([
      "Read(//d/proj/**)",
      "Read(//c/Temp/**)",
      "Read(//f/tools/**)",
      "Read(//c/Users/me/.aiworkbench/skills/**)",
      "WebSearch",
      "WebFetch",
      "Skill",
    ]);
  });

  it("可改、可改可跑：再放行在能写的目录里改和写（项目目录也要，dontAsk 不自动放行）", () => {
    for (const permission of ["edit", "edit-exec"] as const) {
      const tools = claudeNoAskAllowedTools({ permission, writeDirs });
      expect(tools).toContain("Edit(//d/proj/**)");
      expect(tools).toContain("Write(//f/tools/**)");
      expect(tools.some((tool) => tool.startsWith("Edit(//c/Users"))).toBe(false);
    }
  });

  it("全放开不加（本来就不问）；同一个目录只放一次", () => {
    expect(claudeNoAskAllowedTools({ permission: "yolo", writeDirs })).toEqual([]);
    const tools = claudeNoAskAllowedTools({
      permission: "read-only",
      writeDirs: ["D:\\proj", "d:\\proj\\"],
    });
    expect(tools.filter((tool) => tool.startsWith("Read("))).toEqual(["Read(//d/proj/**)"]);
  });
});

describe("Claude 启动参数里的放行清单", () => {
  it("没有 MCP 时也给 --allowedTools（一个值的写法），和沙盒命令工具合在一起", () => {
    const args = buildInteractiveClaudeArgs({
      permission: "edit-exec",
      permissionAllowedTools: ["Edit(//d/proj/**)", "WebSearch"],
      sandboxCommandTools: ["PowerShell", "Bash"],
      initialPrompt: "开工",
    });
    expect(args).toContain("--allowedTools=Edit(//d/proj/**),WebSearch,PowerShell,Bash");
    expect(args.at(-1)).toBe("开工");
  });

  it("有 MCP 时协作工具、这一档放行的、沙盒命令工具合成一个 --allowedTools，紧跟 --mcp-config", () => {
    const args = buildInteractiveClaudeArgs({
      permission: "read-only",
      mcpConfigPath: "C:\\tmp\\mcp.json",
      allowedTools: ["mcp__ffpane-workbench", "mcp__knowledge"],
      permissionAllowedTools: ["Read(//d/proj/**)", "WebFetch"],
    });
    const at = args.indexOf("--allowedTools");
    expect(args.slice(at, at + 6)).toEqual([
      "--allowedTools",
      "mcp__ffpane-workbench",
      "mcp__knowledge",
      "Read(//d/proj/**)",
      "WebFetch",
      "--mcp-config",
    ]);
    expect(args.filter((arg) => arg === "--allowedTools")).toHaveLength(1);
  });
});

describe("Claude 窗口的 --settings", () => {
  it("没有 node、没有中转、不是沙盒也写一份，带上抓网页不先查域名", () => {
    const prepared = prepareWindowHooks({
      windowId: "w-no-ask",
      nodePath: undefined,
      scriptPath: "x.mjs",
      extraSettings: CLAUDE_NO_ASK_SETTINGS,
    });
    try {
      expect(prepared.settingsPath).toBeDefined();
      const written = JSON.parse(readFileSync(prepared.settingsPath as string, "utf8")) as Record<
        string,
        unknown
      >;
      expect(written["skipWebFetchPreflight"]).toBe(true);
    } finally {
      releaseWindowHooks("w-no-ask");
    }
  });
});
