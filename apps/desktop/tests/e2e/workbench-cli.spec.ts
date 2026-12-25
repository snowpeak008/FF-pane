/**
 * T10.4 / T10.4'：工作台 AI 窗口启动 / 续接 / 多行 prompt / 重启不自动开 E2E。
 * 假 CLI = npm 形态 .cmd → node + js（与直启解析一致），打印 JSON argv（不打印密钥值）。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { writePosixCliShim } from "./_fake-cli";
import { gotoRoute, type LaunchedApp, launchApp } from "./_launch";
import { dismissOverlays, openWindowMenu, windowDetails } from "./_workbench-ui";

function writeFakeCli(dir: string, name: "claude" | "codex", envKey: string): void {
  const bin = join(dir, "node_modules", name, "bin");
  mkdirSync(bin, { recursive: true });
  const script = join(bin, `${name}.js`);
  writeFileSync(
    script,
    [
      "#!/usr/bin/env node",
      `const tag = ${JSON.stringify(name === "claude" ? "FAKE_CLAUDE" : "FAKE_CODEX")};`,
      "const argv = process.argv.slice(2);",
      "process.stdout.write(tag + '_ARGV_JSON=' + JSON.stringify(argv) + '\\n');",
      `const key = ${JSON.stringify(envKey)};`,
      "process.stdout.write(tag + '_ENV_' + key + '=' + (process.env[key] ? 'present' : 'absent') + '\\n');",
      "process.stdout.write(tag + '_ENV_FF_PANE_WINDOW_TOKEN=' + (process.env.FF_PANE_WINDOW_TOKEN ? 'present' : 'absent') + '\\n');",
      // 临时 --mcp-config 在进程退出时就清掉，测试事后去读会扑空，所以活着时自己打印出来
      "const mcpAt = argv.indexOf('--mcp-config');",
      "if (mcpAt >= 0) {",
      "  let body = 'MISSING';",
      "  try { body = Buffer.from(require('node:fs').readFileSync(argv[mcpAt + 1], 'utf8')).toString('base64'); } catch {}",
      "  process.stdout.write(tag + '_MCP_B64=' + body + '\\n');",
      "}",
      // T11.20：沙盒内部开关和 --settings 内容（临时文件随进程清掉，活着时打印）
      "process.stdout.write(tag + '_ENV_CLAUDE_CODE_NANKEEN_KESTREL=' + (process.env.CLAUDE_CODE_NANKEEN_KESTREL ? 'present' : 'absent') + '\\n');",
      "const setAt = argv.indexOf('--settings');",
      "if (setAt >= 0) {",
      "  let body = 'MISSING';",
      "  try { body = Buffer.from(require('node:fs').readFileSync(argv[setAt + 1], 'utf8')).toString('base64'); } catch {}",
      "  process.stdout.write(tag + '_SETTINGS_B64=' + body + '\\n');",
      "}",
      // 和真 Codex 一样：先写对话记录（rollout），做完一轮后调用 notify，事件 JSON 里带 thread-id（会话编号）。
      // 没有 rollout 的编号会被当成起标题的临时对话，不认。
      "if (tag === 'FAKE_CODEX') {",
      "  const at = argv.findIndex((a) => a.startsWith('notify=['));",
      "  if (at >= 0) {",
      "    const notify = JSON.parse(argv[at].slice('notify='.length));",
      "    const hex = Date.now().toString(16).padStart(12, '0');",
      "    const rand = require('node:crypto').randomBytes(10).toString('hex');",
      "    const id = hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-7' + rand.slice(0, 3) + '-8' + rand.slice(3, 6) + '-' + rand.slice(6, 18);",
      "    const { mkdirSync, writeFileSync } = require('node:fs');",
      "    const { join } = require('node:path');",
      "    const now = new Date(), two = (n) => String(n).padStart(2, '0');",
      "    const day = [String(now.getFullYear()), two(now.getMonth() + 1), two(now.getDate())];",
      "    const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join('-');",
      "    const sessions = join(process.env.CODEX_HOME, 'sessions', ...day);",
      "    mkdirSync(sessions, { recursive: true });",
      "    writeFileSync(join(sessions, 'rollout-' + day.join('-') + 'T' + time + '-' + id + '.jsonl'), '');",
      "    const payload = JSON.stringify({ type: 'agent-turn-complete', 'thread-id': id, 'turn-id': id });",
      "    require('node:child_process').spawnSync(notify[0], [...notify.slice(1), payload], { stdio: 'ignore' });",
      "  }",
      "}",
      "process.exit(0);",
      "",
    ].join("\n"),
    "utf8",
  );
  // npm 全局垫片形态（供 resolveDirectCliTarget 解析）
  writeFileSync(
    join(dir, `${name}.cmd`),
    [
      "@ECHO off",
      "SETLOCAL",
      "CALL :find_dp0",
      `IF EXIST "%dp0%\\node.exe" ( SET "_prog=%dp0%\\node.exe" ) ELSE ( SET "_prog=node" )`,
      `endLocal & "%_prog%"  "%dp0%\\node_modules\\${name}\\bin\\${name}.js" %*`,
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      "",
    ].join("\r\n"),
    "utf8",
  );
  writePosixCliShim(dir, name);
}

/** 不退出，并把 stdin 回写到 stdout。可选：看到触发文件就用打包的 hook 脚本上报。 */
function writePersistentFakeCli(
  dir: string,
  name: "claude" | "codex",
  envKey: string,
  options?: { readonly hookScript?: string; readonly triggerFile?: string },
): void {
  const bin = join(dir, "node_modules", name, "bin");
  mkdirSync(bin, { recursive: true });
  const script = join(bin, `${name}.js`);
  writeFileSync(
    script,
    [
      "#!/usr/bin/env node",
      `const tag = ${JSON.stringify(name === "claude" ? "FAKE_CLAUDE" : "FAKE_CODEX")};`,
      "const argv = process.argv.slice(2);",
      "process.stdout.write(tag + '_ARGV_JSON=' + JSON.stringify(argv) + '\\n');",
      `const key = ${JSON.stringify(envKey)};`,
      "process.stdout.write(tag + '_ENV_' + key + '=' + (process.env[key] ? 'present' : 'absent') + '\\n');",
      "process.stdout.write(tag + '_ENV_FF_PANE_WINDOW_TOKEN=' + (process.env.FF_PANE_WINDOW_TOKEN ? 'present' : 'absent') + '\\n');",
      "process.stdout.write(tag + '_ENV_FF_PANE_WB_PIPE=' + (process.env.FF_PANE_WB_PIPE ? 'present' : 'absent') + '\\n');",
      `const hookScript = ${JSON.stringify(options?.hookScript ?? "")};`,
      `const triggerFile = ${JSON.stringify(options?.triggerFile ?? "")};`,
      "const fs = require('node:fs');",
      "const { spawn } = require('node:child_process');",
      // T11.9：挂载目录在窗口关掉时就删，活着时把插件里的技能列出来
      "const pluginAt = argv.indexOf('--plugin-dir');",
      "if (pluginAt >= 0) {",
      "  let names = 'MISSING';",
      "  try { names = fs.readdirSync(require('node:path').join(argv[pluginAt + 1], 'skills')).join(','); } catch {}",
      "  process.stdout.write(tag + '_PLUGIN_SKILLS=' + names + '\\n');",
      "}",
      "if (triggerFile) {",
      "  setInterval(() => {",
      "    let text = '';",
      "    try { text = fs.readFileSync(triggerFile, 'utf8').trim(); } catch { return; }",
      "    if (!text) return;",
      "    try { fs.unlinkSync(triggerFile); } catch {}",
      "    if (!hookScript) { process.stdout.write(tag + '_HOOK_SCRIPT=absent\\n'); return; }",
      "    const child = spawn(process.execPath, [hookScript, text], { env: process.env, stdio: 'ignore', windowsHide: true, shell: false });",
      "    child.on('exit', (code) => { process.stdout.write(tag + '_HOOK_EXIT=' + text + ':' + String(code) + '\\n'); });",
      "  }, 200);",
      "}",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => { process.stdout.write(String(chunk)); });",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(dir, `${name}.cmd`),
    [
      "@ECHO off",
      "SETLOCAL",
      "CALL :find_dp0",
      `IF EXIST "%dp0%\\node.exe" ( SET "_prog=%dp0%\\node.exe" ) ELSE ( SET "_prog=node" )`,
      `endLocal & "%_prog%"  "%dp0%\\node_modules\\${name}\\bin\\${name}.js" %*`,
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      "",
    ].join("\r\n"),
    "utf8",
  );
  writePosixCliShim(dir, name);
}

