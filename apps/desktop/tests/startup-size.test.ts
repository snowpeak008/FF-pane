/**
 * 开场瘦身 S5：设置页显示每种窗口开场自带多少说明。
 */

import { WORKBENCH_ROLE_MANUAL_IDS } from "@ff-pane/shared";
import { describe, expect, it } from "vitest";
import { CLAUDE_UNUSED_IN_WORKBENCH_TOOLS } from "../src/main/workbench/role-tool-policy";
import { roleStartupSizes } from "../src/main/workbench/startup-size";

describe("开场大小", () => {
  const manuals = WORKBENCH_ROLE_MANUAL_IDS.map((id) => ({
    id,
    content: id === "base" ? "共同" : `${id}说明`,
  }));
  const sizes = roleStartupSizes(manuals);

  it("每本说明书一行；角色说明书算上共同说明", () => {
    expect(sizes.map((size) => size.id)).toEqual([...WORKBENCH_ROLE_MANUAL_IDS]);
    expect(sizes.find((size) => size.id === "base")?.manualChars).toBe(2);
    expect(sizes.find((size) => size.id === "worker")?.manualChars).toBe(2 + "worker说明".length);
  });

  it("执行的协作工具比管理者少；普通窗口不关内置工具", () => {
    const of = (id: string) => sizes.find((size) => size.id === id);
    expect(of("worker")?.toolChars).toBeLessThan(of("manager")?.toolChars ?? 0);
    expect(of("worker")?.toolCount).toBeLessThan(of("manager")?.toolCount ?? 0);
    expect(of("base")?.claudeToolsOff).toBe(0);
    expect(of("manager")?.claudeToolsOff).toBe(CLAUDE_UNUSED_IN_WORKBENCH_TOOLS.length + 1);
  });
});
