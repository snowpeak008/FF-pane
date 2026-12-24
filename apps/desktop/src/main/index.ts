import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveWindowCloseAction } from "@ff-pane/shared";
import { createConfigStore, resolveGlobalLayout } from "@ff-pane/storage";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  protocol,
  safeStorage,
  session,
  shell,
} from "electron";
import { CANVAS_IMAGE_SCHEME } from "../shared/canvas-image-url";
import { publishEvent, registerInvokeHandlers } from "../shared-ipc/server";
import { type AppMenuLanguage, installAppMenu, resolveAppMenuLanguage } from "./app-menu";
import { createClaudeSandboxHandlers } from "./claude-sandbox-admin";
import {
  type AppTray,
  closeAnswerOf,
  closeDialogOptions,
  createAppTray,
  createCloseAsker,
  decideClose,
  watchExternalClose,
} from "./close-to-tray";
import { installCsp } from "./csp";
import { createCursorAccountHandlers } from "./cursor-account";
import { createDataHandlers } from "./data";
import { resolveGlobalRoot } from "./data-root";
import {
  diagnosticsLogDir,
  forwardRendererReports,
  installDiagnostics,
  installMainLogFile,
  type MainWatchdog,
  offerToEndStaleInstance,
  readStaleInstance,
  startLocalCrashReporter,
  startMainWatchdog,
  watchWindowResponsiveness,
} from "./diagnostics";
import {
  createExternalLinksHandlers,
  startExternalLinksChannel,
} from "./external-links/links-main";
import { LINKS_PLUGIN_DEF } from "./external-links/links-plugin";
import { LINKS_ENDPOINT_FILE_NAME } from "./external-links/links-protocol";
import { createGeminiAccountHandlers } from "./gemini-account";
import { createKnowledgeLayer, type KnowledgeAgentApi } from "./knowledge";
import { localEmbedding } from "./local-embedding";
import type { MemoryIndexService } from "./memory-index";
import { createRemoteHandlers, startRemoteService } from "./remote/remote-main";
import type { RemoteService } from "./remote/remote-service";
import { createQuitCoordinator, type QuitCoordinatorDeps } from "./session/quit";
import { importLoginShellEnv } from "./shell-env";
import { startSmokeMode } from "./smoke";
import { runSqliteCheck } from "./sqlite-check";
import {
  conoutWorkerStats,
  createTerminalLayer,
  releaseAllConoutWorkers,
  runPtyCheck,
  type TerminalLayer,
} from "./terminal";
import {
  type AgyPluginMainOptions,
  createAgyPluginHandlers,
  createAgyPluginStatusReader,
  createLinksPluginHandlers,
  runAgyPluginAutoUpdate,
  shouldAutoUpdateAgyPlugin,
} from "./user-mods/agy-plugin-main";
import { loadWindowState, trackWindowState } from "./window-state";
import {
  createWorkbenchAuthRegistry,
  createWorkbenchCliLayer,
  releaseMcpForTerminalMetadata,
  type WorkbenchCliLayer,
} from "./workbench";
import { isAutomatedTestEnv } from "./workbench/codex-claim";
import { createLayoutFlushBridge, WORKBENCH_LAYOUT_FLUSH_BUDGET_MS } from "./workbench-flush";

const moduleDir = dirname(fileURLToPath(import.meta.url));
const isSmokeMode = process.argv.includes("--smoke");
/** electron-vite dev 会注入渲染层 dev server 地址；生产/冒烟模式下为空。 */
const devRendererUrl = process.env["ELECTRON_RENDERER_URL"];
/** 开发态窗口和任务栏图标；打包后窗口直接取 exe 自带图标（electron-builder win.icon）。 */
const devWindowIcon = app.isPackaged
  ? undefined
  : join(app.getAppPath(), "resources", "icon", "icon.ico");

/** Windows 说要关机后这么久以内的关闭都不问。 */
const SESSION_ENDING_MS = 60_000;

/** 从托盘退出后这么久窗口还在，就显示出来。存布局最多 0.8 秒。 */
const TRAY_QUIT_SHOW_AFTER_MS = 1_200;

/** 退出时等终端原生退出回调送到的上限。加上布局 flush（0.8 秒）仍在退出看门狗（5 秒）之内。 */
const TERMINAL_SETTLE_BUDGET_MS = 3_000;

