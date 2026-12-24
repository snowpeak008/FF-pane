/**
 * agy 工具插件在主进程的接线：IPC 处理、启动时自动更新（只更新已装的）。
 * 规矩和判断都在 `agy-plugin.ts`；这里只把真实的 agy、文件系统、台账接上去。
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { writeTextAtomic } from "@ff-pane/storage";
import type { AgyPluginActionResult, AgyPluginView } from "../../shared-ipc/contracts";
import type { InvokeHandlers } from "../../shared-ipc/server";
import { agyCommandEnv, resolveAgyTarget } from "../workbench/agy-cli";
import {
  AGY_PLUGIN_NAME,
  AGY_PLUGIN_OWNER_FILE,
  type AgyPluginDef,
  type AgyPluginDeps,
  type AgyPluginFiles,
  type AgyPluginResult,
  type AgyPluginSpec,
  type AgyPluginStatus,
  type AgyToolsHelper,
  autoUpdateAgyPlugin,
  getAgyPluginStatus,
  hasOwnerMarker,
  installAgyPlugin,
  uninstallAgyPlugin,
  WORKBENCH_PLUGIN_DEF,
} from "./agy-plugin";
import { readLedger, removeEntry, USER_MODS_FILE_NAME, writeLedger } from "./ledger";

const AGY_TIMEOUT_MS = 60_000;
/** 外链功能（给 Antigravity 桌面版用）2.10.16 去掉了；以前装过的插件叫这个名字。 */
const RETIRED_LINKS_PLUGIN = "ffpane-links";
/** 外链留在 FF-pane 数据目录里的文件。 */
const RETIRED_LINKS_FILES = [
  "external-links.json",
  "external-links-endpoint.json",
  "external-links-egress.log",
] as const;
const READ_NAMES = ["plugin.json", "mcp_config.json", AGY_PLUGIN_OWNER_FILE] as const;

export const AGY_TOOLS_EXE_NAME = "ffpane-tools.exe";

/** 小程序在哪：随包的一份，放给 agy 用的一份在数据目录的 bin 下（安装目录之外，不挡安装）。只有 Windows 有。 */
export function agyToolsHelper(input: {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly appPath: string;
  readonly globalRoot: string;
}): AgyToolsHelper | undefined {
  if (input.platform !== "win32") {
    return undefined;
  }
  return {
    bundled: input.isPackaged
      ? join(input.resourcesPath, AGY_TOOLS_EXE_NAME)
      : join(input.appPath, "resources", AGY_TOOLS_EXE_NAME),
    target: join(input.globalRoot, "bin", AGY_TOOLS_EXE_NAME),
  };
}

export interface AgyPluginMainOptions {
  readonly spec: AgyPluginSpec;
  readonly appVersion: string;
  /** FF-pane 自己的数据根（放台账和暂存目录）。 */
  readonly globalRoot: string;
  /** 有没有开着的 agy 窗口。 */
  readonly agyWindowsRunning: () => boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
}

/** 兜底删目录前的护栏：必须正好是 `<插件目录>/ffpane-workbench`。 */
export function assertOwnPluginDir(
  target: string,
  pluginsDir: string,
  ownNames: readonly string[] = [AGY_PLUGIN_NAME],
): void {
  const resolved = resolve(target);
  if (
    !ownNames.includes(basename(resolved)) ||
    resolve(dirname(resolved)) !== resolve(pluginsDir)
  ) {
    throw new Error(`refusing to remove ${resolved}`);
  }
}

