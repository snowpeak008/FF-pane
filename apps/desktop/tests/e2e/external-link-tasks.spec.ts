/**
 * 外链第四期（计划 docs/外链总设计与Antigravity接入计划.md §6、第四期）：
 * 工作台的待领取角标（有才显示、久未被领取或没允许时变提醒色、点一下复制提示词）、
 * 设置里的出口日志（最近一次调用、查看记录、清空）。
 * 账本和出口日志都是预先写进临时项目和 e2e 自己的临时数据根，不碰真实数据，不启动任何外部软件。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { gotoRoute, type LaunchedApp, launchApp } from "./_launch";

let launched: LaunchedApp;
let projectDir: string;

function writeLedger(dir: string, tasks: readonly Record<string, unknown>[]): void {
  mkdirSync(join(dir, ".ffpane", "tasks"), { recursive: true });
  writeFileSync(join(dir, ".ffpane", "tasks", "active.json"), JSON.stringify({ tasks }, null, 2));
}

function linkTask(id: string, updatedAt: number): Record<string, unknown> {
  return {
    id,
    title: `外链任务 ${id}`,
    detail: "",
    acceptance: "能跑",
    status: "todo",
    createdAt: updatedAt,
    updatedAt,
    createdBy: { windowId: "m1", title: "管理者", role: "manager" },
    assignee: { windowId: "link:antigravity", title: "Antigravity", role: "link" },
    events: [],
  };
}

async function createProject(dir: string, name: string): Promise<void> {
  const { app, page } = launched;
  await app.evaluate(async ({ dialog }, path) => {
    // biome-ignore lint/suspicious/noExplicitAny: E2E 打桩
    (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, dir);
  await gotoRoute(page, "/projects");
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByRole("button", { name: /Choose directory/i }).click();
  await expect(page.locator("#create-project-path")).toHaveValue(dir);
  await page.locator("#create-project-name").fill(name);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("button", { name: new RegExp(`^${name}`) })).toBeVisible();
}

test.beforeAll(async () => {
  launched = await launchApp();
  projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-linktasks-"));
  await createProject(projectDir, "E2E Link Tasks");
  await launched.page.getByRole("button", { name: /^E2E Link Tasks/ }).click();
});

test.afterAll(async () => {
  await launched.cleanup();
  rmSync(projectDir, { recursive: true, force: true });
});

test("待领取角标：没有就不显示；有了才显示，没允许时是提醒色；点一下复制提示词", async () => {
  const { page } = launched;
  await gotoRoute(page, "/workbench");
  await expect(page.getByTestId("workbench-title")).toBeVisible();
  await expect(page.getByTestId("link-tasks-badge-antigravity")).toHaveCount(0);

  // 管理者派了两条给 Antigravity，其中一条已经等了 20 分钟。
  writeLedger(projectDir, [
    linkTask("t-a", Date.now() - 20 * 60 * 1000),
    linkTask("t-b", Date.now()),
  ]);
  await gotoRoute(page, "/projects");
  await gotoRoute(page, "/workbench");
  const badge = page.getByTestId("link-tasks-badge-antigravity");
  await expect(badge).toBeVisible();
  await expect(badge).toHaveAttribute("data-waiting", "2");
  await expect(badge).toHaveAttribute("data-stale", "true");
  await expect(badge).toContainText("Antigravity: 2 waiting");

  await badge.getByRole("button").click();
  await expect(page.getByText(/Copied/).first()).toBeVisible();
  const copied = await launched.app.evaluate(({ clipboard }) => clipboard.readText());
  expect(copied).toContain("task_next");
  expect(copied).toContain("handoff_read");

  // 都被领走了：角标消失。
  writeLedger(projectDir, []);
  await gotoRoute(page, "/projects");
  await gotoRoute(page, "/workbench");
  await expect(page.getByTestId("workbench-title")).toBeVisible();
  await expect(page.getByTestId("link-tasks-badge-antigravity")).toHaveCount(0);
});

test("出口日志：显示最近一次调用，能展开看记录，清空要确认", async () => {
  const { page, dataRoot } = launched;
  await gotoRoute(page, "/settings?group=tools");
  const panel = page.getByTestId("links-egress-panel");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("links-egress-last")).toHaveText("No calls yet");
  await expect(page.getByTestId("links-egress-toggle")).toBeDisabled();

  writeFileSync(
    join(dataRoot, "external-links-egress.log"),
    `${[
      JSON.stringify({
        at: Date.now() - 60_000,
        tool: "plan_read",
        project: "游戏",
        path: "开发计划.md",
        bytes: 1200,
      }),
      JSON.stringify({
        at: Date.now(),
        tool: "task_next",
        project: "游戏",
        taskId: "t-a",
        bytes: 300,
      }),
    ].join("\n")}\n`,
  );
  await gotoRoute(page, "/projects");
  await gotoRoute(page, "/settings?group=tools");
  await expect(page.getByTestId("links-egress-panel")).toHaveAttribute("data-count", "2");
  await expect(page.getByTestId("links-egress-last")).toContainText("task_next");

  await page.getByTestId("links-egress-toggle").click();
  const list = page.getByTestId("links-egress-list");
  await expect(list.locator("li")).toHaveCount(2);
  await expect(list.locator("li").first()).toContainText("t-a");
  await expect(list.locator("li").nth(1)).toContainText("开发计划.md");

  // 清空：先弹确认，取消不删。
  await page.getByTestId("links-egress-clear").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("links-egress-panel")).toHaveAttribute("data-count", "2");
  await page.getByTestId("links-egress-clear").click();
  await page.getByRole("dialog").getByRole("button", { name: "Clear" }).click();
  await expect(page.getByTestId("links-egress-panel")).toHaveAttribute("data-count", "0");
  await expect(page.getByTestId("links-egress-last")).toHaveText("No calls yet");
});

test("设置里能复制专用对话提示词", async () => {
  const { page } = launched;
  await gotoRoute(page, "/settings?group=tools");
  await page.getByTestId("external-link-antigravity-copy-prompt").click();
  await expect(page.getByText(/Copied/).first()).toBeVisible();
  const copied = await launched.app.evaluate(({ clipboard }) => clipboard.readText());
  expect(copied).toContain("task_report");
});
