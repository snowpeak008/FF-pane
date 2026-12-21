/**
 * ffpane_knowledge：窗口里的 AI 查、读、整理知识库（docs/知识库整理计划.md §3.4、§3.5）。
 *
 * - search、read、list：所有窗口都能用。只给本项目的条目、通用条目和 Tony 自己导入的资料。
 * - add、update、retire：只有当前任务里允许了「写知识库」的窗口（管理者用 ffpane_tasks allow 给），
 *   或者用户自己开的普通窗口。没允许就拒绝，不弹窗问人。
 */

import type { KnowledgeAgentApi } from "../knowledge/agent";
import {
  CURATE_CATEGORIES,
  type CurateCategory,
  type CurateSections,
  isCurateCategory,
} from "../knowledge/curate";
import type { ToolWindowView } from "./mcp-tools";
import { readOpenLedger } from "./task-ledger-store";

type Args = Readonly<Record<string, unknown>>;

export type KnowledgeToolResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string };

/** 一次检索最多返回几条。 */
export const KNOWLEDGE_SEARCH_MAX_HITS = 10;
const KNOWLEDGE_QUERY_MAX_CHARS = 200;

const CONFIDENCE_NOTE = {
  strong: "命中可靠：前几条和问题对得上。用之前看一眼出处。",
  weak: "只有弱相关：这些条目只是沾边，不要当成答案。知识库里没有可靠答案，去翻原文或代码。",
  none: "没有命中：知识库里没有这方面的经验。去翻原文或代码，别编。",
} as const;

const TIER_NOTE = {
  hybrid: "这次按关键词加意思查。",
  keyword:
    "这次只按关键词查（没配嵌入模型）。换个说法、换几个关键词再查一次能多找到一些；结果里的路径可以用自己的工具打开细读。",
} as const;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function idList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

/** 这个窗口现在能不能写知识库，以及记到条目上的任务编号。 */
export async function knowledgeWriteGrant(
  caller: ToolWindowView,
): Promise<{ readonly allowed: boolean; readonly taskId?: string }> {
  if (caller.role === "none" && caller.openedBy === "user") {
    return { allowed: true };
  }
  try {
    const { tasks } = await readOpenLedger(caller.projectRoot);
    const mine = tasks.filter((task) => task.assignee?.windowId === caller.id);
    const current =
      mine.find((task) => task.status === "doing") ??
      mine.find((task) => task.status === "rework") ??
      mine.find((task) => task.status === "blocked");
    if (current?.allow?.knowledge === true) {
      return { allowed: true, taskId: current.id };
    }
  } catch {
    // 账本读不了：按没允许处理
  }
  return { allowed: false };
}

const WRITE_DENIED =
  "没有写入：你当前的任务没有允许写知识库。整理知识库要由管理者建任务、用 ffpane_tasks allow（knowledge: true）允许后派给你。别反复尝试，有要补进知识库的经验就写进汇报交给管理者。";

