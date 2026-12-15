/**
 * T10.2：工作台布局 E2E——两项目各开窗口、分屏、切项目保留输出、关窗折叠、上限拒绝。
 * 兼容并覆盖原 T10.1 workbench-terminal 回放断言。
 */

import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { gotoRoute, type LaunchedApp, launchApp } from "./_launch";
import { openWindowMenu } from "./_workbench-ui";

let launched: LaunchedApp;
let projectA: string;
let projectB: string;
let projectLeak: string;

test.beforeAll(async () => {
  launched = await launchApp();
  projectA = mkdtempSync(join(tmpdir(), "ffpane-e2e-wb-a-"));
  projectB = mkdtempSync(join(tmpdir(), "ffpane-e2e-wb-b-"));
  projectLeak = mkdtempSync(join(tmpdir(), "ffpane-e2e-wb-leak-"));
});

test.afterAll(async () => {
  await launched.cleanup();
  rmSync(projectA, { recursive: true, force: true });
  rmSync(projectB, { recursive: true, force: true });
  rmSync(projectLeak, { recursive: true, force: true });
});

async function createProject(
  app: LaunchedApp["app"],
  page: LaunchedApp["page"],
  dir: string,
  name: string,
): Promise<void> {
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
  await expect.poll(() => existsSync(join(dir, ".workbench")), { timeout: 10_000 }).toBe(true);
}

/** 经项目列表卡片选中（比 B 栏更稳：不依赖次级侧栏是否展开）。 */
async function selectProject(page: LaunchedApp["page"], name: string): Promise<void> {
  await gotoRoute(page, "/projects");
  await page.getByRole("button", { name: new RegExp(`^${name}`) }).click();
}

/** T10.4：新建/分屏入口弹出类型对话框；确认默认 PowerShell。 */
async function confirmShellInNewWindowDialog(page: LaunchedApp["page"]): Promise<void> {
  await expect(page.getByTestId("workbench-new-window-dialog")).toBeVisible();
  await page.getByTestId("workbench-new-kind-shell").click();
  await page.getByTestId("workbench-new-confirm").click();
}

async function readReplayForWindow(page: LaunchedApp["page"], windowId: string): Promise<string> {
  return page.evaluate(async (wid) => {
    const host = document.querySelector(`[data-window-id="${wid}"]`);
    const id = host?.querySelector('[data-testid="terminal-id"]')?.textContent?.trim();
    if (id === undefined || id.length === 0) {
      return "";
    }
    // biome-ignore lint/suspicious/noExplicitAny: E2E
    const replay = await (window as any).ffpane.invoke("terminal:get-replay", { id });
    return typeof replay?.data === "string" ? replay.data : "";
  }, windowId);
}

async function typeInWindow(
  page: LaunchedApp["page"],
  windowId: string,
  text: string,
): Promise<void> {
  const pane = page.locator(`[data-window-id="${windowId}"]`);
  await expect(pane).toBeVisible();
  await pane.click();
  const host = pane.getByTestId("terminal-host");
  const termTextarea = host.locator("textarea.xterm-helper-textarea");
  await expect(termTextarea).toBeAttached({ timeout: 10_000 });
  // xterm 拿到光标位置后才把输入框挪进视口；新版 ConPTY 原样转发，横幅先到、提示符后到，不能拿回放非空当就绪
  await expect
    .poll(() => termTextarea.evaluate((el) => el.getBoundingClientRect().x >= 0), {
      timeout: 15_000,
    })
    .toBe(true);
  await termTextarea.click({ timeout: 15_000, force: true });
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}

async function requireWindowId(page: LaunchedApp["page"], index = 0): Promise<string> {
  const id = await page.getByTestId("workbench-window").nth(index).getAttribute("data-window-id");
  expect(id).toBeTruthy();
  if (id === null) {
    throw new Error("missing window id");
  }
  return id;
}

