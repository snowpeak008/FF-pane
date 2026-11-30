/**
 * 外链通道：Antigravity 里的外链插件（`links-mcp.js`，由它拉起的小进程）通过它读 FF-pane 的东西。
 * 计划 docs/外链总设计与Antigravity接入计划.md §3.1，第二期只读。
 *
 * 规矩：
 * - 本机命名管道（Windows）或临时目录里的 Unix socket，不开网络端口。
 * - 接入口令文件（`external-links-endpoint.json`）每次 FF-pane 启动重写：管道名加一个随机令牌；退出时删。
 *   令牌不写进 Antigravity 的任何配置，小进程每次调用时现读文件。FF-pane 没在运行就没有文件，
 *   工具返回「FF-pane 没有在运行」。口令文件只放在 FF-pane 自己的数据目录，同一个系统用户才读得到。
 * - 只给两类东西：外链状态、项目 `docs/` 下的 `.md` 计划文档。授权、范围都在这里判断，小进程只转发。
 * - 每次工具调用记一行出口日志（时间、工具、项目、路径、字节数、是否出错），不记文档内容。
 *   用户在设置里能看到发出过什么（第四期做界面，日志文件第二期就有）。
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { unlinkSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { writeTextAtomic } from "@ff-pane/storage";
import type { McpToolResult } from "../../mcp/protocol";
import type { ExternalLinkView } from "../../shared-ipc/contracts";
import { LINKS_ENDPOINT_FILE_NAME, LINKS_MCP_TOOLS, type LinksEndpoint } from "./links-protocol";

export { LINKS_ENDPOINT_FILE_NAME };

export const LINKS_EGRESS_LOG_FILE_NAME = "external-links-egress.log";

/** 单个文档最多给多少字节；超了截断并说明。 */
export const PLAN_READ_MAX_BYTES = 256 * 1024;
/** `plan_list` 最多列多少个文件、往下几层。 */
export const PLAN_LIST_MAX_FILES = 300;
export const PLAN_LIST_MAX_DEPTH = 3;
/** 出口日志超过这个大小就换新的（旧的留一份 .1）。 */
export const EGRESS_LOG_MAX_BYTES = 1024 * 1024;
const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_PER_SECOND = 30;

export interface LinksProjectRef {
  readonly id: string;
  readonly name: string;
  readonly rootPath: string;
}

export interface EgressRecord {
  readonly at: number;
  readonly tool: string;
  readonly project?: string;
  readonly path?: string;
  readonly bytes: number;
  readonly error?: string;
}

export interface LinksToolDeps {
  readonly listLinks: () => Promise<readonly ExternalLinkView[]>;
  readonly listProjects: () => Promise<readonly LinksProjectRef[]>;
  readonly logEgress: (record: EgressRecord) => Promise<void> | void;
  readonly now: () => number;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function findProject(
  projects: readonly LinksProjectRef[],
  wanted: string | undefined,
): { readonly project: LinksProjectRef } | { readonly error: string } {
  if (projects.length === 0) {
    return { error: "FF-pane 里还没有登记任何项目。" };
  }
  if (wanted === undefined) {
    const [only] = projects;
    if (projects.length === 1 && only !== undefined) {
      return { project: only };
    }
    return {
      error: `有多个项目，请指定 project：${projects.map((p) => p.name).join("、")}`,
    };
  }
  const lowered = wanted.toLowerCase();
  const found =
    projects.find((p) => p.id === wanted) ?? projects.find((p) => p.name.toLowerCase() === lowered);
  return found === undefined
    ? { error: `没有这个项目：${wanted}。可选：${projects.map((p) => p.name).join("、")}` }
    : { project: found };
}

/** 计划文档的路径检查：必须在项目 docs 目录里、是 .md、不能借符号链接或 .. 跳出去。 */
export async function resolvePlanFile(
  projectRoot: string,
  requested: string,
): Promise<{ readonly file: string } | { readonly error: string }> {
  if (isAbsolute(requested) || /^[a-zA-Z]:/.test(requested)) {
    return { error: "path 要写相对 docs 目录的路径，不能是绝对路径。" };
  }
  if (extname(requested).toLowerCase() !== ".md") {
    return { error: "只能读 .md 文档。" };
  }
  const docsDir = join(projectRoot, "docs");
  let docsReal: string;
  try {
    docsReal = await realpath(docsDir);
  } catch {
    return { error: "这个项目没有 docs 目录。" };
  }
  const candidate = join(docsDir, requested);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    return { error: `没找到文档：${requested}` };
  }
  const rel = relative(docsReal, real);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    return { error: "只能读项目 docs 目录里的文档。" };
  }
  const info = await stat(real);
  if (!info.isFile()) {
    return { error: `不是文件：${requested}` };
  }
  return { file: real };
}