export async function executeKnowledgeTool(
  caller: ToolWindowView,
  args: Args,
  knowledge: KnowledgeAgentApi | undefined,
): Promise<KnowledgeToolResult> {
  if (knowledge === undefined) {
    return { ok: false, error: "知识库没有打开（启动时出错了）。请告诉用户。" };
  }
  const action = args["action"];
  const category = args["category"];
  if (category !== undefined && !isCurateCategory(category)) {
    return { ok: false, error: `category 只能是 ${CURATE_CATEGORIES.join("、")}。` };
  }
  switch (action) {
    case "search": {
      const query = text(args["query"]);
      if (query === undefined) {
        return { ok: false, error: "search 需要 query。" };
      }
      if ([...query].length > KNOWLEDGE_QUERY_MAX_CHARS) {
        return { ok: false, error: `query 最多 ${KNOWLEDGE_QUERY_MAX_CHARS} 字，改短后再查。` };
      }
      const limit =
        typeof args["limit"] === "number" && args["limit"] >= 1
          ? Math.min(Math.floor(args["limit"]), KNOWLEDGE_SEARCH_MAX_HITS)
          : 6;
      const result = await knowledge.search({
        query,
        projectName: caller.projectName,
        limit,
        ...(category !== undefined ? { category: category as CurateCategory } : {}),
      });
      // 查不到要明说（§3.5）：没有可靠命中时不硬塞沾边的条目。
      const hits = result.confidence === "none" ? [] : result.hits;
      return {
        ok: true,
        value: {
          confidence: result.confidence,
          note: `${CONFIDENCE_NOTE[result.confidence]}${TIER_NOTE[result.tier]}`,
          hits,
        },
      };
    }
    case "read": {
      const entryId = text(args["entryId"]);
      if (entryId === undefined) {
        return { ok: false, error: "read 需要 entryId。" };
      }
      const entry = await knowledge.read(entryId, caller.projectName);
      return entry === undefined
        ? { ok: false, error: `找不到 ${entryId}，或者它是别的项目的条目。` }
        : { ok: true, value: entry };
    }
    case "list": {
      const items = await knowledge.list({
        projectName: caller.projectName,
        ...(category !== undefined ? { category: category as CurateCategory } : {}),
      });
      return { ok: true, value: { count: items.length, entries: items } };
    }
    case "add":
    case "update": {
      const grant = await knowledgeWriteGrant(caller);
      if (!grant.allowed) {
        return { ok: false, error: WRITE_DENIED };
      }
      const entryId = text(args["entryId"]);
      if (action === "update" && entryId === undefined) {
        return { ok: false, error: "update 需要 entryId（先用 search 或 list 找到它）。" };
      }
      if (action === "add" && entryId !== undefined) {
        return { ok: false, error: "add 不带 entryId；要改已有的那条用 update。" };
      }
      if (!isCurateCategory(category)) {
        return { ok: false, error: `category 必填：${CURATE_CATEGORIES.join("、")}。` };
      }
      const scope = args["scope"];
      if (scope !== "project" && scope !== "general") {
        return {
          ok: false,
          error: "scope 必填：project（只对本项目有用）或 general（别的项目也能用）。",
        };
      }
      const title = text(args["title"]);
      const conclusion = text(args["conclusion"]);
      const sources = text(args["sources"]);
      if (title === undefined || conclusion === undefined || sources === undefined) {
        return { ok: false, error: "title、conclusion（结论）、sources（出处）必填。" };
      }
      const background = text(args["background"]);
      const why = text(args["why"]);
      const applies = text(args["applies"]);
      const sections: CurateSections = {
        conclusion,
        sources,
        ...(background !== undefined ? { background } : {}),
        ...(why !== undefined ? { why } : {}),
        ...(applies !== undefined ? { applies } : {}),
      };
      const supersedes = idList(args["supersedes"]);
      const related = idList(args["related"]);
      const written = await knowledge.write({
        ...(entryId !== undefined ? { entryId } : {}),
        title,
        category,
        scope,
        sections,
        ...(supersedes !== undefined ? { supersedes } : {}),
        ...(related !== undefined ? { related } : {}),
        projectName: caller.projectName,
        projectRoot: caller.projectRoot,
        by: {
          windowTitle: caller.title,
          ...(grant.taskId !== undefined ? { taskId: grant.taskId } : {}),
        },
      });
      return written.ok
        ? { ok: true, value: { entryId: written.entryId, created: written.created } }
        : { ok: false, error: written.error };
    }
    case "retire": {
      const grant = await knowledgeWriteGrant(caller);
      if (!grant.allowed) {
        return { ok: false, error: WRITE_DENIED };
      }
      const entryId = text(args["entryId"]);
      const reason = text(args["reason"]);
      if (entryId === undefined || reason === undefined) {
        return { ok: false, error: "retire 需要 entryId 和 reason（为什么不再这样做）。" };
      }
      const supersededBy = text(args["supersededBy"]);
      const retired = await knowledge.retire({
        entryId,
        reason,
        ...(supersededBy !== undefined ? { supersededBy } : {}),
        by: {
          windowTitle: caller.title,
          ...(grant.taskId !== undefined ? { taskId: grant.taskId } : {}),
        },
      });
      return retired.ok ? { ok: true, value: { entryId, retired: true } } : retired;
    }
    default:
      return { ok: false, error: "action 只能是 search、read、list、add、update 或 retire。" };
  }
}