test("multi-project split panes keep output across switches", async () => {
  const { app, page } = launched;

  await createProject(app, page, projectA, "WB Project A");
  await createProject(app, page, projectB, "WB Project B");

  await selectProject(page, "WB Project A");
  await gotoRoute(page, "/workbench");
  await expect(page.getByRole("heading", { name: "Workbench" })).toBeVisible();
  await page.getByTestId("workbench-new-tab").click();
  await confirmShellInNewWindowDialog(page);
  await expect(page.getByTestId("workbench-window")).toHaveCount(1, { timeout: 15_000 });
  await expect(page.getByTestId("terminal-id")).toBeVisible({ timeout: 15_000 });
  const windowA1 = await requireWindowId(page, 0);

  await expect
    .poll(async () => readReplayForWindow(page, windowA1), { timeout: 20_000 })
    .toMatch(/\S/);
  await typeInWindow(page, windowA1, "echo MARKER_A1");
  await expect
    .poll(async () => readReplayForWindow(page, windowA1), { timeout: 20_000 })
    .toContain("MARKER_A1");

  await (await openWindowMenu(page, page.getByTestId("workbench-window").first()))
    .getByRole("button", { name: "Add window after this one" })
    .click();
  await confirmShellInNewWindowDialog(page);
  await expect(page.getByTestId("workbench-window")).toHaveCount(2, { timeout: 15_000 });
  const windowA2 = await requireWindowId(page, 1);
  await expect
    .poll(async () => readReplayForWindow(page, windowA2), { timeout: 20_000 })
    .toMatch(/\S/);
  await typeInWindow(page, windowA2, "echo MARKER_A2");
  await expect
    .poll(async () => readReplayForWindow(page, windowA2), { timeout: 20_000 })
    .toContain("MARKER_A2");

  await selectProject(page, "WB Project B");
  await gotoRoute(page, "/workbench");
  await page.getByTestId("workbench-new-tab").click();
  await confirmShellInNewWindowDialog(page);
  await expect(page.getByTestId("workbench-window")).toHaveCount(1, { timeout: 15_000 });
  const windowB1 = await requireWindowId(page, 0);
  await expect
    .poll(async () => readReplayForWindow(page, windowB1), { timeout: 20_000 })
    .toMatch(/\S/);
  await typeInWindow(page, windowB1, "echo MARKER_B1");
  await expect
    .poll(async () => readReplayForWindow(page, windowB1), { timeout: 20_000 })
    .toContain("MARKER_B1");

  await (await openWindowMenu(page, page.getByTestId("workbench-window").first()))
    .getByRole("button", { name: "Add window after this one" })
    .click();
  await confirmShellInNewWindowDialog(page);
  await expect(page.getByTestId("workbench-window")).toHaveCount(2, { timeout: 15_000 });
  const windowB2 = await requireWindowId(page, 1);
  await expect
    .poll(async () => readReplayForWindow(page, windowB2), { timeout: 20_000 })
    .toMatch(/\S/);
  await typeInWindow(page, windowB2, "echo MARKER_B2");
  await expect
    .poll(async () => readReplayForWindow(page, windowB2), { timeout: 20_000 })
    .toContain("MARKER_B2");

  await selectProject(page, "WB Project A");
  await gotoRoute(page, "/workbench");
  await expect(page.getByTestId("workbench-window")).toHaveCount(2, { timeout: 15_000 });
  await expect
    .poll(async () => readReplayForWindow(page, windowA1), { timeout: 20_000 })
    .toContain("MARKER_A1");
  await expect
    .poll(async () => readReplayForWindow(page, windowA2), { timeout: 20_000 })
    .toContain("MARKER_A2");

  await page
    .getByTestId("workbench-window")
    .nth(1)
    .getByRole("button", { name: "Close window" })
    .click();
  await expect(page.getByTestId("workbench-window")).toHaveCount(1, { timeout: 10_000 });

  // 仍有多项目合计 ≥2 个窗口；把上限压到 1，必触发拒绝（避免 get-layouts 落盘延迟导致计数漂移）
  await page.evaluate(async () => {
    // biome-ignore lint/suspicious/noExplicitAny: E2E
    await (window as any).ffpane.invoke("config:update", { maxWorkbenchWindows: 1 });
  });
  await expect
    .poll(async () => {
      return page.evaluate(async () => {
        // biome-ignore lint/suspicious/noExplicitAny: E2E
        const settled = await (window as any).ffpane.invoke("config:get");
        const data = settled?.data ?? settled;
        return typeof data?.maxWorkbenchWindows === "number" ? data.maxWorkbenchWindows : -1;
      });
    })
    .toBe(1);

  await page.getByTestId("workbench-new-tab").click();
  await expect(page.getByText(/concurrent window limit|同时运行窗口上限/i)).toBeVisible({
    timeout: 5_000,
  });
  await expect(page.getByTestId("workbench-new-window-dialog")).toHaveCount(0);
});

