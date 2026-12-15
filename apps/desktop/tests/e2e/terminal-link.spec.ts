/**
 * 终端里点超链接（OSC 8）：弹 FF-pane 自己的说明框（写清是什么链接、会怎么打开），
 * 点「用浏览器打开」交给系统浏览器（主进程 shell.openExternal，这里打桩记下来）；取消不打开。
 * 用真的 PowerShell 窗口输出一条超链接。
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { gotoRoute, type LaunchedApp, launchApp } from "./_launch";

let launched: LaunchedApp;
let projectDir: string;

test.beforeAll(async () => {
  launched = await launchApp();
  projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-link-"));
});

test.afterAll(async () => {
  await launched.cleanup();
  rmSync(projectDir, { recursive: true, force: true });
});

test("点终端里的链接弹说明框；用浏览器打开交给系统浏览器，取消不打开", async () => {
  const { app, page } = launched;
  await app.evaluate(async ({ dialog, shell }, path) => {
    // biome-ignore lint/suspicious/noExplicitAny: E2E 打桩
    (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    // biome-ignore lint/suspicious/noExplicitAny: E2E 打桩
    (globalThis as any).__opened = [];
    // biome-ignore lint/suspicious/noExplicitAny: E2E 打桩
    (shell as any).openExternal = async (url: string) => (globalThis as any).__opened.push(url);
  }, projectDir);
  const opened = (): Promise<string[]> =>
    // biome-ignore lint/suspicious/noExplicitAny: E2E 打桩
    app.evaluate(() => [...(globalThis as any).__opened]);

  await gotoRoute(page, "/projects");
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByRole("button", { name: /Choose directory/i }).click();
  await page.locator("#create-project-name").fill("Link");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect
    .poll(() => existsSync(join(projectDir, ".workbench")), { timeout: 10_000 })
    .toBe(true);
  await page.getByRole("button", { name: /^Link/ }).click();
  await gotoRoute(page, "/workbench");
  await page.getByTestId("workbench-new-tab").click();
  await page.getByTestId("workbench-new-kind-shell").click();
  await page.getByTestId("workbench-new-confirm").click();
  await expect(page.getByTestId("terminal-id")).toBeVisible({ timeout: 15_000 });

  // 清屏后第一行整行都是链接文字
  const url = "https://example.com/ffpane-link-test";
  const terminal = page.locator(".xterm").first();
  await terminal.click();
  // Windows 上终端是 PowerShell，Mac、Linux 上是 bash / zsh
  await page.keyboard.type(
    process.platform === "win32"
      ? `cls; $e=[char]27; Write-Host ("$e]8;;${url}$e\\" + ("LINK" * 15) + "$e]8;;$e\\")`
      : `clear; printf '\\033]8;;${url}\\033\\\\${"LINK".repeat(15)}\\033]8;;\\033\\\\\\n'`,
  );
  await page.keyboard.press("Enter");

  const screen = page.locator(".xterm-screen").first();
  const clickLink = async (): Promise<void> => {
    const box = await screen.boundingBox();
    if (box === null) {
      throw new Error("没找到终端画面");
    }
    // 第一行中间偏左。xterm 是悬停时异步认链接的：先挪过去停一下，再按下抬起。
    // 它按行缓存「这一行有哪些链接」，链接打出来之前悬停过就一直认为没有，所以先挪到别的行再回来。
    await page.mouse.move(box.x + 50, box.y + 200);
    await page.waitForTimeout(100);
    await page.mouse.move(box.x + 50, box.y + 6);
    await page.waitForTimeout(300);
    await page.mouse.move(box.x + 60, box.y + 6);
    await page.waitForTimeout(500);
    await page.mouse.down();
    await page.mouse.up();
  };

  const dialog = page.getByTestId("terminal-link-dialog");
  await expect
    .poll(
      async () => {
        // 点完等一会儿再看，别在框弹出途中又点到遮罩上把它关了。
        await clickLink();
        return dialog
          .waitFor({ state: "visible", timeout: 1500 })
          .then(() => true)
          .catch(() => false);
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  await expect(dialog).toContainText("Open this link?");
  await expect(dialog).toContainText("default browser");
  await expect(page.getByTestId("terminal-link-url")).toHaveText(url);

  // 取消：不打开
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  expect(await opened()).toEqual([]);

  // 再点一次，用浏览器打开
  await clickLink();
  await expect(dialog).toBeVisible();
  await page.getByTestId("terminal-link-open").click();
  await expect(dialog).toBeHidden();
  await expect.poll(opened).toEqual([url]);
});
