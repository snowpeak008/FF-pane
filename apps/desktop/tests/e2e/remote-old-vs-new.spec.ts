/**
 * 功能兼容（开发计划 R6.6）：用真的上一个正式版（打好包的程序）和这次的构建对连，两个方向各一次。
 * 上一个正式版放在 release/previous/<版本>/FF-pane-old-test.exe（程序名带 -test，
 * 和用户正在用的 FF-pane.exe 分开）。没有就跳过；也可以用 FF_PANE_OLD_APP 指定。
 * 发版前跑一次，打新版之前把当前的 win-unpacked 复制过去当下一次的「上一个正式版」。
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { desktopDir, gotoRoute, removeE2eTempDirs } from "./_launch";
import { pairedPair, runOnRemote } from "./_remote";

test.describe.configure({ mode: "serial" });
test.afterEach(removeE2eTempDirs);

function previousApp(): string | undefined {
  const fromEnv = process.env["FF_PANE_OLD_APP"];
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  const dir = join(desktopDir, "release", "previous");
  if (!existsSync(dir)) {
    return undefined;
  }
  const versions = readdirSync(dir).sort((x, y) =>
    x.localeCompare(y, undefined, { numeric: true }),
  );
  for (const version of versions.reverse()) {
    const exe = join(dir, version, "FF-pane-old-test.exe");
    if (existsSync(exe)) {
      return exe;
    }
  }
  return undefined;
}

const oldApp = previousApp();

test.skip(
  oldApp === undefined,
  "没有上一个正式版的程序（release/previous/<版本>/FF-pane-old-test.exe）",
);

const missing = (page: import("@playwright/test").Page) =>
  page.locator('[data-testid$="-missing"]');

test("B 是上一个正式版、A 是这次的：配对、跑命令照常，没有任何提示", async () => {
  test.setTimeout(180_000);
  const { a, b, cleanup } = await pairedPair({ host: { executablePath: oldApp as string } });
  try {
    await runOnRemote(a, 'Write-Output ("OLD_B_" + 6*7)', "OLD_B_42");
    await expect(missing(a)).toHaveCount(0);
    await gotoRoute(b, "/settings?group=remote");
    await expect(b.locator('[data-testid^="remote-peer-"]').first()).toContainText("Online");
  } finally {
    await cleanup();
  }
});

test("A 是上一个正式版、B 是这次的：配对、跑命令照常，没有任何提示", async () => {
  test.setTimeout(180_000);
  const { a, b, cleanup } = await pairedPair({ client: { executablePath: oldApp as string } });
  try {
    await runOnRemote(a, 'Write-Output ("OLD_A_" + 6*7)', "OLD_A_42");
    await gotoRoute(b, "/settings?group=remote");
    await expect(b.locator('[data-testid^="remote-peer-"]').first()).toContainText("Online");
    await expect(missing(b)).toHaveCount(0);
  } finally {
    await cleanup();
  }
});
