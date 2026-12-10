/**
 * 外链第一期、第三期（计划 docs/外链总设计与Antigravity接入计划.md §3.3）：设置 → 工具 → 外链。
 * 认出软件装在哪、手动配路径、路径不对时拒绝。
 * 用临时目录里放一个假的 Antigravity.exe（空文件），不碰真实的 Antigravity，也不启动任何东西。
 * 登记表写在 e2e 自己的临时数据根里，不会动用户真实的数据。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { gotoRoute, type LaunchedApp, launchApp } from "./_launch";

let launched: LaunchedApp;
let fakeRoot: string;
let fakeInstall: string;

test.beforeAll(async () => {
  launched = await launchApp();
  fakeRoot = mkdtempSync(join(tmpdir(), "ffpane-e2e-antigravity-"));
  fakeInstall = join(fakeRoot, "Antigravity");
  mkdirSync(fakeInstall, { recursive: true });
  writeFileSync(join(fakeInstall, "Antigravity.exe"), "");
});

test.afterAll(async () => {
  await launched.cleanup();
  rmSync(fakeRoot, { recursive: true, force: true });
});

test("设置里能看到外链，手动配路径后显示已检测到，路径不对被拒绝，清除后回到自动找", async () => {
  const { page } = launched;
  await gotoRoute(page, "/settings?group=tools");

  const card = page.getByTestId("external-link-antigravity");
  await expect(page.getByTestId("settings-external-links")).toBeVisible();
  await expect(card).toBeVisible();
  // 自动检测的结果取决于跑测机器有没有装，这里只要求是已知的状态之一。
  await expect(card).toHaveAttribute("data-state", /^(not-installed|found)$/);

  // 路径里没有主程序：拒绝，状态不变，不落盘。
  const before = await card.getAttribute("data-state");
  await page.getByTestId("external-link-antigravity-path").fill(join(fakeRoot, "nowhere"));
  await page.getByTestId("external-link-antigravity-save").click();
  await expect(page.getByText(/Antigravity\.exe/).first()).toBeVisible();
  await expect(card).toHaveAttribute("data-state", before ?? "not-installed");
  await expect(page.getByTestId("external-link-antigravity-clear")).toHaveCount(0);

  // 填目录：找到主程序，来源是用户配置的路径。
  await page.getByTestId("external-link-antigravity-path").fill(fakeInstall);
  await page.getByTestId("external-link-antigravity-save").click();
  await expect(card).toHaveAttribute("data-state", "found");
  await expect(page.getByTestId("external-link-antigravity-state")).toHaveText("Detected");
  await expect(page.getByTestId("external-link-antigravity-exe")).toContainText("Antigravity.exe");

  // 重新进入页面，配置还在（登记表落盘了）。
  await gotoRoute(page, "/projects");
  await gotoRoute(page, "/settings?group=tools");
  await expect(page.getByTestId("external-link-antigravity")).toHaveAttribute(
    "data-state",
    "found",
  );

  // 清除后回到自动找。
  await page.getByTestId("external-link-antigravity-clear").click();
  await expect(page.getByTestId("external-link-antigravity-clear")).toHaveCount(0);
  await expect(page.getByTestId("external-link-antigravity")).toHaveAttribute(
    "data-state",
    before ?? "not-installed",
  );
});

test("配过的路径后来被删了：显示路径无效，并提示改路径", async () => {
  const { page } = launched;
  await gotoRoute(page, "/settings?group=tools");
  await page.getByTestId("external-link-antigravity-path").fill(fakeInstall);
  await page.getByTestId("external-link-antigravity-save").click();
  await expect(page.getByTestId("external-link-antigravity")).toHaveAttribute(
    "data-state",
    "found",
  );

  // 软件被挪走了。
  rmSync(join(fakeInstall, "Antigravity.exe"));
  await page.getByTestId("external-links-refresh").click();
  await expect(page.getByTestId("external-link-antigravity")).toHaveAttribute(
    "data-state",
    "path-invalid",
  );
  await expect(page.getByTestId("external-link-antigravity-state")).toHaveText("Path invalid");

  await page.getByTestId("external-link-antigravity-clear").click();
});

test("外链工具插件面板：显示状态；点添加只弹确认，取消不装任何东西", async () => {
  const { page } = launched;
  await gotoRoute(page, "/settings?group=tools");
  const panel = page.getByTestId("links-plugin-panel");
  await expect(panel).toBeVisible();
  // 状态取决于跑测机器有没有装 agy 和有没有添加过，这里只要求是已知状态之一。
  await expect(panel).toHaveAttribute(
    "data-state",
    /^(agy-missing|not-installed|foreign|installed)$/,
  );

  const state = await panel.getAttribute("data-state");
  if (state === "not-installed") {
    await page.getByTestId("links-plugin-add").click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(panel).toHaveAttribute("data-state", "not-installed");
  }
});

test("允许领任务的开关：默认关，打开后落盘、重进还在，关掉也落盘", async () => {
  const { page, dataRoot } = launched;
  const configFile = join(dataRoot, "external-links.json");
  const readAllow = (): unknown => {
    try {
      const raw = JSON.parse(readFileSync(configFile, "utf8")) as {
        links?: { antigravity?: { allowTasks?: unknown } };
      };
      return raw.links?.antigravity?.allowTasks;
    } catch {
      return undefined;
    }
  };
  await gotoRoute(page, "/settings?group=tools");
  const toggle = page.getByTestId("external-link-antigravity-allow-tasks");
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();

  await toggle.check();
  await expect(toggle).toBeChecked();
  await expect.poll(readAllow).toBe(true);

  await gotoRoute(page, "/projects");
  await gotoRoute(page, "/settings?group=tools");
  await expect(page.getByTestId("external-link-antigravity-allow-tasks")).toBeChecked();

  await page.getByTestId("external-link-antigravity-allow-tasks").uncheck();
  await expect(page.getByTestId("external-link-antigravity-allow-tasks")).not.toBeChecked();
  await expect.poll(readAllow).toBeUndefined();
});
