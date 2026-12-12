/**
 * 远程主机第一期（docs/远程主机开发计划.md R1）：同一台电脑开两个 FF-pane，一个当 B、一个当 A，走本机地址。
 * B：打开「允许别的电脑连接」、开放一个项目、生成配对码；
 * A：在局域网里找到 B、核对指纹、填码配对、把 B 开放的项目挂到本机项目上；
 * B 移除 A 之后，A 再连就被拒。
 * 各自的数据目录都是临时的，端口用随机的高端口，不碰真实数据。
 */

import { expect, type Page, test } from "@playwright/test";
import {
  e2eTempDir,
  freePort,
  gotoRoute,
  type LaunchedApp,
  launchApp,
  removeE2eTempDirs,
} from "./_launch";

test.describe.configure({ mode: "serial" });

let discoveryPort = "";
let sshPort = "";
let hostApp: LaunchedApp;
let clientApp: LaunchedApp;

async function createProject(app: LaunchedApp, dir: string, name: string): Promise<void> {
  await app.app.evaluate(async ({ dialog }, path) => {
    // biome-ignore lint/suspicious/noExplicitAny: E2E 打桩
    (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, dir);
  const page = app.page;
  await gotoRoute(page, "/projects");
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByRole("button", { name: /Choose directory/i }).click();
  await expect(page.locator("#create-project-path")).toHaveValue(dir);
  await page.locator("#create-project-name").fill(name);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("button", { name: new RegExp(`^${name}`) })).toBeVisible();
}

async function openRemoteSettings(page: Page): Promise<void> {
  await gotoRoute(page, "/settings?group=remote");
  await expect(page.getByTestId("settings-remote")).toBeVisible();
}

test.beforeAll(async () => {
  discoveryPort = String(await freePort("udp"));
  sshPort = String(await freePort());
  const env = { FF_PANE_REMOTE_DISCOVERY_PORT: discoveryPort };
  hostApp = await launchApp({ extraEnv: env });
  clientApp = await launchApp({ extraEnv: env });
  await createProject(hostApp, e2eTempDir("ffpane-e2e-remote-b-"), "B Backend");
  await createProject(clientApp, e2eTempDir("ffpane-e2e-remote-a-"), "A Game");
});

test.afterAll(async () => {
  await clientApp?.cleanup();
  await hostApp?.cleanup();
  removeE2eTempDirs();
});

test("B 允许连接、开放项目、生成配对码；A 找到 B、核对指纹、配对、挂工作区；B 移除后 A 连不上", async () => {
  const b = hostApp.page;
  const a = clientApp.page;

  // ---- B ----
  await openRemoteSettings(b);
  const portInput = b.getByTestId("remote-host-port");
  await portInput.fill(sshPort);
  await portInput.blur();
  await expect(b.getByTestId("remote-host-port")).toHaveValue(sshPort);
  await b.getByTestId("remote-host-enabled").check();
  await expect(b.getByTestId("remote-host-listening")).toContainText(sshPort);
  await b.getByTestId("remote-share-pick").selectOption({ label: "B Backend" });
  await b.getByTestId("remote-share-add").click();
  const shareRow = b.locator('[data-testid^="remote-share-"][data-testid$="-permission"]');
  await expect(shareRow).toHaveValue("edit-exec");
  await b.locator('[data-testid^="remote-pairing-pick-"]').check();
  await b.getByTestId("remote-pairing-create").click();
  const code = (await b.getByTestId("remote-pairing-code").textContent())?.trim() ?? "";
  expect(code).toMatch(/^\d{6}$/);
  // 码 30 秒自动换，旁边倒数到换码
  await expect(b.getByTestId("remote-pairing-status")).toContainText(/New code in \d+ s/);
  const bFingerprint = (await b.getByTestId("remote-host-fingerprint").textContent()) ?? "";
  const bShort = /([A-Za-z0-9+/]{8})/.exec(bFingerprint.replace(/^.*?(\S+)$/, "$1"))?.[1] ?? "";
  expect(bShort).toHaveLength(8);

  // ---- A ----
  await openRemoteSettings(a);
  await a.getByTestId("remote-discover").click();
  const found = a.getByTestId("remote-found").first();
  await expect(found).toBeVisible({ timeout: 10_000 });
  await found.getByRole("button", { name: "Use this" }).click();
  await expect(a.getByTestId("remote-add-confirm")).toContainText(bShort);
  await a.getByTestId("remote-add-code").fill(code);
  await a.getByTestId("remote-add-pair").click();
  const device = a.locator('[data-testid^="remote-device-"][data-testid$="-state"]');
  await expect(device).toHaveText("Online", { timeout: 15_000 });
  const share = a.locator('[data-testid^="remote-device-share-"]');
  await expect(share).toContainText("B Backend");

  // 挂到 A 的项目上
  await a.locator('[data-testid^="remote-mount-project-"]').selectOption({ label: "A Game" });
  await a.locator('[data-testid^="remote-mount-label-"]').fill("backend");
  await a.locator('[data-testid^="remote-mount-add-"]').click();
  await expect(a.getByTestId("remote-workspace-backend")).toContainText("A Game");
  // 一对一：连上以后这个远程项目不再给别的项目连，写着连在哪
  await expect(
    a.locator('[data-testid^="remote-device-share-"][data-testid$="-mounted"]'),
  ).toContainText(`is connected to this computer's "A Game"`);

  // ---- B 看到 A，并且码已作废 ----
  await expect(b.getByTestId("remote-pairing-code")).toHaveCount(0, { timeout: 10_000 });
  // 一对一：这个项目已经给了 A，再配对时不能再选
  await expect(b.locator('[data-testid^="remote-pairing-pick-"]')).toBeDisabled();
  await expect(b.getByTestId("remote-pairing")).toContainText("(given to");
  const peer = b.locator('[data-testid^="remote-peer-"]').first();
  await expect(peer).toContainText("Online", { timeout: 10_000 });

  // ---- 远程会话：A 的人敲命令，B 实时看到（上限改成全放开，不依赖本机装沙盒；沙盒另有单测） ----
  await shareRow.selectOption("yolo");
  await expect(shareRow).toHaveValue("yolo");
  await a.getByTestId("remote-open-sessions").click();
  await a.getByTestId("remote-tab-outgoing").click();
  const aTranscript = a.getByTestId("remote-outgoing-transcript");
  await a.getByTestId("remote-client-input").fill('Write-Output ("REMOTE_" + 6*7)');
  await a.getByTestId("remote-client-send").click();
  await expect(aTranscript).toContainText("REMOTE_42", { timeout: 30_000 });
  await b.getByTestId("remote-open-sessions").click();
  const bTranscript = b.getByTestId("remote-incoming-transcript");
  await expect(bTranscript).toContainText("REMOTE_42", { timeout: 10_000 });

  // B 的主人接管：确认后能敲，A 被暂停；交还后 A 恢复
  await b.getByTestId("remote-manual-on").click();
  await b.getByRole("button", { name: "I want to type" }).last().click();
  await b.getByTestId("remote-owner-input").fill('Write-Output "OWNER_TYPED"');
  await b.getByTestId("remote-owner-input").press("Enter");
  await expect(bTranscript).toContainText("OWNER_TYPED", { timeout: 30_000 });
  await expect(aTranscript).toContainText("OWNER_TYPED", { timeout: 10_000 });
  await a.getByTestId("remote-client-input").fill('Write-Output "BLOCKED"');
  await a.getByTestId("remote-client-send").click();
  await expect(a.getByText(/手动操作/)).toBeVisible({ timeout: 10_000 });
  await b.getByTestId("remote-manual-off").click();
  await a.getByTestId("remote-client-input").fill('Write-Output "AGAIN_OK"');
  await a.getByTestId("remote-client-send").click();
  await expect(aTranscript).toContainText("AGAIN_OK", { timeout: 30_000 });
  await expect(aTranscript).not.toContainText("BLOCKED\n");
  await a.keyboard.press("Escape");
  await b.keyboard.press("Escape");

  // ---- B 移除 A：A 刷新后被拒 ----
  await b.locator('[data-testid^="remote-peer-"][data-testid$="-remove"]').click();
  await b.getByRole("button", { name: "Remove", exact: true }).last().click();
  await expect(b.getByText("No computer has paired yet.")).toBeVisible();
  await a.getByTestId("remote-devices-refresh").click();
  await expect(device).toHaveText(/Denied|Offline/, { timeout: 15_000 });

  // 两边都记了审计
  await b.getByTestId("remote-audit").getByRole("button", { name: "Refresh" }).click();
  await a.getByTestId("remote-audit").getByRole("button", { name: "Refresh" }).click();
  await expect(a.getByTestId("remote-audit-list")).toContainText("pair");
});
