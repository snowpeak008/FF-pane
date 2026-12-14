/**
 * 远程主机在主进程的接线：IPC 处理（设置里「远程」一组用）。
 * 规矩在 remote-service.ts 和各个模块里；这里只把界面的请求转过去，出错回人能看懂的话。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { isWorkbenchPermissionLevel, sandboxNetworkDomainsFor } from "@ff-pane/shared";
import { createProjectRegistry } from "@ff-pane/storage";
import { clipboard, powerSaveBlocker, screen } from "electron";
import type {
  RemoteClientResult,
  RemoteHostResult,
  RemoteSessionEventView,
} from "../../shared-ipc/contracts";
import type { InvokeHandlers } from "../../shared-ipc/server";
import { createSafeStorageBackend, createSecretStore, resolveSecretsFile } from "../secrets";
import { clearAuditLog, readAuditEntries } from "./audit";
import { isValidHost } from "./client-config";
import { createDesktopCapture, type DesktopCaptureOptions } from "./desktop-capture";
import { createInjectorFor, createRecordingInjector } from "./desktop-inject";
import type { Rect } from "./desktop-input";
import { DesktopInputHost } from "./desktop-input-host";
import { desktopPermissions, openDesktopPermission } from "./desktop-permissions";
import { type DesktopViewerOptions, DesktopViewers } from "./desktop-viewer";
import { isRemoteShell, isValidPort } from "./host-config";
import { HostSessions } from "./host-sessions";
import type { KeyVault } from "./identity";
import {
  DEFAULT_LOCAL_FEATURES,
  type FeatureRange,
  isRemoteSwitchName,
  type LocalFeatures,
  parseFeatureList,
  REMOTE_BASELINE_FEATURES,
  REMOTE_FEATURE_VERSIONS,
} from "./protocol";
import { coerceRecipe } from "./recipes";
import { isRelayUser } from "./relay";
import { RemoteService } from "./remote-service";
import { installSandbox, readSandboxStatus } from "./sandbox-admin";
import { createWindowCapture, type WindowCaptureOptions } from "./window-capture";

type RemoteChannel = Extract<keyof InvokeHandlers, `remote:${string}`>;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createRemoteHandlers(service: RemoteService): Pick<InvokeHandlers, RemoteChannel> {
  const simple = async (
    action: () => Promise<unknown> | unknown,
  ): Promise<{ readonly ok: boolean; readonly error?: string }> => {
    try {
      await action();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: message(error) };
    }
  };
  const requireSessions = () => {
    const sessions = service.hostSessions;
    if (sessions === undefined) {
      throw new Error("远程会话没准备好");
    }
    return sessions;
  };
  const host = async (action: () => Promise<void> | void): Promise<RemoteHostResult> => {
    try {
      await action();
      return { ok: true, host: await service.hostView() };
    } catch (error) {
      return { ok: false, error: message(error), host: await service.hostView() };
    }
  };
  const client = async (
    action: () => Promise<unknown> | undefined,
  ): Promise<RemoteClientResult> => {
    try {
      await action();
      return { ok: true, client: await service.clientView() };
    } catch (error) {
      return { ok: false, error: message(error), client: await service.clientView() };
    }
  };
  return {
    "remote:host-view": () => service.hostView(),
    "remote:set-name": ({ name }) => host(() => service.setName(String(name))),
    "remote:set-enabled": ({ enabled }) => host(() => service.setEnabled(enabled === true)),
    "remote:set-port": ({ port }) =>
      host(() => {
        if (!isValidPort(port)) {
          throw new Error("端口要在 1024 到 65535 之间");
        }
        return service.setPort(port);
      }),
    "remote:set-public": ({ enabled, host: publicHost, port, upnp }) =>
      host(() =>
        service.setPublicAccess({
          enabled: enabled === true,
          ...(typeof upnp === "boolean" ? { upnp } : {}),
          ...(typeof publicHost === "string" ? { host: publicHost } : {}),
          ...(typeof port === "number" || port === null ? { port } : {}),
        }),
      ),
    "remote:unblock-source": ({ address }) =>
      host(() => {
        service.unblockSource(String(address));
      }),
    "remote:share-set": ({ projectId, maxPermission, shell }) =>
      host(() => {
        if (!isWorkbenchPermissionLevel(maxPermission) || !isRemoteShell(shell)) {
          throw new Error("权限档或命令行不对");
        }
        return service.setShare({ projectId: String(projectId), maxPermission, shell });
      }),
    "remote:share-remove": ({ projectId }) => host(() => service.removeShare(String(projectId))),
    "remote:pairing-create": ({ projectIds }) =>
      host(() => service.createPairing(Array.isArray(projectIds) ? projectIds.map(String) : [])),
    "remote:pairing-cancel": () => host(() => service.cancelPairing()),
    "remote:peer-remove": ({ deviceId }) => host(() => service.removePeer(String(deviceId))),
    "remote:peer-set-projects": ({ deviceId, projectIds }) =>
      host(() =>
        service.setPeerProjects(
          String(deviceId),
          Array.isArray(projectIds) ? projectIds.map(String) : [],
        ),
      ),
    "remote:peer-pause": ({ deviceId, paused }) =>
      host(() => service.setPeerPaused(String(deviceId), paused === true)),
    "remote:peer-disconnect": ({ deviceId }) =>
      host(() => service.disconnectPeer(String(deviceId))),
    "remote:peer-switch": ({ deviceId, name, on }) =>
      host(() => {
        if (!isRemoteSwitchName(name)) {
          throw new Error("没有这个开关");
        }
        return service.setPeerSwitch(String(deviceId), name, on === true);
      }),
    "remote:peer-switch-dismiss": ({ deviceId, name }) =>
      host(() => {
        if (!isRemoteSwitchName(name)) {
          throw new Error("没有这个开关");
        }
        return service.dismissSwitchRequest(String(deviceId), name);
      }),
    "remote:switch-request": async ({ deviceId, name }) => {
      try {
        if (!isRemoteSwitchName(name)) {
          throw new Error("没有这个开关");
        }
        const result = await service.requestSwitch(String(deviceId), name);
        return { ok: true, already: result.already };
      } catch (error) {
        return { ok: false, error: message(error) };
      }
    },
    "remote:transfers": async () => ({
      transfers: await service.transfersView().catch(() => []),
      inbox: await service.inboxView().catch(() => []),
    }),
    "remote:transfer-cancel": ({ id }) => simple(() => service.transfers.cancel(String(id))),
    "remote:transfer-retry": ({ id }) => simple(() => service.transfers.retry(String(id))),
    "remote:inbox-cancel": ({ projectId, id }) =>
      simple(() => service.cancelInbox(String(projectId), String(id))),
    "remote:recipes": ({ projectId }) => service.recipesView(String(projectId)),
    "remote:recipe-save": ({ projectId, recipe }) =>
      simple(() => {
        const coerced = coerceRecipe(recipe);
        if (coerced === undefined) {
          throw new Error("做法不对");
        }
        return service.saveRecipe(String(projectId), coerced);
      }),
    "remote:recipe-delete": ({ projectId, id }) =>
      simple(() => service.deleteRecipe(String(projectId), String(id))),
    "remote:recipe-reviewed": ({ projectId, id }) =>
      simple(() => service.recipeReviewed(String(projectId), String(id))),
    "remote:recipe-stop": ({ runId }) =>
      simple(() => {
        if (service.recipeRunner.stop(String(runId), "B 的主人停了", true) === undefined) {
          throw new Error("没有这次运行");
        }
      }),
    "remote:window-busy": async ({ projectId, windowId }) => ({
      items: await service.windowBusy(String(projectId), String(windowId)).catch(() => []),
    }),
    "remote:window-closing": ({ windowId }) => simple(() => service.windowClosed(String(windowId))),
    "remote:client-view": () => service.clientView(),
    "remote:refresh": async () => {
      await service.refresh();
      return service.clientView();
    },
    "remote:discover": async () => ({ found: await service.discover() }),
    "remote:probe": async ({ host: address, port, viaRelayPort }) => {
      const relayPort = isValidPort(viaRelayPort) ? viaRelayPort : undefined;
      if (relayPort === undefined && (!isValidHost(address) || !isValidPort(port))) {
        return { ok: false, error: "地址或端口不对" };
      }
      try {
        return { ok: true, ...(await service.probe(address, port, relayPort)) };
      } catch (error) {
        return { ok: false, error: message(error) };
      }
    },
    "remote:pair": ({ host: address, port, code, hostKey, viaRelayPort }) =>
      client(() => {
        const relayPort = isValidPort(viaRelayPort) ? viaRelayPort : undefined;
        if (relayPort === undefined && (!isValidHost(address) || !isValidPort(port))) {
          throw new Error("地址或端口不对");
        }
        if (!/^\d{6}$/.test(String(code).trim())) {
          throw new Error("配对码是 6 位数字");
        }
        return service.pair({
          host: address,
          port,
          code: String(code),
          hostKey: String(hostKey),
          ...(relayPort !== undefined ? { viaRelayPort: relayPort } : {}),
        });
      }),
    "remote:device-remove": ({ deviceId }) => client(() => service.removeDevice(String(deviceId))),
    "remote:device-reconnect": ({ deviceId }) => client(() => service.reconnect(String(deviceId))),
    "remote:desktop-open": ({ deviceId }) => client(() => service.showDesktop(String(deviceId))),
    // 十一：远程桌面在本机要的系统权限（Mac 的屏幕录制、辅助功能；Linux Wayland 只能看）
    "remote:desktop-permissions": async () => desktopPermissions(desktopCanInject),
    "remote:desktop-permission-open": async ({ kind }) => {
      await openDesktopPermission(kind === "accessibility" ? "accessibility" : "screen");
      return desktopPermissions(desktopCanInject);
    },
    // 只在 e2e 里有东西：远程桌面收到的键鼠（只记下来、没注入）
    "remote:desktop-input-log": async () => ({
      entries: process.env["FF_PANE_E2E"] === "1" ? [...e2eDesktopInputLog] : [],
    }),
    "remote:device-reroute": ({ deviceId }) =>
      client(() => service.rerouteDevice(String(deviceId))),
    "remote:records-view": ({ projectId }) => service.recordsView(String(projectId)),
    "remote:records-has": async ({ projectId }) => ({
      has: await service.hasRecords(String(projectId)).catch(() => false),
    }),
    "remote:records-note": async ({ projectId, folder, text }) => {
      try {
        await service.addRecordsNote(String(projectId), String(folder), String(text));
        return { ok: true };
      } catch (error) {
        return { ok: false, error: message(error) };
      }
    },
    "remote:workspace-add": ({ projectId, deviceId, remoteProjectId, label }) =>
      client(() =>
        service.addWorkspace({
          projectId: String(projectId),
          deviceId: String(deviceId),
          remoteProjectId: String(remoteProjectId),
          label: String(label),
        }),
      ),
    "remote:workspace-remove": ({ id }) => client(() => service.removeWorkspace(String(id))),
    "remote:audit-list": async () => ({ entries: await readAuditEntries(service.auditLogFile) }),
    "remote:audit-clear": async () => {
      await clearAuditLog(service.auditLogFile);
      return { ok: true };
    },
    "remote:relay-view": () => service.relayView(),
    "remote:relay-set": async ({ host: address, port, user, publish, listenPort }) => {
      try {
        const text = String(address ?? "").trim();
        if (text !== "" && !isValidHost(text)) {
          throw new Error("服务器地址不对");
        }
        if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535) {
          throw new Error("SSH 端口不对");
        }
        if (!isRelayUser(user)) {
          throw new Error("账户名只能是小写字母、数字、下划线、减号");
        }
        if (!isValidPort(listenPort)) {
          throw new Error("服务器上的端口要在 1024 到 65535 之间");
        }
        await service.setRelay({ host: text, port, user, publish: publish === true, listenPort });
        return { ok: true, relay: await service.relayView() };
      } catch (error) {
        return { ok: false, error: message(error), relay: await service.relayView() };
      }
    },
    "remote:relay-probe": async () => {
      try {
        return { ok: true, ...(await service.probeRelay()) };
      } catch (error) {
        return { ok: false, error: message(error) };
      }
    },
    "remote:relay-trust": async ({ hostKey }) => {
      try {
        await service.trustRelay(String(hostKey));
        return { ok: true, relay: await service.relayView() };
      } catch (error) {
        return { ok: false, error: message(error), relay: await service.relayView() };
      }
    },
    "remote:relay-script": async () => ({ script: await service.relayScript() }),
    "remote:sandbox-status": () => readSandboxStatus(resolveSrtWinPath()),
    "remote:sandbox-install": async () => {
      const result = await installSandbox(resolveSrtWinPath());
      return { ...result, status: await readSandboxStatus(resolveSrtWinPath()) };
    },
    "remote:host-sessions": async ({ after }) => {
      const sessions = service.hostSessions;
      const from = typeof after === "number" ? after : 0;
      return {
        sessions: sessions?.list() ?? [],
        events: sessions?.eventsAfter(from) ?? [],
      };
    },
    "remote:host-session-manual": ({ sessionId, manual }) =>
      simple(() => requireSessions().setManual(String(sessionId), manual === true)),
    "remote:host-session-run": ({ sessionId, command }) =>
      simple(() => {
        const text = String(command);
        if (text.trim() === "") {
          throw new Error("命令不能空");
        }
        return requireSessions().ownerRun(String(sessionId), text);
      }),
    "remote:host-session-interrupt": ({ sessionId }) =>
      simple(() => requireSessions().interruptSession(String(sessionId))),
    "remote:client-session": async ({ workspaceId, after }) => {
      try {
        const response = await service.clientSession(
          String(workspaceId),
          typeof after === "number" ? after : 0,
        );
        if (!response.ok) {
          return { ok: false, error: response.error, events: [], busy: false, manual: false };
        }
        return {
          ok: true,
          events: Array.isArray(response["events"])
            ? (response["events"] as RemoteSessionEventView[])
            : [],
          busy: response["busy"] === true,
          manual: response["manual"] === true,
          ...(typeof response["cwd"] === "string" ? { cwd: response["cwd"] } : {}),
        };
      } catch (error) {
        return { ok: false, error: message(error), events: [], busy: false, manual: false };
      }
    },
    "remote:client-session-run": ({ workspaceId, command }) =>
      simple(async () => {
        const text = String(command);
        if (text.trim() === "") {
          throw new Error("命令不能空");
        }
        const response = await service.clientRun(String(workspaceId), text);
        if (!response.ok) {
          throw new Error(response.error);
        }
      }),
    "remote:client-interrupt-preview": ({ workspaceId }) =>
      service.clientInterruptPreview(String(workspaceId)).catch(() => ({ unknown: true as const })),
    "remote:client-session-interrupt": ({ workspaceId, expectStartedAt }) =>
      simple(async () => {
        const response = await service.clientInterrupt(
          String(workspaceId),
          typeof expectStartedAt === "number" ? expectStartedAt : undefined,
        );
        if (!response.ok) {
          throw new Error(response.error);
        }
      }),
  };
}

/** e2e 里远程桌面收到的键鼠（只记下来，不注入）。 */
export const e2eDesktopInputLog: string[] = [];
/** 本机能不能注入键鼠（不能就只能看；十一）。 */
let desktopCanInject = false;

