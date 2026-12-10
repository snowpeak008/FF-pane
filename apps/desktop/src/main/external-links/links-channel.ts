/**
 * 外链通道：Antigravity 里的外链插件（`links-mcp.js`，由它拉起的小进程）通过它读 FF-pane 的东西。
 * 计划 docs/外链总设计与Antigravity接入计划.md §3.1，第二期只读。
 *
 * 规矩：
 * - 本机命名管道（Windows）或临时目录里的 Unix socket，不开网络端口。
 * - 接入口令文件（`external-links-endpoint.json`）每次 FF-pane 启动重写：管道名加一个随机令牌；退出时删。
 *   令牌不写进 Antigravity 的任何配置，小进程每次调用时现读文件。FF-pane 没在运行就没有文件，
 *   工具返回「FF-pane 没有在运行」。口令文件只放在 FF-pane 自己的数据目录，同一个系统用户才读得到。
 * - 只读的给两类东西：外链状态、项目 `docs/` 下的 `.md` 计划文档。授权、范围都在这里判断，小进程只转发。
 * - 第三期加领任务和回报（task_next、task_wait、task_report），要用户在设置里打开这个外链的
 *   「允许领任务」开关才能用；逻辑在 link-tasks.ts，回报一律当不可信输入。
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
import { countClaim, describeHandoff, readHandoff, renewalHint, saveHandoff } from "./link-handoff";
import {
  claimNextLinkTask,
  describeClaimedTask,
  isLinkReportStatus,
  type LinkIdentity,
  normalizeLinkReport,
  readBrief,
  reportLinkTask,
  TASK_WAIT_DEFAULT_SEC,
  TASK_WAIT_MAX_SEC,
  waitAndClaimLinkTask,
} from "./link-tasks";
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
  readonly taskId?: string;
  readonly bytes: number;
  readonly error?: string;
}

export interface LinksToolDeps {
  readonly listLinks: () => Promise<readonly ExternalLinkView[]>;
  readonly listProjects: () => Promise<readonly LinksProjectRef[]>;
  readonly logEgress: (record: EgressRecord) => Promise<void> | void;
  readonly now: () => number;
  /** 调用这几个工具的是哪个外链（外链插件只装给 Antigravity，所以固定是它）。 */
  readonly link?: LinkIdentity;
  /** 用户有没有允许这个外链领任务和回报。没给就当不允许。 */
  readonly tasksAllowed?: () => Promise<boolean>;
  /** 交接文件（handoff_save / handoff_read 和「该换新对话」的计数）。没给就不提供交接。 */
  readonly handoffFile?: string;
  /** 测试注入：task_wait 两次查之间怎么等。 */
  readonly waitSleep?: (ms: number) => Promise<void>;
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
  const tasks = link.allowTasks ? "允许领任务" : "未允许领任务";
  return `- ${link.name}（${link.id}）：${state}；${tasks}`;
}

