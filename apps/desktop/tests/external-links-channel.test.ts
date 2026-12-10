/**
 * 外链第二期：只读 MCP 工具、计划文档路径护栏、本机通道、小进程、插件内容。
 * 用真的临时目录和真的本机管道，不碰用户目录、不启动任何外部软件。
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createEgressLogger,
  createLinksToolExecutor,
  type EgressRecord,
  PLAN_READ_MAX_BYTES,
  resolvePlanFile,
  startLinksChannel,
} from "../src/main/external-links/links-channel";
import {
  AGY_LINKS_PLUGIN_NAME,
  buildLinksPluginFiles,
} from "../src/main/external-links/links-plugin";
import { LINKS_MCP_TOOLS, readLinksEndpoint } from "../src/main/external-links/links-protocol";
import { agyPluginDigest, hasOwnerMarker } from "../src/main/user-mods/agy-plugin";
import { callLinksChannel, createLinksMcpOptions } from "../src/mcp/links-server";
import { handleMcpMessage } from "../src/mcp/protocol";

const tmp = mkdtempSync(join(tmpdir(), "ffpane-links-ch-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function makeProject(name: string): string {
  const root = join(tmp, name);
  mkdirSync(join(root, "docs", "sub"), { recursive: true });
  writeFileSync(join(root, "docs", "开发计划.md"), "# 计划\n第一步");
  writeFileSync(join(root, "docs", "sub", "细节.md"), "细节");
  writeFileSync(join(root, "docs", "笔记.txt"), "不是 md");
  writeFileSync(join(root, "secret.md"), "项目根的文件，不在 docs 里");
  return root;
}

const PROJECT = makeProject("p1");

function executor(
  records: EgressRecord[] = [],
  projects = [{ id: "p1", name: "游戏", rootPath: PROJECT }],
) {
  return createLinksToolExecutor({
    listLinks: async () => [
      {
        id: "antigravity",
        name: "Antigravity",
        state: "found",
        allowTasks: false,
        exePath: "F:\\a\\Antigravity.exe",
      },
    ],
    listProjects: async () => projects,
    logEgress: (record) => {
      records.push(record);
    },
    now: () => 1,
  });
}

describe("resolvePlanFile 路径护栏", () => {
  it("docs 里的 md 可以读，子目录也行", async () => {
    expect(await resolvePlanFile(PROJECT, "开发计划.md")).toHaveProperty("file");
    expect(await resolvePlanFile(PROJECT, "sub/细节.md")).toHaveProperty("file");
  });

  it("绝对路径、跳出 docs、非 md、不存在，都拒绝", async () => {
    expect(await resolvePlanFile(PROJECT, join(PROJECT, "secret.md"))).toHaveProperty("error");
    expect(await resolvePlanFile(PROJECT, "../secret.md")).toHaveProperty("error");
    expect(await resolvePlanFile(PROJECT, "..\\secret.md")).toHaveProperty("error");
    expect(await resolvePlanFile(PROJECT, "笔记.txt")).toHaveProperty("error");
    expect(await resolvePlanFile(PROJECT, "没有.md")).toHaveProperty("error");
    expect(await resolvePlanFile(PROJECT, "C:foo.md")).toHaveProperty("error");
  });

  it("符号链接指到 docs 外面也拒绝", async () => {
    const link = join(PROJECT, "docs", "外面.md");
    try {
      symlinkSync(join(PROJECT, "secret.md"), link);
    } catch {
      return; // 没有创建符号链接的权限（Windows 非管理员），这条跳过
    }
    expect(await resolvePlanFile(PROJECT, "外面.md")).toHaveProperty("error");
  });

  it("项目没有 docs 目录", async () => {
    const bare = join(tmp, "bare");
    mkdirSync(bare);
    expect(await resolvePlanFile(bare, "a.md")).toHaveProperty("error");
  });
});

describe("工具执行器", () => {
  it("links_list 列外链状态", async () => {
    const out = await executor()("links_list", {});
    expect(out.text).toContain("Antigravity");
    expect(out.text).toContain("已检测到");
  });

  it("plan_list：不传项目只列项目名；传了列 md 文档且不含 txt", async () => {
    const run = executor();
    expect((await run("plan_list", {})).text).toContain("游戏");
    const docs = (await run("plan_list", { project: "游戏" })).text;
    expect(docs).toContain("开发计划.md");
    expect(docs).toContain("sub/细节.md");
    expect(docs).not.toContain("笔记.txt");
  });

  it("plan_read：只有一个项目时可省略 project；内容原样返回", async () => {
    const out = await executor()("plan_read", { path: "开发计划.md" });
    expect(out.isError).toBeUndefined();
    expect(out.text).toBe("# 计划\n第一步");
  });

  it("plan_read：多个项目要指定；不认识的项目、越界路径都报错", async () => {
    const two = [
      { id: "p1", name: "游戏", rootPath: PROJECT },
      { id: "p2", name: "另一个", rootPath: PROJECT },
    ];
    const run = executor([], two);
    expect((await run("plan_read", { path: "开发计划.md" })).isError).toBe(true);
    expect((await run("plan_read", { project: "没有", path: "开发计划.md" })).isError).toBe(true);
    expect((await run("plan_read", { project: "游戏", path: "../secret.md" })).isError).toBe(true);
    expect((await run("plan_read", { project: "游戏" })).isError).toBe(true);
  });

  it("超过上限会截断并说明", async () => {
    writeFileSync(join(PROJECT, "docs", "大.md"), "a".repeat(PLAN_READ_MAX_BYTES + 100));
    const out = await executor()("plan_read", { path: "大.md" });
    expect(out.text).toContain("已截断");
    expect(out.text.length).toBeLessThan(PLAN_READ_MAX_BYTES + 200);
  });

  it("出口日志记工具、项目、路径、字节数，不记内容", async () => {
    const records: EgressRecord[] = [];
    await executor(records)("plan_read", { path: "开发计划.md" });
    await executor(records)("plan_read", { path: "../secret.md" });
    expect(records[0]).toMatchObject({ tool: "plan_read", project: "游戏", path: "开发计划.md" });
    expect(records[0]?.bytes).toBeGreaterThan(0);
    expect(JSON.stringify(records)).not.toContain("第一步");
    expect(records[1]?.error).toBeDefined();
  });

  it("不认识的工具", async () => {
    expect((await executor()("rm_rf", {})).isError).toBe(true);
  });

  it("日志写不进去不影响工具", async () => {
    const run = createLinksToolExecutor({
      listLinks: async () => [],
      listProjects: async () => [],
      logEgress: () => {
        throw new Error("disk full");
      },
      now: () => 1,
    });
    expect((await run("links_list", {})).text).toContain("没有登记");
  });
});

describe("出口日志文件", () => {
  it("一行一条 JSON", async () => {
    const file = join(tmp, "log", "egress.log");
    const log = createEgressLogger(file);
    await log({ at: 1, tool: "links_list", bytes: 3 });
    await log({ at: 2, tool: "plan_read", bytes: 9, path: "a.md" });
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    expect(lines.map((l) => JSON.parse(l).tool)).toEqual(["links_list", "plan_read"]);
  });
});

describe("本机通道与小进程", () => {
  it("口令文件写出、令牌对才放行、关闭后口令文件没了", async () => {
    const root = join(tmp, "chan");
    mkdirSync(root);
    const handle = await startLinksChannel({ globalRoot: root, execute: executor() });
    try {
      const found = await readLinksEndpoint(handle.endpointFile);
      if (found === undefined) {
        throw new Error("endpoint file missing");
      }
      const endpoint = found;
      expect(endpoint.pipe).toBe(handle.pipe);

      const good = await callLinksChannel(endpoint.pipe, endpoint.token, "links_list", {});
      expect(good.isError).toBeUndefined();
      expect(good.text).toContain("Antigravity");

      const bad = await callLinksChannel(endpoint.pipe, "wrong-token", "links_list", {});
      expect(bad.isError).toBe(true);
      expect(bad.text).not.toContain("Antigravity");

      const unknownTool = await callLinksChannel(
        endpoint.pipe,
        endpoint.token,
        "ffpane_whoami",
        {},
      );
      expect(unknownTool.isError).toBe(true);
    } finally {
      await handle.close();
    }
    expect(await readLinksEndpoint(handle.endpointFile)).toBeUndefined();
  });

  it("FF-pane 没在运行（没有口令文件）：工具说明白，不抛", async () => {
    const options = createLinksMcpOptions(join(tmp, "不存在.json"));
    const out = await options.execute("links_list", {});
    expect(out.isError).toBe(true);
    expect(out.text).toContain("没有在运行");
  });

  it("口令文件还在但管道已死（FF-pane 崩了）：同样说明白", async () => {
    const root = join(tmp, "stale");
    mkdirSync(root);
    const file = join(root, "endpoint.json");
    writeFileSync(
      file,
      JSON.stringify({ v: 1, pipe: "\\\\.\\pipe\\ff-pane-links-dead", token: "x", pid: 1 }),
    );
    const out = await createLinksMcpOptions(file).execute("links_list", {});
    expect(out.isError).toBe(true);
    expect(out.text).toContain("没有在运行");
  });

  it("走完整的 MCP：tools/list 是只读工具、任务工具和交接工具", async () => {
    const options = createLinksMcpOptions(undefined);
    const response = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      options,
    );
    const tools = ((response?.result ?? {}) as { tools?: { name: string }[] }).tools?.map(
      (t) => t.name,
    );
    expect(tools).toEqual([
      "links_list",
      "plan_list",
      "plan_read",
      "task_next",
      "task_wait",
      "task_report",
      "handoff_read",
      "handoff_save",
    ]);
    const readOnly = LINKS_MCP_TOOLS.filter((t) => t.annotations?.readOnlyHint === true).map(
      (t) => t.name,
    );
    expect(readOnly).toEqual(["links_list", "plan_list", "plan_read", "handoff_read"]);
  });
});

describe("外链插件内容", () => {
  const spec = {
    execPath: "C:\\FF-pane\\FF-pane.exe",
    moduleDir: "C:\\FF-pane\\resources\\app.asar\\out\\main",
    endpointFile: "C:\\Users\\u\\.aiworkbench\\external-links-endpoint.json",
  };

  it("有归属标记、固定名字、口令文件路径，但没有令牌", () => {
    const files = buildLinksPluginFiles(spec);
    expect(hasOwnerMarker(files)).toBe(true);
    const plugin = JSON.parse(files["plugin.json"] ?? "{}") as { name: string };
    expect(plugin.name).toBe(AGY_LINKS_PLUGIN_NAME);
    const mcp = files["mcp_config.json"] ?? "";
    expect(mcp).toContain("links-mcp.js");
    expect(mcp).toContain("external-links-endpoint.json");
    expect(mcp.toLowerCase()).not.toContain("token");
  });

  it("内容只取决于安装位置，同样输入摘要一致", () => {
    expect(agyPluginDigest(buildLinksPluginFiles(spec))).toBe(
      agyPluginDigest(buildLinksPluginFiles({ ...spec })),
    );
  });

  it("缺口令文件路径就拒绝生成", () => {
    expect(() => buildLinksPluginFiles({ execPath: "a", moduleDir: "b" })).toThrow();
  });
});
