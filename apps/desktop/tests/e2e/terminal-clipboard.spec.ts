/**
 * 终端复制粘贴（所有 CLI 一样）：Ctrl+V 粘贴、右键没选中粘贴、有选中时 Ctrl+C 和右键都是复制。
 * 用真的 PowerShell 窗口。会用到系统剪贴板，跑完把原来的内容放回去。
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { gotoRoute, type LaunchedApp, launchApp } from "./_launch";

/** Windows 上终端是 PowerShell，Mac、Linux 上是 bash / zsh：粘贴的命令按平台写，算出来的结果一样。 */
const onWindows = process.platform === "win32";

let launched: LaunchedApp;
let projectDir: string;
let savedClipboard = "";

const readClipboard = (): Promise<string> =>
  launched.app.evaluate(({ clipboard }) => clipboard.readText());
const writeClipboard = (text: string): Promise<void> =>
  launched.app.evaluate(({ clipboard }, value) => clipboard.writeText(value), text);

async function replay(windowId: string): Promise<string> {
  return launched.page.evaluate(async (wid) => {
    const host = document.querySelector(`[data-window-id="${wid}"]`);
    const id = host?.querySelector('[data-testid="terminal-id"]')?.textContent?.trim();
    if (id === undefined || id.length === 0) {
      return "";
    }
    // biome-ignore lint/suspicious/noExplicitAny: E2E
    const result = await (window as any).ffpane.invoke("terminal:get-replay", { id });
    return typeof result?.data === "string" ? result.data : "";
  }, windowId);
}

/** 去掉终端控制序列（PowerShell 每打一个字都会重画整行，回放里夹着颜色和光标移动）。 */
async function plain(windowId: string): Promise<string> {
  return (
    (await replay(windowId))
      // biome-ignore lint/suspicious/noControlCharactersInRegex: 剥终端控制序列
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: 剥终端控制序列
      .replace(/\u001b\][^\u0007]*\u0007/g, "")
  );
}

test.beforeAll(async () => {
  launched = await launchApp();
  savedClipboard = await readClipboard();
  projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-clip-"));
});

test.afterAll(async () => {
  await writeClipboard(savedClipboard);
  await launched.cleanup();
  rmSync(projectDir, { recursive: true, force: true });
});

test("Ctrl+V 和右键粘贴；有选中时 Ctrl+C、右键复制且不粘贴", async () => {
  const { app, page } = launched;
  await app.evaluate(async ({ dialog }, path) => {
    // biome-ignore lint/suspicious/noExplicitAny: E2E 打桩
    (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, projectDir);
  await gotoRoute(page, "/projects");
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByRole("button", { name: /Choose directory/i }).click();
  await page.locator("#create-project-name").fill("Clip");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect
    .poll(() => existsSync(join(projectDir, ".workbench")), { timeout: 10_000 })
    .toBe(true);
  await page.getByRole("button", { name: /^Clip/ }).click();
  await gotoRoute(page, "/workbench");
  await page.getByTestId("workbench-new-tab").click();
  await page.getByTestId("workbench-new-kind-shell").click();
  await page.getByTestId("workbench-new-confirm").click();
  await expect(page.getByTestId("terminal-id")).toBeVisible({ timeout: 15_000 });
  const windowId =
    (await page.getByTestId("workbench-window").first().getAttribute("data-window-id")) ?? "";
  await expect.poll(() => replay(windowId), { timeout: 20_000 }).toMatch(/\S/);

  const host = page.locator(`[data-window-id="${windowId}"]`).getByTestId("terminal-host");
  const textarea = host.locator("textarea.xterm-helper-textarea");
  await expect
    .poll(() => textarea.evaluate((el) => el.getBoundingClientRect().x >= 0), { timeout: 15_000 })
    .toBe(true);
  await textarea.click({ force: true });

  // Ctrl+V：粘贴剪贴板文字。
  await writeClipboard(
    onWindows ? 'Write-Output ("CLIP_CTRLV_" + 6*7)' : 'echo "CLIP_CTRLV_$((6*7))"',
  );
  await page.keyboard.press("Control+v");
  // 剪贴板是异步读的：等粘贴的字到了再回车。
  await expect.poll(() => plain(windowId), { timeout: 15_000 }).toContain("6*7)");
  await page.keyboard.press("Enter");
  await expect.poll(() => plain(windowId), { timeout: 15_000 }).toContain("CLIP_CTRLV_42");

  // 右键，没选中：粘贴。
  await writeClipboard(
    onWindows ? 'Write-Output ("CLIP_RIGHT_" + 5*5)' : 'echo "CLIP_RIGHT_$((5*5))"',
  );
  await host.click({ button: "right" });
  await expect.poll(() => plain(windowId), { timeout: 15_000 }).toContain("5*5)");
  await page.keyboard.press("Enter");
  await expect.poll(() => plain(windowId), { timeout: 15_000 }).toContain("CLIP_RIGHT_25");

  // 拖选一段文字，Ctrl+C：复制，不发中断、不粘贴。
  const screen = host.locator(".xterm-screen");
  const box = await screen.boundingBox();
  if (box === null) {
    throw new Error("no terminal screen");
  }
  const drag = async (): Promise<void> => {
    await page.mouse.move(box.x + 4, box.y + 6);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 10, box.y + 40, { steps: 5 });
    await page.mouse.up();
  };
  await drag();
  await writeClipboard("SENTINEL");
  await page.keyboard.press("Control+c");
  await expect.poll(readClipboard).not.toBe("SENTINEL");
  expect((await readClipboard()).trim().length).toBeGreaterThan(0);

  // 再拖选，右键：复制，剪贴板变了，终端里没多出粘贴的内容。
  await drag();
  await writeClipboard("SENTINEL_RIGHT");
  const before = await replay(windowId);
  await host.click({ button: "right" });
  await expect.poll(readClipboard).not.toBe("SENTINEL_RIGHT");
  await page.waitForTimeout(500);
  expect(await replay(windowId)).not.toContain("SENTINEL_RIGHT");
  expect((await replay(windowId)).length).toBe(before.length);
});
