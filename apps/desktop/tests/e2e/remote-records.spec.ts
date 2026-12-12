/**
 * 七-1 第 7 步（docs/远程多平台与联机方式计划.md §6）：A 的管理记录同步到 B。
 * A 项目里有任务账本和管理者的消息；配对、挂上工作区后，B 的工作台多一个「远程开发记录」，
 * 看得到任务、消息、在本机跑过的命令和最后同步时间；A 新加一条消息，几秒后 B 也看得到。
 */

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { gotoRoute, removeE2eTempDirs } from "./_launch";
import { pairedPair, runOnRemote } from "./_remote";

test.afterEach(removeE2eTempDirs);

function threadLine(id: string, text: string): string {
  return `${JSON.stringify({
    v: 1,
    id,
    ts: new Date().toISOString(),
    projectId: "a",
    from: { windowId: "m1", title: "Manager", role: "manager" },
    to: { windowId: "w1", title: "Worker 1", role: "worker" },
    kind: "message",
    text,
    threadFile: "2026-12-12-team-m1.md",
  })}\n`;
}

test("A 的任务账本和消息同步到 B，B 不连远程也看得到；A 新加的消息几秒后也到", async () => {
  test.setTimeout(180_000);
  const { a, b, aDir, cleanup } = await pairedPair();
  try {
    const ff = join(aDir, ".ffpane");
    mkdirSync(join(ff, "tasks"), { recursive: true });
    mkdirSync(join(ff, "threads"), { recursive: true });
    writeFileSync(
      join(ff, "tasks", "active.json"),
      JSON.stringify({
        tasks: [
          {
            id: "t-sea",
            title: "Rebuild the sea surface",
            detail: "",
            acceptance: "",
            status: "doing",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            createdBy: { windowId: "m1", title: "Manager", role: "manager" },
            assignee: { windowId: "w1", title: "Worker 1", role: "worker" },
            events: [],
          },
        ],
      }),
    );
    writeFileSync(join(ff, "threads", "index.jsonl"), threadLine("m-1", "Start with the sea"));
    // 在 B 上跑一条命令，B 的「在本机的操作」里要看得到
    await runOnRemote(a, 'Write-Output ("REC_" + 6*7)', "REC_42");

    await gotoRoute(b, "/projects");
    await b.getByRole("button", { name: /^B Feat/ }).click();
    await gotoRoute(b, "/workbench");
    const open = b.getByTestId("remote-records-open");
    await expect(open).toBeVisible({ timeout: 45_000 });
    await open.click();
    const dialog = b.getByTestId("remote-records");
    await expect(dialog.getByTestId("remote-records-synced")).toContainText("last synced");
    await expect(dialog.getByTestId("remote-records-group-doing")).toContainText(
      "Rebuild the sea surface",
    );
    await dialog.getByTestId("remote-records-tab-threads").click();
    await expect(dialog.getByTestId("remote-records-thread")).toContainText("Start with the sea");
    await dialog.getByTestId("remote-records-tab-ops").click();
    await expect(dialog.getByTestId("remote-records-op").first()).toContainText("REC_");

    // A 新加一条消息：只送新增的部分，几秒后 B 也看得到
    appendFileSync(join(ff, "threads", "index.jsonl"), threadLine("m-2", "Then the rocks"));
    await dialog.getByTestId("remote-records-tab-threads").click();
    await expect(dialog.getByTestId("remote-records-thread").first()).toContainText(
      "Then the rocks",
      { timeout: 40_000 },
    );
  } finally {
    await cleanup();
  }
});