function seedFakeClaude(dir: string): void {
  writeFakeCli(dir, "claude", "ANTHROPIC_API_KEY");
}

function seedFakeCodex(dir: string): void {
  writeFakeCli(dir, "codex", "OPENAI_API_KEY");
}

async function createProject(
  app: LaunchedApp["app"],
  page: LaunchedApp["page"],
  dir: string,
  name: string,
): Promise<void> {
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

async function requireWindowId(page: LaunchedApp["page"], index = 0): Promise<string> {
  const id = await page.getByTestId("workbench-window").nth(index).getAttribute("data-window-id");
  expect(id).toBeTruthy();
  if (id === null) {
    throw new Error("missing window id");
  }
  return id;
}

async function readReplayForWindow(page: LaunchedApp["page"], windowId: string): Promise<string> {
  return page.evaluate(async (wid) => {
    const host = document.querySelector(`[data-window-id="${wid}"]`);
    const id = host?.querySelector('[data-testid="terminal-id"]')?.textContent?.trim();
    if (id === undefined || id.length === 0) {
      return "";
    }
    // 重启、开新对话时界面上的编号会比终端晚一步换，旧编号查不到就当还没输出，留给轮询下一轮
    try {
      // biome-ignore lint/suspicious/noExplicitAny: E2E
      const replay = await (window as any).ffpane.invoke("terminal:get-replay", { id });
      return typeof replay?.data === "string" ? replay.data : "";
    } catch {
      return "";
    }
  }, windowId);
}

function parseArgvJson(replay: string, tag: "FAKE_CLAUDE" | "FAKE_CODEX"): string[] {
  const marker = `${tag}_ARGV_JSON=`;
  const start = replay.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);
  const flat = replay.slice(start + marker.length).replace(/\r?\n/g, "");
  const envAt = flat.indexOf(`${tag}_ENV_`);
  const json = envAt >= 0 ? flat.slice(0, envAt) : flat;
  return JSON.parse(json) as string[];
}

async function mirrorProfilesOntoDefaultConfig(page: LaunchedApp["page"]): Promise<void> {
  await page.evaluate(async () => {
    const invoke = (channel: string, req?: unknown) =>
      // biome-ignore lint/suspicious/noExplicitAny: E2E
      (window as any).ffpane.invoke(channel, req);
    const profiles = (await invoke("profiles:list")) as Array<{
      runtime?: string;
      connectionMode?: string;
      providerId?: string;
      model?: string;
      reasoningEffort?: string;
    }>;
    const configs = (await invoke("configs:list")) as Array<{
      id: string;
      name: string;
      isDefault: boolean;
      claude?: { connectionMode: string };
      codex?: { connectionMode: string };
    }>;
    const current = configs.find((item) => item.isDefault) ?? configs[0];
    if (current === undefined) {
      return;
    }
    let claude: {
      connectionMode: string;
      providerId?: string;
      model?: string;
      reasoningEffort?: string;
    } = current.claude ?? { connectionMode: "local_cli" };
    let codex: {
      connectionMode: string;
      providerId?: string;
      model?: string;
      reasoningEffort?: string;
    } = current.codex ?? { connectionMode: "local_cli" };
    for (const profile of profiles) {
      const route: {
        connectionMode: string;
        providerId?: string;
        model?: string;
        reasoningEffort?: string;
      } = {
        connectionMode: profile.connectionMode === "relay" ? "relay" : "local_cli",
      };
      if (route.connectionMode === "relay" && profile.providerId !== undefined) {
        route.providerId = profile.providerId;
      }
      if (profile.model !== undefined && profile.model !== "") {
        route.model = profile.model;
      }
      if (profile.reasoningEffort !== undefined && profile.reasoningEffort !== "") {
        route.reasoningEffort = profile.reasoningEffort;
      }
      if (profile.runtime === "claude-code") {
        claude = route;
      }
      if (profile.runtime === "codex") {
        codex = route;
      }
    }
    await invoke("configs:update", {
      id: current.id,
      draft: { name: current.name, isDefault: true, claude, codex },
    });
  });
}

async function confirmAiWindow(
  page: LaunchedApp["page"],
  kind: "claude" | "codex",
  initialPrompt?: string,
  permission?: "read-only" | "edit" | "edit-exec" | "yolo",
  role?: "manager" | "planner" | "worker" | "reviewer" | "none",
): Promise<void> {
  await mirrorProfilesOntoDefaultConfig(page);
  await expect(page.getByTestId("workbench-new-window-dialog")).toBeVisible();
  await page.getByTestId(`workbench-new-kind-${kind}`).click();
  await expect(page.getByTestId("workbench-new-permission-edit")).toBeVisible({ timeout: 10_000 });
  if (role !== undefined) {
    await page.getByTestId(`workbench-new-role-${role}`).click();
  }
  if (permission !== undefined) {
    await page.getByTestId(`workbench-new-permission-${permission}`).click();
    if (permission === "yolo") {
      await page.getByTestId("workbench-new-yolo-confirm").check();
    }
  }
  if (initialPrompt !== undefined) {
    await page.getByTestId("workbench-new-prompt").fill(initialPrompt);
    await page.getByTestId("workbench-new-prompt").evaluate((el, value) => {
      const node = el as HTMLTextAreaElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(node, value);
      node.dispatchEvent(new Event("input", { bubbles: true }));
    }, initialPrompt);
  }
  await expect(page.getByTestId("workbench-new-confirm")).toBeEnabled({ timeout: 15_000 });
  await page.getByTestId("workbench-new-confirm").click();
}

