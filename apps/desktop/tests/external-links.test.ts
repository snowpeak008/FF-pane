/**
 * 外链第一期：安装检测、路径配置、登记表解析、注册表输出解析。
 * 全部用注入的假依赖，不碰真实文件系统和注册表，不启动任何外部软件。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildLinkViews,
  detectLink,
  findLinkDef,
  type LinkDetectDeps,
  linkAllowsTasks,
  parseLinksConfig,
  resolveExePath,
  withAllowTasks,
  withInstallPath,
} from "../src/main/external-links/links";
import {
  createExternalLinksHandlers,
  parseUninstallDirs,
} from "../src/main/external-links/links-main";

const DEF = findLinkDef("antigravity");
if (DEF === undefined) {
  throw new Error("antigravity def missing");
}

function fakeDeps(files: readonly string[], registry: readonly string[] = []): LinkDetectDeps {
  const norm = (p: string): string => p.replace(/\//g, "\\").toLowerCase();
  const fileSet = new Set(files.map(norm));
  const dirSet = new Set<string>();
  for (const file of files) {
    const parts = norm(file).split("\\");
    for (let i = 1; i < parts.length; i += 1) {
      dirSet.add(parts.slice(0, i).join("\\"));
    }
  }
  return {
    isFile: (p) => fileSet.has(norm(p)),
    isDirectory: (p) => dirSet.has(norm(p)),
    registryInstallDirs: async () => registry,
    env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", ProgramFiles: "C:\\Program Files" },
  };
}

// Antigravity 桌面版的检测（Antigravity.exe、注册表卸载项）只在 Windows 上用，路径也按 Windows 写。
const onWindows = process.platform === "win32";
const EXE = "F:\\apps\\Antigravity\\Antigravity.exe";

describe.runIf(onWindows)("resolveExePath", () => {
  it("填目录：拼上主程序名", () => {
    expect(resolveExePath(DEF, "F:\\apps\\Antigravity", fakeDeps([EXE]))).toBe(
      "F:\\apps\\Antigravity\\Antigravity.exe",
    );
  });

  it("填主程序本身也行，带引号也行", () => {
    expect(resolveExePath(DEF, EXE, fakeDeps([EXE]))).toBe(EXE);
    expect(resolveExePath(DEF, `"${EXE}"`, fakeDeps([EXE]))).toBe(EXE);
  });

  it("目录里没有主程序、不是绝对路径、空串，都不认", () => {
    expect(resolveExePath(DEF, "F:\\apps", fakeDeps([EXE]))).toBeUndefined();
    expect(resolveExePath(DEF, "Antigravity", fakeDeps([EXE]))).toBeUndefined();
    expect(resolveExePath(DEF, "  ", fakeDeps([EXE]))).toBeUndefined();
  });

  it("填了别的 exe（比如 agy 命令行）不算", () => {
    const other = "F:\\apps\\Antigravity\\agy.exe";
    expect(resolveExePath(DEF, other, fakeDeps([other]))).toBeUndefined();
  });
});

describe.runIf(onWindows)("detectLink", () => {
  it("用户配的路径优先，来源是 configured", async () => {
    const found = await detectLink(DEF, "F:\\apps\\Antigravity", fakeDeps([EXE], ["Z:\\other"]));
    expect(found).toEqual({
      state: "found",
      exePath: EXE,
      installDir: "F:\\apps\\Antigravity",
      source: "configured",
    });
  });

  it("配了但路径无效：报无效，不悄悄改用别处找到的", async () => {
    const result = await detectLink(DEF, "E:\\gone", fakeDeps([EXE], ["F:\\apps\\Antigravity"]));
    expect(result).toEqual({ state: "path-invalid", configuredPath: "E:\\gone" });
  });

  it("没配：先注册表，再常见目录", async () => {
    const reg = await detectLink(DEF, undefined, fakeDeps([EXE], ["F:\\apps\\Antigravity"]));
    expect(reg).toMatchObject({ state: "found", source: "registry", exePath: EXE });

    const commonExe = "C:\\Users\\u\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe";
    const common = await detectLink(DEF, undefined, fakeDeps([commonExe]));
    expect(common).toMatchObject({ state: "found", source: "common", exePath: commonExe });
  });

  it("都找不到：未安装", async () => {
    expect(await detectLink(DEF, undefined, fakeDeps([]))).toEqual({ state: "not-installed" });
  });

  it("注册表读不了不影响找常见目录", async () => {
    const commonExe = "C:\\Program Files\\Antigravity\\Antigravity.exe";
    const deps: LinkDetectDeps = {
      ...fakeDeps([commonExe]),
      registryInstallDirs: async () => {
        throw new Error("boom");
      },
    };
    expect(await detectLink(DEF, undefined, deps)).toMatchObject({
      state: "found",
      source: "common",
    });
  });
});

describe("登记表", () => {
  it("损坏、缺失、看不懂的内容都当没有，不抛", () => {
    expect(parseLinksConfig(undefined).links).toEqual({});
    expect(parseLinksConfig("{坏").links).toEqual({});
    expect(parseLinksConfig('{"links":{"antigravity":{"installPath":3}}}').links).toEqual({});
    expect(parseLinksConfig('{"links":{"unknown":{"installPath":"x"}}}').links).toEqual({});
  });

  it("读写往返；清除后没有这一项", () => {
    const set = withInstallPath(parseLinksConfig(undefined), "antigravity", "F:\\a");
    expect(parseLinksConfig(JSON.stringify(set)).links).toEqual({
      antigravity: { installPath: "F:\\a" },
    });
    expect(withInstallPath(set, "antigravity", undefined).links).toEqual({});
  });

  it("buildLinkViews 给界面的字段", async () => {
    const config = withInstallPath(parseLinksConfig(undefined), "antigravity", "E:\\gone");
    const [view] = await buildLinkViews(config, fakeDeps([EXE]));
    expect(view).toEqual({
      id: "antigravity",
      name: "Antigravity",
      state: "path-invalid",
      allowTasks: false,
      configuredPath: "E:\\gone",
    });
  });

  it("允许领任务的开关：默认关，和路径互不影响，关掉且没路径时整条去掉", () => {
    const empty = parseLinksConfig(undefined);
    expect(linkAllowsTasks(empty, "antigravity")).toBe(false);
    const allowed = withAllowTasks(empty, "antigravity", true);
    expect(linkAllowsTasks(allowed, "antigravity")).toBe(true);
    const withPath = withInstallPath(allowed, "antigravity", "F:\\a");
    expect(withPath.links.antigravity).toEqual({ installPath: "F:\\a", allowTasks: true });
    const reparsed = parseLinksConfig(JSON.stringify(withPath));
    expect(reparsed.links.antigravity).toEqual({ installPath: "F:\\a", allowTasks: true });
    const pathless = withInstallPath(reparsed, "antigravity", undefined);
    expect(pathless.links.antigravity).toEqual({ allowTasks: true });
    expect(withAllowTasks(pathless, "antigravity", false).links).toEqual({});
    // 手改成不是 true 的值都当关
    const odd = parseLinksConfig('{"links":{"antigravity":{"allowTasks":"yes"}}}');
    expect(linkAllowsTasks(odd, "antigravity")).toBe(false);
  });
});

describe.runIf(onWindows)("parseUninstallDirs", () => {
  const OUTPUT = [
    "",
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\abc-123",
    "    DisplayName    REG_SZ    Antigravity",
    "    InstallLocation    REG_SZ    F:\\workwork\\Codesoftware\\Antigravity",
    "",
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\other",
    "    DisplayName    REG_SZ    Some Other App",
    "    InstallLocation    REG_SZ    C:\\Other",
    "",
    "HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\noloc",
    "    DisplayName    REG_SZ    Antigravity Preview",
    '    DisplayIcon    REG_SZ    "D:\\Apps\\Antigravity\\Antigravity.exe",0',
    "",
  ].join("\r\n");

  it("只挑名字带提示词的；有 InstallLocation 用它，没有就取图标所在目录", () => {
    expect(parseUninstallDirs(OUTPUT, "antigravity")).toEqual([
      "F:\\workwork\\Codesoftware\\Antigravity",
      "D:\\Apps\\Antigravity",
    ]);
  });
});

describe("IPC 处理", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setup(files: readonly string[]): {
    handlers: ReturnType<typeof createExternalLinksHandlers>;
  } {
    const dir = mkdtempSync(join(tmpdir(), "ffpane-links-"));
    dirs.push(dir);
    return { handlers: createExternalLinksHandlers({ globalRoot: dir, deps: fakeDeps(files) }) };
  }

  it("配了有效路径：保存并显示已检测到；清除后回到自动找", async () => {
    const { handlers } = setup([EXE]);
    const before = await handlers["external-links:list"](undefined);
    expect(before[0]?.state).toBe("not-installed");

    const saved = await handlers["external-links:set-path"]({
      id: "antigravity",
      path: "F:\\apps\\Antigravity",
    });
    expect(saved.ok).toBe(true);
    expect(saved.links[0]).toMatchObject({ state: "found", source: "configured" });

    const cleared = await handlers["external-links:clear-path"]({ id: "antigravity" });
    expect(cleared.links[0]?.state).toBe("not-installed");
  });

  it("配了无效路径：拒绝，不落盘", async () => {
    const { handlers } = setup([EXE]);
    const result = await handlers["external-links:set-path"]({
      id: "antigravity",
      path: "F:\\nowhere",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Antigravity.exe");
    const listed = await handlers["external-links:list"](undefined);
    expect(listed[0]?.configuredPath).toBeUndefined();
  });

  it("允许领任务：打开、关掉都落盘，不认识的外链拒绝", async () => {
    const { handlers } = setup([EXE]);
    const on = await handlers["external-links:set-allow-tasks"]({ id: "antigravity", allow: true });
    expect(on.ok).toBe(true);
    expect(on.links[0]?.allowTasks).toBe(true);
    expect((await handlers["external-links:list"](undefined))[0]?.allowTasks).toBe(true);
    const off = await handlers["external-links:set-allow-tasks"]({
      id: "antigravity",
      allow: false,
    });
    expect(off.links[0]?.allowTasks).toBe(false);
    const bad = await handlers["external-links:set-allow-tasks"]({
      id: "nope" as "antigravity",
      allow: true,
    });
    expect(bad.ok).toBe(false);
  });
});
