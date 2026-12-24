/**
 * 窗口启动时追加到角色提示末尾的语言要求。
 * 只进入该窗口自己的角色提示（Claude 临时文件 / Codex developer_instructions），不写 PTY。
 */

import { isAiOutputLanguage } from "@ff-pane/shared";
import { outputLanguageInstruction } from "../prompt/language.js";

export interface ComposeLaunchRolePromptInput {
  readonly rolePrompt: string;
  /** 设置页的值。不是具体语言（没设、跟随、无法识别）时不写。 */
  readonly outputLanguage?: string;
}

/** 具体语言才产生一句回复语言要求。 */
export function outputLanguagePromptSection(language: string | undefined): string | undefined {
  if (!isAiOutputLanguage(language)) {
    return undefined;
  }
  return `# 输出语言\n${outputLanguageInstruction(language)}`;
}

/** 角色提示 + 可选语言段。没有具体语言时原样返回角色提示。 */
export function composeLaunchRolePrompt(input: ComposeLaunchRolePromptInput): string {
  const language = outputLanguagePromptSection(input.outputLanguage);
  return language === undefined
    ? input.rolePrompt
    : [input.rolePrompt.trimEnd(), language].join("\n\n");
}