/** 工具执行器。所有授权和范围判断都在这里。 */
export function createLinksToolExecutor(
  deps: LinksToolDeps,
): (name: string, args: Readonly<Record<string, unknown>>) => Promise<McpToolResult> {
  const finish = async (
    tool: string,
    result: McpToolResult,
    extra: { readonly project?: string; readonly path?: string; readonly taskId?: string } = {},
  ): Promise<McpToolResult> => {
    try {
      await deps.logEgress({
        at: deps.now(),
        tool,
        ...(extra.project !== undefined ? { project: extra.project } : {}),
        ...(extra.path !== undefined ? { path: extra.path } : {}),
        ...(extra.taskId !== undefined ? { taskId: extra.taskId } : {}),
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
      case "task_next":
      case "task_wait":
      case "task_report":
      case "handoff_read":
      case "handoff_save":
        return await taskTool(name, args);
      default:
        return { text: `不认识的工具：${name}`, isError: true };
    }
  };

  async function taskTool(
    name: "task_next" | "task_wait" | "task_report" | "handoff_read" | "handoff_save",
    args: Readonly<Record<string, unknown>>,
  ): Promise<McpToolResult> {
    const link = deps.link;
    if (link === undefined || deps.tasksAllowed === undefined || !(await deps.tasksAllowed())) {
      return await finish(name, {
        text: `用户还没在 FF-pane 设置 → 外链里允许 ${link?.name ?? "这个外链"} 领任务和回报。请用户打开开关后再试。`,
        isError: true,
      });
    }
    const projects = await deps.listProjects();
    const wanted = str(args["project"]);
    let scope: readonly LinksProjectRef[] = projects;
    if (wanted !== undefined) {
      const found = findProject(projects, wanted);
      if ("error" in found) {
        return await finish(name, { text: found.error, isError: true });
      }
      scope = [found.project];
    }
    if (name === "handoff_read" || name === "handoff_save") {
      if (deps.handoffFile === undefined) {
        return await finish(name, { text: "这个版本的 FF-pane 没有提供交接。", isError: true });
      }
      if (name === "handoff_save") {
        const note = typeof args["note"] === "string" ? args["note"] : "";
        if (note.trim() === "") {
          return await finish(name, { text: "note 不能为空。", isError: true });
        }
        const saved = await saveHandoff(deps.handoffFile, note, deps.now());
        return await finish(name, {
          text: `交接已保存（${saved.note?.length ?? 0} 字）。现在可以请用户开一个新对话，新对话先调 handoff_read。`,
        });
      }
      const state = await readHandoff(deps.handoffFile);
      return await finish(name, { text: await describeHandoff(state, scope, link) });
    }
    if (name === "task_report") {
      const taskId = str(args["taskId"]);
      const status = args["status"];
      if (taskId === undefined || !isLinkReportStatus(status)) {
        return await finish(name, {
          text: "要写 taskId，status 只能是 progress、blocked、done、failed。",
          isError: true,
        });
      }
      const report = normalizeLinkReport(status, args, deps.now());
      if (report.summary === "") {
        return await finish(name, { text: "summary 不能为空。", isError: true }, { taskId });
      }
      const outcome = await reportLinkTask(scope, link, taskId, report);
      if ("error" in outcome) {
        return await finish(name, { text: outcome.error, isError: true }, { taskId });
      }
      const after =
        status === "done"
          ? "已交检查，等 FF-pane 判定。可以用 task_next 领下一个。"
          : status === "progress"
            ? "已记下进度，租期已续。"
            : "已记下，FF-pane 的管理者会处理。可以用 task_next 领下一个。";
      const hint =
        status !== "progress" && deps.handoffFile !== undefined
          ? renewalHint((await readHandoff(deps.handoffFile)).claimsSinceHandoff)
          : undefined;
      return await finish(
        name,
        { text: `任务 ${taskId}：${after}${hint ?? ""}` },
        { project: outcome.project.name, taskId },
      );
    }
    const claimed =
      name === "task_next"
        ? await claimNextLinkTask(scope, link, deps.now)
        : await waitAndClaimLinkTask(
            async () => (wanted === undefined ? await deps.listProjects() : scope),
            link,
            waitSeconds(args["timeoutSec"]) * 1000,
            deps.now,
            deps.waitSleep,
          );
    if (claimed === undefined) {
      return await finish(name, { text: "暂无派给你的任务。" });
    }
    const brief = await readBrief(claimed.project.rootPath, claimed.task.brief);
    let hint: string | undefined;
    if (deps.handoffFile !== undefined) {
      try {
        hint = renewalHint(await countClaim(deps.handoffFile));
      } catch {
        // 计数写不进去不影响领任务
      }
    }
    return await finish(
      name,
      { text: `${describeClaimedTask(claimed, brief)}${hint ?? ""}` },
      { project: claimed.project.name, taskId: claimed.task.id },
    );
  }
}

function waitSeconds(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return TASK_WAIT_DEFAULT_SEC;
  }
  return Math.min(Math.max(Math.round(raw), 1), TASK_WAIT_MAX_SEC);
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
    // task_wait 最多挂 55 秒，留足余量。
    socket.setTimeout(75_000, () => socket.destroy());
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
