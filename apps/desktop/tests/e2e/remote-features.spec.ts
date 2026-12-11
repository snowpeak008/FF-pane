/**
 * 功能兼容（设计 §5.10、开发计划 R6，Tony 2026-12-11）：两个 FF-pane 会的功能不一样时，
 * 只用两边都会的，交集外的两边都不显示、不提示；只有缺必需功能时才说缺哪项、该更新哪台。
 * 用环境变量让 B 假装会的功能不一样（只在 e2e 里认）。
 */

import { expect, type Page, test } from "@playwright/test";
import { gotoRoute, removeE2eTempDirs } from "./_launch";
import { pairedPair, runOnRemote } from "./_remote";

test.describe.configure({ mode: "serial" });
test.afterEach(removeE2eTempDirs);

const missing = (page: Page) => page.locator('[data-testid$="-missing"]');

test("B 像 2.1.x 一样不报功能：照常配对、跑命令，两边都没有任何提示", async () => {
  test.setTimeout(150_000);
  const { a, b, cleanup } = await pairedPair({
    host: { extraEnv: { FF_PANE_REMOTE_FEATURES: "baseline" } },
  });
  try {
    await runOnRemote(a, 'Write-Output ("OLD_PEER_" + 6*7)', "OLD_PEER_42");
    await expect(missing(a)).toHaveCount(0);
    await gotoRoute(b, "/settings?group=remote");
    await expect(b.locator('[data-testid^="remote-peer-"]').first()).toContainText("Online");
    await expect(missing(b)).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test("B 只会跑命令：A 的会话窗口只有输入框、没有会话记录，也不提示为什么；命令照样在 B 上跑", async () => {
  test.setTimeout(150_000);
  const { a, b, cleanup } = await pairedPair({
    host: { extraEnv: { FF_PANE_REMOTE_FEATURES: "shell,relay" } },
  });
  try {
    await a.getByTestId("remote-open-sessions").click();
    await a.getByTestId("remote-tab-outgoing").click();
    await expect(a.getByTestId("remote-client-input")).toBeVisible();
    await expect(a.getByTestId("remote-outgoing-transcript")).toHaveCount(0);
    await a.getByTestId("remote-client-input").fill('Write-Output ("ONLY_SHELL_" + 6*7)');
    await a.getByTestId("remote-client-send").click();
    await expect(a.getByTestId("remote-client-input")).toHaveValue("");
    await a.keyboard.press("Escape");
    await expect(missing(a)).toHaveCount(0);
    // B 自己的会话窗口照常看得到（B 看自己的不受影响）
    await b.getByTestId("remote-open-sessions").click();
    await expect(b.getByTestId("remote-incoming-transcript")).toContainText("ONLY_SHELL_42", {
      timeout: 30_000,
    });
  } finally {
    await cleanup();
  }
});

test("B 要求 A 必须会一项 A 没有的功能：两边都写清楚缺哪项、该更新哪台，A 的命令发不出去", async () => {
  test.setTimeout(150_000);
  const { a, b, cleanup } = await pairedPair({
    host: {
      extraEnv: {
        FF_PANE_REMOTE_FEATURES: "shell,session.read,fs,relay,x-new",
        FF_PANE_REMOTE_REQUIRED_FEATURES: "x-new",
      },
    },
  });
  try {
    await expect(a.locator('[data-testid^="remote-device-"][data-testid$="-missing"]')).toHaveText(
      "This FF-pane is missing features the other computer requires (x-new). Update FF-pane here; until then it can't be used.",
    );
    await gotoRoute(b, "/settings?group=remote");
    await expect(b.locator('[data-testid^="remote-peer-"][data-testid$="-missing"]')).toContainText(
      "(x-new)",
    );
    await a.getByTestId("remote-open-sessions").click();
    await a.getByTestId("remote-tab-outgoing").click();
    await a.getByTestId("remote-client-input").fill('Write-Output "SHOULD_NOT_RUN"');
    await a.getByTestId("remote-client-send").click();
    // 发送失败的提示和会话窗口里都写着主进程回的说明（设置页是英文，这句只在这两处）
    await expect(
      a.getByText("本机的 FF-pane 缺少对方要求的功能（x-new），需要更新本机").first(),
    ).toBeVisible({
      timeout: 10_000,
    });
    await a.keyboard.press("Escape");
    await b.getByTestId("remote-open-sessions").click();
    await expect(b.getByText("SHOULD_NOT_RUN")).toHaveCount(0);
  } finally {
    await cleanup();
  }
});