async function listDocs(projectRoot: string): Promise<readonly string[]> {
  const docsDir = join(projectRoot, "docs");
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (out.length >= PLAN_LIST_MAX_FILES || depth > PLAN_LIST_MAX_DEPTH) {
      return;
    }
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= PLAN_LIST_MAX_FILES) {
        return;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === ".md") {
        out.push(relative(docsDir, full).split(sep).join("/"));
      }
    }
  };
  await walk(docsDir, 0);
  return out;
}

function describeLink(link: ExternalLinkView): string {
  const state =
    link.state === "found"
      ? `已检测到：${link.exePath ?? ""}`
      : link.state === "path-invalid"
        ? `配置的路径无效：${link.configuredPath ?? ""}`
        : "当前设备未安装";
  return `- ${link.name}（${link.id}）：${state}`;
}

/** 工具执行器。所有授权和范围判断都在这里。 */
export function createLinksToolExecutor(
  deps: LinksToolDeps,
): (name: string, args: Readonly<Record<string, unknown>>) => Promise<McpToolResult> {
  const finish = async (
    tool: string,
    result: McpToolResult,
    extra: { readonly project?: string; readonly path?: string } = {},
  ): Promise<McpToolResult> => {
    try {
      await deps.logEgress({
        at: deps.now(),
        tool,
        ...(extra.project !== undefined ? { project: extra.project } : {}),
        ...(extra.path !== undefined ? { path: extra.path } : {}),
        bytes: Buffer.byteLength(result.text, "utf8"),
        ...(result.isError === true ? { error: result.text.slice(0, 120) } : {}),
      });
    } catch {
      // 日志写不进去不能拖垮工具
    }
    return result;
  };

  return async (name, args) => {
    switch (name) {
      case "links_list": {
        const links = await deps.listLinks();
        return await finish("links_list", {
          text: links.length === 0 ? "没有登记任何外链。" : links.map(describeLink).join("\n"),
        });
      }
      case "plan_list": {
        const projects = await deps.listProjects();
        const wanted = str(args["project"]);
        if (wanted === undefined) {
          return await finish("plan_list", {
            text:
              projects.length === 0
                ? "FF-pane 里还没有登记任何项目。"
                : `项目：\n${projects.map((p) => `- ${p.name}`).join("\n")}\n传 project 可列出该项目的计划文档。`,
          });
        }
        const found = findProject(projects, wanted);
        if ("error" in found) {
          return await finish("plan_list", { text: found.error, isError: true });
        }
        const docs = await listDocs(found.project.rootPath);
        return await finish(
          "plan_list",
          {
            text:
              docs.length === 0
                ? `${found.project.name} 的 docs 目录里没有 .md 文档。`
                : `${found.project.name} 的计划文档（相对 docs）：\n${docs.map((d) => `- ${d}`).join("\n")}${
                    docs.length >= PLAN_LIST_MAX_FILES ? "\n（只列了前面一部分）" : ""
                  }`,
          },
          { project: found.project.name },
        );
      }
      case "plan_read": {
        const requested = str(args["path"]);
        if (requested === undefined) {
          return await finish("plan_read", { text: "缺少 path。", isError: true });
        }
        const found = findProject(await deps.listProjects(), str(args["project"]));
        if ("error" in found) {
          return await finish("plan_read", { text: found.error, isError: true });
        }
        const resolved = await resolvePlanFile(found.project.rootPath, requested);
        if ("error" in resolved) {
          return await finish(
            "plan_read",
            { text: resolved.error, isError: true },
            { project: found.project.name, path: requested },
          );
        }
        const raw = await readFile(resolved.file);
        const truncated = raw.byteLength > PLAN_READ_MAX_BYTES;
        const text = raw.subarray(0, PLAN_READ_MAX_BYTES).toString("utf8");
        return await finish(
          "plan_read",
          {
            text: truncated
              ? `${text}\n\n[文档超过 ${PLAN_READ_MAX_BYTES / 1024}KB，已截断，共 ${raw.byteLength} 字节]`
              : text,
          },
          { project: found.project.name, path: requested },
        );
      }
      default:
        return { text: `不认识的工具：${name}`, isError: true };
    }
  };
}

