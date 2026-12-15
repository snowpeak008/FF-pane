/**
 * 七-2 第 2 步（docs/远程多平台与联机方式计划.md §9.2）：做法。
 * B 的主人在远程设置里从模板加一个做法（程序换成一个小 Node 脚本代替 Unity）、保存；
 * A 的假 Claude 窗口看做法、没登记的跑不了、按做法跑并拿到结果；B 的做法窗口里看得到跑过的这次。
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

test("做法：B 从模板登记、A 的 AI 只能按登记的做法跑、拿到结果，B 看得到跑过的", async () => {
  test.setTimeout(240_000);
  const discoveryPort = String(await freePort("udp"));
  const sshPort = await freePort();
  const fakeBinDir = e2eTempDir("ffpane-e2e-recipe-bin-");
  seedFakeClaude(fakeBinDir);
  const hostApp = await launchApp({ extraEnv: { FF_PANE_REMOTE_DISCOVERY_PORT: discoveryPort } });
  const clientApp = await launchApp({
    pathPrepend: fakeBinDir,
    extraEnv: { FF_PANE_REMOTE_DISCOVERY_PORT: discoveryPort, FFPANE_WB_SCRIPT: "remote-recipe" },
  });
  try {
    const b = hostApp.page;
    const a = clientApp.page;
    const bDir = e2eTempDir("ffpane-e2e-recipe-b-");
    const toolDir = e2eTempDir("ffpane-e2e-recipe-tool-");
    const fakeUnity = join(toolDir, "fake-unity.js");
    const slowUnity = join(toolDir, "slow-unity.js");
    writeFileSync(slowUnity, "setTimeout(() => {}, 600000);");
    writeFileSync(
      fakeUnity,
      [
        "const args = process.argv.slice(2);",
        "const i = args.indexOf('-testFilter');",
        "require('node:fs').writeFileSync(require('node:path').join(args[0], 'results.xml'), '<ok/>');",
        "console.log('RECIPE_RAN ' + (i < 0 ? '' : args[i + 1]));",
      ].join("\n"),
    );
    const bProject = await createProject(hostApp, bDir, "B Server");
    const aDir = e2eTempDir("ffpane-e2e-recipe-a-");
    const aProject = await createProject(clientApp, aDir, "A Game");

    await invoke(b, "remote:set-port", { port: sshPort });
    await invoke(b, "remote:set-enabled", { enabled: true });
    await invoke(b, "remote:share-set", {
      projectId: bProject,
      maxPermission: "edit-exec",
      shell: process.platform === "win32" ? "powershell" : "bash",
    });

    // ---- B 的主人：从模板加做法，程序换成本机的，保存 ----
    await gotoRoute(b, "/settings?group=remote");
    await b.getByTestId(`remote-share-${bProject}-recipes`).click();
    const dialog = b.getByTestId("remote-recipes");
    await dialog.getByTestId("remote-recipe-template").selectOption("unity-editmode-tests");
    const form = dialog.getByTestId("remote-recipe-form");
    await form.getByTestId("remote-recipe-name").fill("E2E Tests");
    // 模板里的程序路径是占位的：不换不能存
    await form.getByTestId("remote-recipe-save").click();
    await expect(form).toBeVisible();
    await form.getByTestId("remote-recipe-program").fill(process.execPath);
    await form.getByTestId("remote-recipe-args").fill(`${fakeUnity}\n{任务目录}`);
    await form.getByTestId("remote-recipe-max").fill("5");
    await form.getByTestId("remote-recipe-save").click();
    await expect(dialog.getByTestId("remote-recipe")).toContainText("E2E Tests");
    await b.keyboard.press("Escape");
    await expect(b.getByTestId(`remote-share-${bProject}-recipes`)).toContainText("(1)");

    // 第二个做法：跑很久（测关窗口）
    const saved = (await invoke(b, "remote:recipe-save", {
      projectId: bProject,
      recipe: {
        id: "r-e2e-long",
        name: "E2E Long",
        program: process.execPath,
        args: [slowUnity],
        params: [],
        maxMinutes: 10,
        protectedDirs: [],
        // 十二：AI 能截的窗口（e2e 里 B 用假窗口，有一个像 Unity 编辑器）
        captureWindow: "- Unity",
      },
    })) as { ok: boolean; error?: string };
    expect(saved.error).toBeUndefined();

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
    await invoke(a, "remote:workspace-add", {
      projectId: aProject,
      deviceId: paired.client.devices[0]?.deviceId ?? "",
      remoteProjectId: bProject,
      label: "server",
    });

    // ---- A 的假 Claude 窗口（可改+跑命令） ----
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
    // §9.3：没有任务时跑不了
    await expect
      .poll(async () => readReplayForWindow(a, windowId), { timeout: 90_000 })
      .toContain("FFPANE_RECIPE_NOTASK=");
    expect(await readReplayForWindow(a, windowId)).toContain("FFPANE_RECIPE_NOTASK=denied");
    // 管理者把任务派给这个窗口、在任务里允许了「E2E Tests」（直接写账本，和管理者用 ffpane_tasks 的结果一样）
    mkdirSync(join(aDir, ".ffpane", "tasks"), { recursive: true });
    const now = Date.now();
    writeFileSync(
      join(aDir, ".ffpane", "tasks", "active.json"),
      JSON.stringify({
        tasks: [
          {
            id: "t-sea",
            title: "Run the sea tests",
            detail: "",
            acceptance: "tests pass",
            status: "doing",
            createdAt: now,
            updatedAt: now,
            createdBy: { windowId: "m1", title: "Manager", role: "manager" },
            assignee: { windowId, title: "Worker", role: "worker" },
            allow: { recipes: ["E2E Tests", "E2E Long"] },
            events: [],
          },
        ],
      }),
    );
    await expect
      .poll(async () => readReplayForWindow(a, windowId), { timeout: 120_000 })
      .toContain("FFPANE_RECIPE_DONE=1");
    const replay = await readReplayForWindow(a, windowId);
    expect(replay).toContain("FFPANE_RECIPE_LIST=ok");
    expect(replay).toContain("FFPANE_RECIPE_MISSING=denied");
    expect(replay).toContain("FFPANE_RECIPE_RUN=ok");
    expect(replay).toContain("FFPANE_RECIPE_LONG=running");
    expect(replay).toContain("FFPANE_RECIPE_SHOT=ok");
    expect(replay).toContain("FFPANE_RECIPE_NOSHOT=denied");

    // ---- §15.2：人关掉这个执行者的窗口：先说清楚它在 B 上跑着什么、属于哪个任务，再点一次才关 ----
    await win.getByRole("button", { name: "Close window" }).click();
    const warning = a.getByTestId("workbench-remote-close");
    await expect(warning).toContainText("E2E Long");
    await expect(warning).toContainText("Run the sea tests");
    await a.getByRole("button", { name: "Stop and close" }).click();
    await expect(a.getByTestId("workbench-window")).toHaveCount(0);

    // ---- B 的做法窗口里看得到跑过的这次 ----
    await b.getByTestId(`remote-share-${bProject}-recipes`).click();
    // 跑很久的那个被停了；跑完的那个还在
    const runs = b.getByTestId("remote-recipe-run");
    await expect(runs.filter({ hasText: "E2E Long" })).toHaveAttribute("data-status", "stopped", {
      timeout: 15_000,
    });
    await expect(runs.filter({ hasText: "E2E Tests" })).toHaveAttribute("data-status", "exited");
    // A 的任务账本里这条任务转给用户定（被中断）
    await expect
      .poll(() => readFileSync(join(aDir, ".ffpane", "tasks", "active.json"), "utf8"), {
        timeout: 15_000,
      })
      .toContain("blocked");
  } finally {
    await clientApp.cleanup();
    await hostApp.cleanup();
  }
});
