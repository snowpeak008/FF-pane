/**
 * 功能兼容（设计 §5.10、开发计划 R6，Tony 2026-12-11）：两个 FF-pane 会的功能不一样时，
 * 只用两边都会的，交集外的两边都不显示、不提示；只有缺必需功能时才说缺哪项、该更新哪台。
 * 用环境变量让 B 假装会的功能不一样（只在 e2e 里认）。
 */

import { expect, type Page, test } from "@playwright/test";
import { gotoRoute, removeE2eTempDirs } from "./_launch";
import { pairedPair } from "./_remote";

test.describe.configure({ mode: "serial" });
test.afterEach(removeE2eTempDirs);

const missing = (page: Page) => page.locator('[data-testid$="-missing"]');

/** Mac、Linux 上 B 的会话是 zsh / bash，要报 shell.posix 才让 A 在里面跑命令（没有它的 A 会把命令当 PowerShell）。 */
const POSIX_SHELL = process.platform === "win32" ? "" : ",shell.posix";

test("B 像 2.1.x 一样不报功能：能配对，但缺七-1 的核心功能，A 写清楚要更新对方", async () => {
  test.setTimeout(150_000);
  const { a, b, cleanup } = await pairedPair({
    host: { extraEnv: { FF_PANE_REMOTE_FEATURES: "baseline" } },
  });
  try {
    await expect(
      a.locator('[data-testid^="remote-device-"][data-testid$="-missing"]'),
    ).toContainText(
      "(pair.rolling, msg.ack missing or version mismatch). Update FF-pane on the other computer",
    );
    // 旧版的 B 自己不知道有新功能，不提示（2.1.x 本来就是这样）
    await gotoRoute(b, "/settings?group=remote");
    await expect(b.locator('[data-testid^="remote-peer-"]').first()).toContainText("Online");
    await expect(missing(b)).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test("B 没有会话记录这项附加功能：A 的会话窗口只有输入框、没有会话记录，也不提示为什么；命令照样在 B 上跑", async () => {
  test.setTimeout(150_000);
  const { a, b, cleanup } = await pairedPair({
    host: {
      extraEnv: { FF_PANE_REMOTE_FEATURES: `shell,fs,pair.rolling,msg.ack,relay${POSIX_SHELL}` },
    },
  });
  try {
    await a.getByTestId("remote-open-sessions").click();
    await a.getByTestId("remote-tab-outgoing").click();
    await expect(a.getByTestId("remote-client-input")).toBeVisible();
    await expect(a.getByTestId("remote-outgoing-transcript")).toHaveCount(0);
    await a.getByTestId("remote-client-input").fill("echo ONLY_SHELL_$((6*7))");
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
        FF_PANE_REMOTE_FEATURES: "shell,session.read,fs,pair.rolling,msg.ack,relay,x-new",
        FF_PANE_REMOTE_REQUIRED_FEATURES: "x-new",
      },
    },
  });
  try {
    await expect(a.locator('[data-testid^="remote-device-"][data-testid$="-missing"]')).toHaveText(
      "The remote features on the two computers differ too much (x-new missing or version mismatch). Update FF-pane on this computer; unavailable until then.",
    );
    await gotoRoute(b, "/settings?group=remote");
    await expect(b.locator('[data-testid^="remote-peer-"][data-testid$="-missing"]')).toContainText(
      "(x-new missing or version mismatch)",
    );
    await a.getByTestId("remote-open-sessions").click();
    await a.getByTestId("remote-tab-outgoing").click();
    await a.getByTestId("remote-client-input").fill("echo SHOULD_NOT_RUN");
    await a.getByTestId("remote-client-send").click();
    // 发送失败的提示和会话窗口里都写着主进程回的说明（设置页是英文，这句只在这两处）
    await expect(
      a.getByText("两台的远程功能差太多（缺 x-new），要更新本机的 FF-pane").first(),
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

test("核心功能版本对不上（§11）：两边都写落后的 A 要更新，命令发不出去", async () => {
  test.setTimeout(150_000);
  const { a, b, cleanup } = await pairedPair({
    host: {
      extraEnv: {
        FF_PANE_REMOTE_FEATURES: "shell@2-2,fs,pair.rolling,msg.ack,session.read,relay",
      },
    },
  });
  try {
    await expect(
      a.locator('[data-testid^="remote-device-"][data-testid$="-missing"]'),
    ).toContainText("(shell missing or version mismatch). Update FF-pane on this computer");
    await gotoRoute(b, "/settings?group=remote");
    await expect(b.locator('[data-testid^="remote-peer-"][data-testid$="-missing"]')).toContainText(
      "(shell missing or version mismatch)",
    );
    await a.getByTestId("remote-open-sessions").click();
    await a.getByTestId("remote-tab-outgoing").click();
    // shell 用不了：会话窗口连输入框都没有（主进程那边也拒，单测钉住）
    await expect(a.getByTestId("remote-client-input")).toHaveCount(0);
    await a.keyboard.press("Escape");
  } finally {
    await cleanup();
  }
});
