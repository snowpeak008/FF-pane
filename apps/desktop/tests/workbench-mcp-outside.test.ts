/**
 * 工作台小进程不在 FF-pane 窗口里就退出（2026-12-24：Antigravity 桌面版把它拉起来一直占着 FF-pane.exe，
 * 装新版本时安装程序说「FF-pane 正在运行」）。
 */

import { FF_PANE_WB_PIPE_ENV, FF_PANE_WINDOW_TOKEN_ENV } from "@ff-pane/core";
import { describe, expect, it } from "vitest";
import {
  launchedOutsideFfPane,
  PIPE_LITERAL,
  WINDOW_TOKEN_LITERAL,
  workbenchCredentialError,
} from "../src/mcp/workbench-server";

describe("launchedOutsideFfPane", () => {
  it("令牌和管道名都没有：不是 FF-pane 的窗口", () => {
    expect(launchedOutsideFfPane({})).toBe(true);
    expect(
      launchedOutsideFfPane({ [FF_PANE_WINDOW_TOKEN_ENV]: "", [FF_PANE_WB_PIPE_ENV]: "" }),
    ).toBe(true);
  });

  it("FF-pane 的窗口照常留着；身份没传好也留着，让工具调用说清原因", () => {
    const cases: NodeJS.ProcessEnv[] = [
      { [FF_PANE_WINDOW_TOKEN_ENV]: "t", [FF_PANE_WB_PIPE_ENV]: "p" },
      { [FF_PANE_WINDOW_TOKEN_ENV]: WINDOW_TOKEN_LITERAL, [FF_PANE_WB_PIPE_ENV]: PIPE_LITERAL },
      { [FF_PANE_WINDOW_TOKEN_ENV]: "t" },
      { [FF_PANE_WB_PIPE_ENV]: "p" },
    ];
    expect(cases.map((env) => launchedOutsideFfPane(env))).toEqual([false, false, false, false]);
    expect(cases.map((env) => workbenchCredentialError(env) !== undefined)).toEqual([
      false,
      true,
      true,
      true,
    ]);
  });
});
