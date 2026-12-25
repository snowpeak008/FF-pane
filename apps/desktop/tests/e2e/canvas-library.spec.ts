/**
 * T11.0：画板是项目图库。界面上标「不要」、删进回收站、恢复、处理 AI 的删图申请、彻底删除。
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { gotoRoute, type LaunchedApp, launchApp } from "./_launch";

// 1×1 透明 PNG。
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

function seedCanvas(root: string): void {
  const dir = join(root, ".ffpane", "canvas");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.png"), PNG);
  writeFileSync(join(dir, "b.png"), PNG);
  const at = new Date().toISOString();
  writeFileSync(
    join(dir, "board.json"),
    `${JSON.stringify({
      v: 1,
      pages: [
        {
          id: "page-1",
          title: "1",
          rows: [
            { id: "row-a", versions: [{ path: ".ffpane/canvas/a.png", addedAt: at }] },
            { id: "row-b", versions: [{ path: ".ffpane/canvas/b.png", addedAt: at }] },
          ],
        },
      ],
      annotations: {},
      activePageId: "page-1",
      notes: {
        ".ffpane/canvas/b.png": {
          deleteRequest: { by: "Worker 1", reason: "draft is wrong", at },
        },
      },
    })}\n`,
  );
}

async function createProject(launched: LaunchedApp, dir: string, name: string): Promise<void> {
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

test("画板：标不要、删进回收站再恢复、处理删图申请、彻底删除", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-canvas-"));
  seedCanvas(projectDir);
  const canvasDir = join(projectDir, ".ffpane", "canvas");
  const launched = await launchApp();
  try {
    const { page } = launched;
    await createProject(launched, projectDir, "E2E Canvas Library");
    await page.getByRole("button", { name: /^E2E Canvas Library/ }).click();
    await gotoRoute(page, "/workbench");
    await page.getByTestId("open-canvas").click();
    const thumb = (name: string) => page.locator(`button[title*="${name}"]`);
    await expect(thumb("a.png")).toBeVisible();
    await expect(thumb("b.png").getByTestId("canvas-image-flag")).toHaveText("Delete requested");

    // 标「不要」：缩略图上有标记，图还在。
    await thumb("a.png").click();
    await page.getByTestId("canvas-mark-rejected").click();
    await expect(thumb("a.png").getByTestId("canvas-image-flag")).toHaveText("Unwanted");
    expect(existsSync(join(canvasDir, "a.png"))).toBe(true);

    // 删进回收站，再恢复。
    await page.getByTestId("canvas-trash-image").click();
    await expect(thumb("a.png")).toHaveCount(0);
    expect(existsSync(join(canvasDir, "a.png"))).toBe(false);
    await expect(page.getByTestId("canvas-trash-toggle")).toHaveText("Recycle bin (1)");
    await page.getByTestId("canvas-trash-toggle").click();
    await page.getByTestId("canvas-trash").getByRole("button", { name: "Restore" }).click();
    await expect(thumb("a.png")).toBeVisible();
    expect(existsSync(join(canvasDir, "a.png"))).toBe(true);
    await expect(page.getByTestId("canvas-trash-toggle")).toHaveText("Recycle bin (0)");

    // AI 的删图申请：保留就撤掉申请；再挂一次时同意，图进回收站。
    await thumb("b.png").click();
    await expect(page.getByTestId("canvas-delete-request")).toContainText("Worker 1");
    await page.getByTestId("canvas-delete-request").getByRole("button", { name: "Keep" }).click();
    await expect(page.getByTestId("canvas-delete-request")).toHaveCount(0);
    expect(existsSync(join(canvasDir, "b.png"))).toBe(true);

    // 彻底删除要二次确认。
    await page.getByTestId("canvas-trash-image").click();
    await expect(page.getByTestId("canvas-trash-toggle")).toHaveText("Recycle bin (1)");
    await page
      .getByTestId("canvas-trash")
      .getByRole("button", { name: "Delete permanently" })
      .click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete permanently" }).click();
    await expect(page.getByTestId("canvas-trash-toggle")).toHaveText("Recycle bin (0)");
    expect(existsSync(join(canvasDir, "b.png"))).toBe(false);
  } finally {
    await launched.cleanup();
    rmSync(projectDir, { recursive: true, force: true });
  }
});

/** 生成一张 w×h 的不透明 PNG（左红右蓝），够大才看得出缩略图。 */
function makePng(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return c >>> 0;
  });
  const crc = (bytes: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of bytes) {
      c = (crcTable[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x += 1) {
      row[1 + x * 3] = x < width / 2 ? 220 : 30;
      row[3 + x * 3] = x < width / 2 ? 30 : 220;
    }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("画板图片走 ffpane-canvas://：缩略图、大图、带标记预览；新图只在按钮上记数（T11.0d）", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-canvas-img-"));
  const canvasDir = join(projectDir, ".ffpane", "canvas");
  mkdirSync(canvasDir, { recursive: true });
  writeFileSync(join(canvasDir, "big.png"), makePng(600, 300));
  writeFileSync(
    join(canvasDir, "board.json"),
    `${JSON.stringify({
      v: 1,
      pages: [
        {
          id: "page-1",
          title: "1",
          rows: [
            {
              id: "row-big",
              versions: [{ path: ".ffpane/canvas/big.png", addedAt: new Date().toISOString() }],
            },
          ],
        },
      ],
      annotations: {},
      activePageId: "page-1",
    })}\n`,
  );
  const launched = await launchApp();
  try {
    const { page } = launched;
    await createProject(launched, projectDir, "E2E Canvas Images");
    await page.getByRole("button", { name: /^E2E Canvas Images/ }).click();
    await gotoRoute(page, "/workbench");
    await page.getByTestId("open-canvas").click();

    // 缩略图：从协议取，是缩过的。
    const thumb = page.locator('button[title*="big.png"] img');
    await expect(thumb).toHaveAttribute("src", /^ffpane-canvas:\/\/image\/\?/);
    await expect.poll(() => thumb.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(256);
    expect(readdirSync(join(launched.dataRoot, "cache", "canvas-thumbs")).length).toBe(1);

    // 大图：原图尺寸。点一格就看大图（2026-12-12 分页画板）。
    await page.locator('button[title*="big.png"]').click();
    const full = page.locator('img[src*="size=full"]');
    await expect.poll(() => full.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(600);

    // 点一下打标签：带标记的预览要能把原图画进 canvas 导出来（跨源）。
    const box = await full.boundingBox();
    if (box === null) {
      throw new Error("viewer image has no box");
    }
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const input = page.getByPlaceholder("Write on this bubble");
    await input.fill("make it brighter");
    await input.press("Enter");
    await expect
      .poll(() => existsSync(join(canvasDir, "revisions", "big.png.marked.png")))
      .toBe(true);

    // 气泡输入框交了以后会收起；收起前按 Esc 只会收起它，所以先等它收起。
    await expect(input).toHaveCount(0);
    // Esc 先关大图，再按一次关画板。
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("canvas-viewer")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // 位置固定、拖不动：拖一格不会在 board.json 里记位置，格子也没动（2026-12-12）。
    await page.getByTestId("open-canvas").click();
    const card = page.locator('button[title*="big.png"]');
    const cardBox = await card.boundingBox();
    if (cardBox === null) {
      throw new Error("card has no box");
    }
    await page.mouse.move(cardBox.x + 40, cardBox.y + 40);
    await page.mouse.down();
    await page.mouse.move(cardBox.x + 240, cardBox.y + 140, { steps: 8 });
    await page.mouse.up();
    // 拖完松手可能算一次点击：大图打开了就关掉（没开时按 Esc 会关画板，所以先看一眼）。
    if ((await page.getByTestId("canvas-viewer").count()) > 0) {
      await page.keyboard.press("Escape");
    }
    await expect(page.getByTestId("canvas-viewer")).toHaveCount(0);
    const after = await card.boundingBox();
    expect(after?.x).toBe(cardBox.x);
    expect(after?.y).toBe(cardBox.y);
    const placements = (
      JSON.parse(readFileSync(join(canvasDir, "board.json"), "utf8")) as {
        placements?: Record<string, unknown>;
      }
    ).placements;
    expect(placements?.["row-big"]).toBeUndefined();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // 关掉画板后 AI 往目录里存一张图：不弹画板，按钮上记一张待检查（T11.0c）。
    writeFileSync(join(canvasDir, "shot.png"), makePng(40, 20));
    await expect(page.getByTestId("open-canvas")).toHaveAttribute(
      "aria-label",
      "Canvas: 1 to review",
    );
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByTestId("open-canvas").click();
    const shot = page.locator('button[title*="shot.png"]');
    await expect(shot).toBeVisible();
    await expect(shot.getByTestId("canvas-pending-dot")).toBeVisible();
    // 打开画板不算看过；点开看了大图才算（分页画板点一格就看大图）。
    await expect(page.getByTestId("canvas-next-pending")).toHaveText("Next to review (1)");
    await shot.click();
    await expect(page.getByTestId("canvas-review-state")).toHaveText("Seen");
    await expect(shot.getByTestId("canvas-pending-dot")).toHaveCount(0);
    // 「我再看看」改回待检查，「已看」再改回来。
    await page.getByTestId("canvas-reopen").click();
    await expect(page.getByTestId("canvas-review-state")).toHaveText("To review");
    await page.getByTestId("canvas-mark-seen").click();
    await expect(page.getByTestId("canvas-review-state")).toHaveText("Seen");
    // Esc 先关大图，再关画板。
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("canvas-viewer")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("open-canvas")).toHaveAttribute("aria-label", "Open canvas");
  } finally {
    await launched.cleanup();
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("画板分页：每页 10 张、翻页、大图跨页、换每页张数、新图不打乱正在看的页（2026-12-12）", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-canvas-pages-"));
  const canvasDir = join(projectDir, ".ffpane", "canvas");
  mkdirSync(canvasDir, { recursive: true });
  const png = makePng(32, 16);
  // 25 张，img-00 最早、img-24 最新；画板里最新的在前。
  const base = Date.parse("2026-12-01T00:00:00Z");
  const rows = Array.from({ length: 25 }, (_, index) => {
    const name = `img-${String(index).padStart(2, "0")}.png`;
    writeFileSync(join(canvasDir, name), png);
    return {
      id: `row-${index}`,
      versions: [
        { path: `.ffpane/canvas/${name}`, addedAt: new Date(base + index * 60_000).toISOString() },
      ],
    };
  });
  writeFileSync(
    join(canvasDir, "board.json"),
    `${JSON.stringify({
      v: 1,
      pages: [{ id: "page-1", title: "1", rows }],
      annotations: {},
      activePageId: "page-1",
    })}\n`,
  );
  const launched = await launchApp();
  try {
    const { page } = launched;
    await createProject(launched, projectDir, "E2E Canvas Pages");
    await page.getByRole("button", { name: /^E2E Canvas Pages/ }).click();
    await gotoRoute(page, "/workbench");
    await page.getByTestId("open-canvas").click();

    const cards = page.getByTestId("canvas-card");
    const label = page.getByTestId("canvas-page-label");
    await expect(cards).toHaveCount(10);
    await expect(label).toHaveText("Page 1 of 3");
    await expect(cards.first()).toHaveAttribute("title", /img-24\.png/);

    // 翻页。
    await page.getByTestId("canvas-next-page").click();
    await expect(label).toHaveText("Page 2 of 3");
    await expect(cards.first()).toHaveAttribute("title", /img-14\.png/);
    await page.getByTestId("canvas-next-page").click();
    await expect(cards).toHaveCount(5);
    await expect(page.getByTestId("canvas-next-page")).toBeDisabled();
    await page.getByTestId("canvas-prev-page").click();
    await expect(label).toHaveText("Page 2 of 3");

    // 大图里下一张走过这一页的最后一张，自动翻到下一页。
    await cards.last().click();
    await expect(page.getByTestId("canvas-viewer")).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(label).toHaveText("Page 3 of 3");
    await expect(page.getByTestId("canvas-viewer")).toContainText("img-04.png");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("canvas-viewer")).toHaveCount(0);

    // 不在第一页时来了新图：不插进来，只记数；点了回第一页看到它。
    await page.getByTestId("canvas-prev-page").click();
    await expect(label).toHaveText("Page 2 of 3");
    writeFileSync(join(canvasDir, "fresh.png"), png);
    await expect(page.getByTestId("canvas-new-images")).toHaveText("New images: 1");
    await expect(label).toHaveText("Page 2 of 3");
    await expect(cards.first()).toHaveAttribute("title", /img-14\.png/);
    await page.getByTestId("canvas-new-images").click();
    await expect(label).toHaveText("Page 1 of 3");
    await expect(cards.first()).toHaveAttribute("title", /fresh\.png/);

    // 换每页张数：40 张一页就只剩一页；关了再开还是 40。
    await page.getByTestId("canvas-page-size").selectOption("40");
    await expect(label).toHaveText("Page 1 of 1");
    await expect(cards).toHaveCount(26);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByTestId("open-canvas").click();
    await expect(page.getByTestId("canvas-page-size")).toHaveValue("40");
    await expect(cards).toHaveCount(26);
  } finally {
    await launched.cleanup();
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("任务清单是独立界面：编号能复制、按状态分组、筛选、点开看详情和记录、账本变了跟着变、和画板互斥（2026-12-17）", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-canvas-tasks-"));
  seedCanvas(projectDir);
  const tasksDir = join(projectDir, ".ffpane", "tasks");
  mkdirSync(join(tasksDir, "archive"), { recursive: true });
  const now = Date.now();
  const ledgerTask = (
    id: string,
    status: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id,
    title: `Task ${id}`,
    detail: "",
    acceptance: "",
    status,
    createdAt: now,
    updatedAt: now,
    createdBy: { windowId: "m1", title: "Manager", role: "manager" },
    events: [],
    ...extra,
  });
  const writeActive = (tasks: readonly Record<string, unknown>[]): void =>
    writeFileSync(join(tasksDir, "active.json"), JSON.stringify({ tasks }, null, 2));
  writeActive([
    ledgerTask("t-doing", "doing", {
      detail: "Build the camp board",
      acceptance: "Board accepts quests",
      assignee: { windowId: "w1", title: "Worker 1", role: "executor" },
      progress: `half way ${"detail ".repeat(60)}end-of-progress`,
      events: [
        { at: now - 2000, by: "Manager", to: "todo", note: "created" },
        { at: now - 1000, by: "Manager", from: "todo", to: "doing", note: "assigned to Worker 1" },
      ],
    }),
    ledgerTask("t-todo", "todo"),
    ledgerTask("t-todo-sub", "todo", { parentId: "t-todo" }),
    // 三天没动静。
    ledgerTask("t-blocked", "blocked", { updatedAt: now - 3 * 24 * 3_600_000 }),
  ]);
  writeFileSync(
    join(tasksDir, "archive", "2026-12.jsonl"),
    `${JSON.stringify(ledgerTask("t-done", "done"))}\n`,
  );
  const launched = await launchApp();
  try {
    const { page } = launched;
    await createProject(launched, projectDir, "E2E Canvas Tasks");
    await page.getByRole("button", { name: /^E2E Canvas Tasks/ }).click();
    await gotoRoute(page, "/workbench");
    // 画板里没有任务清单了。
    await page.getByTestId("open-canvas").click();
    await expect(page.getByTestId("canvas-card")).toHaveCount(2);
    await expect(page.getByTestId("task-board")).toHaveCount(0);
    // 点「任务」进任务自己的界面，画板跟着关掉。
    await page.getByTestId("open-tasks").click();
    const board = page.getByTestId("task-board");
    await expect(board).toBeVisible();
    await expect(page.getByTestId("canvas-card")).toHaveCount(0);
    await expect(page.getByTestId("task-open-count")).toHaveText("Open: 4");
    // 卡住的留在开发中，标题前挂「卡住」标记，不单独一组（2026-12-23）。老账本里的 blocked 也这样读。
    await expect(page.getByTestId("task-group-doing")).toHaveAttribute("data-count", "2");
    await expect(page.getByTestId("task-group-doing")).toContainText("Worker 1");
    await expect(page.getByTestId("task-group-doing")).toContainText("half way");
    await expect(page.getByTestId("task-group-doing")).toContainText("Task t-blocked");
    await expect(page.getByTestId("task-group-stuck")).toHaveCount(0);
    await expect(page.getByTestId("task-blocked")).toHaveCount(1);
    // 子任务挂在同组的父任务下面。
    const todoItems = page.getByTestId("task-group-todo").getByTestId("task-item");
    await expect(todoItems.nth(0)).toHaveAttribute("data-task-id", "t-todo");
    await expect(todoItems.nth(1)).toHaveAttribute("data-task-id", "t-todo-sub");
    await expect(todoItems.nth(1)).toHaveAttribute("data-depth", "1");
    // 每条写出任务 ID，点一下复制。
    await expect(todoItems.nth(0).getByTestId("task-id")).toHaveText("t-todo");
    await launched.app.evaluate(({ clipboard }) => clipboard.writeText(""));
    await page
      .getByTestId("task-item")
      .and(page.locator('[data-task-id="t-blocked"]'))
      .getByTestId("task-id")
      .click();
    await expect
      .poll(() => launched.app.evaluate(({ clipboard }) => clipboard.readText()))
      .toBe("t-blocked");
    // 没完成又两天没动静的标出来；刚更新的写「刚刚」。
    const blocked = page.getByTestId("task-item").and(page.locator('[data-task-id="t-blocked"]'));
    await expect(blocked).toHaveAttribute("data-stale", "true");
    await expect(blocked.getByTestId("task-age")).toHaveText("No update · 3 d ago");
    await expect(todoItems.nth(0).getByTestId("task-age")).toHaveText("just now");
    // 状态写中文名（这里是英文界面）。
    await expect(blocked.getByTestId("task-status")).toHaveText("In development");
    await expect(blocked.getByTestId("task-blocked")).toHaveText("Blocked");
    // 点一行在右边看详情：任务说明、验收、完整执行情况、记录（新的在前）。Esc 先关详情。
    const doingRow = page.getByTestId("task-item").and(page.locator('[data-task-id="t-doing"]'));
    await doingRow.getByTestId("task-title").click();
    const detail = page.getByTestId("task-detail");
    await expect(detail).toHaveAttribute("data-task-id", "t-doing");
    await expect(detail.getByTestId("task-detail-body")).toHaveText("Build the camp board");
    await expect(detail.getByTestId("task-detail-acceptance")).toHaveText("Board accepts quests");
    await expect(detail.getByTestId("task-detail-progress")).toContainText("end-of-progress");
    const events = detail.getByTestId("task-detail-event");
    await expect(events).toHaveCount(2);
    await expect(events.nth(0)).toContainText("assigned to Worker 1");
    await expect(events.nth(0)).toContainText("To do → In development");
    await page.keyboard.press("Escape");
    await expect(detail).toHaveCount(0);
    await expect(board).toBeVisible();
    await expect(page.getByTestId("task-group-review")).toHaveCount(0);
    // 搜编号或标题；按类型筛（老编号没有类型，筛 BUG 就没有）。
    await page.getByTestId("task-search").fill("T-BLOCKED");
    await expect(page.getByTestId("task-item")).toHaveCount(1);
    await page.getByTestId("task-search").fill("");
    await page.getByTestId("task-type-filter").selectOption("BUG");
    await expect(page.getByTestId("task-no-match")).toBeVisible();
    await page.getByTestId("task-type-filter").selectOption("");
    // 已完成默认折起来，点开才看到。
    const done = page.getByTestId("task-group-done");
    await expect(done).toHaveAttribute("data-count", "1");
    await expect(done.getByTestId("task-item")).toHaveCount(0);
    await page.getByTestId("task-group-toggle-done").click();
    await expect(done.getByTestId("task-item")).toHaveText(/Task t-done/);

    // 账本变了（执行者交了检查、管理者又排了一条），不用关清单，跟着变。
    writeActive([
      ledgerTask("t-doing", "submitted", { updatedAt: now + 1000 }),
      ledgerTask("t-todo", "todo"),
      ledgerTask("t-todo-sub", "todo", { parentId: "t-todo" }),
      ledgerTask("t-blocked", "blocked"),
      ledgerTask("t-new", "todo", { updatedAt: now + 2000 }),
    ]);
    await expect(page.getByTestId("task-group-review")).toContainText("Task t-doing");
    await expect(page.getByTestId("task-group-doing")).toHaveAttribute("data-count", "1");
    await expect(page.getByTestId("task-group-doing")).toContainText("Task t-blocked");
    await expect(page.getByTestId("task-group-todo")).toHaveAttribute("data-count", "3");
    await expect(
      page.getByTestId("task-group-todo").getByTestId("task-item").first(),
    ).toHaveAttribute("data-task-id", "t-new");

    // Esc 关掉；开画板时任务清单不在。
    await page.keyboard.press("Escape");
    await expect(board).toHaveCount(0);
    await page.getByTestId("open-tasks").click();
    await expect(board).toBeVisible();
    await page.getByTestId("open-canvas").click();
    await expect(board).toHaveCount(0);
    await expect(page.getByTestId("canvas-card")).toHaveCount(2);
  } finally {
    await launched.cleanup();
    rmSync(projectDir, { recursive: true, force: true });
  }
});
