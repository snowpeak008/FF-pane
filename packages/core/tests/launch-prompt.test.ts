/**
 * 窗口角色提示的语言段：有没有具体语言。
 */

import { describe, expect, it } from "vitest";
import { composeLaunchRolePrompt, outputLanguagePromptSection } from "../src/index.js";

describe("outputLanguagePromptSection", () => {
  it("简体中文和 English 会写进提示", () => {
    expect(outputLanguagePromptSection("zh-CN")).toContain("简体中文");
    expect(outputLanguagePromptSection("en-US")).toContain("English");
  });

  it("没设、跟随或无法识别时不写", () => {
    expect(outputLanguagePromptSection(undefined)).toBeUndefined();
    expect(outputLanguagePromptSection("")).toBeUndefined();
    expect(outputLanguagePromptSection("follow")).toBeUndefined();
    expect(outputLanguagePromptSection("ja-JP")).toBeUndefined();
  });
});

describe("composeLaunchRolePrompt", () => {
  it("没有具体语言时保持角色提示原文", () => {
    expect(
      composeLaunchRolePrompt({
        rolePrompt: "你是执行。",
        outputLanguage: "follow",
      }),
    ).toBe("你是执行。");
  });

  it("语言段接在角色提示后面，隔一个空行", () => {
    const text = composeLaunchRolePrompt({ rolePrompt: "你是执行。\n", outputLanguage: "zh-CN" });
    expect(text.startsWith("你是执行。\n\n# 输出语言\n")).toBe(true);
    expect(text).toContain("简体中文");
  });
});