/**
 * 一块显示器在桌面上的位置，单位按注入的要求：Windows 物理像素、Mac 点（就是 Electron 的单位）、
 * Linux X11 像素（Electron 的单位乘缩放）。找不到就用主显示器。
 */
function displayBounds(displayId: string | undefined): Rect {
  const display =
    screen.getAllDisplays().find((d) => String(d.id) === displayId) ?? screen.getPrimaryDisplay();
  if (process.platform === "win32") {
    return screen.dipToScreenRect(null, display.bounds);
  }
  if (process.platform === "linux") {
    const scale = display.scaleFactor;
    return {
      x: Math.round(display.bounds.x * scale),
      y: Math.round(display.bounds.y * scale),
      width: Math.round(display.bounds.width * scale),
      height: Math.round(display.bounds.height * scale),
    };
  }
  return display.bounds;
}

/** 主进程里的系统加密存储（Windows 上是 DPAPI）。 */
export function createRemoteKeyVault(globalRoot: string): KeyVault {
  const store = createSecretStore({
    backend: createSafeStorageBackend(),
    secretsFile: resolveSecretsFile(globalRoot),
  });
  return {
    storeSecret: async (plaintext) => String(await store.storeSecret(plaintext)),
    revealSecret: (ref) => store.revealSecret(ref as never),
    forgetSecret: async (ref) => {
      await store.deleteSecret(ref as never).catch(() => undefined);
    },
  };
}

