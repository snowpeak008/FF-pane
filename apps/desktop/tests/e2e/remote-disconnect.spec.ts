/**
 * 七-1 第 6 步（docs/远程多平台与联机方式计划.md §4.4）：
 * - B 连着别的电脑时，标题栏一直显示「「项目」正被 xxx 远程开发」，点开能断开；
 * - B 断开后 A 不自己连回去：A 的命令马上回「对方断开了」，设备一栏写「对方断开了」；
 * - A 这边的人点「重新连接」（不用码），又能用了，B 的标记又出来。
 */

import { expect, test } from "@playwright/test";
import { gotoRoute, removeE2eTempDirs } from "./_launch";
import { pairedPair, runOnRemote } from "./_remote";

test.afterEach(removeE2eTempDirs);

test("B 断开后 A 不自己连回去，A 的人点重新连接才行；B 一直显示正被远程开发", async () => {
  test.setTimeout(180_000);
  const { a, b, cleanup } = await pairedPair();
  try {
    await runOnRemote(a, 'Write-Output ("BEFORE_" + 6*7)', "BEFORE_42");

    // ---- B：标题栏一直显示正被远程开发（标题栏在工作台，先选中 B 的项目） ----
    await gotoRoute(b, "/projects");
    await b.getByRole("button", { name: /^B Feat/ }).click();
    await gotoRoute(b, "/workbench");
    const badge = b.getByTestId("remote-sessions-badge");
    await expect(badge).toContainText("is being developed remotely by", { timeout: 15_000 });
    await badge.click();
    await b.getByTestId("remote-tab-incoming").click();
    const disconnect = b.locator('[data-testid^="remote-incoming-disconnect-"]');
    await expect(disconnect).toHaveCount(1);
    await disconnect.click();
    // 先确认：写清楚断开以后对方要人点重新连接
    const confirm = b.getByRole("dialog", { name: /^Disconnect .+\?$/ });
    await expect(confirm).toContainText("Reconnect");
    await confirm.getByRole("button", { name: "Disconnect" }).click();
    await expect(b.getByText(/^Disconnected /).first()).toBeVisible();
    await b.keyboard.press("Escape");
    // 断开后没有连着的电脑、会话也停了：标记没了
    await expect(b.getByTestId("remote-sessions-badge")).toHaveCount(0, { timeout: 15_000 });

    // ---- A：命令马上回「对方断开了」，不自己连回去 ----
    await a.getByTestId("remote-open-sessions").click();
    await a.getByTestId("remote-tab-outgoing").click();
    await a.getByTestId("remote-client-input").fill('Write-Output "AFTER_DISCONNECT"');
    await a.getByTestId("remote-client-send").click();
    await expect(a.getByText("对方（B 的主人）断开了连接").first()).toBeVisible({
      timeout: 15_000,
    });
    await a.keyboard.press("Escape");
    await gotoRoute(a, "/settings?group=remote");
    await expect(
      a.locator('[data-testid^="remote-device-"][data-testid$="-disconnected"]'),
    ).toHaveText("The other side disconnected", { timeout: 10_000 });
    // B 的设置里写着已断开、等对方点重新连接
    await gotoRoute(b, "/settings?group=remote");
    await expect(
      b.locator('[data-testid^="remote-peer-"][data-testid$="-disconnected"]'),
    ).toBeVisible();

    // ---- A 的人点重新连接（不用码），又能用了 ----
    await a.locator('[data-testid^="remote-device-"][data-testid$="-reconnect"]').click();
    await expect(
      a.locator('[data-testid^="remote-device-"][data-testid$="-disconnected"]'),
    ).toHaveCount(0, { timeout: 10_000 });
    await runOnRemote(a, 'Write-Output ("AGAIN_" + 6*7)', "AGAIN_42");
    await expect(
      b.locator('[data-testid^="remote-peer-"][data-testid$="-disconnected"]'),
    ).toHaveCount(0, { timeout: 10_000 });
    await gotoRoute(b, "/workbench");
    await expect(b.getByTestId("remote-sessions-badge")).toContainText(
      "is being developed remotely by",
      { timeout: 15_000 },
    );
  } finally {
    await cleanup();
  }
});