export function createAgyPluginDeps(options: AgyPluginMainOptions): AgyPluginDeps {
  const env = options.env ?? process.env;
  const pluginsDir = join(options.home ?? homedir(), ".gemini", "config", "plugins");
  const ledgerFile = join(options.globalRoot, USER_MODS_FILE_NAME);
  const stageRoot = join(options.globalRoot, "agy-plugin-stage");
  return {
    resolveAgy: () => resolveAgyTarget(env),
    runAgy: (args) =>
      new Promise((done) => {
        const agy = resolveAgyTarget(env);
        if (agy === undefined) {
          done({ code: 127, output: "没找到 agy" });
          return;
        }
        execFile(
          agy,
          [...args],
          {
            env: agyCommandEnv(env),
            timeout: AGY_TIMEOUT_MS,
            windowsHide: true,
            maxBuffer: 4 * 1024 * 1024,
            encoding: "utf8",
          },
          (error, stdout, stderr) => {
            const output = `${String(stdout)}${String(stderr)}`;
            if (error === null) {
              done({ code: 0, output });
              return;
            }
            const code =
              typeof (error as { code?: unknown }).code === "number"
                ? (error as { code: number }).code
                : 1;
            done({ code, output: output === "" ? error.message : output });
          },
        );
      }),
    readInstalled: async (dir) => {
      const files: Record<string, string> = {};
      for (const name of READ_NAMES) {
        try {
          files[name] = await readFile(join(dir, name), "utf8");
        } catch {
          // 缺的文件就是缺：状态判断会据此认为不是我们装的或内容不一致
        }
      }
      return Object.keys(files).length === 0 ? undefined : files;
    },
    writeStage: async (files: AgyPluginFiles, pluginName: string) => {
      // 暂存目录名就是插件名（agy 按目录名认插件）；每次整个重建，免得留着上次的文件。
      const stageDir = join(stageRoot, pluginName);
      await rm(stageDir, { recursive: true, force: true });
      await mkdir(stageDir, { recursive: true });
      for (const [name, text] of Object.entries(files)) {
        await writeTextAtomic(join(stageDir, name), text);
      }
      return stageDir;
    },
    removeDir: async (dir) => {
      assertOwnPluginDir(dir, pluginsDir, [AGY_PLUGIN_NAME, RETIRED_LINKS_PLUGIN]);
      // 删之前再确认一次归属标记。
      const markerText = await readFile(join(dir, AGY_PLUGIN_OWNER_FILE), "utf8").catch(
        () => undefined,
      );
      if (
        !hasOwnerMarker(
          markerText === undefined ? undefined : { [AGY_PLUGIN_OWNER_FILE]: markerText },
        )
      ) {
        throw new Error("refusing to remove a plugin without the FF-pane marker");
      }
      await rm(dir, { recursive: true, force: true });
    },
    helperDigest: async (file) => {
      try {
        return createHash("sha256")
          .update(await readFile(file))
          .digest("hex");
      } catch {
        return undefined;
      }
    },
    placeHelper: async (helper) => {
      await mkdir(dirname(helper.target), { recursive: true });
      const next = `${helper.target}.new`;
      try {
        await copyFile(helper.bundled, next);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(
            "安装目录里的 ffpane-tools.exe 不见了，可能被杀毒软件拦了。放行后重装 FF-pane。",
          );
        }
        throw error;
      }
      try {
        await rename(next, helper.target);
      } catch (error) {
        await rm(next, { force: true });
        const code = (error as NodeJS.ErrnoException).code;
        throw code === "EPERM" || code === "EBUSY" || code === "EACCES"
          ? new Error("旧的那份正在用。把 agy 窗口都关了再试。")
          : error;
      }
    },
    removeHelper: async (file) => {
      try {
        await rm(file, { force: true });
        await rmdir(dirname(file));
      } catch {
        // 还有 agy 窗口在用，或目录里有别的东西：下次启动发现没装插件会再删
      }
    },
    pluginsDir: () => pluginsDir,
    agyWindowsRunning: options.agyWindowsRunning,
    readLedger: () => readLedger(ledgerFile),
    writeLedger: (ledger) => writeLedger(ledgerFile, ledger),
    now: () => Date.now(),
    appVersion: options.appVersion,
  };
}

function toView(status: AgyPluginStatus): AgyPluginView {
  switch (status.state) {
    case "installed":
      return {
        state: "installed",
        current: status.current,
        enabled: status.enabled,
        path: status.path,
        ...(status.lastError !== undefined ? { lastError: status.lastError } : {}),
      };
    case "foreign":
      return { state: "foreign" };
    default:
      return { state: status.state };
  }
}

function toResult(result: AgyPluginResult): AgyPluginActionResult {
  return result.ok
    ? { ok: true, status: toView(result.status) }
    : { ok: false, error: result.error, status: toView(result.status) };
}