/** 建远程主机服务。失败只记日志（远程功能不可用），不影响 FF-pane 启动。 */
/** srt-win.exe 在哪（安装版里它被解包到 app.asar.unpacked，asar 里的路径执行不了）。 */
export function resolveSrtWinPath(): string {
  const entry = createRequire(import.meta.url).resolve("@anthropic-ai/sandbox-runtime");
  const root = dirname(dirname(entry));
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return join(root, "vendor", "srt-win", arch, "srt-win.exe").replace(
    /app\.asar([\\/])/,
    "app.asar.unpacked$1",
  );
}

/**
 * Mac、Linux：会话脚本复制一份到 ~/.aiworkbench/remote/session-host.sh 再用（九）。
 * Linux 的 AppImage 每次启动把程序挂在 /tmp/.mount_<随机> 下，路径会变，沙盒里也不一定读得到 FUSE 挂载；
 * 放在本人目录里路径固定、沙盒读得到。内容变了（升级）才重写。复制不了就用原来的。
 */
export function stablePosixHostScript(hostScriptPs1: string, globalRoot: string): string {
  const source = hostScriptPs1.replace(/\.ps1$/i, ".sh");
  const target = join(globalRoot, "remote", "session-host.sh");
  try {
    const content = readFileSync(source, "utf8");
    if (!existsSync(target) || readFileSync(target, "utf8") !== content) {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
    }
    return target;
  } catch {
    return source;
  }
}

