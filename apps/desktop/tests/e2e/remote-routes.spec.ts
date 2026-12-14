/**
 * 七-3（docs/远程多平台与联机方式计划.md §18）：公网开关、地址列表、选路面板。
 * 同一台电脑开两个 FF-pane（一个当 B、一个当 A），走本机地址。UPnP 不在这里开（会去找真的路由器），单测里用假路由器测。
 */

import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { desktopDir, removeE2eTempDirs } from "./_launch";
import { pairedPair } from "./_remote";

test.afterAll(() => {
  removeE2eTempDirs();
});

// 截图放仓库根的 test-results（Playwright 每次开跑会清掉 apps/desktop/test-results）
const SHOTS = join(desktopDir, "..", "..", "test-results", "e2e-shots");

test("B 打开公网、填公网地址，A 看到对方的地址、走的哪条路、延迟，能重新选路", async () => {
  const { a, b, cleanup } = await pairedPair();
  try {
    // ---- B：允许从公网连接，填公网地址 ----
    await expect(b.getByTestId("remote-host-public")).not.toBeChecked();
    await b.getByTestId("remote-host-public").check();
    await expect(b.getByTestId("remote-host-public-host")).toBeVisible();
    await b.getByTestId("remote-host-public-host").fill("b.example.com");
    await b.getByTestId("remote-host-public-port").fill("8022");
    await b.getByTestId("remote-host-public-port").blur();
    await expect(b.getByTestId("remote-host-public-host")).toHaveValue("b.example.com");
    // 没开 UPnP：给手动设置路由器的说明
    await expect(b.getByTestId("remote-host-portmap-guide")).toContainText("external port 8022");
    // 本机报出去的地址里有填的公网地址
    await b.getByTestId("remote-host-addresses").locator("summary").click();
    await expect(b.getByTestId("remote-host-addresses")).toContainText("b.example.com:8022");
    await expect(b.getByTestId("remote-host-addresses")).toContainText("entered by owner");
    await b.getByTestId("remote-host-public-block").scrollIntoViewIfNeeded();
    await b.screenshot({ path: join(SHOTS, "remote-routes-b.png"), fullPage: true });

    // ---- A：走的哪条路、延迟；重新选路以后对方的新地址也在列表里 ----
    const routes = a.locator('[data-testid^="remote-device-"][data-testid$="-routes"]');
    const detail = a.locator('[data-testid^="remote-device-"][data-testid$="-route-detail"]');
    await expect(detail).toContainText(/Via \S+:\d+ · connected in \d+ ms/, {
      timeout: 15_000,
    });
    await expect(detail).toContainText(/latency \d+ ms/);
    await a.locator('[data-testid^="remote-device-"][data-testid$="-reroute"]').click();
    await expect(detail).toContainText(/Via \S+:\d+/, { timeout: 15_000 });
    await routes.locator("summary").click();
    await expect(routes).toContainText("b.example.com:8022");
    await expect(routes).toContainText(/reachable \(\d+ ms\)/);
    await expect(a.locator('[data-testid^="remote-device-"][data-testid$="-route"]')).toHaveText(
      "LAN",
    );
    // 八：对方的系统和芯片
    await expect(
      a.locator('[data-testid^="remote-device-"][data-testid$="-system"]'),
    ).toContainText(/^(Windows|macOS|Linux) · \w+$/);
    await routes.scrollIntoViewIfNeeded();
    await a.screenshot({ path: join(SHOTS, "remote-routes-a.png"), fullPage: true });

    // ---- B 关掉公网：地址列表里不再有公网地址，说明也收起来 ----
    await b.getByTestId("remote-host-public").uncheck();
    await expect(b.getByTestId("remote-host-public-host")).toHaveCount(0);
    await expect(b.getByTestId("remote-host-addresses")).not.toContainText("b.example.com");
  } finally {
    await cleanup();
  }
});