test("workbench terminal survives page switch (T10.1 compat)", async () => {
  const { page } = launched;
  await selectProject(page, "WB Project A");
  await gotoRoute(page, "/workbench");
  // 上一测可能已把上限压到当前窗口数；先抬高以免空态「新建」被拒
  await page.evaluate(async () => {
    // biome-ignore lint/suspicious/noExplicitAny: E2E
    await (window as any).ffpane.invoke("config:update", { maxWorkbenchWindows: 12 });
  });
  if ((await page.getByTestId("workbench-window").count()) === 0) {
    await page.getByTestId("workbench-new-tab").click();
    await confirmShellInNewWindowDialog(page);
  }
  await expect(page.getByTestId("terminal-host").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("terminal-id").first()).toBeVisible({ timeout: 15_000 });
  const windowId = await requireWindowId(page, 0);
  await expect
    .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
    .toMatch(/\S/);
  await typeInWindow(page, windowId, "echo ffpane-e2e");
  await expect
    .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
    .toContain("ffpane-e2e");
  await gotoRoute(page, "/projects");
  await gotoRoute(page, "/workbench");
  await expect
    .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
    .toContain("ffpane-e2e");
});

// GitHub 的 Linux 机器跑在 xvfb 上，没有 WebGL，终端一开始就是 DOM 渲染，测不了「丢了再装回」
test("WebGL 上下文丢了、等不到恢复：终端先退回 DOM 渲染，再自动装回（T11.14）", async () => {
  test.skip(process.platform === "linux", "xvfb 上没有 WebGL");
  const { page } = launched;
  await selectProject(page, "WB Project A");
  await gotoRoute(page, "/workbench");
  const host = page.getByTestId("terminal-host").first();
  await expect(host).toBeVisible({ timeout: 15_000 });
  const renderer = (): Promise<string> =>
    host.evaluate((el) =>
      el.querySelector(".xterm-rows") !== null
        ? "dom"
        : el.querySelector(".xterm-screen canvas") !== null
          ? "webgl"
          : "none",
    );
  await expect.poll(renderer, { timeout: 15_000 }).toBe("webgl");
  // 页面里每 50ms 记一次渲染方式；然后让 WebGL 上下文丢掉且永不恢复（11-13 现场 GPU 进程连崩两次后就是这样）。
  // 只结束一次 GPU 进程时上下文会恢复，xterm 自己接上，不走这条路。
  await host.evaluate((el) => {
    const w = window as unknown as { __rendererTrace: string[] };
    w.__rendererTrace = [];
    const timer = setInterval(() => {
      const now =
        el.querySelector(".xterm-rows") !== null
          ? "dom"
          : el.querySelector(".xterm-screen canvas") !== null
            ? "webgl"
            : "none";
      if (w.__rendererTrace.at(-1) !== now) {
        w.__rendererTrace.push(now);
      }
    }, 50);
    setTimeout(() => clearInterval(timer), 30_000);
    for (const canvas of el.querySelectorAll(".xterm-screen canvas")) {
      (canvas as HTMLCanvasElement)
        .getContext("webgl2")
        ?.getExtension("WEBGL_lose_context")
        ?.loseContext();
    }
  });
  await expect
    .poll(
      () =>
        page.evaluate(() => (window as unknown as { __rendererTrace: string[] }).__rendererTrace),
      { timeout: 25_000 },
    )
    .toEqual(["webgl", "dom", "webgl"]);
});