/**
 * Linux 沙盒用的 apply-seccomp 在哪（九；安装版里被解包到 app.asar.unpacked）。没有就是 undefined，
 * sandbox-runtime 照样能跑，只是挡不住沙盒里的程序连 Unix 套接字。
 */
export function resolveSeccompApplyPath(): string | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  const entry = createRequire(import.meta.url).resolve("@anthropic-ai/sandbox-runtime");
  const root = dirname(dirname(entry));
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const file = join(root, "vendor", "seccomp", arch, "apply-seccomp").replace(
    /app\.asar([\\/])/,
    "app.asar.unpacked$1",
  );
  return existsSync(file) ? file : undefined;
}

/**
 * 只在 e2e 里认（FF_PANE_E2E=1）：让这个 FF-pane 假装会的功能不一样（设计 §5.10、§11 的测试）。
 * - FF_PANE_REMOTE_FEATURES=baseline：像 2.1.x 一样打招呼时不报功能；
 * - FF_PANE_REMOTE_FEATURES=names-only：像 2.2.x 一样只报名字、不报版本，也不要求核心功能；
 * - FF_PANE_REMOTE_FEATURES=shell,fs@2-2,…：只报这些（可以带假的新功能名）；
 *   `名字@版本` 或 `名字@版本-最低版本` 改这个功能的版本，没写的按本机功能表；
 * - FF_PANE_REMOTE_REQUIRED_FEATURES=a,b：要求对方必须会这些（核心功能）。
 */
