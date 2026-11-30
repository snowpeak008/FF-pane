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
];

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
