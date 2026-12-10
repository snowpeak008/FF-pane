/**
 * 外链在主进程的接线：IPC 处理、真实的文件系统和注册表查询、登记表落盘。
 * 规矩和判断都在 `links.ts`；这里只把真实依赖接上去。
 *
 * 只读对方软件的「在不在、在哪」：看文件是否存在、读注册表卸载项里的名字和安装目录。
 * 不启动它、不读它的数据目录、不碰它的 app.asar。
 */

import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createProjectRegistry, writeTextAtomic } from "@ff-pane/storage";
import type { ExternalLinksActionResult } from "../../shared-ipc/contracts";
import type { InvokeHandlers } from "../../shared-ipc/server";
import {
  clearEgressLog,
  handoffFile,
  readEgressEntries,
  readLinkTaskSummary,
} from "./link-handoff";
import { recycleExpiredLinkTasks } from "./link-tasks";
import {
  buildLinkViews,
  findLinkDef,
  LINK_DEFS,
  LINKS_CONFIG_FILE_NAME,
  type LinkDetectDeps,
  type LinksConfig,
  linkAllowsTasks,
  parseLinksConfig,
  resolveExePath,
  withAllowTasks,
  withInstallPath,
} from "./links";
import {
  createEgressLogger,
  createLinksToolExecutor,
  LINKS_EGRESS_LOG_FILE_NAME,
  type LinksChannelHandle,
  startLinksChannel,
} from "./links-channel";

const REG_TIMEOUT_MS = 8000;

const UNINSTALL_KEYS = [
  "HKCUSoftwareMicrosoftWindowsCurrentVersionUninstall",
  "HKLMSoftwareMicrosoftWindowsCurrentVersionUninstall",
  "HKLMSoftwareWOW6432NodeMicrosoftWindowsCurrentVersionUninstall",
] as const;

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** reg.exe 的输出是系统本地编码（中文系统是 GBK），先按 UTF-8 严格解，不行再按 GBK。 */
export function decodeRegOutput(buffer: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder("gbk").decode(buffer);
    } catch {
      return buffer.toString("latin1");
    }
  }
}

/**
 * 从 `reg query <键> /s` 的输出里挑出名字带提示词的卸载项，给出它们的安装目录。
 * 先用 InstallLocation；没有就取 DisplayIcon 或 UninstallString 所在目录。
 */
export function parseUninstallDirs(output: string, nameHint: string): string[] {
  const hint = nameHint.toLowerCase();
  const dirs: string[] = [];
  // 每个卸载项以一行 HKEY_ 开头，后面跟若干「名字    类型    值」。
  for (const block of output.split(/\r?\n(?=HKEY_)/)) {
    const values = new Map<string, string>();
    for (const line of block.split(/\r?\n/)) {
      const match = /^\s+(\S[^\t]*?)\s{2,}REG_\w+\s{2,}(.*)$/.exec(line);
      if (match?.[1] !== undefined && match[2] !== undefined) {
        values.set(match[1], match[2].trim());
      }
    }
    const displayName = values.get("DisplayName");
    if (displayName === undefined || !displayName.toLowerCase().includes(hint)) {
      continue;
    }
    const location = values.get("InstallLocation");
    if (location !== undefined && location !== "") {
      dirs.push(location.replace(/^"(.*)"$/, "$1"));
      continue;
    }
    for (const key of ["DisplayIcon", "UninstallString"]) {
      const raw = values.get(key);
      if (raw !== undefined && raw !== "") {
        const path = /^"([^"]+)"/.exec(raw)?.[1] ?? raw.split(",")[0] ?? raw;
        dirs.push(dirname(path));
        break;
      }
    }
  }
  return dirs;
}

function queryRegistry(key: string): Promise<string> {
  return new Promise((done) => {
    execFile(
      "reg.exe",
      ["query", key, "/s"],
      {
        encoding: "buffer",
        timeout: REG_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
      },
      (_error, stdout) => {
        done(Buffer.isBuffer(stdout) ? decodeRegOutput(stdout) : "");
      },
    );
  });
}

export function createLinkDetectDeps(env: NodeJS.ProcessEnv = process.env): LinkDetectDeps {
  return {
    isFile,
    isDirectory,
    env,
    registryInstallDirs: async (nameHint) => {
      if (process.platform !== "win32") {
        return [];
      }
      const outputs = await Promise.all(UNINSTALL_KEYS.map((key) => queryRegistry(key)));
      return outputs.flatMap((output) => parseUninstallDirs(output, nameHint));
    },
  };
}

export interface ExternalLinksMainOptions {
  /** FF-pane 自己的数据根（登记表放这里；开发版和安装版各用各的）。 */
  readonly globalRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  /** 测试注入。 */
  readonly deps?: LinkDetectDeps;
}

async function readConfig(file: string): Promise<LinksConfig> {
  try {
    return parseLinksConfig(await readFile(file, "utf8"));
  } catch {
    return parseLinksConfig(undefined);
  }
}

/** 外链有没有被允许领任务（每次现读登记表，设置里一改就生效）。 */
export async function readLinkTasksAllowed(globalRoot: string, id: string): Promise<boolean> {
  const def = findLinkDef(id);
  return (
    def !== undefined &&
    linkAllowsTasks(await readConfig(join(globalRoot, LINKS_CONFIG_FILE_NAME)), def.id)
  );
}

type ExternalLinksChannel =
  | "external-links:list"
  | "external-links:set-path"
  | "external-links:clear-path"
  | "external-links:set-allow-tasks"
  | "external-links:task-summary"
  | "external-links:egress-list"
  | "external-links:egress-clear";