export function e2eLocalFeatures(env: NodeJS.ProcessEnv): LocalFeatures | undefined {
  if (env["FF_PANE_E2E"] !== "1") {
    return undefined;
  }
  const entries = (value: string | undefined): readonly string[] | undefined =>
    value === undefined || value.trim() === ""
      ? undefined
      : value
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry !== "");
  const features = env["FF_PANE_REMOTE_FEATURES"]?.trim();
  const required = parseFeatureList(entries(env["FF_PANE_REMOTE_REQUIRED_FEATURES"]) ?? []);
  const requiredSet = env["FF_PANE_REMOTE_REQUIRED_FEATURES"] !== undefined;
  if (features === undefined && !requiredSet) {
    return undefined;
  }
  if (features === "baseline") {
    return {
      features: REMOTE_BASELINE_FEATURES,
      required: requiredSet ? (required ?? []) : [],
      report: false,
    };
  }
  if (features === "names-only") {
    return {
      features: DEFAULT_LOCAL_FEATURES.features,
      required: requiredSet ? (required ?? []) : [],
      report: true,
    };
  }
  const versions: Record<string, FeatureRange> = { ...REMOTE_FEATURE_VERSIONS };
  const names: string[] = [];
  for (const entry of entries(features) ?? DEFAULT_LOCAL_FEATURES.features) {
    const match = /^([^@]+)(?:@(\d+)(?:-(\d+))?)?$/.exec(entry);
    const name = match?.[1];
    if (name === undefined || parseFeatureList([name])?.length !== 1) {
      continue;
    }
    names.push(name);
    if (match?.[2] !== undefined) {
      const version = Number(match[2]);
      versions[name] = { version, min: match[3] !== undefined ? Number(match[3]) : version };
    }
  }
  return {
    features: names,
    required: requiredSet ? (required ?? []) : DEFAULT_LOCAL_FEATURES.required,
    versions,
    report: true,
  };
}

