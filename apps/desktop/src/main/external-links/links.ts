/**
 * 外链登记与安装检测（计划 docs/外链总设计与Antigravity接入计划.md §3.3、§4，第一期）。
 *
 * 只做三件事：认出外部软件装在哪、记用户手动配的安装路径、给界面一个状态。
 * 不连接、不读写对方软件的任何数据、不启动它。所有对外动作（查文件、查注册表）经 `LinkDetectDeps` 注入，
 * 本文件不直接碰文件系统，便于单测。
 *
 * 检测顺序：用户配置的路径 → 注册表卸载项 → 常见安装目录。
 * 用户配了路径就以它为准：路径不对时报「路径无效」，不悄悄改用别处找到的，免得用户不知道在用哪一份。
 */

import { dirname, isAbsolute, join, win32 } from "node:path";
import type { ExternalLinkId, ExternalLinkView } from "../../shared-ipc/contracts";

export type { ExternalLinkId, ExternalLinkView };

/** 已知的外链软件。以后加新软件，在 `LINK_DEFS` 里加一条（同时扩 contracts 里的 ExternalLinkId）。 */
export interface LinkDef {
  readonly id: ExternalLinkId;
  /** 界面显示的名字。 */
  readonly name: string;
  /** 主程序文件名。 */
  readonly exeName: string;
  /** 常见安装目录（相对环境变量，给不出来的返回空）。 */
  readonly commonDirs: (env: Readonly<Record<string, string | undefined>>) => readonly string[];
  /** 注册表卸载项的 DisplayName 里要出现的字（不分大小写）。 */
  readonly registryNameHint: string;
}

export const LINK_DEFS: readonly LinkDef[] = [
  {
    id: "antigravity",
    // 注意：这是 Antigravity 桌面软件（Antigravity.exe），不是 agy 命令行。
    name: "Antigravity",
    exeName: "Antigravity.exe",
    commonDirs: (env) => {
      const dirs: string[] = [];
      const local = env["LOCALAPPDATA"];
      if (local !== undefined && local !== "") {
        dirs.push(join(local, "Programs", "Antigravity"));
      }
      for (const key of ["ProgramFiles", "ProgramFiles(x86)"] as const) {
        const base = env[key];
        if (base !== undefined && base !== "") {
          dirs.push(join(base, "Antigravity"));
        }
      }
      return dirs;
    },
    registryNameHint: "antigravity",
  },
];

export function findLinkDef(id: string): LinkDef | undefined {
  return LINK_DEFS.find((def) => def.id === id);
}

export type LinkDetectSource = NonNullable<ExternalLinkView["source"]>;

export type LinkDetection =
  | { readonly state: "not-installed" }
  /** 用户配了路径，但那里没有主程序。 */
  | { readonly state: "path-invalid"; readonly configuredPath: string }
  | {
      readonly state: "found";
      readonly exePath: string;
      readonly installDir: string;
      readonly source: LinkDetectSource;
    };

