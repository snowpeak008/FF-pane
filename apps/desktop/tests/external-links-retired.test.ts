/** 外链功能 2.10.16 去掉了：以前派出去的任务收回，以前装的插件和文件清掉，别人的不碰。 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgyPluginDeps } from "../src/main/user-mods/agy-plugin";
import {
  type AgyPluginMainOptions,
  createAgyPluginDeps,
  retireExternalLinks,
} from "../src/main/user-mods/agy-plugin-main";
import { type LedgerTask, normalizeRetiredLink } from "../src/main/workbench/task-ledger";
import { parseActiveLedger } from "../src/main/workbench/task-ledger-store";
import { WORKBENCH_MCP_TOOLS } from "../src/mcp/workbench-tools";

const linkTask = (patch: Record<string, unknown>): LedgerTask =>
  ({
    id: "FEAT-1",
    title: "旧任务",
    detail: "",
    acceptance: "能用",
    status: "todo",
    createdBy: { windowId: "m", title: "管理者", role: "manager" },
    createdAt: 1,
    updatedAt: 5,
    events: [],
    assignee: { windowId: "link:antigravity", title: "Antigravity", role: "link" },
    lease: { claimedAt: 1, expiresAt: 2 },
    linkReport: { at: 3, status: "progress", summary: "x", changedFiles: [], remaining: [] },
    ...patch,
  }) as unknown as LedgerTask;

describe("派给外链的老任务", () => {
  it("开发中的改回待做，负责人和领取记录去掉，留一条说明", () => {
    const [task] =
      parseActiveLedger(JSON.stringify({ tasks: [linkTask({ status: "doing" })] })) ?? [];
    expect(task).toMatchObject({ status: "todo", title: "旧任务", updatedAt: 5 });
    expect(task?.assignee).toBeUndefined();
    expect(task).not.toHaveProperty("lease");
    expect(task).not.toHaveProperty("linkReport");
    expect(task?.events.at(-1)).toMatchObject({ from: "doing", to: "todo", by: "平台" });
  });

  it("已汇报的照样待检查；派给窗口的原样不动；收回过的不再重复记", () => {
    expect(normalizeRetiredLink(linkTask({ status: "submitted" })).status).toBe("submitted");
    const normal = linkTask({ assignee: { windowId: "w", title: "执行", role: "executor" } });
    expect(normalizeRetiredLink(normal)).toBe(normal);
    const once = normalizeRetiredLink(linkTask({}));
    expect(normalizeRetiredLink(once)).toBe(once);
  });

  it("管理者的工具里不再有「派给外部软件」，补挂衍生任务的 link 还在", () => {
    const tool = WORKBENCH_MCP_TOOLS.find((item) => item.name === "ffpane_tasks");
    const schema = tool?.inputSchema as {
      properties: Record<string, { enum?: string[] }>;
    };
    expect(schema.properties["link"]).toBeUndefined();
    expect(schema.properties["action"]?.enum).toContain("link");
    expect(tool?.description).not.toContain("antigravity");
    expect(tool?.description).toContain(
      "assign 派给本项目的窗口（taskId、windowId，大任务不直接派，派子任务）；verdict",
    );
  });
});

describe("以前装的外链插件", () => {
  let root: string;
  let home: string;
  let plugin: string;
  let options: AgyPluginMainOptions;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ff-retire-"));
    home = join(root, "home");
    plugin = join(home, ".gemini", "config", "plugins", "ffpane-links");
    await mkdir(join(root, "data"), { recursive: true });
    options = {
      spec: { execPath: "x.exe", moduleDir: "out" },
      appVersion: "2.10.16",
      globalRoot: join(root, "data"),
      agyWindowsRunning: () => false,
      home,
      env: {},
    };
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const deps = (over: Partial<AgyPluginDeps> = {}): AgyPluginDeps => ({
    ...createAgyPluginDeps(options),
    resolveAgy: () => undefined,
    runAgy: async () => {
      throw new Error("must not run agy");
    },
    ...over,
  });
  const install = async (owner: string): Promise<void> => {
    await mkdir(plugin, { recursive: true });
    await writeFile(join(plugin, "plugin.json"), "{}");
    await writeFile(join(plugin, "ffpane-owner.json"), JSON.stringify({ owner }));
  };

  it("我们装的：卸掉，台账和数据文件一起清", async () => {
    await install("ff-pane");
    const ledger = join(root, "data", "user-mods.json");
    const entry = (name: string) => ({
      kind: "agy-plugin",
      name,
      path: "p",
      digest: "d",
      writtenBy: "2.10.0",
      installedAt: 1,
      updatedAt: 1,
    });
    await writeFile(
      ledger,
      JSON.stringify({ version: 1, entries: [entry("ffpane-links"), entry("ffpane-workbench")] }),
    );
    await writeFile(join(root, "data", "external-links.json"), "{}");
    const calls: string[] = [];
    const line = await retireExternalLinks(
      options,
      deps({
        resolveAgy: () => "agy.exe",
        runAgy: async (args) => {
          calls.push(args.join(" "));
          return { code: 1, output: "" };
        },
      }),
    );
    expect(line).toContain("卸掉了");
    expect(calls).toEqual(["plugin uninstall ffpane-links"]);
    expect(existsSync(plugin)).toBe(false);
    expect(existsSync(join(root, "data", "external-links.json"))).toBe(false);
    const left = JSON.parse(await readFile(ledger, "utf8")) as { entries: { name: string }[] };
    expect(left.entries.map((item) => item.name)).toEqual(["ffpane-workbench"]);
  });

  it("没装过：不跑 agy，什么都不说", async () => {
    expect(
      await retireExternalLinks(options, deps({ resolveAgy: () => "agy.exe" })),
    ).toBeUndefined();
  });

  it("用户自己的同名插件不碰", async () => {
    await install("someone-else");
    expect(await retireExternalLinks(options, deps())).toBeUndefined();
    expect(existsSync(join(plugin, "plugin.json"))).toBe(true);
  });
});
