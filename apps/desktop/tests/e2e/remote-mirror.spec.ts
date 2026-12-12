/**
 * 七-2 第 4 步（docs/远程多平台与联机方式计划.md §6.3、§4.5）：存代码。
 * 配对、挂上工作区后，A 的设置里写「对方没给本机开『存代码』」；B 的主人勾上「存代码」，
 * A 的工作区下面出现代码镜像（路径、文件数、最后同步时间），镜像里有 B 的源码、没有 .gitignore 排除的；
 * B 的主人取消勾选，A 上的镜像整个删掉。
 */

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { gotoRoute, removeE2eTempDirs } from "./_launch";
import { pairedPair } from "./_remote";

test.afterEach(removeE2eTempDirs);

test("存代码：B 勾上以后 A 有只读镜像、跟着 .gitignore 排除；B 取消以后 A 的镜像没了", async () => {
  test.setTimeout(180_000);
  const { a, b, bDir, cleanup } = await pairedPair();
  try {
    writeFileSync(join(bDir, ".gitignore"), "*.log\n");
    writeFileSync(join(bDir, "Sea.cs"), "class Sea {}");
    writeFileSync(join(bDir, "debug.log"), "noise");

    // A：对方没开
    await gotoRoute(a, "/settings?group=remote");
    const line = a.locator('[data-testid$="-switch-mirror"][data-on]');
    await expect(line).toHaveAttribute("data-on", "false", { timeout: 20_000 });

    // B 的主人勾上「存代码」
    await gotoRoute(b, "/settings?group=remote");
    const box = b.locator('[data-testid^="remote-peer-"][data-testid$="-switch-mirror"]');
    await box.click();
    await expect(box).toBeChecked();

    // A 重新打招呼（进设置页会刷新）后同步一轮，工作区下面出现镜像
    await gotoRoute(a, "/projects");
    await gotoRoute(a, "/settings?group=remote");
    const mirror = a.getByTestId("remote-workspace-feat-mirror");
    await expect(mirror).toBeVisible({ timeout: 30_000 });
    await expect(mirror).toContainText("files");
    const text = (await mirror.textContent()) ?? "";
    const dir = /: (.+?) · /.exec(text)?.[1]?.trim() ?? "";
    expect(existsSync(join(dir, "Sea.cs"))).toBe(true);
    expect(existsSync(join(dir, "debug.log"))).toBe(false);

    // B 的主人取消：A 上的镜像整个删掉
    await box.click();
    await expect(box).not.toBeChecked();
    await gotoRoute(a, "/projects");
    await gotoRoute(a, "/settings?group=remote");
    await expect(mirror).toHaveCount(0, { timeout: 30_000 });
    await expect.poll(() => existsSync(dir), { timeout: 10_000 }).toBe(false);
  } finally {
    await cleanup();
  }
});
