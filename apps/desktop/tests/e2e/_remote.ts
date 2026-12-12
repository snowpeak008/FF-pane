/**
 * 远程主机 e2e 共用：开两个 FF-pane（一个当 B、一个当 A），B 开放项目（全放开上限），
 * A 在局域网里找到 B、配对、把 B 的项目挂成工作区「feat」。
 */

import { expect, type Page } from "@playwright/test";
import {
  e2eTempDir,
  freePort,
  gotoRoute,
  type LaunchedApp,
  type LaunchOptions,
  launchApp,
} from "./_launch";

export async function createProject(app: LaunchedApp, dir: string, name: string): Promise<void> {
  await app.app.evaluate(async ({ dialog }, path) => {
    // biome-ignore lint/suspicious/noExplicitAny: E2E 打桩
    (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, dir);
  await gotoRoute(app.page, "/projects");
  await app.page.getByRole("button", { name: "New project" }).click();
  await app.page.getByRole("button", { name: /Choose directory/i }).click();
  await app.page.locator("#create-project-name").fill(name);
  await app.page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(app.page.getByRole("button", { name: new RegExp(`^${name}`) })).toBeVisible();
}

export interface PairedApps {
  readonly hostApp: LaunchedApp;
  readonly clientApp: LaunchedApp;
  readonly a: Page;
  readonly b: Page;
  readonly cleanup: () => Promise<void>;
  /** A、B 各自项目的目录。 */
  readonly aDir: string;
  readonly bDir: string;
}

export async function pairedPair(
  options: { readonly host?: LaunchOptions; readonly client?: LaunchOptions } = {},
): Promise<PairedApps> {
  const discoveryPort = String(await freePort("udp"));
  const withPort = (o: LaunchOptions | undefined): LaunchOptions => ({
    ...o,
    extraEnv: { FF_PANE_REMOTE_DISCOVERY_PORT: discoveryPort, ...o?.extraEnv },
  });
  const hostApp = await launchApp(withPort(options.host));
  const clientApp = await launchApp(withPort(options.client));
  const cleanup = async (): Promise<void> => {
    await clientApp.cleanup();
    await hostApp.cleanup();
  };
  try {
    const b = hostApp.page;
    const a = clientApp.page;
    const bDir = e2eTempDir("ffpane-e2e-pair-b-");
    const aDir = e2eTempDir("ffpane-e2e-pair-a-");
    await createProject(hostApp, bDir, "B Feat");
    await createProject(clientApp, aDir, "A Feat");

    await gotoRoute(b, "/settings?group=remote");
    const sshPort = String(await freePort());
    await b.getByTestId("remote-host-port").fill(sshPort);
    await b.getByTestId("remote-host-port").blur();
    await expect(b.getByTestId("remote-host-port")).toHaveValue(sshPort);
    await b.getByTestId("remote-host-enabled").check();
    await expect(b.getByTestId("remote-host-listening")).toBeVisible();
    await b.getByTestId("remote-share-pick").selectOption({ label: "B Feat" });
    await b.getByTestId("remote-share-add").click();
    await b
      .locator('[data-testid^="remote-share-"][data-testid$="-permission"]')
      .selectOption("yolo");
    await b.locator('[data-testid^="remote-pairing-pick-"]').check();
    await b.getByTestId("remote-pairing-create").click();
    const code = (await b.getByTestId("remote-pairing-code").textContent())?.trim() ?? "";

    await gotoRoute(a, "/settings?group=remote");
    await a.getByTestId("remote-discover").click();
    await a.getByTestId("remote-found").first().getByRole("button", { name: "Use this" }).click();
    await a.getByTestId("remote-add-code").fill(code);
    await a.getByTestId("remote-add-pair").click();
    await expect(a.locator('[data-testid^="remote-device-"][data-testid$="-state"]')).toHaveText(
      "Online",
      { timeout: 15_000 },
    );
    await a.locator('[data-testid^="remote-mount-project-"]').selectOption({ label: "A Feat" });
    await a.locator('[data-testid^="remote-mount-label-"]').fill("feat");
    await a.locator('[data-testid^="remote-mount-add-"]').click();
    await expect(a.getByTestId("remote-workspace-feat")).toBeVisible();
    return { hostApp, clientApp, a, b, cleanup, aDir, bDir };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** A 在会话窗口里跑一条命令，等输出出现。 */
export async function runOnRemote(a: Page, command: string, expected: string): Promise<void> {
  await a.getByTestId("remote-open-sessions").click();
  await a.getByTestId("remote-tab-outgoing").click();
  await a.getByTestId("remote-client-input").fill(command);
  await a.getByTestId("remote-client-send").click();
  await expect(a.getByTestId("remote-outgoing-transcript")).toContainText(expected, {
    timeout: 30_000,
  });
  await a.keyboard.press("Escape");
}
