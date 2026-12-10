/**
 * 外链通道的协议部分（工具声明、口令文件格式）。主进程和 `links-mcp` 小进程共用。
 * 不引任何重依赖（小进程只该带最少的东西）。
 */

import { readFile } from "node:fs/promises";
import type { McpToolDefinition } from "../../mcp/protocol";

export const LINKS_ENDPOINT_FILE_NAME = "external-links-endpoint.json";
export const LINKS_MCP_SERVER_NAME = "ffpane-links";
export const LINKS_MCP_SERVER_VERSION = "1.0.0";

export const LINKS_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "links_list",
    description:
      "列出 FF-pane 登记的外部软件（外链）和它们在本机的状态（是否已安装、装在哪）。只读。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "plan_list",
    description:
      "列出 FF-pane 里各项目的开发计划文档（项目 docs 目录下的 .md 文件）。不传 project 时只列项目名，传了就列该项目的文档。只读。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名或编号；不传则只列项目" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "plan_read",
    description:
      "读一份开发计划文档：项目 docs 目录下的 .md 文件，path 是相对 docs 的路径（如 开发计划.md）。只读；超过 256KB 会截断。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "项目名或编号；只有一个项目时可省略" },
        path: { type: "string", description: "相对项目 docs 目录的 .md 文件路径" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "task_next",
    description:
      "领下一个 FF-pane 派给你（Antigravity）的任务；没有就返回「暂无」。领到后有租期，干活期间用 task_report 报进度会续期，过期没回报会被收回。任务是描述，按你自己的权限和审批去做。需要用户先在 FF-pane 设置 → 外链里允许领任务。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "只领这个项目的（项目名或编号）；不传则所有项目" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "task_wait",
    description:
      "挂着等 FF-pane 派来的新任务：有就立刻领走返回，到点没有就返回「暂无」。用它代替反复空调 task_next。没有任务时不要一直循环调用，返回「暂无」后就结束这一轮，等用户再叫你。",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "只等这个项目的；不传则所有项目" },
        timeoutSec: {
          type: "number",
          description: "最多等多少秒，默认 30，最多 55",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "task_report",
    description:
      "给领到的任务回报。status：progress 报进度（会续租期）、blocked 卡住、done 做完交检查、failed 做不了。summary 写一段说明；done 时 changedFiles 列改了的文件、remaining 列还没做完的。done 只是交检查，是否完成由 FF-pane 判定。",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "task_next 返回的任务编号" },
        status: { type: "string", enum: ["progress", "blocked", "done", "failed"] },
        summary: { type: "string", description: "说明，最多 1000 字" },
        changedFiles: {
          type: "array",
          items: { type: "string" },
          description: "改了的文件（相对项目目录），最多 30 条",
        },
        remaining: {
          type: "array",
          items: { type: "string" },
          description: "还没做完的事，最多 30 条",
        },
      },
      required: ["taskId", "status", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "handoff_read",
    description:
      "新对话开始时先调这个：看上次对话留下的交接、你手上还没回报的任务、还有几个任务等你领。需要用户在 FF-pane 里允许领任务。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "handoff_save",
    description:
      "写交接：对话太长要换新对话前（工具结果会提示你），把做到哪、注意事项写下来，新对话用 handoff_read 接上。会覆盖上一次的交接，最多 4000 字。",
    inputSchema: {
      type: "object",
      properties: {
        note: { type: "string", description: "交接内容：做到哪、没做完的、注意事项" },
      },
      required: ["note"],
      additionalProperties: false,
    },
  },
];

/** 要等待的工具：小进程和通道都得给它比普通调用更长的超时。 */
export function linksCallTimeoutMs(name: string, args: Readonly<Record<string, unknown>>): number {
  if (name !== "task_wait") {
    return 20_000;
  }
  const raw = args["timeoutSec"];
  const sec = typeof raw === "number" && Number.isFinite(raw) ? Math.min(Math.max(raw, 1), 55) : 30;
  return (sec + 15) * 1000;
}

export interface LinksEndpoint {
  readonly v: 1;
  readonly pipe: string;
  readonly token: string;
  readonly pid: number;
}

/** 小进程读口令文件。读不到、格式不对都返回 undefined。 */
export async function readLinksEndpoint(file: string): Promise<LinksEndpoint | undefined> {
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as Partial<LinksEndpoint>;
    if (raw.v === 1 && typeof raw.pipe === "string" && typeof raw.token === "string") {
      return { v: 1, pipe: raw.pipe, token: raw.token, pid: raw.pid ?? 0 };
    }
  } catch {
    // 没文件就是 FF-pane 没在运行
  }
  return undefined;
}
