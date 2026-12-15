/**
 * 远程主机第三期（docs/远程主机开发计划.md R3）：A 的 AI 窗口经工作台工具在 B 上干活。
 * 同一台电脑开两个 FF-pane（各自临时数据目录），B 开放项目，A 配对并挂成远程工作区（经 IPC 快速准备，界面流程另有 remote-pairing.spec）。
 * A 里开一个假 Claude 窗口（可改+跑命令），它调 ffpane_remote_view / ffpane_remote：列工作区、在 B 的会话里跑命令、写文件、读回来、越出项目被拒。
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

/**
 * B 上装没装 Claude 的 Windows 沙盒（GitHub 的机器上没装）。可改+跑命令的窗口在 B 上的命令要进沙盒，
 * 没装时应当拒绝、说清楚沙盒用不了，不能悄悄放到沙盒外面跑。
 */
function sandboxReady(): boolean {
  if (process.platform !== "win32") {
    return false;
  }
  const exe = join(
    dirname(fileURLToPath(import.meta.url)),
    "../../../../node_modules/@anthropic-ai/sandbox-runtime/vendor/srt-win/x64/srt-win.exe",
  );
  if (!existsSync(exe)) {
    return false;
  }
  const status = spawnSync(exe, ["user", "status"], { encoding: "utf8", timeout: 20_000 });
  return /"setup_version":3/.test(status.stdout ?? "") && /"exists":true/.test(status.stdout ?? "");
}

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

function invoke(page: Page, channel: string, req?: unknown): Promise<unknown> {
  return page.evaluate(
    // biome-ignore lint/suspicious/noExplicitAny: E2E
    ([c, r]) => (window as any).ffpane.invoke(c, r),
    [channel, req] as const,
  );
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

test("A 的 AI 窗口用 ffpane_remote 在 B 上跑命令、写文件、读回来；越出项目被拒", async () => {
  test.setTimeout(180_000);
  const discoveryPort = String(await freePort("udp"));
  const sshPort = await freePort();
  const fakeBinDir = e2eTempDir("ffpane-e2e-remote-ai-bin-");
  seedFakeClaude(fakeBinDir);
  const hostApp = await launchApp({ extraEnv: { FF_PANE_REMOTE_DISCOVERY_PORT: discoveryPort } });
  const clientApp = await launchApp({
    pathPrepend: fakeBinDir,
    extraEnv: { FF_PANE_REMOTE_DISCOVERY_PORT: discoveryPort, FFPANE_WB_SCRIPT: "remote" },
  });
  try {
    const b = hostApp.page;
    const a = clientApp.page;
    const bDir = e2eTempDir("ffpane-e2e-remote-ai-b-");
    const bProject = await createProject(hostApp, bDir, "B Server");
    const aProject = await createProject(
      clientApp,
      e2eTempDir("ffpane-e2e-remote-ai-a-"),
      "A Game",
    );

    // ---- B：允许连接、开放项目（上限全放开，测试不依赖本机装沙盒）、生成配对码 ----
    await invoke(b, "remote:set-port", { port: sshPort });
    await invoke(b, "remote:set-enabled", { enabled: true });
    await invoke(b, "remote:share-set", {
      projectId: bProject,
      maxPermission: "yolo",
      shell: process.platform === "win32" ? "powershell" : "bash",
    });
    await invoke(b, "remote:pairing-create", { projectIds: [bProject] });
    const hostView = (await invoke(b, "remote:host-view")) as { pairing?: { code: string } };
    const code = hostView.pairing?.code ?? "";
    expect(code).toMatch(/^\d{6}$/);

    // ---- A：核对指纹、配对、挂工作区 ----
    const probe = (await invoke(a, "remote:probe", { host: "127.0.0.1", port: sshPort })) as {
      ok: boolean;
      hostKey: string;
    };
    expect(probe.ok).toBe(true);
    const paired = (await invoke(a, "remote:pair", {
      host: "127.0.0.1",
      port: sshPort,
      code,
      hostKey: probe.hostKey,
    })) as {
      ok: boolean;
      error?: string;
      client: { devices: { deviceId: string }[] };
    };
    expect(paired.error).toBeUndefined();
    const deviceId = paired.client.devices[0]?.deviceId ?? "";
    const mounted = (await invoke(a, "remote:workspace-add", {
      projectId: aProject,
      deviceId,
      remoteProjectId: bProject,
      label: "backend",
    })) as { ok: boolean };
    expect(mounted.ok).toBe(true);

    // ---- A：开一个假 Claude 窗口（可改+跑命令），它自己调远程工具 ----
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
    await expect(a.getByTestId("workbench-new-window-dialog")).toBeVisible();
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
      .toContain("FFPANE_REMOTE_DONE=1");
    const replay = await readReplayForWindow(a, windowId);
    expect(replay).toContain("FFPANE_REMOTE_WS=ok");
    if (sandboxReady()) {
      expect(replay).toContain("FFPANE_REMOTE_SHELL=ok");
    } else {
      expect(replay).toMatch(/FFPANE_REMOTE_SHELL=bad:[^\n]*沙盒/);
    }
    expect(replay).toContain("FFPANE_REMOTE_WRITE=ok");
    expect(replay).toContain("FFPANE_REMOTE_READ=ok");
    expect(replay).toContain("FFPANE_REMOTE_ESCAPE=denied");
    expect(readFileSync(join(bDir, "from-a", "hello.txt"), "utf8")).toBe("AI wrote this");
    expect(existsSync(join(dirname(bDir), "evil.txt"))).toBe(false);

    // 工作台标题栏有「远程」小标；B 那边看得到 A 的 AI 跑过的命令
    await expect(a.getByTestId("remote-sessions-badge")).toBeVisible({ timeout: 10_000 });
    const sessions = (await invoke(b, "remote:host-sessions", { after: 0 })) as {
      events: { kind: string; text: string; who?: string }[];
    };
    // 沙盒用不了时命令根本没进会话，B 那边没有这条
    expect(sessions.events.some((e) => e.kind === "cmd" && e.text.includes("AI_"))).toBe(
      sandboxReady(),
    );
  } finally {
    await clientApp.cleanup();
    await hostApp.cleanup();
  }
});