export async function startRemoteService(options: {
  readonly globalRoot: string;
  readonly onChanged?: () => void;
  /** session-host.ps1 的完整路径。 */
  readonly hostScript: string;
  /** 沙盒小进程脚本（out/main/remote-sandbox-session.js）。 */
  readonly sandboxEntry: string;
  readonly execPath: string;
  /** 远程桌面 B 端截屏（十）。没给就不能被远控。 */
  readonly desktopCapture?: DesktopCaptureOptions;
  /** 远程桌面 A 端看画面的窗口（十）。没给就开不了远程桌面。 */
  readonly desktopViewer?: Pick<DesktopViewerOptions, "preload" | "page">;
  /** 截窗口给 AI 看（十二）。没给就不能截。 */
  readonly windowCapture?: WindowCaptureOptions;
}): Promise<RemoteService | undefined> {
  try {
    const registry = createProjectRegistry(join(options.globalRoot, "projects.json"));
    const e2eFeatures = e2eLocalFeatures(process.env);
    // 十：远程桌面 B 端的截屏和键鼠。e2e 里键鼠只记下来，不动开发机的真鼠标。
    const capture =
      options.desktopCapture !== undefined
        ? createDesktopCapture(options.desktopCapture)
        : undefined;
    const injector =
      capture === undefined
        ? undefined
        : process.env["FF_PANE_E2E"] === "1"
          ? createRecordingInjector(e2eDesktopInputLog)
          : createInjectorFor();
    desktopCanInject = injector !== undefined;
    const inputHost =
      capture !== undefined
        ? new DesktopInputHost({
            injector,
            screenBounds: (deviceId) => displayBounds(capture.screenOf(deviceId)?.displayId),
            now: () => Date.now(),
            clipboard: {
              read: () => clipboard.readText(),
              write: (text) => clipboard.writeText(text),
            },
          })
        : undefined;
    const desktopDeps =
      capture !== undefined
        ? {
            screens: capture.screens,
            attachVideo: capture.attachVideo,
            ...(inputHost !== undefined ? { attachInput: inputHost.attach } : {}),
          }
        : undefined;
    const service = new RemoteService({
      globalRoot: options.globalRoot,
      vault: createRemoteKeyVault(options.globalRoot),
      listProjects: async () =>
        (await registry.listProjects()).map((p) => ({
          id: String(p.id),
          name: p.name,
          rootPath: p.rootPath,
        })),
      ...(options.onChanged !== undefined ? { onChanged: options.onChanged } : {}),
      ...(e2eFeatures !== undefined ? { features: e2eFeatures } : {}),
      ...(desktopDeps !== undefined ? { desktopDeps } : {}),
      ...(options.windowCapture !== undefined
        ? { captureWindow: createWindowCapture(options.windowCapture) }
        : {}),
      // 十：有电脑开了「远控电脑」时不让屏幕熄灭、不让睡眠（§14.6）
      powerBlocker: {
        start: () => powerSaveBlocker.start("prevent-display-sleep"),
        stop: (id) => {
          if (powerSaveBlocker.isStarted(id)) {
            powerSaveBlocker.stop(id);
          }
        },
      },
    });
    await service.start();
    if (inputHost !== undefined) {
      service.setDesktopInputActivity(() => inputHost.lastRemoteInputAt());
    }
    if (options.desktopViewer !== undefined) {
      service.setDesktopViewers(
        new DesktopViewers({
          ...options.desktopViewer,
          openStream: (deviceId, kind, screen) => service.openDesktopStream(deviceId, kind, screen),
          deviceName: async (deviceId) =>
            (await service.readClientConfig()).devices.find((d) => d.deviceId === deviceId)?.name ??
            deviceId,
          log: (message) => console.warn(`[remote] ${message}`),
          clipboard: {
            read: () => clipboard.readText(),
            write: (text) => clipboard.writeText(text),
          },
        }),
      );
    }
    service.attachSessions(
      new HostSessions({
        globalRoot: options.globalRoot,
        hostScript: options.hostScript,
        ...(process.platform !== "win32"
          ? { hostScriptSh: stablePosixHostScript(options.hostScript, options.globalRoot) }
          : {}),
        sandboxEntry: options.sandboxEntry,
        execPath: options.execPath,
        srtWinPath: resolveSrtWinPath,
        seccompPath: resolveSeccompApplyPath,
        allowedDomains: async (projectId) => {
          const project = (await registry.listProjects()).find((p) => String(p.id) === projectId);
          return sandboxNetworkDomainsFor(project?.sandboxNetworkDomains);
        },
        audit: service.audit,
        addNote: (deviceId, note) => service.addNote(deviceId, note),
        now: () => Date.now(),
        ...(options.onChanged !== undefined ? { onChanged: options.onChanged } : {}),
      }),
    );
    return service;
  } catch (error) {
    console.error(`[remote] 远程主机没启动：${message(error)}`);
    return undefined;
  }
}