test("Claude 窗口启动参数正确，退出后可续接，重启不自动开", async () => {
  const fakeBinDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbcli-"));
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbcli-proj-"));
  seedFakeClaude(fakeBinDir);
  seedFakeCodex(fakeBinDir);

  let launched = await launchApp({ pathPrepend: fakeBinDir, retainDataRoot: true });
  const dataRoot = launched.dataRoot;

  try {
    const { app, page } = launched;
    await createProject(app, page, projectDir, "E2E WB CLI");
    await page.getByRole("button", { name: /^E2E WB CLI/ }).click();

    await page.evaluate(async () => {
      const invoke = (channel: string, req?: unknown) =>
        // biome-ignore lint/suspicious/noExplicitAny: E2E
        (window as any).ffpane.invoke(channel, req);
      const provider = await invoke("providers:create", {
        draft: {
          name: "Local Claude",
          templateId: "local-login",
          models: [{ id: "sonnet", label: "Sonnet", kind: "chat" }],
          defaultModelId: "sonnet",
          enabled: true,
        },
      });
      await invoke("profiles:create", {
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

    const multilinePrompt = 'line1\nline2 & echo PWNED | %PATH% !x! "quoted"';

    await gotoRoute(page, "/workbench");
    await page.getByTestId("workbench-new-tab").click();
    await confirmAiWindow(page, "claude", multilinePrompt);

    const windowId = await requireWindowId(page, 0);
    await expect(page.locator(`[data-window-id="${windowId}"]`)).toHaveAttribute(
      "data-window-kind",
      "claude",
    );
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toContain("FAKE_CLAUDE_ARGV_JSON=");
    const text = await readReplayForWindow(page, windowId);
    const argv = parseArgvJson(text, "FAKE_CLAUDE");
    expect(argv).toContain("--session-id");
    expect(argv).toContain("--model");
    expect(argv).toContain("sonnet");
    expect(argv).toContain("--effort");
    expect(argv).toContain("medium");
    expect(argv).toContain(multilinePrompt);
    // T11.1：普通窗口（用户自己开的）不限子 agent。
    expect(argv).not.toContain("Agent,Task");
    expect(text).toMatch(/FAKE_CLAUDE_ENV_ANTHROPIC_API_KEY=absent/);

    await expect(page.getByTestId("terminal-cli-stopped")).toBeVisible({ timeout: 15_000 });
    const sessionIdx = argv.indexOf("--session-id");
    const sessionId = argv[sessionIdx + 1];
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/i);

    await page.getByTestId("cli-resume").click({ force: true });
    await expect
      .poll(
        async () => {
          const replay = await readReplayForWindow(page, windowId);
          return replay.includes("--resume") ? replay : "";
        },
        { timeout: 20_000 },
      )
      .toContain("--resume");
    const afterResume = parseArgvJson(await readReplayForWindow(page, windowId), "FAKE_CLAUDE");
    expect(afterResume).toContain("--resume");
    expect(afterResume).toContain(sessionId);

    await page.waitForTimeout(600);
    await launched.cleanup();
    launched = await launchApp({ dataRoot, pathPrepend: fakeBinDir, retainDataRoot: false });
    await gotoRoute(launched.page, "/projects");
    await launched.page.getByRole("button", { name: /^E2E WB CLI/ }).click();
    await gotoRoute(launched.page, "/workbench");
    await expect(launched.page.getByTestId("workbench-window").first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(launched.page.getByTestId("terminal-cli-stopped")).toBeVisible({
      timeout: 10_000,
    });
    const restartedId = await requireWindowId(launched.page, 0);
    await expect
      .poll(async () => readReplayForWindow(launched.page, restartedId), { timeout: 5_000 })
      .toBe("");
  } finally {
    await launched.cleanup();
    rmSync(fakeBinDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("Codex 窗口至少能启动并打印 argv", async () => {
  const fakeBinDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbcodex-"));
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbcodex-proj-"));
  seedFakeClaude(fakeBinDir);
  seedFakeCodex(fakeBinDir);
  const launched = await launchApp({ pathPrepend: fakeBinDir });
  try {
    const { app, page } = launched;
    await createProject(app, page, projectDir, "E2E WB Codex");
    await page.getByRole("button", { name: /^E2E WB Codex/ }).click();
    await page.evaluate(async () => {
      const invoke = (channel: string, req?: unknown) =>
        // biome-ignore lint/suspicious/noExplicitAny: E2E
        (window as any).ffpane.invoke(channel, req);
      const provider = await invoke("providers:create", {
        draft: {
          name: "Local Codex",
          templateId: "local-login",
          models: [{ id: "gpt-5", label: "GPT", kind: "chat" }],
          defaultModelId: "gpt-5",
          enabled: true,
        },
      });
      await invoke("profiles:create", {
        draft: {
          name: "Codex WB",
          runtime: "codex",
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
          model: "gpt-5",
        },
      });
    });

    await gotoRoute(page, "/workbench");
    await page.getByTestId("workbench-new-tab").click();
    await confirmAiWindow(page, "codex");
    const windowId = await requireWindowId(page, 0);
    await expect(page.locator(`[data-window-id="${windowId}"]`)).toHaveAttribute(
      "data-window-kind",
      "codex",
    );
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toContain("FAKE_CODEX_ARGV_JSON=");
    const text = await readReplayForWindow(page, windowId);
    const argv = parseArgvJson(text, "FAKE_CODEX");
    expect(argv).toContain("-C");
    expect(argv).toContain("-m");
    expect(argv).toContain("gpt-5");
    expect(argv.join(" ")).not.toContain("features.multi_agent");
    expect(text).toMatch(/FAKE_CODEX_ENV_OPENAI_API_KEY=absent/);
  } finally {
    await launched.cleanup();
    rmSync(fakeBinDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("Codex 由 notify 报出会话编号，续接 argv 为 resume <id>", async () => {
  const fakeBinDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbclaim-"));
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbclaim-proj-"));
  const codexHome = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbclaim-codex-"));
  seedFakeClaude(fakeBinDir);
  seedFakeCodex(fakeBinDir);

  const launched = await launchApp({ pathPrepend: fakeBinDir, codexHome });
  try {
    expect(launched.codexHome).toBe(codexHome);
    expect(launched.codexHome.toLowerCase()).not.toMatch(/[/\\]\.codex$/);

    const { app, page } = launched;
    await createProject(app, page, projectDir, "E2E WB Claim");
    await page.getByRole("button", { name: /^E2E WB Claim/ }).click();
    await page.evaluate(async () => {
      const invoke = (channel: string, req?: unknown) =>
        // biome-ignore lint/suspicious/noExplicitAny: E2E
        (window as any).ffpane.invoke(channel, req);
      const provider = await invoke("providers:create", {
        draft: {
          name: "Local Codex Claim",
          templateId: "local-login",
          models: [{ id: "gpt-5", label: "GPT", kind: "chat" }],
          defaultModelId: "gpt-5",
          enabled: true,
        },
      });
      await invoke("profiles:create", {
        draft: {
          name: "Codex Claim WB",
          runtime: "codex",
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
          model: "gpt-5",
        },
      });
    });

    await gotoRoute(page, "/workbench");
    await page.getByTestId("workbench-new-tab").click();
    await expect(page.getByTestId("workbench-new-window-dialog")).toBeVisible();
    await page.getByTestId("workbench-new-kind-codex").click();
    await expect(page.getByTestId("workbench-new-permission-edit")).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByTestId("workbench-new-confirm")).toBeEnabled({ timeout: 15_000 });

    const claimedWait = page.evaluate(() => {
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("session-claimed timeout")), 15_000);
        // biome-ignore lint/suspicious/noExplicitAny: E2E
        const unsub = (window as any).ffpane.subscribe(
          "workbench:session-claimed",
          (payload: { windowId: string; nativeSessionId: string }) => {
            clearTimeout(timer);
            unsub();
            resolve(payload.nativeSessionId);
          },
        );
      });
    });
    await page.getByTestId("workbench-new-confirm").click();
    const windowId = await requireWindowId(page, 0);
    const claimedId = await claimedWait;
    expect(claimedId).toMatch(/^[0-9a-f-]{36}$/i);

    // 落盘防抖后再确认布局侧也有 id（可选加固）
    await page.waitForTimeout(600);
    await expect
      .poll(
        async () => {
          return page.evaluate(async (wid) => {
            // biome-ignore lint/suspicious/noExplicitAny: E2E
            const layouts = await (window as any).ffpane.invoke("workbench:get-layouts");
            for (const layout of Object.values(
              layouts as Record<string, { windows?: Record<string, { nativeSessionId?: string }> }>,
            )) {
              const native = layout.windows?.[wid]?.nativeSessionId;
              if (typeof native === "string" && native.length > 0) {
                return native;
              }
            }
            return "";
          }, windowId);
        },
        { timeout: 10_000 },
      )
      .toBe(claimedId);

    await expect(page.getByTestId("terminal-cli-stopped")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("cli-resume").click({ force: true });
    await expect
      .poll(
        async () => {
          const replay = await readReplayForWindow(page, windowId);
          return replay.includes("FAKE_CODEX_ARGV_JSON=") && replay.includes("resume")
            ? replay
            : "";
        },
        { timeout: 20_000 },
      )
      .not.toBe("");
    const argv = parseArgvJson(await readReplayForWindow(page, windowId), "FAKE_CODEX");
    expect(argv[0]).toBe("resume");
    expect(argv).toContain(claimedId);
    expect(argv).not.toContain("--last");
    // T11.7（Tony 2026-11-28 定）：内联 PostToolUse hook 要带免审核参数才会跑。
    expect(argv).toContain("--dangerously-bypass-hook-trust");
    expect(argv.join("\n")).toContain("notify=[");
    expect(argv.join("\n")).not.toContain("features.hooks");
  } finally {
    await launched.cleanup();
    rmSync(fakeBinDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
  }
});

test("T10.5：只读 Claude 权限参数 + 令牌 env 存在 + 改 yolo 重启", async () => {
  const fakeBinDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbperm-"));
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbperm-proj-"));
  seedFakeClaude(fakeBinDir);
  seedFakeCodex(fakeBinDir);

  const launched = await launchApp({ pathPrepend: fakeBinDir });
  try {
    const { app, page } = launched;
    await createProject(app, page, projectDir, "E2E WB Perm");
    await page.getByRole("button", { name: /^E2E WB Perm/ }).click();

    await page.evaluate(async () => {
      const invoke = (channel: string, req?: unknown) =>
        // biome-ignore lint/suspicious/noExplicitAny: E2E
        (window as any).ffpane.invoke(channel, req);
      const provider = await invoke("providers:create", {
        draft: {
          name: "Local Claude",
          templateId: "local-login",
          models: [{ id: "sonnet", label: "Sonnet", kind: "chat" }],
          defaultModelId: "sonnet",
          enabled: true,
        },
      });
      await invoke("profiles:create", {
        draft: {
          name: "Claude Perm",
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
        },
      });
    });

    await gotoRoute(page, "/workbench");
    await page.getByTestId("workbench-new-tab").click();
    await confirmAiWindow(page, "claude", undefined, "read-only");

    const windowId = await requireWindowId(page, 0);
    const permPane = page.locator(`[data-window-id="${windowId}"]`);
    await expect(permPane.getByTestId("workbench-window-header")).toHaveAttribute(
      "data-permission",
      "read-only",
    );
    await expect(
      (await windowDetails(page, permPane)).getByTestId("workbench-opened-by"),
    ).toContainText(/you|你/i);
    await dismissOverlays(page);

    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toContain("FAKE_CLAUDE_ARGV_JSON=");
    const text = await readReplayForWindow(page, windowId);
    const argv = parseArgvJson(text, "FAKE_CLAUDE");
    expect(argv).toContain("--permission-mode");
    // 窗口不弹确认（2026-12-12）：只读档用 dontAsk，项目按路径放行读、上网和技能放行
    expect(argv).toContain("dontAsk");
    expect(argv).not.toContain("plan");
    expect(argv.some((arg) => arg.startsWith("Read(//"))).toBe(true);
    expect(argv).toContain("WebSearch");
    expect(argv).toContain("--disallowedTools");
    expect(argv).toContain("Bash");
    expect(text).toMatch(/FAKE_CLAUDE_ENV_FF_PANE_WINDOW_TOKEN=present/);
    expect(JSON.stringify(argv)).not.toMatch(/[a-f0-9]{64}/i);

    // 临时 --mcp-config（工作台 MCP）不得含令牌明文（仅 ${FF_PANE_WINDOW_TOKEN}）
    const mcpIdx = argv.indexOf("--mcp-config");
    expect(mcpIdx).toBeGreaterThanOrEqual(0);
    const mcpPath = argv[mcpIdx + 1];
    expect(typeof mcpPath).toBe("string");
    if (typeof mcpPath === "string") {
      const b64Marker = "FAKE_CLAUDE_MCP_B64=";
      await expect
        .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
        .toContain(b64Marker);
      const flat = (await readReplayForWindow(page, windowId)).replace(/\r?\n/g, "");
      const b64 = /^[A-Za-z0-9+/=]+/.exec(flat.slice(flat.indexOf(b64Marker) + b64Marker.length));
      const mcpText = Buffer.from(b64?.[0] ?? "", "base64").toString("utf8");
      expect(mcpText).toContain("mcpServers");
      expect(mcpText).toContain("$" + "{FF_PANE_WINDOW_TOKEN}");
      expect(mcpText).not.toMatch(/"FF_PANE_WINDOW_TOKEN"\s*:\s*"[a-f0-9]{64}"/i);
    }

    await expect(page.getByTestId("terminal-cli-stopped")).toBeVisible({ timeout: 15_000 });

    await (await openWindowMenu(page, permPane)).getByTestId("workbench-permission-badge").click();
    await expect(page.getByTestId("workbench-permission-editor")).toBeVisible();
    await page.getByTestId("workbench-permission-select").selectOption("yolo");
    await page.getByTestId("workbench-permission-yolo-confirm").check();
    // 界面要先知道 CLI 已经退了（按钮写「Apply」，不是「Apply and restart」）。不然改权限会由平台
    // 直接重启一次、不问，后面点「重新开始」就不是这条测的路了（GitHub 的机器慢，退出事件晚到，每次都这样）。
    await expect(page.getByTestId("workbench-permission-apply")).toHaveText("Apply", {
      timeout: 20_000,
    });
    await page.getByTestId("workbench-permission-apply").click();
    await expect(permPane.getByTestId("workbench-window-header")).toHaveAttribute(
      "data-permission",
      "yolo",
    );

    await expect(page.getByTestId("cli-restart-fresh")).toBeEnabled({ timeout: 20_000 });
    // 直接在按钮上触发点击：force 点的是屏幕坐标，GitHub 的机器屏幕小，那个位置上盖着别的东西，点不到按钮
    await page.getByTestId("cli-restart-fresh").dispatchEvent("click");
    await page.getByRole("dialog").getByRole("button", { name: "Start" }).click();
    await expect
      .poll(
        async () => {
          const replay = await readReplayForWindow(page, windowId);
          return replay.includes("--dangerously-skip-permissions") ? replay : "";
        },
        { timeout: 20_000 },
      )
      .toContain("--dangerously-skip-permissions");
    const after = parseArgvJson(await readReplayForWindow(page, windowId), "FAKE_CLAUDE");
    expect(after).toContain("--dangerously-skip-permissions");
    expect(after).not.toContain("dontAsk");
    expect(after.some((arg) => arg.startsWith("Read(//"))).toBe(false);
  } finally {
    await launched.cleanup();
    rmSync(fakeBinDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("T10.6：worker 说明书注入，运行中改管理者，设置覆盖进新窗口", async () => {
  const fakeBinDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-role-"));
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-role-proj-"));
  writePersistentFakeCli(fakeBinDir, "claude", "ANTHROPIC_API_KEY", {
    hookScript: join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "out",
      "main",
      "workbench-hook.mjs",
    ),
    triggerFile: join(projectDir, "ffpane-hook-trigger"),
  });
  writePersistentFakeCli(fakeBinDir, "codex", "OPENAI_API_KEY");

  const launched = await launchApp({ pathPrepend: fakeBinDir });
  try {
    const { app, page } = launched;
    await createProject(app, page, projectDir, "E2E Role");
    await page.getByRole("button", { name: /^E2E Role/ }).click();
    await page.evaluate(async () => {
      const invoke = (channel: string, req?: unknown) =>
        // biome-ignore lint/suspicious/noExplicitAny: E2E
        (window as any).ffpane.invoke(channel, req);
      const provider = await invoke("providers:create", {
        draft: {
          name: "Local Claude",
          templateId: "local-login",
          models: [{ id: "sonnet", label: "Sonnet", kind: "chat" }],
          defaultModelId: "sonnet",
          enabled: true,
        },
      });
      await invoke("profiles:create", {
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
        },
      });
    });

    await gotoRoute(page, "/workbench");
    await page.getByTestId("workbench-new-tab").click();
    await confirmAiWindow(page, "claude", undefined, undefined, "worker");

    const windowId = await requireWindowId(page, 0);
    const pane = page.locator(`[data-window-id="${windowId}"]`);
    await expect(pane.getByTestId("workbench-role-badge")).toHaveAttribute("data-role", "worker");
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toContain("FAKE_CLAUDE_ARGV_JSON=");
    const argv = parseArgvJson(await readReplayForWindow(page, windowId), "FAKE_CLAUDE");
    // T11.1：执行不能开子 agent，靠启动参数拦。
    // 开场瘦身（2026-12-21）：后面还跟着用不上的内置工具。
    expect(argv[0]).toBe("--disallowedTools");
    expect(argv[1]?.startsWith("Agent,Task,AskUserQuestion,")).toBe(true);
    const promptFlag = argv.indexOf("--append-system-prompt-file");
    expect(promptFlag).toBeGreaterThanOrEqual(0);
    const promptPath = argv[promptFlag + 1];
    expect(promptPath).toBeTruthy();
    const promptBody = readFileSync(promptPath ?? "", "utf8");
    expect(promptBody).toContain("只改 brief 写明范围内的文件");
    const settingsFlag = argv.indexOf("--settings");
    expect(settingsFlag).toBeGreaterThanOrEqual(0);
    const settingsBody = readFileSync(argv[settingsFlag + 1] ?? "", "utf8");
    expect(settingsBody).toContain("PermissionRequest");
    expect(settingsBody).toContain("Stop");
    expect(settingsBody).not.toContain("disableAllHooks");
    const replayBefore = await readReplayForWindow(page, windowId);
    expect(replayBefore).toContain("FAKE_CLAUDE_ENV_FF_PANE_WINDOW_TOKEN=present");
    expect(replayBefore).toContain("FAKE_CLAUDE_ENV_FF_PANE_WB_PIPE=present");

    await pane.getByTestId("workbench-role-badge").click();
    await page.getByTestId("workbench-role-option-manager").click();
    await expect(pane.locator("[data-manager='true']")).toBeVisible();
    await expect(pane.getByTestId("workbench-deliver-now")).toBeVisible();
    await page.waitForTimeout(1_500);
    expect(await readReplayForWindow(page, windowId)).not.toContain("manager.md");
    await pane.getByTestId("workbench-deliver-now").click();
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toContain("manager.md");

    writeFileSync(join(projectDir, "ffpane-hook-trigger"), "PermissionRequest", "utf8");
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toContain("FAKE_CLAUDE_HOOK_EXIT=PermissionRequest:0");
    await pane.getByTestId("workbench-role-badge").click();
    await page.getByTestId("workbench-role-option-planner").click();
    await expect(pane.getByTestId("workbench-deliver-blocked")).toBeVisible();
    await expect(pane.getByTestId("workbench-deliver-now")).toHaveCount(0);
    await page.waitForTimeout(2_000);
    expect(await readReplayForWindow(page, windowId)).not.toContain("planner.md");
    writeFileSync(join(projectDir, "ffpane-hook-trigger"), "PostToolUse", "utf8");
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toContain("FAKE_CLAUDE_HOOK_EXIT=PostToolUse:0");
    await expect(pane.getByTestId("workbench-deliver-blocked")).toBeVisible();
    expect(await readReplayForWindow(page, windowId)).not.toContain("planner.md");
    writeFileSync(join(projectDir, "ffpane-hook-trigger"), "UserPromptSubmit", "utf8");
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toContain("FAKE_CLAUDE_HOOK_EXIT=UserPromptSubmit:0");
    writeFileSync(join(projectDir, "ffpane-hook-trigger"), "Stop", "utf8");
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toContain("planner.md");

    await gotoRoute(page, "/settings?group=workbench");
    const manual = page.getByTestId("setting-workbench-role-manual");
    await manual.scrollIntoViewIfNeeded();
    await manual.selectOption("worker");
    await expect(page.getByTestId("setting-workbench-role-manual-text")).toHaveValue(
      /只改 brief 写明范围内的文件/,
    );
    const marker = "E2E-ROLE-OVERRIDE-WORKER";
    await page.getByTestId("setting-workbench-role-manual-text").fill(`${marker}\n`);
    await page.getByTestId("setting-workbench-role-save").click();
    await expect(page.getByText("Using your override")).toBeVisible();

    await gotoRoute(page, "/workbench");
    await page.getByTestId("workbench-new-tab").click();
    await confirmAiWindow(page, "claude", undefined, undefined, "worker");
    const secondId = await requireWindowId(page, 0);
    expect(secondId).not.toBe(windowId);
    await expect
      .poll(async () => readReplayForWindow(page, secondId), { timeout: 20_000 })
      .toContain("FAKE_CLAUDE_ARGV_JSON=");
    const secondArgv = parseArgvJson(await readReplayForWindow(page, secondId), "FAKE_CLAUDE");
    const secondFlag = secondArgv.indexOf("--append-system-prompt-file");
    const secondPath = secondArgv[secondFlag + 1];
    expect(readFileSync(secondPath ?? "", "utf8")).toContain(marker);
  } finally {
    await launched.cleanup();
    rmSync(fakeBinDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("T10.6：Codex notify 的 agent-turn-complete 之后才自动投递", async () => {
  const fakeBinDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-codex-notify-"));
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-codex-notify-proj-"));
  const triggerFile = join(projectDir, "ffpane-codex-notify");
  seedFakeClaude(fakeBinDir);
  writePersistentFakeCli(fakeBinDir, "codex", "OPENAI_API_KEY", {
    hookScript: join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "out",
      "main",
      "workbench-hook.mjs",
    ),
    triggerFile,
  });

  const launched = await launchApp({ pathPrepend: fakeBinDir });
  try {
    const { app, page } = launched;
    await createProject(app, page, projectDir, "E2E Codex Notify");
    await page.getByRole("button", { name: /^E2E Codex Notify/ }).click();
    await page.evaluate(async () => {
      const invoke = (channel: string, req?: unknown) =>
        // biome-ignore lint/suspicious/noExplicitAny: E2E
        (window as any).ffpane.invoke(channel, req);
      const provider = await invoke("providers:create", {
        draft: {
          name: "Local Codex Notify",
          templateId: "local-login",
          models: [{ id: "gpt-5", label: "GPT", kind: "chat" }],
          defaultModelId: "gpt-5",
          enabled: true,
        },
      });
      await invoke("profiles:create", {
        draft: {
          name: "Codex Notify WB",
          runtime: "codex",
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
          model: "gpt-5",
        },
      });
    });

    await gotoRoute(page, "/workbench");
    await page.getByTestId("workbench-new-tab").click();
    await confirmAiWindow(page, "codex", undefined, undefined, "worker");
    const windowId = await requireWindowId(page, 0);
    const pane = page.locator(`[data-window-id="${windowId}"]`);
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toContain("FAKE_CODEX_ARGV_JSON=");
    const argv = parseArgvJson(await readReplayForWindow(page, windowId), "FAKE_CODEX");
    const notify = argv.find((arg) => arg.startsWith("notify=")) ?? "";
    const notifyArgv = JSON.parse(notify.slice("notify=".length)) as string[];
    expect(notifyArgv).toHaveLength(2);
    expect(notifyArgv[0]?.toLowerCase()).toMatch(/node(?:\.exe)?$/);
    expect(notifyArgv[1]).toMatch(/workbench-hook\.mjs$/);
    expect(notifyArgv.join("\n")).not.toMatch(/cmd\.exe|powershell|\.cmd|\.bat/i);
    // T11.7（Tony 2026-11-28 定）：内联 PostToolUse hook 要带免审核参数才会跑。
    expect(argv).toContain("--dangerously-bypass-hook-trust");
    expect(argv.join("\n")).not.toContain("features.hooks");

    await pane.getByTestId("workbench-role-badge").click();
    await page.getByTestId("workbench-role-option-manager").click();
    await expect(pane.getByTestId("workbench-deliver-now")).toBeVisible();
    await pane.getByTestId("workbench-deliver-now").hover();
    const codexHint = page.getByTestId("workbench-codex-manual-hint").first();
    await expect(codexHint).toContainText("one Enter");
    await expect(codexHint).toContainText("do not press this button");
    await dismissOverlays(page);
    await page.waitForTimeout(1_500);
    expect(await readReplayForWindow(page, windowId)).not.toContain("manager.md");

    const pwned = join(process.env["TEMP"] ?? tmpdir(), "ffpane-notify-pwned.txt");
    rmSync(pwned, { force: true });
    writeFileSync(
      triggerFile,
      JSON.stringify({
        type: "agent-turn-complete",
        "thread-id": "e2e",
        "turn-id": "1",
        "last-assistant-message": `" & calc.exe & echo pwned > "${pwned}" & %PATH%\r\n${"A".repeat(4000)}`,
      }),
      "utf8",
    );
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toContain("manager.md");
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toContain("FAKE_CODEX_HOOK_EXIT=");
    expect(existsSync(pwned)).toBe(false);
  } finally {
    await launched.cleanup();
    rmSync(fakeBinDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("CLI 第一次解析失败后，补上可执行文件再点仍能启动", async () => {
  // 测的是 Windows 上 .cmd 垫片解析不了（拒绝退回 cmd.exe）那条路；Mac、Linux 上没有垫片，找不到就是没装，新开窗口时就拦了
  test.skip(process.platform !== "win32", "只有 Windows 有 .cmd 垫片");
  test.setTimeout(120_000);
  const fakeBinDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbcli-retry-"));
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbcli-retry-proj-"));
  mkdirSync(fakeBinDir, { recursive: true });
  // 垫片排在 PATH 最前，但解析不了，启动应失败；后面换成真垫片再点一次。
  writeFileSync(join(fakeBinDir, "claude.cmd"), "@ECHO off\r\nREM not a shim\r\n", "utf8");
  const launched = await launchApp({ pathPrepend: fakeBinDir });
  try {
    const { app, page } = launched;
    await createProject(app, page, projectDir, "E2E Retry");
    await page.getByRole("button", { name: /^E2E Retry/ }).click();
    await page.evaluate(async () => {
      const invoke = (channel: string, req?: unknown) =>
        // biome-ignore lint/suspicious/noExplicitAny: E2E
        (window as any).ffpane.invoke(channel, req);
      const provider = await invoke("providers:create", {
        draft: {
          name: "Local Claude",
          templateId: "local-login",
          models: [{ id: "sonnet", label: "Sonnet", kind: "chat" }],
          defaultModelId: "sonnet",
          enabled: true,
        },
      });
      await invoke("profiles:create", {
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
    await gotoRoute(page, "/workbench");
    await page.getByTestId("workbench-new-tab").click();
    await confirmAiWindow(page, "claude");
    const windowId = await requireWindowId(page);
    // Mac、Linux 上没有 .cmd 垫片这回事，PATH 上找不到就是「没装」
    await expect(page.getByText(/Cannot resolve claude|CLI not found on PATH: claude/)).toBeVisible(
      { timeout: 20_000 },
    );
    await expect(page.getByTestId("cli-restart-fresh")).toBeEnabled();

    seedFakeClaude(fakeBinDir);
    await page.getByTestId("cli-restart-fresh").click();
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 30_000 })
      .toContain("FAKE_CLAUDE_ARGV_JSON=");
  } finally {
    await launched.cleanup();
    rmSync(fakeBinDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("T10.15b：同目录三个 Codex 各自认出编号，开新对话后能从历史续接", async () => {
  const fakeBinDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbid-"));
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbid-proj-"));
  const codexHome = mkdtempSync(join(tmpdir(), "ffpane-e2e-wbid-codex-"));
  seedFakeClaude(fakeBinDir);
  seedFakeCodex(fakeBinDir);

  const launched = await launchApp({ pathPrepend: fakeBinDir, codexHome });
  try {
    const { app, page } = launched;
    await createProject(app, page, projectDir, "E2E WB Id");
    await page.getByRole("button", { name: /^E2E WB Id/ }).click();
    await page.evaluate(async () => {
      const invoke = (channel: string, req?: unknown) =>
        // biome-ignore lint/suspicious/noExplicitAny: E2E
        (window as any).ffpane.invoke(channel, req);
      const provider = await invoke("providers:create", {
        draft: {
          name: "Local Codex Id",
          templateId: "local-login",
          models: [{ id: "gpt-5", label: "GPT", kind: "chat" }],
          defaultModelId: "gpt-5",
          enabled: true,
        },
      });
      await invoke("profiles:create", {
        draft: {
          name: "Codex Id WB",
          runtime: "codex",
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
          model: "gpt-5",
        },
      });
    });

    await gotoRoute(page, "/workbench");
    const opened: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      await page.getByTestId("workbench-new-tab").click();
      await confirmAiWindow(page, "codex");
      const codexPane = page.getByTestId("workbench-window").last();
      await expect(codexPane.getByTestId("workbench-window-title")).toBeVisible();
      let sessionId: string | null = null;
      await expect
        .poll(
          async () => {
            const menu = await openWindowMenu(page, codexPane);
            const chip = menu.getByTestId("workbench-session-id");
            sessionId = (await chip.count()) > 0 ? await chip.getAttribute("title") : null;
            await dismissOverlays(page);
            return sessionId;
          },
          { timeout: 15_000 },
        )
        .not.toBeNull();
      expect(sessionId).toMatch(/^[0-9a-f-]{36}$/i);
      if (sessionId !== null) {
        opened.push(sessionId);
      }
    }
    expect(new Set(opened).size).toBe(3);

    const visibleId = await page.getByTestId("workbench-window").getAttribute("data-window-id");
    const previous = opened[opened.length - 1];
    if (visibleId === null || previous === undefined) {
      throw new Error("missing visible codex window");
    }
    const target = { id: visibleId, session: previous };
    const visiblePane = page.locator(`[data-window-id="${visibleId}"]`);
    await (await openWindowMenu(page, visiblePane)).getByTestId("workbench-session-fresh").click();
    await expect
      .poll(
        async () => {
          return page.evaluate(async (wid) => {
            // biome-ignore lint/suspicious/noExplicitAny: E2E
            const layouts = await (window as any).ffpane.invoke("workbench:get-layouts");
            for (const layout of Object.values(
              layouts as Record<string, { windows?: Record<string, { nativeSessionId?: string }> }>,
            )) {
              const session = layout.windows?.[wid]?.nativeSessionId;
              if (typeof session === "string") {
                return session;
              }
            }
            return "";
          }, target.id);
        },
        { timeout: 20_000 },
      )
      .not.toBe(target.session);

    await (await openWindowMenu(page, visiblePane))
      .getByTestId("workbench-session-history")
      .selectOption(target.session);
    await expect
      .poll(
        async () => {
          const replay = await readReplayForWindow(page, target.id);
          return replay.includes("resume") && replay.includes(target.session) ? replay : "";
        },
        { timeout: 20_000 },
      )
      .not.toBe("");
    const argv = parseArgvJson(await readReplayForWindow(page, target.id), "FAKE_CODEX");
    expect(argv[0]).toBe("resume");
    expect(argv).toContain(target.session);
    expect(argv).not.toContain("--last");
  } finally {
    await launched.cleanup();
    rmSync(fakeBinDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
  }
});

test("T11.9：技能库导入、改名、替换保留配置，项目勾上后 Claude 窗口挂上插件目录", async () => {
  const fakeBinDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-skills-"));
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-skills-proj-"));
  const skillRepo = mkdtempSync(join(tmpdir(), "ffpane-e2e-skills-src-"));
  writePersistentFakeCli(fakeBinDir, "claude", "ANTHROPIC_API_KEY");
  writePersistentFakeCli(fakeBinDir, "codex", "OPENAI_API_KEY");
  // 和 GitHub 上下载的仓库一样：技能在下一层目录里，带一份空的配置模板
  const skillSrc = join(skillRepo, "e2e-probe-skill");
  mkdirSync(join(skillSrc, "scripts"), { recursive: true });
  writeFileSync(
    join(skillSrc, "SKILL.md"),
    "---\nname: e2e-probe-skill\ndescription: Probe skill for the FF-pane e2e test.\n---\n\n# Probe\n",
    "utf8",
  );
  writeFileSync(join(skillSrc, "scripts", "run.py"), "print('probe')\n", "utf8");
  writeFileSync(join(skillSrc, "image_api.env"), "OPENAI_API_KEY=\n", "utf8");

  const launched = await launchApp({ pathPrepend: fakeBinDir });
  try {
    const { app, page, dataRoot } = launched;
    await createProject(app, page, projectDir, "E2E Skills");
    await page.getByRole("button", { name: /^E2E Skills/ }).click();

    await app.evaluate(async ({ dialog }, path) => {
      // biome-ignore lint/suspicious/noExplicitAny: E2E 打桩
      (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, skillRepo);
    await gotoRoute(page, "/settings?group=skills");
    await expect(page.getByTestId("skills-empty")).toBeVisible();
    await page.getByTestId("skills-import").click();
    const row = page.getByTestId("skill-e2e-probe-skill");
    await expect(row).toBeVisible();
    await expect(row).toContainText("Needs Python");
    await expect(row).toContainText("No project uses it yet");

    const nameInput = page.getByTestId("skill-display-name-e2e-probe-skill");
    await nameInput.fill("Probe Tool");
    await nameInput.press("Enter");
    await expect(page.getByTestId("skill-title-e2e-probe-skill")).toHaveText("Probe Tool");
    await expect(row).toContainText("e2e-probe-skill");

    // 用户在技能库里填了配置，再导入同一个技能：要确认替换，配置文件保留
    const libraryConfig = join(dataRoot, "skills", "e2e-probe-skill", "image_api.env");
    writeFileSync(libraryConfig, "OPENAI_API_KEY=filled-by-user\n", "utf8");
    await page.getByTestId("skills-import").click();
    await page.getByRole("button", { name: "Replace", exact: true }).click();
    await expect
      .poll(() => readFileSync(libraryConfig, "utf8"))
      .toBe("OPENAI_API_KEY=filled-by-user\n");
    await expect(page.getByTestId("skill-title-e2e-probe-skill")).toHaveText("Probe Tool");

    // 项目卡片「配置」里勾上
    const projectId = await page.evaluate(async () => {
      // biome-ignore lint/suspicious/noExplicitAny: E2E
      const list = await (window as any).ffpane.invoke("projects:list");
      return (list as Array<{ id: string; name: string }>).find((p) => p.name === "E2E Skills")?.id;
    });
    expect(projectId).toBeTruthy();
    await gotoRoute(page, "/projects");
    await page.getByTestId(`project-bind-config-${projectId}`).click();
    const box = page.getByTestId("project-skill-e2e-probe-skill");
    await expect(box).toBeVisible();
    await expect(box).not.toBeChecked();
    await box.check();
    await page.getByTestId("project-config-save").click();
    await expect(page.getByTestId(`project-skills-count-${projectId}`)).toBeVisible();

    await page.evaluate(async () => {
      const invoke = (channel: string, req?: unknown) =>
        // biome-ignore lint/suspicious/noExplicitAny: E2E
        (window as any).ffpane.invoke(channel, req);
      const provider = await invoke("providers:create", {
        draft: {
          name: "Local Claude",
          templateId: "local-login",
          models: [{ id: "sonnet", label: "Sonnet", kind: "chat" }],
          defaultModelId: "sonnet",
          enabled: true,
        },
      });
      await invoke("profiles:create", {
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
        },
      });
    });

    await gotoRoute(page, "/workbench");
    await page.getByTestId("workbench-new-tab").click();
    await confirmAiWindow(page, "claude", undefined, undefined, "worker");
    const windowId = await requireWindowId(page, 0);
    await expect
      .poll(async () => readReplayForWindow(page, windowId), { timeout: 20_000 })
      .toContain("FAKE_CLAUDE_PLUGIN_SKILLS=");
    const replay = await readReplayForWindow(page, windowId);
    expect(replay).toContain("FAKE_CLAUDE_PLUGIN_SKILLS=e2e-probe-skill");
    const argv = parseArgvJson(replay, "FAKE_CLAUDE");
    const pluginDir = argv[argv.indexOf("--plugin-dir") + 1] ?? "";
    expect(pluginDir.startsWith(join(dataRoot, "skill-mounts"))).toBe(true);
    const chip = (
      await windowDetails(page, page.locator(`[data-window-id="${windowId}"]`))
    ).getByTestId("workbench-window-skills");
    await expect(chip).toHaveAttribute("data-mounted", "1");
    await expect(chip).toHaveAttribute("data-skipped", "0");
    // 技能库里那一份没被动过
    expect(readFileSync(libraryConfig, "utf8")).toBe("OPENAI_API_KEY=filled-by-user\n");
  } finally {
    await launched.cleanup();
    rmSync(fakeBinDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(skillRepo, { recursive: true, force: true });
  }
});

/** 假 CLI 打印的 base64 段（换行被终端折开时先拼回去）。 */
function readB64Marker(replay: string, marker: string): string {
  const flat = replay.replace(/\r?\n/g, "");
  const at = flat.indexOf(marker);
  if (at < 0) {
    return "";
  }
  const b64 = /^[A-Za-z0-9+/=]+/.exec(flat.slice(at + marker.length));
  return Buffer.from(b64?.[0] ?? "", "base64").toString("utf8");
}

async function seedLocalClaudeProfile(page: LaunchedApp["page"]): Promise<void> {
  await page.evaluate(async () => {
    const invoke = (channel: string, req?: unknown) =>
      // biome-ignore lint/suspicious/noExplicitAny: E2E
      (window as any).ffpane.invoke(channel, req);
    const provider = await invoke("providers:create", {
      draft: {
        name: "Local Claude",
        templateId: "local-login",
        models: [{ id: "sonnet", label: "Sonnet", kind: "chat" }],
        defaultModelId: "sonnet",
        enabled: true,
      },
    });
    await invoke("profiles:create", {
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
      },
    });
  });
}

test("T11.20：项目卡片存沙盒域名；可改+跑命令的 Claude 带项目内沙盒；全放开跳过启动确认；没装沙盒开不了", async () => {
  // 测的是 Claude 的 Windows 沙盒（内部开关、PowerShell 工具、sandboxuser 后端）；Mac、Linux 的沙盒参数由单测管
  test.skip(process.platform !== "win32", "Claude 的 Windows 沙盒");
  test.setTimeout(180_000);
  const fakeBinDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-sandbox-"));
  const projectDir = mkdtempSync(join(tmpdir(), "ffpane-e2e-sandbox-proj-"));
  seedFakeClaude(fakeBinDir);
  seedFakeCodex(fakeBinDir);
  const launched = await launchApp({ pathPrepend: fakeBinDir, retainDataRoot: true });
  let dataRoot = "";
  try {
    const { app, page } = launched;
    dataRoot = launched.dataRoot;
    await createProject(app, page, projectDir, "E2E Sandbox");
    const projectId = await page.evaluate(async () => {
      // biome-ignore lint/suspicious/noExplicitAny: E2E
      const list = await (window as any).ffpane.invoke("projects:list");
      return (list as Array<{ id: string; name: string }>).find((p) => p.name === "E2E Sandbox")
        ?.id;
    });
    expect(projectId).toBeTruthy();

    // 项目卡片：不合法的整份不存，报出是哪条；合法的存进去
    await page.getByTestId(`project-bind-config-${projectId}`).click();
    const domains = page.getByTestId("project-sandbox-domains");
    await expect(domains).toBeVisible();
    await domains.fill("unity3d.com\n*.com");
    await page.getByTestId("project-config-save").click();
    await expect(page.getByText(/\*\.com/).last()).toBeVisible();
    await domains.fill("Unity3D.com\n*.example.org");
    await page.getByTestId("project-config-save").click();
    await expect(page.getByTestId("project-config-dialog")).toBeHidden();
    const saved = await page.evaluate(async (id) => {
      // biome-ignore lint/suspicious/noExplicitAny: E2E
      const list = await (window as any).ffpane.invoke("projects:list");
      return (list as Array<{ id: string; sandboxNetworkDomains?: string[] }>).find(
        (p) => p.id === id,
      )?.sandboxNetworkDomains;
    }, projectId);
    expect(saved).toEqual(["unity3d.com", "*.example.org"]);

    await page.getByRole("button", { name: /^E2E Sandbox/ }).click();
    await seedLocalClaudeProfile(page);
    await gotoRoute(page, "/workbench");

    // 可改+跑命令：内部开关、命令工具放行、settings 里的 sandbox 段带上项目加的域名
    await page.getByTestId("workbench-new-tab").click();
    await confirmAiWindow(page, "claude", undefined, "edit-exec", "worker");
    const execId = await requireWindowId(page, 0);
    await expect
      .poll(async () => readReplayForWindow(page, execId), { timeout: 20_000 })
      .toContain("FAKE_CLAUDE_SETTINGS_B64=");
    const execReplay = await readReplayForWindow(page, execId);
    expect(execReplay).toContain("FAKE_CLAUDE_ENV_CLAUDE_CODE_NANKEEN_KESTREL=present");
    const execArgv = parseArgvJson(execReplay, "FAKE_CLAUDE");
    expect(execArgv).toContain("PowerShell");
    expect(execArgv).toContain("Bash");
    const execSettings = JSON.parse(readB64Marker(execReplay, "FAKE_CLAUDE_SETTINGS_B64=")) as {
      sandbox?: {
        failIfUnavailable?: boolean;
        windows?: { backend?: string };
        network?: { allowedDomains?: string[] };
      };
    };
    expect(execSettings.sandbox?.failIfUnavailable).toBe(true);
    expect(execSettings.sandbox?.windows?.backend).toBe("sandboxuser");
    expect(execSettings.sandbox?.network?.allowedDomains).toEqual(
      expect.arrayContaining(["pypi.org", "unity3d.com", "*.example.org"]),
    );

    // 全放开：跳过启动确认，没有沙盒
    await page.getByTestId("workbench-new-tab").click();
    await confirmAiWindow(page, "claude", undefined, "yolo", "worker");
    let yoloId = "";
    await expect
      .poll(
        async () => {
          const ids = await page
            .getByTestId("workbench-window")
            .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-window-id") ?? ""));
          yoloId = ids.find((id) => id !== "" && id !== execId) ?? "";
          return yoloId;
        },
        { timeout: 20_000 },
      )
      .not.toBe("");
    await expect
      .poll(async () => readReplayForWindow(page, yoloId), { timeout: 20_000 })
      .toContain("FAKE_CLAUDE_SETTINGS_B64=");
    const yoloReplay = await readReplayForWindow(page, yoloId);
    expect(yoloReplay).toContain("FAKE_CLAUDE_ENV_CLAUDE_CODE_NANKEEN_KESTREL=absent");
    const yoloSettings = JSON.parse(readB64Marker(yoloReplay, "FAKE_CLAUDE_SETTINGS_B64=")) as {
      sandbox?: unknown;
      skipDangerousModePermissionPrompt?: boolean;
    };
    expect(yoloSettings.skipDangerousModePermissionPrompt).toBe(true);
    expect(yoloSettings.sandbox).toBeUndefined();
  } finally {
    await launched.cleanup();
  }

  // 没装沙盒：可改+跑命令的 Claude 开不了，说清怎么办
  const missing = await launchApp({
    pathPrepend: fakeBinDir,
    dataRoot,
    extraEnv: { FF_PANE_E2E_CLAUDE_SANDBOX: "missing" },
  });
  try {
    const { page } = missing;
    await gotoRoute(page, "/projects");
    await page.getByRole("button", { name: /^E2E Sandbox/ }).click();
    await gotoRoute(page, "/workbench");
    await page.getByTestId("workbench-new-tab").click();
    await confirmAiWindow(page, "claude", undefined, "edit-exec", "worker");
    await expect(page.getByText(/Claude 沙盒没装/).first()).toBeVisible({ timeout: 20_000 });
  } finally {
    await missing.cleanup();
    rmSync(fakeBinDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});
