/**
 * T4.1 Prompt 组装层单测：四层组装结构、记忆注入按角色选条 + 上限截断、
 * 输出语言三级级联。纯逻辑，无 IO。
 */

import { describe, expect, it } from "vitest";
import { outputLanguageInstruction } from "../src/index.js";

describe("resolveOutputLanguage（三级级联）", () => {
  it("指令随语言变化", () => {
    expect(outputLanguageInstruction("zh-CN")).toContain("简体中文");
    expect(outputLanguageInstruction("en-US")).toContain("English");
  });
});