export interface LinkDetectDeps {
  readonly isFile: (path: string) => boolean;
  readonly isDirectory: (path: string) => boolean;
  /** 注册表卸载项里名字带提示词的软件，给出它们的安装目录（读不到就空）。不抛。 */
  readonly registryInstallDirs: (nameHint: string) => Promise<readonly string[]>;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/**
 * 把用户填的路径整理成主程序路径：填的是 exe 就用它，填的是目录就拼上主程序名。
 * 不是绝对路径、或那里没有主程序，返回 undefined。
 */
export function resolveExePath(
  def: LinkDef,
  input: string,
  deps: Pick<LinkDetectDeps, "isFile" | "isDirectory">,
): string | undefined {
  const trimmed = input.trim().replace(/^"(.*)"$/, "$1");
  if (trimmed === "" || !(isAbsolute(trimmed) || win32.isAbsolute(trimmed))) {
    return undefined;
  }
  if (deps.isFile(trimmed)) {
    return win32.basename(trimmed).toLowerCase() === def.exeName.toLowerCase()
      ? trimmed
      : undefined;
  }
  if (deps.isDirectory(trimmed)) {
    const candidate = join(trimmed, def.exeName);
    return deps.isFile(candidate) ? candidate : undefined;
  }
  return undefined;
}

export async function detectLink(
  def: LinkDef,
  configuredPath: string | undefined,
  deps: LinkDetectDeps,
): Promise<LinkDetection> {
  if (configuredPath !== undefined && configuredPath.trim() !== "") {
    const exePath = resolveExePath(def, configuredPath, deps);
    return exePath === undefined
      ? { state: "path-invalid", configuredPath }
      : { state: "found", exePath, installDir: dirname(exePath), source: "configured" };
  }
  let registryDirs: readonly string[] = [];
  try {
    registryDirs = await deps.registryInstallDirs(def.registryNameHint);
  } catch {
    // 注册表读不了就当没有，继续找常见目录
  }
  for (const [source, dirs] of [
    ["registry", registryDirs],
    ["common", def.commonDirs(deps.env)],
  ] as const) {
    for (const dir of dirs) {
      const exePath = resolveExePath(def, dir, deps);
      if (exePath !== undefined) {
        return { state: "found", exePath, installDir: dirname(exePath), source };
      }
    }
  }
  return { state: "not-installed" };
}

/** 每个外链存的东西：用户手动配的路径、是否允许它领任务和回报（第三期的写权限开关，默认关）。 */
export interface LinkConfigEntry {
  readonly installPath?: string;
  readonly allowTasks?: boolean;
}

/** 登记表文件的内容：只存用户手动设的东西，检测结果不存（每次现查）。 */
export interface LinksConfig {
  readonly version: 1;
  readonly links: Readonly<Partial<Record<ExternalLinkId, LinkConfigEntry>>>;
}

export const EMPTY_LINKS_CONFIG: LinksConfig = { version: 1, links: {} };
export const LINKS_CONFIG_FILE_NAME = "external-links.json";

/** 宽松解析：缺失、损坏、有看不懂的字段，都当没有，不抛。 */
export function parseLinksConfig(text: string | undefined): LinksConfig {
  if (text === undefined || text.trim() === "") {
    return EMPTY_LINKS_CONFIG;
  }
  try {
    const raw = JSON.parse(text) as { links?: unknown };
    if (typeof raw.links !== "object" || raw.links === null) {
      return EMPTY_LINKS_CONFIG;
    }
    const links: Partial<Record<ExternalLinkId, LinkConfigEntry>> = {};
    for (const def of LINK_DEFS) {
      const entry = (raw.links as Record<string, unknown>)[def.id];
      if (typeof entry === "object" && entry !== null) {
        const path = (entry as Record<string, unknown>)["installPath"];
        const allow = (entry as Record<string, unknown>)["allowTasks"] === true;
        const parsed: LinkConfigEntry = {
          ...(typeof path === "string" && path.trim() !== "" ? { installPath: path } : {}),
          ...(allow ? { allowTasks: true } : {}),
        };
        if (Object.keys(parsed).length > 0) {
          links[def.id] = parsed;
        }
      }
    }
    return { version: 1, links };
  } catch {
    return EMPTY_LINKS_CONFIG;
  }
}

export function withInstallPath(
  config: LinksConfig,
  id: ExternalLinkId,
  installPath: string | undefined,
): LinksConfig {
  return withEntry(config, id, { installPath });
}

/** 写权限开关：允许外链领任务和回报。 */
export function withAllowTasks(
  config: LinksConfig,
  id: ExternalLinkId,
  allow: boolean,
): LinksConfig {
  return withEntry(config, id, { allowTasks: allow });
}

export function linkAllowsTasks(config: LinksConfig, id: ExternalLinkId): boolean {
  return config.links[id]?.allowTasks === true;
}

function withEntry(
  config: LinksConfig,
  id: ExternalLinkId,
  patch: { readonly installPath?: string | undefined; readonly allowTasks?: boolean },
): LinksConfig {
  const links = { ...config.links };
  const merged = { ...links[id], ...patch };
  const entry: LinkConfigEntry = {
    ...(merged.installPath !== undefined ? { installPath: merged.installPath } : {}),
    ...(merged.allowTasks === true ? { allowTasks: true } : {}),
  };
  if (Object.keys(entry).length === 0) {
    delete links[id];
  } else {
    links[id] = entry;
  }
  return { version: 1, links };
}

export async function buildLinkViews(
  config: LinksConfig,
  deps: LinkDetectDeps,
): Promise<readonly ExternalLinkView[]> {
  const views: ExternalLinkView[] = [];
  for (const def of LINK_DEFS) {
    const configuredPath = config.links[def.id]?.installPath;
    const detection = await detectLink(def, configuredPath, deps);
    views.push({
      id: def.id,
      name: def.name,
      state: detection.state,
      allowTasks: linkAllowsTasks(config, def.id),
      ...(configuredPath !== undefined ? { configuredPath } : {}),
      ...(detection.state === "found"
        ? {
            exePath: detection.exePath,
            installDir: detection.installDir,
            source: detection.source,
          }
        : {}),
    });
  }
  return views;
}
