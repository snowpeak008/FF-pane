/**
 * 七-2 第 1 步（docs/远程多平台与联机方式计划.md §8、§4.5）：传文件和 B 的「传文件」开关。
 * 两个 FF-pane（各自临时数据目录）配对、挂上工作区（经 IPC 快速准备）。A 的假 Claude 窗口先发被拒（开关默认关）；
 * A 的人在设置里点「请求打开」，B 的远程设置里出现请求（不弹窗），B 的主人点「打开」；
 * AI 再发一个目录：进 B 的收件区、放进 B 项目；两边的「传输」一栏都看得到。
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { writePosixCliShim } from "./_fake-cli";
import {
  e2eTempDir,
  freePort,
  gotoRoute,
  type LaunchedApp,
  launchApp,
  removeE2eTempDirs,
} from "./_launch";

test.afterEach(removeE2eTempDirs);

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fake-workbench-cli.js");

function seedFakeClaude(dir: string): void {
  const bin = join(dir, "node_modules", "claude", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude.js"), readFileSync(fixture));
  writeFileSync(
    join(dir, "claude.cmd"),
    [
      "@ECHO off",
      "SETLOCAL",
      "CALL :find_dp0",
      'IF EXIST "%dp0%\\node.exe" ( SET "_prog=%dp0%\\node.exe" ) ELSE ( SET "_prog=node" )',
      'endLocal & "%_prog%"  "%dp0%\\node_modules\\claude\\bin\\claude.js" %*',
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      "",
    ].join("\r\n"),
    "utf8",
  );
  writePosixCliShim(dir, "claude");
}

function invoke(page: Page, channel: string, req?: unknown): Promise<unknown> {
  return page.evaluate(
    // biome-ignore lint/suspicious/noExplicitAny: E2E
    ([c, r]) => (window as any).ffpane.invoke(c, r),
    [channel, req] as const,
  );
}

async function createProject(app: LaunchedApp, dir: string, name: string): Promise<string> {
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
  const projects = (await invoke(page, "projects:list")) as { id: string; name: string }[];
  const found = projects.find((p) => p.name === name);
  if (found === undefined) {
    throw new Error("项目没建出来");
  }
  return found.id;
}

async function readReplayForWindow(page: Page, windowId: string): Promise<string> {
  return page.evaluate(async (wid) => {
    const host = document.querySelector(`[data-window-id="${wid}"]`);
    const id = host?.querySelector('[data-testid="terminal-id"]')?.textContent?.trim();
    if (id === undefined || id.length === 0) {
      return "";
    }
    // biome-ignore lint/suspicious/noExplicitAny: E2E
    const replay = await (window as any).ffpane.invoke("terminal:get-replay", { id });
    return typeof replay?.data === "string" ? replay.data : "";
  }, windowId);
}

test("传文件：开关关着被拒、A 请求打开、B 在面板里打开；AI 发目录进收件区、放进项目，两边传输栏看得到", async () => {
  test.setTimeout(240_000);
  const discoveryPort = String(await freePort("udp"));
  const sshPort = await freePort();
  const fakeBinDir = e2eTempDir("ffpane-e2e-xfer-bin-");
  seedFakeClaude(fakeBinDir);
  const hostApp = await launchApp({ extraEnv: { FF_PANE_REMOTE_DISCOVERY_PORT: discoveryPort } });
  const clientApp = await launchApp({
    pathPrepend: fakeBinDir,
    extraEnv: { FF_PANE_REMOTE_DISCOVERY_PORT: discoveryPort, FFPANE_WB_SCRIPT: "remote-transfer" },
  });
  try {
    const b = hostApp.page;
    const a = clientApp.page;
    const bDir = e2eTempDir("ffpane-e2e-xfer-b-");
    writeFileSync(join(bDir, "keep.txt"), "B original");
    const aDir = e2eTempDir("ffpane-e2e-xfer-a-");
    mkdirSync(join(aDir, "art"));
    const texture = Buffer.alloc(3 * 1024 * 1024 + 123, 7);
    writeFileSync(join(aDir, "art", "sea.png"), texture);
    writeFileSync(join(aDir, "art", "sea.meta"), "meta");
    const bProject = await createProject(hostApp, bDir, "B Server");
    const aProject = await createProject(clientApp, aDir, "A Game");

    await invoke(b, "remote:set-port", { port: sshPort });
    await invoke(b, "remote:set-enabled", { enabled: true });
    await invoke(b, "remote:share-set", {
      projectId: bProject,
      maxPermission: "edit-exec",
      shell: process.platform === "win32" ? "powershell" : "bash",
    });
    await invoke(b, "remote:pairing-create", { projectIds: [bProject] });
    const hostView = (await invoke(b, "remote:host-view")) as { pairing?: { code: string } };
    const probe = (await invoke(a, "remote:probe", { host: "127.0.0.1", port: sshPort })) as {
      hostKey: string;
    };
    const paired = (await invoke(a, "remote:pair", {
      host: "127.0.0.1",
      port: sshPort,
      code: hostView.pairing?.code ?? "",
      hostKey: probe.hostKey,
    })) as { client: { devices: { deviceId: string }[] } };
    const deviceId = paired.client.devices[0]?.deviceId ?? "";
    await invoke(a, "remote:workspace-add", {
      projectId: aProject,
      deviceId,
      remoteProjectId: bProject,
      label: "server",
    });

    // ---- A 的假 Claude 窗口（可改+跑命令）：先发，开关关着被拒 ----
    await a.getByRole("button", { name: /^A Game/ }).click();
    await a.evaluate(async () => {
      const call = (channel: string, req?: unknown) =>
        // biome-ignore lint/suspicious/noExplicitAny: E2E
        (window as any).ffpane.invoke(channel, req);
      const provider = await call("providers:create", {
        draft: {
          name: "Local Claude",
          templateId: "local-login",
          models: [{ id: "sonnet", label: "Sonnet", kind: "chat" }],
          defaultModelId: "sonnet",
          enabled: true,
        },
      });
      await call("profiles:create", {
        draft: {
          name: "Claude WB",
          runtime: "claude-code",
          providerId: provider.id,
          defaultRole: "worker",
          permissionPreset: {
            readPaths: ["**"],
            writePaths: ["**"],
            shell: "allowed",
            network: false,
            dangerousOpsRequireApproval: true,
          },
          connectionMode: "local_cli",
          model: "sonnet",
          reasoningEffort: "medium",
        },
      });
    });
    await gotoRoute(a, "/workbench");
    await a.getByTestId("workbench-new-tab").click();
    await a.getByTestId("workbench-new-kind-claude").click();
    await expect(a.getByTestId("workbench-new-permission-edit-exec")).toBeVisible({
      timeout: 10_000,
    });
    await a.getByTestId("workbench-new-permission-edit-exec").click();
    await expect(a.getByTestId("workbench-new-confirm")).toBeEnabled({ timeout: 15_000 });
    await a.getByTestId("workbench-new-confirm").click();
    const win = a.getByTestId("workbench-window").first();
    await expect(win).toBeVisible();
    const windowId = (await win.getAttribute("data-window-id")) ?? "";
    await expect
      .poll(async () => readReplayForWindow(a, windowId), { timeout: 90_000 })
      .toContain("FFPANE_XFER_OFF=");
    expect(await readReplayForWindow(a, windowId)).toContain("FFPANE_XFER_OFF=ok");

    // ---- A 的人在设置里看到对方没开，点「请求打开」 ----
    await gotoRoute(a, "/settings?group=remote");
    const line = a.getByTestId(`remote-device-${deviceId}-switch-transfer`);
    await expect(line).toHaveAttribute("data-on", "false", { timeout: 15_000 });
    await a.getByTestId(`remote-device-${deviceId}-switch-transfer-request`).click();
    await expect(a.getByTestId(`remote-device-${deviceId}-switch-transfer-request`)).toHaveText(
      "Asked; waiting for the owner",
    );

    // ---- B 的远程设置里出现请求（不弹窗）；B 的主人点「打开」 ----
    await gotoRoute(b, "/settings?group=remote");
    const peer = b.locator('[data-testid^="remote-peer-"][data-testid$="-switches"]');
    const request = peer.locator('[data-testid$="-request-transfer"]');
    await expect(request).toBeVisible({ timeout: 15_000 });
    await expect(request).toContainText('turn on "File transfer"');
    await request.locator('[data-testid$="-request-transfer-allow"]').click();
    await expect(peer.locator('[data-testid$="-switch-transfer"]')).toBeChecked();
    await expect(request).toHaveCount(0);

    // ---- AI 重试：发进 B 的收件区、放进项目 ----
    await gotoRoute(a, "/workbench");
    await expect
      .poll(async () => readReplayForWindow(a, windowId), { timeout: 120_000 })
      .toContain("FFPANE_XFER_DONE=1");
    const replay = await readReplayForWindow(a, windowId);
    expect(replay).toMatch(/FFPANE_XFER_STARTED=t-/);
    expect(replay).toContain("FFPANE_XFER_ARRIVED=ok");
    expect(replay).toContain("FFPANE_XFER_PLACED=ok");
    expect(readFileSync(join(bDir, "Assets", "art", "sea.png")).equals(texture)).toBe(true);
    expect(readFileSync(join(bDir, "Assets", "art", "sea.meta"), "utf8")).toBe("meta");
    expect(readFileSync(join(bDir, "keep.txt"), "utf8")).toBe("B original");

    // ---- 两边的「传输」一栏 ----
    await a.getByTestId("remote-sessions-badge").click();
    await a.getByTestId("remote-tab-transfers").click();
    const mine = a.getByTestId("remote-transfer").first();
    await expect(mine).toHaveAttribute("data-status", "placed");
    await expect(mine).toContainText("Placed in project");
    await expect(mine).toContainText("art");
    await a.keyboard.press("Escape");
    await expect(a.getByTestId("remote-transfers")).toHaveCount(0);

    await gotoRoute(b, "/settings?group=remote");
    await b.getByTestId("remote-open-sessions").click();
    await b.getByTestId("remote-tab-transfers").click();
    const incoming = b.getByTestId("remote-inbox").first();
    await expect(incoming).toHaveAttribute("data-status", "placed");
    await expect(incoming).toContainText("B Server");
  } finally {
    await clientApp.cleanup();
    await hostApp.cleanup();
  }
});