export function createExternalLinksHandlers(
  options: ExternalLinksMainOptions,
): Pick<InvokeHandlers, ExternalLinksChannel> {
  const deps = options.deps ?? createLinkDetectDeps(options.env);
  const file = join(options.globalRoot, LINKS_CONFIG_FILE_NAME);

  const result = async (
    config: LinksConfig,
    error?: string,
  ): Promise<ExternalLinksActionResult> => ({
    ok: error === undefined,
    ...(error !== undefined ? { error } : {}),
    links: await buildLinkViews(config, deps),
  });

  return {
    "external-links:list": async () => buildLinkViews(await readConfig(file), deps),
    "external-links:set-path": async ({ id, path }) => {
      const config = await readConfig(file);
      const def = findLinkDef(id);
      if (def === undefined) {
        return await result(config, `不认识的外链：${String(id)}`);
      }
      const exePath = resolveExePath(def, path, deps);
      if (exePath === undefined) {
        return await result(config, `在这个路径下没找到 ${def.exeName}：${path}`);
      }
      // 存主程序所在目录（填 exe 还是填目录都归一成目录）；之后挪了位置，只要重配一次。
      const next = withInstallPath(config, id, dirname(exePath));
      await writeTextAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
      return await result(next);
    },
    "external-links:clear-path": async ({ id }) => {
      const config = await readConfig(file);
      const next = withInstallPath(config, id, undefined);
      await writeTextAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
      return await result(next);
    },
    "external-links:set-allow-tasks": async ({ id, allow }) => {
      const config = await readConfig(file);
      if (findLinkDef(id) === undefined) {
        return await result(config, `不认识的外链：${String(id)}`);
      }
      const next = withAllowTasks(config, id, allow === true);
      await writeTextAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
      return await result(next);
    },
    "external-links:task-summary": async ({ projectId }) => {
      const registry = createProjectRegistry(join(options.globalRoot, "projects.json"));
      const project = (await registry.listProjects()).find((p) => p.id === projectId);
      if (project === undefined) {
        return [];
      }
      const config = await readConfig(file);
      const now = Date.now();
      return await Promise.all(
        LINK_DEFS.map((def) =>
          readLinkTaskSummary(
            project.rootPath,
            { id: def.id, name: def.name },
            linkAllowsTasks(config, def.id),
            now,
          ),
        ),
      );
    },
    "external-links:egress-list": async () => ({
      entries: await readEgressEntries(join(options.globalRoot, LINKS_EGRESS_LOG_FILE_NAME)),
    }),
    "external-links:egress-clear": async () => {
      await clearEgressLog(join(options.globalRoot, LINKS_EGRESS_LOG_FILE_NAME));
      return { ok: true };
    },
  };
}

/** 每隔多久查一次有没有租期过了的外链任务。 */
const RECYCLE_INTERVAL_MS = 2 * 60 * 1000;

/**
 * 启动外链通道（Antigravity 里的外链插件经它读计划和外链状态；用户允许后还能领任务、回报）。
 * 失败只记日志、不影响 FF-pane 启动；返回的句柄在退出时关。
 */
export async function startExternalLinksChannel(options: {
  readonly globalRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly deps?: LinkDetectDeps;
}): Promise<LinksChannelHandle | undefined> {
  try {
    const detectDeps = options.deps ?? createLinkDetectDeps(options.env);
    const configFile = join(options.globalRoot, LINKS_CONFIG_FILE_NAME);
    const registry = createProjectRegistry(join(options.globalRoot, "projects.json"));
    const listProjects = async (): Promise<
      readonly { id: string; name: string; rootPath: string }[]
    > =>
      (await registry.listProjects()).map((p) => ({
        id: String(p.id),
        name: p.name,
        rootPath: p.rootPath,
      }));
    // 外链插件只装给 Antigravity（App 和 agy 命令行共用这套插件目录，分不出是哪个在调）。
    const antigravity = findLinkDef("antigravity");
    const execute = createLinksToolExecutor({
      listLinks: async () => buildLinkViews(await readConfig(configFile), detectDeps),
      listProjects,
      logEgress: createEgressLogger(join(options.globalRoot, LINKS_EGRESS_LOG_FILE_NAME)),
      now: () => Date.now(),
      ...(antigravity !== undefined
        ? {
            link: { id: antigravity.id, name: antigravity.name },
            tasksAllowed: async () => linkAllowsTasks(await readConfig(configFile), antigravity.id),
            handoffFile: handoffFile(options.globalRoot, antigravity.id),
          }
        : {}),
    });
    const handle = await startLinksChannel({
      globalRoot: options.globalRoot,
      execute,
      log: (message) => console.log(`[external-links] ${message}`),
    });
    // 租期到了没回报的外链任务收回待领取。没有过期的就不写盘。
    const timer = setInterval(() => {
      void (async () => recycleExpiredLinkTasks(await listProjectsSafe(), () => Date.now()))().then(
        (count) => {
          if (count > 0) {
            console.log(`[external-links] 收回 ${count} 条超过租期的外链任务`);
          }
        },
      );
    }, RECYCLE_INTERVAL_MS);
    timer.unref();
    async function listProjectsSafe(): Promise<
      readonly { id: string; name: string; rootPath: string }[]
    > {
      try {
        return await listProjects();
      } catch {
        return [];
      }
    }
    return {
      ...handle,
      close: async () => {
        clearInterval(timer);
        await handle.close();
      },
    };
  } catch (error) {
    console.error(
      `[external-links] 通道没启动：${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}
