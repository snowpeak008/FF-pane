/**
 * 七-1 第 7 步（docs/远程多平台与联机方式计划.md §6）：A 的管理记录同步到 B。
 * A 项目里有任务账本和管理者的消息；配对、挂上工作区后，B 的工作台多一个「远程开发记录」，
 * 看得到任务、消息、在本机跑过的命令和最后同步时间；A 新加一条消息，几秒后 B 也看得到。
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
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

    // ---- B 的主人留言（§6.4）：A 这边还没有管理者窗口，先等着 ----
    await dialog.getByTestId("remote-records-note-input").fill("Don't touch the Unity save folder");
    await dialog.getByTestId("remote-records-note-send").click();
    const note = dialog.getByTestId("remote-records-note").first();
    await expect(note).toHaveAttribute("data-delivered", "false");
    await expect(note).toContainText("Waiting to be delivered");
    // A 这个项目有了管理者窗口：下次同步时送到管理者的收件箱（写进 A 的线程），B 上变成已送到
    const projects = (await invoke(a, "projects:list")) as { id: string; name: string }[];
    const aProject = projects.find((p) => p.name === "A Feat");
    expect(aProject).toBeDefined();
    await invoke(a, "workbench:save-layout", {
      layout: {
        projectId: aProject?.id,
        tabs: [],
        activeTabId: null,
        windows: {
          "mgr-e2e": {
            id: "mgr-e2e",
            projectId: aProject?.id,
            title: "Manager",
            kind: "shell",
            cwd: aDir,
            createdAt: Date.now(),
            role: "manager",
          },
        },
        maximizedWindowId: null,
        focusedWindowId: null,
      },
    });
    await expect
      .poll(() => readFileSync(join(ff, "threads", "index.jsonl"), "utf8"), { timeout: 40_000 })
      .toContain("Don't touch the Unity save folder");
    const delivered = readFileSync(join(ff, "threads", "index.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { from: { title: string }; to: { windowId: string } })
      .find((record) => record.to.windowId === "mgr-e2e");
    expect(delivered?.from.title).toContain("的主人");
    await expect(note).toHaveAttribute("data-delivered", "true", { timeout: 40_000 });
  } finally {
    await cleanup();
  }
});

function invoke(page: Page, channel: string, req?: unknown): Promise<unknown> {
  return page.evaluate(
    // biome-ignore lint/suspicious/noExplicitAny: E2E
    ([c, r]) => (window as any).ffpane.invoke(c, r),
    [channel, req] as const,
  );
}
