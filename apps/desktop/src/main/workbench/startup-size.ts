/**
 * 每种窗口开场自带多少说明（docs/开场上下文瘦身计划.md S5）。
 * 设置页角色说明书那一节显示，以后加工具、改说明书时能看出开场变大了没有。
 * 只算 FF-pane 自己加的：说明书和协作工具说明。模型自身的系统提示和内置工具不在这里。
 */

import type { WorkbenchRole, WorkbenchRoleManualId } from "@ff-pane/shared";
import { workbenchToolsFor } from "../../mcp/workbench-tools";
import type { WorkbenchRoleStartupSize } from "../../shared-ipc/contracts";
import { subagentPolicyFor } from "./role-tool-policy";

function chars(text: string): number {
  return [...text.trim()].length;
}

export function roleStartupSizes(
  manuals: readonly { readonly id: WorkbenchRoleManualId; readonly content: string }[],
): readonly WorkbenchRoleStartupSize[] {
  const base = manuals.find((manual) => manual.id === "base")?.content ?? "";
  return manuals.map((manual) => {
    const role: WorkbenchRole = manual.id === "base" ? "none" : manual.id;
    // 远程、沙盒外程序按「没有」算：那是少数项目才有的。
    const tools = workbenchToolsFor({ remote: false, runOutside: false, role });
    return {
      id: manual.id,
      manualChars: role === "none" ? chars(base) : chars(base) + chars(manual.content),
      toolChars: tools.reduce((sum, tool) => sum + JSON.stringify(tool).length, 0),
      toolCount: tools.length,
      // 子 agent 的两个名字（Agent、Task）是同一个工具，算一个。
      claudeToolsOff: Math.max(0, subagentPolicyFor(role).claudeDisallowedTools.length - 1),
    };
  });
}