type AgyPluginChannel = "agy-plugin:status" | "agy-plugin:install" | "agy-plugin:uninstall";

export function createAgyPluginHandlers(
  options: AgyPluginMainOptions,
): Pick<InvokeHandlers, AgyPluginChannel> {
  const deps = createAgyPluginDeps(options);
  return {
    "agy-plugin:status": async () => toView(await getAgyPluginStatus(deps, options.spec)),
    "agy-plugin:install": async () => toResult(await installAgyPlugin(deps, options.spec)),
    "agy-plugin:uninstall": async () => toResult(await uninstallAgyPlugin(deps, options.spec)),
  };
}

/** 状态查询给别处用（比如管理者开 agy 窗口时要不要提示没装插件）。 */
export function createAgyPluginStatusReader(
  options: AgyPluginMainOptions,
): () => Promise<AgyPluginView> {
  const deps = createAgyPluginDeps(options);
  return async () => toView(await getAgyPluginStatus(deps, options.spec));
}

/**
 * 启动时要不要自动更新用户已装的插件。只有安装版（打包后的 app）才更新：
 * 开发构建和自动化测试的可执行文件路径跟安装版不一样，会把用户真实装好的插件判成「过期」并改写，
 * 还会在用户的插件目录里留下 agy 的临时暂存目录（2026-11-28 跑 e2e 时真的发生过）。
 */
export function shouldAutoUpdateAgyPlugin(input: {
  readonly isPackaged: boolean;
  readonly automatedTest: boolean;
}): boolean {
  return input.isPackaged && !input.automatedTest;
}

/**
 * 启动时调用，不阻塞启动、不抛。只更新「已装且过期」的；没装的什么都不做。
 * 返回一句话给日志。
 */
export async function runAgyPluginAutoUpdate(
  options: AgyPluginMainOptions,
  def: AgyPluginDef = WORKBENCH_PLUGIN_DEF,
): Promise<string> {
  try {
    const result = await autoUpdateAgyPlugin(createAgyPluginDeps(options), options.spec, def);
    switch (result.action) {
      case "updated":
        return `agy ${def.name} 插件已自动更新`;
      case "deferred":
        return `agy ${def.name} 插件更新推迟：${result.reason}`;
      case "failed":
        return `agy ${def.name} 插件更新失败：${result.error}`;
      default:
        return `agy ${def.name} 插件无需处理：${result.reason}`;
    }
  } catch (error) {
    return `agy ${def.name} 插件检查出错：${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * 启动时调用：以前装过外链插件的，卸掉，连同它留在 FF-pane 数据目录里的文件。不抛。
 * 只认固定名字加我们的归属标记，用户自己的同名插件不碰。没装过的不跑 agy，返回 undefined。
 */
export async function retireExternalLinks(
  options: AgyPluginMainOptions,
  deps: AgyPluginDeps = createAgyPluginDeps(options),
): Promise<string | undefined> {
  try {
    for (const name of RETIRED_LINKS_FILES) {
      await rm(join(options.globalRoot, name), { force: true });
    }
    const dir = join(deps.pluginsDir(), RETIRED_LINKS_PLUGIN);
    if (!hasOwnerMarker(await deps.readInstalled(dir))) {
      return undefined;
    }
    if (deps.resolveAgy() !== undefined) {
      await deps.runAgy(["plugin", "uninstall", RETIRED_LINKS_PLUGIN]);
    }
    if (hasOwnerMarker(await deps.readInstalled(dir))) {
      // agy 没装或没卸掉：标记还在，直接删这个目录。
      await deps.removeDir(dir);
    }
    await deps.writeLedger(
      removeEntry(await deps.readLedger(), "agy-plugin", RETIRED_LINKS_PLUGIN),
    );
    return `外链功能已去掉，卸掉了以前装的 ${RETIRED_LINKS_PLUGIN} 插件`;
  } catch (error) {
    return `${RETIRED_LINKS_PLUGIN} 插件没卸掉，下次启动再试：${error instanceof Error ? error.message : String(error)}`;
  }
}