/** 出口日志：一行一条 JSON，超过大小换新文件。 */
export function createEgressLogger(file: string): (record: EgressRecord) => Promise<void> {
  return async (record) => {
    await mkdir(dirname(file), { recursive: true });
    try {
      if ((await stat(file)).size > EGRESS_LOG_MAX_BYTES) {
        await rm(`${file}.1`, { force: true });
        await rename(file, `${file}.1`);
      }
    } catch {
      // 文件还不存在
    }
    await appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
  };
}

export interface LinksChannelHandle {
  readonly pipe: string;
  readonly endpointFile: string;
  readonly close: () => Promise<void>;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** 启动通道并写口令文件。 */
export async function startLinksChannel(options: {
  readonly globalRoot: string;
  readonly execute: (
    name: string,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<McpToolResult>;
  readonly log?: (message: string) => void;
}): Promise<LinksChannelHandle> {
  const token = randomBytes(24).toString("hex");
  const suffix = randomBytes(6).toString("hex");
  const pipe =
    process.platform === "win32"
      ? `\\\\.\\pipe\\ff-pane-links-${suffix}`
      : join(tmpdir(), `ff-pane-links-${suffix}.sock`);
  const toolNames = new Set(LINKS_MCP_TOOLS.map((tool) => tool.name));
  let windowStart = 0;
  let windowCount = 0;

  const server = net.createServer((socket) => {
    let buffer = "";
    let done = false;
    const reply = (body: Record<string, unknown>): void => {
      if (done) {
        return;
      }
      done = true;
      socket.end(`${JSON.stringify({ v: 1, ...body })}\n`);
    };
    socket.setTimeout(30_000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer, "utf8") > MAX_REQUEST_BYTES) {
        reply({ ok: false, error: "oversize" });
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0 || done) {
        return;
      }
      const line = buffer.slice(0, newline);
      void (async () => {
        try {
          const nowMs = Date.now();
          if (nowMs - windowStart > 1000) {
            windowStart = nowMs;
            windowCount = 0;
          }
          windowCount += 1;
          if (windowCount > MAX_PER_SECOND) {
            reply({ ok: false, error: "rate" });
            return;
          }
          const request = JSON.parse(line) as {
            v?: unknown;
            type?: unknown;
            token?: unknown;
            name?: unknown;
            arguments?: unknown;
          };
          if (typeof request.token !== "string" || !safeEqual(request.token, token)) {
            options.log?.("links: unauthorized");
            reply({ ok: false, error: "unauthorized" });
            return;
          }
          if (
            request.type !== "tool" ||
            typeof request.name !== "string" ||
            !toolNames.has(request.name)
          ) {
            reply({ ok: false, error: "unsupported" });
            return;
          }
          const args =
            typeof request.arguments === "object" &&
            request.arguments !== null &&
            !Array.isArray(request.arguments)
              ? (request.arguments as Record<string, unknown>)
              : {};
          const result = await options.execute(request.name, args);
          reply({
            ok: true,
            result: { text: result.text, ...(result.isError === true ? { isError: true } : {}) },
          });
        } catch {
          reply({ ok: false, error: "malformed" });
        }
      })();
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(pipe, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const endpointFile = join(options.globalRoot, LINKS_ENDPOINT_FILE_NAME);
  const endpoint: LinksEndpoint = { v: 1, pipe, token, pid: process.pid };
  await writeTextAtomic(endpointFile, `${JSON.stringify(endpoint)}\n`);

  return {
    pipe,
    endpointFile,
    close: async () => {
      await new Promise<void>((done) => server.close(() => done()));
      await rm(endpointFile, { force: true });
      if (process.platform !== "win32") {
        try {
          unlinkSync(pipe);
        } catch {
          // 已经没了
        }
      }
    },
  };
}