/** 当前主窗口引用（目录选择器等原生弹窗挂靠父窗口时惰性取用）。 */
let mainWindow: BrowserWindow | null = null;
/** 终端层（T10.1）；退出时杀掉全部 PTY。 */
let terminalLayer: TerminalLayer | null = null;
/** 工作台 CLI 启动层（T10.4）；退出时清临时 MCP。 */
let workbenchCliLayer: WorkbenchCliLayer | null = null;
/** 远程主机服务（第三期起工作台的远程工具也用它）。 */
let remoteService: RemoteService | undefined;
/** 界面语言，菜单、托盘和关窗弹框用。 */
let uiLanguage: AppMenuLanguage = "zh-CN";
/** 右下角托盘图标；只在 Windows 上有。 */
let appTray: AppTray | undefined;
/** 软件自己要退出、系统在关机：关窗时不再问。 */
let quitRequested = false;
/** 主线程看门狗（T11.12）；冒烟模式不开。 */
let mainWatchdog: MainWatchdog | null = null;

/**
 * 开发态测试开关（T11.12 e2e）：让主线程永远卡住，模拟 2026-11-12 关窗卡死。
 * FF_PANE_TEST_FREEZE_MAIN=after:<毫秒> 启动后卡；=close 关窗时卡。打包后不认。
 */
const testFreezeMain = app.isPackaged ? undefined : process.env["FF_PANE_TEST_FREEZE_MAIN"];

