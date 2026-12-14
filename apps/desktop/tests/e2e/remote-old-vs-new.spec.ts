/**
 * 功能兼容（开发计划 R6.6）：用真的上一个正式版（打好包的程序）和这次的构建对连，两个方向各一次。
 * 上一个正式版放在 release/previous/<版本>/FF-pane-old-test.exe（程序名带 -test，
 * 和用户正在用的 FF-pane.exe 分开）。没有就跳过；也可以用 FF_PANE_OLD_APP 指定（版本写在 FF_PANE_OLD_VERSION）。
 * 发版前跑一次，打新版之前把当前的 win-unpacked 复制过去当下一次的「上一个正式版」。
 *
 * - 上一个正式版是 2.2.x 及以前：七-1 起 pair.rolling、msg.ack 是核心功能（计划 §11.2），
 *   能配对，但两边写清楚「要更新」，命令发不出去（§12 七-1 的验收）。
 * - 上一个正式版是 2.3.0 及以后：核心功能一样，两个方向都能配对、跑命令；
 *   这次新加的附加功能（七-3 的地址列表 addrs）对方没有就不用，照样按配对时的地址连。
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { desktopDir, gotoRoute, removeE2eTempDirs } from "./_launch";
import { pairedPair, runOnRemote } from "./_remote";

test.describe.configure({ mode: "serial" });
test.afterEach(removeE2eTempDirs);

function previousApp(): { readonly exe: string; readonly version?: string } | undefined {
  const fromEnv = process.env["FF_PANE_OLD_APP"];
  if (fromEnv !== undefined && fromEnv !== "") {
    const version = process.env["FF_PANE_OLD_VERSION"];
    return { exe: fromEnv, ...(version !== undefined && version !== "" ? { version } : {}) };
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
      return { exe, version };
    }
  }
  return undefined;
}

const old = previousApp();
/** 上一个正式版在七-1（2.3.0）以前：核心功能对不上。不知道版本时当成新的。 */
const legacy =
  old?.version !== undefined &&
  old.version.localeCompare("2.3.0", undefined, { numeric: true }) < 0;
/** 上一个正式版在七-3（2.5.0）以前：不报地址列表，A 只能照配对时的地址连。 */
const noAddrs =
  old?.version !== undefined &&
  old.version.localeCompare("2.5.0", undefined, { numeric: true }) < 0;

test.skip(
  old === undefined,
  "没有上一个正式版的程序（release/previous/<版本>/FF-pane-old-test.exe）",
);

test("B 是上一个正式版、A 是这次的", async () => {
  test.setTimeout(180_000);
  const { a, cleanup } = await pairedPair({ host: { executablePath: old?.exe as string } });
  try {
    if (legacy) {
      // 能配对，A 写清楚要更新对方
      await expect(
        a.locator('[data-testid^="remote-device-"][data-testid$="-missing"]'),
      ).toContainText(
        "(pair.rolling, msg.ack missing or version mismatch). Update FF-pane on the other computer",
      );
      return;
    }
    // 核心功能一样：连得上、命令照跑。2.5.0 以前的 B 不报地址列表，A 照配对时的地址连；
    // 2.5.0 及以后的 B 报地址，A 可能换到它报的局域网地址上
    await expect(a.locator('[data-testid^="remote-device-"][data-testid$="-missing"]')).toHaveCount(
      0,
    );
    await expect(
      a.locator('[data-testid^="remote-device-"][data-testid$="-route-detail"]'),
    ).toContainText(noAddrs ? /Via 127\.0\.0\.1:\d+/ : /Via [0-9.]+:\d+/);
    await runOnRemote(a, 'Write-Output ("OLD_B_" + 6*7)', "OLD_B_42");
  } finally {
    await cleanup();
  }
});

test("A 是上一个正式版、B 是这次的", async () => {
  test.setTimeout(180_000);
  const { a, b, cleanup } = await pairedPair({ client: { executablePath: old?.exe as string } });
  try {
    if (legacy) {
      // 能配对，两边都写要更新 A（旧版 A 用它自己的说法：缺对方要求的功能，要更新本机）
      await expect(
        a.locator('[data-testid^="remote-device-"][data-testid$="-missing"]'),
      ).toContainText("pair.rolling");
      await gotoRoute(b, "/settings?group=remote");
      await expect(
        b.locator('[data-testid^="remote-peer-"][data-testid$="-missing"]'),
      ).toContainText("(pair.rolling, msg.ack missing or version mismatch)");
      return;
    }
    // 核心功能一样：旧版 A 连得上、命令照跑；B 这边不写要更新
    await runOnRemote(a, 'Write-Output ("OLD_A_" + 6*7)', "OLD_A_42");
    await gotoRoute(b, "/settings?group=remote");
    await expect(b.locator('[data-testid^="remote-peer-"]').first()).toContainText("Online");
    await expect(b.locator('[data-testid^="remote-peer-"][data-testid$="-missing"]')).toHaveCount(
      0,
    );
  } finally {
    await cleanup();
  }
});
