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
import { pairedPair } from "./_remote";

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

// 七-1 起 pair.rolling（滚动密钥）、msg.ack（消息确认）是核心功能（计划 §11.2）：2.2.x 和这一版能配对，
// 但核心功能对不上，两边要写清楚「要更新」，命令发不出去（§12 七-1 的验收）。

test("B 是上一个正式版、A 是这次的：能配对，A 写清楚要更新对方", async () => {
  test.setTimeout(180_000);
  const { a, cleanup } = await pairedPair({ host: { executablePath: oldApp as string } });
  try {
    await expect(
      a.locator('[data-testid^="remote-device-"][data-testid$="-missing"]'),
    ).toContainText(
      "(pair.rolling, msg.ack missing or version mismatch). Update FF-pane on the other computer",
    );
  } finally {
    await cleanup();
  }
});

test("A 是上一个正式版、B 是这次的：能配对，两边都写要更新 A", async () => {
  test.setTimeout(180_000);
  const { a, b, cleanup } = await pairedPair({ client: { executablePath: oldApp as string } });
  try {
    // 旧版 A 用它自己的说法：缺对方要求的功能，要更新本机
    await expect(
      a.locator('[data-testid^="remote-device-"][data-testid$="-missing"]'),
    ).toContainText("pair.rolling");
    await gotoRoute(b, "/settings?group=remote");
    await expect(b.locator('[data-testid^="remote-peer-"][data-testid$="-missing"]')).toContainText(
      "(pair.rolling, msg.ack missing or version mismatch)",
    );
  } finally {
    await cleanup();
  }
});