function freezeMainThreadForTest(): void {
  console.error("[main] FF_PANE_TEST_FREEZE_MAIN: freezing the main thread");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

function createMainWindow(options: {
  readonly hidden: boolean;
  readonly flushLayouts?: () => Promise<void>;
  /** 关窗前先做的事（等管理者写交接，自己有上限）。抛错视同完成。 */
  readonly beforeClose?: () => Promise<void>;
  /** 点 X 时问最小化还是退出（close-to-tray.ts）。stay 就不关。 */
  readonly decideClose?: (window: BrowserWindow) => Promise<"quit" | "stay">;
}): BrowserWindow {
  const state = loadWindowState();
  const window = new BrowserWindow({
    title: "FF-pane",
    ...(devWindowIcon !== undefined ? { icon: devWindowIcon } : {}),
    width: state.width,
    height: state.height,
    ...(state.x !== undefined && state.y !== undefined ? { x: state.x, y: state.y } : {}),
    show: false,
    webPreferences: {
      preload: join(moduleDir, "../preload/index.cjs"),
      // 安全基线（技术选型 §2 / §3 硬性规则）
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  // 窗口顶上不显示「文件 / 编辑 / 查看 / 窗口」这一栏（Tony 2026-12-23）。
  // 菜单本身照常装着（app-menu.ts），复制粘贴、撤销、缩放、开发者工具这些快捷键都还在；
  // 不用 autoHideMenuBar，按 Alt 也不会再把这一栏叫出来。macOS 的菜单在系统顶栏，不受影响。
  window.setMenuBarVisibility(false);

  mainWindow = window;
  if (!isSmokeMode) {
    watchWindowResponsiveness(window);
    forwardRendererReports(window);
  }
  window.on("closed", () => {
    mainWindow = null;
  });
  if (options.flushLayouts !== undefined) {
    let allowClose = false;
    let closing = false;
    window.on("close", (event) => {
      if (allowClose) {
        return;
      }
      event.preventDefault();
      if (closing) {
        return;
      }
      const decide = options.decideClose;
      if (decide === undefined || quitRequested) {
        startClosing();
        return;
      }
      void decide(window)
        // 弹框出错就照原来的退出，不能关不掉。
        .catch((): "quit" => "quit")
        .then((answer) => {
          if (answer === "quit" && !closing && !window.isDestroyed()) {
            startClosing();
          }
        });
    });
    const startClosing = (): void => {
      closing = true;
      mainWatchdog?.markClosing();
      if (testFreezeMain === "close") {
        freezeMainThreadForTest();
      }
      const flush = options.flushLayouts;
      const finish = (): void => {
        if (window.isDestroyed()) {
          return;
        }
        allowClose = true;
        window.close();
      };
      const flushThenFinish = (): void => {
        if (flush === undefined) {
          finish();
          return;
        }
        void Promise.race([
          flush().then(
            () => undefined,
            () => undefined,
          ),
          new Promise<void>((resolve) => {
            setTimeout(resolve, WORKBENCH_LAYOUT_FLUSH_BUDGET_MS);
          }),
        ]).then(finish);
      };
      // 对话过长自动换新对话：开了的管理者先写好交接再关（docs/对话过长自动换新对话计划.md §4.3）。
      const before = options.beforeClose;
      if (before === undefined) {
        flushThenFinish();
        return;
      }
      void before().then(flushThenFinish, flushThenFinish);
    };
  }

  trackWindowState(window);
  window.on("ready-to-show", () => {
    if (!options.hidden) {
      if (state.maximized) {
        window.maximize();
      }
      window.show();
    }
  });

  // 安全基线：不开新窗口；http(s) 外链交给系统浏览器
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https:") || url.startsWith("http:")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  // 安全基线：禁止页面导航离开应用（开发模式放行 dev server 自身）
  window.webContents.on("will-navigate", (event, url) => {
    const allowed = devRendererUrl !== undefined && url.startsWith(devRendererUrl);
    if (!allowed) {
      event.preventDefault();
    }
  });

  if (devRendererUrl !== undefined && !isSmokeMode) {
    void window.loadURL(devRendererUrl);
  } else {
    void window.loadFile(
      join(moduleDir, "../renderer/index.html"),
      isSmokeMode ? { query: { smoke: "1" } } : undefined,
    );
  }
  return window;
}

function registerAppHandlers(): void {
  registerInvokeHandlers(ipcMain, {
    "app:get-info": () => ({
      name: "FF-pane",
      version: app.getVersion(),
      runtime: {
        electron: process.versions["electron"] ?? "unknown",
        chrome: process.versions["chrome"] ?? "unknown",
        node: process.versions.node,
      },
    }),
    // T0.3 i18n：系统语言检测统一由主进程提供（renderer 侧 navigator.language 不可靠）
    "app:get-locale": () => ({ locale: app.getLocale() }),
    "app:set-menu-language": (request) => {
      uiLanguage = request.language === "en-US" ? "en-US" : "zh-CN";
      installAppMenu(uiLanguage);
      appTray?.setLanguage(uiLanguage);
      return { ok: true as const };
    },
    "app:ping": (request) => ({
      reply: "pong" as const,
      echoed: request.message,
      repliedAt: Date.now(),
    }),
    "diagnostics:check-sqlite": () => runSqliteCheck(),
    "diagnostics:check-pty": () => runPtyCheck(),
  });
}

/** Linux 上记一行密钥存储的状态：钥匙串没起来时配置存不了密钥、远程起不来，日志里一眼看出原因。 */
function logLinuxKeyring(): void {
  if (process.platform !== "linux") {
    return;
  }
  try {
    console.log(
      `[secrets] safeStorage available=${safeStorage.isEncryptionAvailable()} backend=${safeStorage.getSelectedStorageBackend()}`,
    );
  } catch (error) {
    console.warn(`[secrets] safeStorage 状态读不出来：${String(error)}`);
  }
}

async function bootstrap(): Promise<void> {
  // 八：Mac、Linux 上从程序坞打开时 PATH 不全，先从登录 shell 拿（最多等 5 秒，Windows 不用）
  await importLoginShellEnv(process.platform, (message) => console.warn(`[main] ${message}`));
  if (!isSmokeMode) {
    installMainLogFile(join(resolveGlobalRoot(), "logs"));
    logLinuxKeyring();
    mainWatchdog = startMainWatchdog({ logDir: diagnosticsLogDir() });
    app.on("before-quit", () => mainWatchdog?.markClosing());
    const freezeAfter = /^after:(\d+)$/.exec(testFreezeMain ?? "");
    if (freezeAfter !== null) {
      setTimeout(freezeMainThreadForTest, Number(freezeAfter[1]));
    }
  }
  uiLanguage = resolveAppMenuLanguage(app.getLocale());
  installAppMenu(uiLanguage);
  installCsp(session.defaultSession, devRendererUrl !== undefined);
  registerAppHandlers();

  if (isSmokeMode) {
    startSmokeMode(() => createMainWindow({ hidden: true }));
    return;
  }

  // 正常启动：先做 R1 自检；失败给出明确的日志与弹窗，但不阻止窗口打开
  try {
    const report = runSqliteCheck();
    console.log(`[main] better-sqlite3 自检通过（SQLite ${report.sqliteVersion}）`);
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    console.error(`[main] ${message}`);
    dialog.showErrorBox("FF-pane：SQLite 自检失败", message);
  }

  // T10.1：普通启动不做 PTY 预检（避免 await 挡首屏）。自检只在 --smoke（见 smoke.ts）；
  // 工作台页 create 失败时由页面错误条呈现，不在此弹阻塞对话框。

  // 数据层接线：解析全局根、幂等初始化布局、注册 projects / dialog handlers。
  // 失败不阻止窗口打开（页面自身的错误态会呈现 IPC 失败原文）。
  const projectPtyCleanup: {
    killProject: (projectId: string) => void;
  } = {
    killProject: () => {
      // 终端层稍后注入
    },
  };
  // T10.5'：权威权限表在数据层与 CLI 启动层之间共享
  const workbenchAuthRegistry = createWorkbenchAuthRegistry();
  let sharedMemoryIndex: MemoryIndexService | undefined;
  try {
    const dataHandlers = await createDataHandlers(() => mainWindow, {
      onProjectRemoved: (projectId) => {
        projectPtyCleanup.killProject(projectId);
      },
      authRegistry: workbenchAuthRegistry,
      shareMemoryIndex: (service) => {
        sharedMemoryIndex = service;
      },
    });
    registerInvokeHandlers(ipcMain, dataHandlers);
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    console.error(`[main] 数据层初始化失败：${message}`);
    dialog.showErrorBox("FF-pane：数据目录初始化失败", message);
  }

  // 布局 flush 桥（T10.2'）：退出前向渲染端请求落盘防抖；ack 经 IPC 回传。
  const layoutFlush = createLayoutFlushBridge(() => {
    if (mainWindow === null || mainWindow.isDestroyed()) {
      return null;
    }
    return mainWindow.webContents;
  });
  registerInvokeHandlers(ipcMain, layoutFlush.handlers);

  // T10.11：旧会话编排已下线。退出只 flush 工作台布局。
  const quitDeps: QuitCoordinatorDeps = {
    hasInflight: () => false,
    prepare: async () => undefined,
    // T11.0d：退出前先杀终端、等它们的原生退出回调都送到，再让 Electron 拆 JS 环境。
    // 回调晚到会被 node-addon-api 变成 C++ 异常，主进程 abort（10-20 至 10-27 的崩溃）。
    // 七-3：路由器上用 UPnP 开的口子退出时删掉（远程服务自己限时 3 秒）。
    hasRuntimeResources: () =>
      (terminalLayer?.manager.hasUnsettledExits() ?? false) ||
      remoteService?.hasQuitCleanup() === true,
    closeRuntimes: async () => {
      const remoteCleanup = remoteService?.cleanupForQuit();
      const left = await terminalLayer?.manager.settleForQuit(TERMINAL_SETTLE_BUDGET_MS);
      await remoteCleanup;
      if (left !== undefined && left > 0) {
        console.error(`[main] ${left} terminal exit callback(s) still pending at quit`);
      }
      // T11.19：回调都送到以后再收终端输出工作线程，不等平时那 2 秒。
      releaseAllConoutWorkers();
    },
    runtimeCloseBudgetMs: TERMINAL_SETTLE_BUDGET_MS + 500,
    flushLayouts: () => layoutFlush.requestFlush(),
    quit: () => app.quit(),
    log: (message: string) => console.log(`[main] ${message}`),
  };

  // 退出钩子（T8.2b / T8.5c / T10.2'）：flush 布局 → 在飞收尾 → 关 opencode server。
  const quitCoordinator = createQuitCoordinator(quitDeps);
  app.on("before-quit", (event) => quitCoordinator.onBeforeQuit(event));

  // Cursor 账号管理（T11.18）：设置里看状态、软件里登录 / 退出 / 更新 / 安装。
  registerInvokeHandlers(
    ipcMain,
    createCursorAccountHandlers(() => mainWindow),
  );
  // Gemini 窗口（T11.23 §10）：agy 装没装、登没登录（读凭据管理器条目名），以及一键安装。
  registerInvokeHandlers(ipcMain, createGeminiAccountHandlers());
  // agy 的 ffpane 工具插件：用户在设置里自己添加/卸载；启动时只更新「已装且过期」的，没装的不补装。
  const agyPluginOptions: AgyPluginMainOptions = {
    spec: { execPath: process.execPath, moduleDir },
    appVersion: app.getVersion(),
    globalRoot: resolveGlobalRoot(),
    agyWindowsRunning: () =>
      terminalLayer?.manager
        .list()
        .some((record) => !record.exited && record.metadata?.["kind"] === "gemini") ?? false,
  };
  registerInvokeHandlers(ipcMain, createAgyPluginHandlers(agyPluginOptions));
  if (
    shouldAutoUpdateAgyPlugin({ isPackaged: app.isPackaged, automatedTest: isAutomatedTestEnv() })
  ) {
    void runAgyPluginAutoUpdate(agyPluginOptions).then((line) =>
      console.log(`[user-mods] ${line}`),
    );
  } else {
    console.log("[user-mods] 开发构建或自动化测试：不自动更新用户的 agy 插件");
  }
  // 外链（计划 外链总设计与Antigravity接入计划.md 第一期）：认出外部软件装在哪、记用户配的路径。只读，不连接。
  registerInvokeHandlers(ipcMain, createExternalLinksHandlers({ globalRoot: resolveGlobalRoot() }));
  // 外链插件（ffpane-links）：同样由用户在设置里添加，启动时只更新已装的。
  const linksPluginOptions: AgyPluginMainOptions = {
    ...agyPluginOptions,
    spec: {
      ...agyPluginOptions.spec,
      endpointFile: join(resolveGlobalRoot(), LINKS_ENDPOINT_FILE_NAME),
    },
  };
  registerInvokeHandlers(ipcMain, createLinksPluginHandlers(linksPluginOptions, LINKS_PLUGIN_DEF));
  if (
    shouldAutoUpdateAgyPlugin({ isPackaged: app.isPackaged, automatedTest: isAutomatedTestEnv() })
  ) {
    void runAgyPluginAutoUpdate(linksPluginOptions, LINKS_PLUGIN_DEF).then((line) =>
      console.log(`[user-mods] ${line}`),
    );
  }
  // 外链通道：只读，口令文件放自己的数据目录，退出时关。
  void startExternalLinksChannel({ globalRoot: resolveGlobalRoot() }).then((handle) => {
    if (handle !== undefined) {
      app.once("will-quit", () => {
        void handle.close();
      });
    }
  });
  // 远程主机（docs/远程主机开发计划.md）：本机身份、允许别的电脑连接、我连的设备。没起来只让远程功能不可用。
  remoteService = await startRemoteService({
    globalRoot: resolveGlobalRoot(),
    hostScript: app.isPackaged
      ? join(process.resourcesPath, "remote", "session-host.ps1")
      : join(app.getAppPath(), "resources", "remote", "session-host.ps1"),
    sandboxEntry: join(moduleDir, "remote-sandbox-session.js"),
    execPath: process.execPath,
    // 十：远程桌面 B 端截屏的小窗口。e2e 用假画面（不截开发机的真屏幕）。
    desktopCapture: {
      preload: join(moduleDir, "../preload/desktop.cjs"),
      page:
        devRendererUrl !== undefined
          ? { url: `${devRendererUrl.replace(/\/$/, "")}/desktop-capture.html` }
          : { file: join(moduleDir, "../renderer/desktop-capture.html") },
      fake:
        (process.env["FF_PANE_E2E"] === "1" && process.env["FF_PANE_DESKTOP_REAL"] !== "1") ||
        process.env["FF_PANE_DESKTOP_FAKE"] === "1",
      log: (message) => console.warn(`[remote] ${message}`),
    },
    // 十二：截窗口给 AI 看。e2e 用假窗口（不截开发机上真的窗口）。
    windowCapture: {
      fake: process.env["FF_PANE_E2E"] === "1" && process.env["FF_PANE_WINDOW_REAL"] !== "1",
    },
    // 十：远程桌面 A 端看画面的窗口
    desktopViewer: {
      preload: join(moduleDir, "../preload/desktop.cjs"),
      page:
        devRendererUrl !== undefined
          ? { url: `${devRendererUrl.replace(/\/$/, "")}/desktop-view.html` }
          : { file: join(moduleDir, "../renderer/desktop-view.html") },
    },
  });
  if (remoteService !== undefined) {
    const service = remoteService;
    registerInvokeHandlers(ipcMain, createRemoteHandlers(service));
    app.once("will-quit", () => {
      void service.close();
    });
  }
  // Claude 沙盒（T11.20）：设置里看状态、装、卸，走用户自己那份 Claude 的 claude sandbox 命令。
  registerInvokeHandlers(ipcMain, createClaudeSandboxHandlers());

  // 知识库层接线（T6.5）：索引库连接 + sqlite-vec 装载 + 导入编排。
  // 独立 try：装配失败（索引库损坏等）只让知识库页不可用，不牵连数据层与会话层。
  let knowledgeAgent: KnowledgeAgentApi | undefined;
  try {
    const knowledge = await createKnowledgeLayer(() => mainWindow);
    registerInvokeHandlers(ipcMain, knowledge.handlers);
    knowledgeAgent = knowledge.agent;
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    console.error(`[main] knowledge layer init failed: ${message}`);
  }

  // 终端层（T10.1 / T10.2）：内嵌 PTY 管理；失败只让工作台不可用。
  try {
    const configStore = createConfigStore(resolveGlobalLayout(resolveGlobalRoot()).configFile);
    // 本机嵌入模型（docs/收尾五项计划.md §6）：开着就在后台起；退出时关。
    void configStore
      .readConfig()
      .then((loaded) => localEmbedding.apply(loaded.localEmbedding))
      .catch(() => undefined);
    app.once("will-quit", () => localEmbedding.dispose());
    terminalLayer = createTerminalLayer(() => mainWindow, {
      getMaxWorkbenchWindows: async () => (await configStore.readConfig()).maxWorkbenchWindows,
      onTerminalExit: (metadata, terminalId, exit) => {
        const layer = workbenchCliLayer;
        if (layer !== null) {
          releaseMcpForTerminalMetadata(
            layer.mcpRegistry,
            metadata,
            layer.codexClaimer,
            layer.tokenRegistry,
          );
          // 本软件结束的（重启、续接）：排着的提醒等同一窗口的新终端接上再转过去。
          layer.idleQueue.drop(terminalId, { keepForRelaunch: exit.killed });
          const windowId = metadata?.["windowId"];
          if (typeof windowId === "string" && windowId.trim() !== "") {
            let outputTail: string | undefined;
            if (!exit.killed) {
              try {
                outputTail = terminalLayer?.manager.getReplayTail(terminalId, 8192);
              } catch {
                // 会话已经不在了：不认原因，照常报「自己退出了」
              }
            }
            layer.noteWindowExit(windowId, {
              ...exit,
              ...(outputTail !== undefined ? { outputTail } : {}),
            });
            layer.modelEffort.noteTerminalExit(windowId);
            void layer.rolePromptTemps.release(windowId);
            void layer.releaseConfigHub(windowId);
          }
        }
      },
      onUserInput: (terminalId, data) => {
        const queue = workbenchCliLayer?.idleQueue;
        if (queue === undefined) {
          return;
        }
        queue.noteInput(terminalId);
        if (data.includes("\r")) {
          queue.noteSubmit(terminalId);
        }
      },
      onUserComposing: (terminalId, composing) => {
        workbenchCliLayer?.idleQueue.noteComposing(terminalId, composing);
      },
    });
    projectPtyCleanup.killProject = (projectId) => {
      terminalLayer?.manager.killWhere(
        (metadata) => metadata !== undefined && metadata["projectId"] === projectId,
      );
    };
    registerInvokeHandlers(ipcMain, terminalLayer.handlers);

    workbenchCliLayer = await createWorkbenchCliLayer({
      ...(remoteService !== undefined ? { remote: remoteService.toolDeps() } : {}),
      manager: terminalLayer.manager,
      getWindow: () => mainWindow,
      getMaxWorkbenchWindows: async () => (await configStore.readConfig()).maxWorkbenchWindows,
      authRegistry: workbenchAuthRegistry,
      // 没添加 agy 插件就没有 ffpane 工具；查不出来（比如没装 agy）按「不知道」处理，不乱说。
      agyPluginInstalled: async () => {
        const view = await createAgyPluginStatusReader(agyPluginOptions)();
        if (view.state === "agy-missing") {
          return undefined;
        }
        return view.state === "installed" && view.enabled;
      },
      ...(sharedMemoryIndex !== undefined ? { memoryIndex: sharedMemoryIndex } : {}),
      ...(knowledgeAgent !== undefined ? { knowledge: knowledgeAgent } : {}),
    });
    registerInvokeHandlers(ipcMain, workbenchCliLayer.handlers);
    // 远程开发时 B 的主人留言送到这个项目的管理者那里（docs/远程多平台与联机方式计划.md §6.4）
    if (remoteService !== undefined) {
      const layer = workbenchCliLayer;
      remoteService.setOwnerNoteDelivery((input) => layer.deliverOwnerNote(input));
      // 人手动停了 AI 起的命令以后的来回确认（§15）
      remoteService.setInterruptBridge(layer.interrupts);
    }
    const canvasImages = workbenchCliLayer.handleCanvasImage;
    protocol.handle(CANVAS_IMAGE_SCHEME, (request) => canvasImages(request));

    app.on("will-quit", () => {
      const layer = terminalLayer;
      const cliLayer = workbenchCliLayer;
      if (cliLayer !== null) {
        void cliLayer.dispose();
        workbenchCliLayer = null;
      }
      if (layer === null) {
        return;
      }
      // 同步尽力杀；异步收尾不等待——进程即将退出
      void layer.dispose();
      terminalLayer = null;
    });
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    console.error(`[main] terminal layer init failed: ${message}`);
  }

  installDiagnostics({
    getWindow: () => mainWindow,
    terminalStats: () => terminalLayer?.manager.bufferStats() ?? { count: 0, bufferedBytes: 0 },
    conoutWorkerStats,
    onMemoryWarning: (warning) => {
      if (mainWindow !== null && !mainWindow.isDestroyed()) {
        publishEvent(mainWindow.webContents, "app:memory-warning", warning);
      }
    },
  });

  app.on("before-quit", () => {
    quitRequested = true;
  });
  // 自动化测试关窗就是要退出，不建托盘、不弹框。
  const trayWanted = process.platform === "win32" && !isAutomatedTestEnv();
  if (trayWanted) {
    appTray = createAppTray({
      iconPath: devWindowIcon ?? join(process.resourcesPath, "tray.ico"),
      language: uiLanguage,
      onOpen: showMainWindow,
      onQuit: quitFromTray,
    });
  }
  const closeConfig = createConfigStore(resolveGlobalLayout(resolveGlobalRoot()).configFile);
  let sessionEndingAt = 0;
  const runningTerminals = (): number =>
    terminalLayer?.manager.list().filter((record) => !record.exited).length ?? 0;
  const closeAsker = createCloseAsker({
    publish: (id) => {
      if (mainWindow !== null && !mainWindow.isDestroyed()) {
        publishEvent(mainWindow.webContents, "app:close-request", {
          id,
          running: runningTerminals(),
        });
      }
    },
    askNative: async () => {
      const options = closeDialogOptions(uiLanguage, runningTerminals());
      const { response, checkboxChecked } =
        mainWindow === null
          ? await dialog.showMessageBox(options)
          : await dialog.showMessageBox(mainWindow, options);
      return closeAnswerOf(response, checkboxChecked);
    },
    schedule: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      return () => {
        clearTimeout(timer);
      };
    },
  });
  registerInvokeHandlers(ipcMain, {
    "app:close-respond": (request) => {
      closeAsker.respond(request);
      return { ok: true as const };
    },
  });
  const window = createMainWindow({
    hidden: false,
    flushLayouts: () => layoutFlush.requestFlush(),
    beforeClose: () => workbenchCliLayer?.prepareQuitHandoff() ?? Promise.resolve(),
    ...(trayWanted
      ? {
          decideClose: (target: BrowserWindow) =>
            decideClose({
              mustQuit: () =>
                quitRequested ||
                closedByOthers() ||
                Date.now() - sessionEndingAt < SESSION_ENDING_MS,
              trayReady: () => appTray !== undefined,
              readAction: async () =>
                resolveWindowCloseAction((await closeConfig.readConfig()).windowCloseAction),
              saveAction: async (action) => {
                await closeConfig.updateConfig({ windowCloseAction: action });
              },
              ask: () => {
                // 从任务栏右键关闭时窗口可能是最小化的，先显示出来才看得到弹框。
                showMainWindow();
                return closeAsker.ask();
              },
              hide: () => {
                target.hide();
              },
            }),
        }
      : {}),
  });
  const closedByOthers = trayWanted ? watchExternalClose(window) : () => false;
  // Windows 关机、注销：不弹框，直接按退出收尾。用户可能又取消关机，所以只算一阵子。
  window.on("query-session-end", () => {
    sessionEndingAt = Date.now();
  });
}

/** 从托盘打开，或者再双击一次图标。 */
function showMainWindow(): void {
  const window = mainWindow;
  if (window === null || window.isDestroyed()) {
    return;
  }
  if (window.isMinimized()) {
    window.restore();
  }
  window.show();
  window.focus();
}

/**
 * 从托盘退出：和点 X 选退出走同一套（先等管理者写交接、存布局）。
 * 一下子没退掉多半是在等交接：把窗口显示出来，用户看得到进度，也能选不等。
 */
function quitFromTray(): void {
  const window = mainWindow;
  if (window === null || window.isDestroyed()) {
    app.quit();
    return;
  }
  quitRequested = true;
  window.close();
  setTimeout(() => {
    if (!window.isDestroyed()) {
      showMainWindow();
    }
  }, TRAY_QUIT_SHOW_AFTER_MS).unref();
}

/** ready 之前要做的：崩溃记录、画板图片协议。 */
function prepareBeforeReady(): void {
  if (!isSmokeMode) {
    startLocalCrashReporter();
  }
  // e2e：Playwright 启动 Electron 时强加 --password-store=basic（明文），Linux 上平台因此拒绝存密钥、远程起不来。
  // CI 起了真钥匙串后用这个变量改回去（后加的开关覆盖前面的）。只认测试变量，平常不碰。
  const e2ePasswordStore = process.env["FF_PANE_E2E_PASSWORD_STORE"];
  if (
    process.platform === "linux" &&
    process.env["FF_PANE_E2E"] === "1" &&
    e2ePasswordStore !== undefined &&
    e2ePasswordStore !== "basic"
  ) {
    app.commandLine.appendSwitch("password-store", e2ePasswordStore);
  }
  // 十一：Linux Wayland 上远程桌面截屏走 PipeWire（系统每次会问共享哪块屏）
  if (process.platform === "linux" && process.env["XDG_SESSION_TYPE"] === "wayland") {
    app.commandLine.appendSwitch("enable-features", "WebRTCPipeWireCapturer");
  }
  // 画板图片协议（T11.0d）：要在 ready 之前登记成标准、安全、可跨源，<img> 和 canvas 导出才都能用。
  protocol.registerSchemesAsPrivileged([
    {
      scheme: CANVAS_IMAGE_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}

/** 拿到单实例锁之后：再双击时把窗口切到前面，然后正常启动。 */
function runAsPrimary(): Promise<void> {
  app.on("second-instance", showMainWindow);
  return app.whenReady().then(bootstrap);
}

function exitOnStartupFailure(thrown: unknown): void {
  console.error(`[main] 启动失败：${String(thrown)}`);
  app.exit(1);
}

// T11.0d：只开一份。再双击启动时把已有的窗口切到前面，新的这份直接退出。
// 冒烟自检要能和正在用的 FF-pane 同时跑，不拿锁。
// T11.12：上一份卡死时它收不到「切到前面」，还占着锁，再双击就永远打不开。先看它留下的
// instance.json：心跳停了 30 秒以上、进程还在，就问要不要结束它重新打开。
const staleInstance = isSmokeMode ? undefined : readStaleInstance(Date.now());
if (staleInstance !== undefined) {
  prepareBeforeReady();
  app
    .whenReady()
    .then(() => offerToEndStaleInstance(readStaleInstance))
    .then(async (ended) => {
      if (!ended || !app.requestSingleInstanceLock()) {
        app.quit();
        return;
      }
      await runAsPrimary();
    })
    .catch(exitOnStartupFailure);
} else if (isSmokeMode || app.requestSingleInstanceLock()) {
  prepareBeforeReady();
  runAsPrimary().catch(exitOnStartupFailure);
} else {
  app.quit();
}

app.on("window-all-closed", () => {
  // 单窗口应用：所有平台关窗即退出（macOS 常驻托盘习惯留待后续任务决策）
  app.quit();
});