test("开关窗口 20 次，主进程私有内存涨幅不超过 60MB（T11.19 node-pty 漏线程）", async () => {
  // 漏的是 Windows 上 conpty 那条路的工作线程，量线程数也用的是 PowerShell
  test.skip(process.platform !== "win32", "只有 Windows 的 conpty 有这个问题");
  test.setTimeout(300_000);
  const { app, page } = launched;
  await createProject(app, page, projectLeak, "WB Project Leak");
  await selectProject(page, "WB Project Leak");
  await gotoRoute(page, "/workbench");
  await page.evaluate(async () => {
    // biome-ignore lint/suspicious/noExplicitAny: E2E
    await (window as any).ffpane.invoke("config:update", { maxWorkbenchWindows: 12 });
  });
  await page.getByTestId("workbench-new-tab").click();
  await confirmShellInNewWindowDialog(page);
  await expect(page.getByTestId("workbench-window")).toHaveCount(1, { timeout: 15_000 });
  const mainPrivateMb = (): Promise<number> =>
    app.evaluate(({ app: electronApp }) => {
      const main = electronApp.getAppMetrics().find((metric) => metric.pid === process.pid);
      const kb = main?.memory.privateBytes ?? main?.memory.workingSetSize ?? 0;
      return Math.round(kb / 1024);
    });
  const mainPid = await app.evaluate(() => process.pid);
  const mainThreads = (): number =>
    Number(
      execSync(`powershell -NoProfile -Command "(Get-Process -Id ${mainPid}).Threads.Count"`)
        .toString()
        .trim(),
    );
  const openAndClose = async (): Promise<void> => {
    await (await openWindowMenu(page, page.getByTestId("workbench-window").first()))
      .getByRole("button", { name: "Add window after this one" })
      .click();
    await confirmShellInNewWindowDialog(page);
    await expect(page.getByTestId("workbench-window")).toHaveCount(2, { timeout: 15_000 });
    const windowId = await requireWindowId(page, 1);
    // 等终端真连上、有输出，再关
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toMatch(/\S/);
    await page
      .getByTestId("workbench-window")
      .nth(1)
      .getByRole("button", { name: "Close window" })
      .click();
    await expect(page.getByTestId("workbench-window")).toHaveCount(1, { timeout: 10_000 });
  };
  // 先开关一次，把第一次才加载的东西排除在外
  await openAndClose();
  await page.waitForTimeout(7_000);
  const before = await mainPrivateMb();
  const threadsBefore = mainThreads();
  for (let round = 0; round < 20; round += 1) {
    await openAndClose();
  }
  // 退出后 2 秒收工作线程，kill 后最晚 5 秒。刚关完时 JS 垃圾还没回收，私有内存会先高 50MB 左右，
  // 十几秒内回落（实测 232 → 162MB）；漏掉的工作线程不会回落。所以等它落下来，最多 30 秒。
  // 不修时每关一个窗口漏一个约 11MB 的工作线程，20 次约 220MB。
  let after = before;
  await expect
    .poll(
      async () => {
        after = await mainPrivateMb();
        return after - before;
      },
      { timeout: 30_000, intervals: [7_000, 3_000] },
    )
    .toBeLessThanOrEqual(60);
  console.log(
    `[T11.19] after 20 open/close: main private ${before}MB -> ${after}MB, threads ${threadsBefore} -> ${mainThreads()}`,
  );
});
