/**
 * 十（docs/远程多平台与联机方式计划.md §14、§21）：远程桌面。
 * 同一台电脑开两个 FF-pane。B 用假画面（e2e 不截开发机的真屏幕）、键鼠只记下来不注入（第 4 步）。
 * - B 没开「远控电脑」时 A 没有「打开远程桌面」；B 开了以后 A 打开，画面在动；B 写着「正在远程控制本机」；
 * - A 把窗口最小化（看不见），B 停截屏、不再发帧；还原后接着发；
 * - 关窗口，B 的标记没了。
 */

import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { desktopDir, gotoRoute, removeE2eTempDirs } from "./_launch";
import { pairedPair } from "./_remote";

test.afterAll(() => {
  removeE2eTempDirs();
});

const SHOTS = join(desktopDir, "..", "..", "test-results", "e2e-shots");

async function stats(page: Page): Promise<{ received: number; decoded: number; width: number }> {
  return page.evaluate(
    () =>
      (
        window as unknown as {
          __ffDesktopStats: { received: number; decoded: number; width: number };
        }
      ).__ffDesktopStats,
  );
}

test("B 开了「远控电脑」，A 打开远程桌面看得到画面；最小化时 B 停发；关窗口标记没了", async () => {
  test.setTimeout(180_000);
  const { a, b, clientApp, cleanup } = await pairedPair();
  try {
    // ---- B：给 A 开「远控电脑」 ----
    await gotoRoute(b, "/settings?group=remote");
    const desktopSwitch = b.locator(
      '[data-testid^="remote-peer-"][data-testid$="-switch-desktop"]',
    );
    await expect(desktopSwitch).not.toBeChecked();
    // 开之前 A 没有打开的按钮
    await a.getByTestId("remote-devices-refresh").click();
    await expect(a.locator('[data-testid$="-desktop-open"]')).toHaveCount(0);
    await desktopSwitch.click();
    await expect(desktopSwitch).toBeChecked();
    await expect(b.getByTestId("remote-host-screen-awake")).toBeVisible();

    // ---- A：刷新、打开远程桌面 ----
    await a.getByTestId("remote-devices-refresh").click();
    const open = a.locator('[data-testid$="-desktop-open"]');
    await expect(open).toBeVisible({ timeout: 15_000 });
    const opened = clientApp.app.waitForEvent("window");
    await open.click();
    const view = await opened;
    await view.waitForLoadState("domcontentloaded");
    await expect
      .poll(async () => (await stats(view)).decoded, { timeout: 30_000 })
      .toBeGreaterThan(5);
    expect((await stats(view)).width).toBeGreaterThan(0);
    await expect(view.getByTestId("desktop-screens")).toContainText("Fake screen");
    await view.screenshot({ path: join(SHOTS, "remote-desktop-view.png") });

    // ---- 键鼠：A 在画面上点一下、按 A 键，B 记下来（e2e 不注入真鼠标） ----
    const canvas = view.getByTestId("desktop-canvas");
    // 点画布正中：画面按比例缩放，窗口比例和画面不同时四边留黑边（GitHub 的机器屏幕小，左上角正好是黑边，点了不算）
    await canvas.click();
    await view.keyboard.press("a");
    const inputLog = async (): Promise<string[]> => {
      const result = await b.evaluate(
        // biome-ignore lint/suspicious/noExplicitAny: E2E
        () => (window as any).ffpane.invoke("remote:desktop-input-log", {}),
      );
      return (
        (result as { data?: { entries: string[] }; entries?: string[] }).data?.entries ??
        (result as { entries: string[] }).entries
      );
    };
    await expect
      .poll(inputLog, { timeout: 10_000 })
      .toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^button 0 down \d+ \d+$/),
          expect.stringMatching(/^button 0 up /),
          "key KeyA down",
          "key KeyA up",
        ]),
      );
    // 状态栏写着本机在操作
    await expect(view.getByTestId("desktop-control-status")).toHaveText("你在操作");
    await view.screenshot({ path: join(SHOTS, "remote-desktop-control.png") });

    // ---- B：标记 ----
    await expect(
      b.locator('[data-testid^="remote-peer-"][data-testid$="-desktop-active"]'),
    ).toBeVisible({ timeout: 10_000 });
    // 工作台标题栏的标记（标题栏在工作台，先选中 B 的项目）
    await gotoRoute(b, "/projects");
    await b.getByRole("button", { name: /^B Feat/ }).click();
    await gotoRoute(b, "/workbench");
    await expect(b.getByTestId("remote-sessions-badge")).toContainText("Being controlled by", {
      timeout: 10_000,
    });
    await gotoRoute(b, "/settings?group=remote");

    // ---- 最小化：B 停截屏，不再发帧 ----
    // GitHub 的 Linux 机器跑在 xvfb 上，没有窗口管理器，最小化不生效（窗口一直算看得见），这段只在 Windows、Mac 上测
    if (process.platform !== "linux") {
      await clientApp.app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()
          .find((w) => w.getTitle().startsWith("远程桌面"))
          ?.minimize();
      });
      await view.waitForTimeout(1500);
      expect(
        await view.evaluate(
          () =>
            (window as unknown as { __ffDesktopStats: { viewState: string } }).__ffDesktopStats
              .viewState,
        ),
      ).toBe("hidden");
      const pausedAt = (await stats(view)).received;
      await view.waitForTimeout(2500);
      expect((await stats(view)).received - pausedAt).toBeLessThanOrEqual(2);

      // ---- 还原：接着发 ----
      await clientApp.app.evaluate(({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows().find((x) => x.getTitle().startsWith("远程桌面"));
        w?.restore();
        w?.focus();
      });
      const resumedFrom = (await stats(view)).decoded;
      await expect
        .poll(async () => (await stats(view)).decoded, { timeout: 15_000 })
        .toBeGreaterThan(resumedFrom + 5);
    }

    // ---- 关窗口：B 的标记没了 ----
    await view.close();
    await expect(
      b.locator('[data-testid^="remote-peer-"][data-testid$="-desktop-active"]'),
    ).toHaveCount(0, { timeout: 15_000 });
  } finally {
    await cleanup();
  }
});
