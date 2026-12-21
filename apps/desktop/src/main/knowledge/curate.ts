/**
 * AI 整理的知识条目（docs/知识库整理计划.md §3.2、§3.4、§3.5、§3.7）。纯函数，不碰文件和数据库。
 *
 * 一条整理出的知识存成两份：
 * - `notes/<id>.md`：给人和检索看的正文，按 §3.2 的模板渲染，条目之间用相对链接互指；
 * - `notes/<id>.curate.json`：结构化的元数据（类别、范围、取代关系、谁整理的），改一条时从它重新渲染。
 * 数据库里的来源仍记 manual，用标签区分：`AI整理`、`项目:<名字>`、`类别:<类别>`、`范围:通用|本项目`、
 * `已被取代`。这样不改索引库的表结构，知识库页的标签筛选直接能用。
 */

import {
  KNOWLEDGE_CURATED_TAG,
  KNOWLEDGE_SUPERSEDED_TAG,
  type KnowledgeEntryId,
} from "@ff-pane/shared";

export const CURATE_CATEGORIES = [
  "设计",
  "需求",
  "技术选型",
  "开发踩坑",
  "流程",
  "美术",
  "音频",
  "测试",
  "工具",
] as const;
export type CurateCategory = (typeof CURATE_CATEGORIES)[number];

export function isCurateCategory(value: unknown): value is CurateCategory {
  return typeof value === "string" && (CURATE_CATEGORIES as readonly string[]).includes(value);
}

/** project：只对本项目有用；general：别的项目也能用。 */
export type CurateScope = "project" | "general";

export const CURATED_TAG = KNOWLEDGE_CURATED_TAG;
export const SUPERSEDED_TAG = KNOWLEDGE_SUPERSEDED_TAG;
export const GENERAL_SCOPE_TAG = "范围:通用";
export const PROJECT_SCOPE_TAG = "范围:本项目";
export const projectTag = (projectName: string): string => `项目:${projectName}`;
export const categoryTag = (category: CurateCategory): string => `类别:${category}`;

/** 各段的字数上限。一条经验写不下就该拆成两条。 */
export const CURATE_TITLE_MAX_CHARS = 80;
export const CURATE_SECTION_MAX_CHARS = 3000;

export interface CurateSections {
  /** 结论：一两句，现在该怎么做。必填。 */
  readonly conclusion: string;
  /** 背景与经过。 */
  readonly background?: string;
  /** 为什么：比较过什么、数据或效果、Tony 怎么评价。 */
  readonly why?: string;
  /** 适用范围。 */
  readonly applies?: string;
  /** 出处：任务编号、文档或 brief 路径、日期。必填。 */
  readonly sources: string;
}

export interface CuratedMeta {
  readonly version: 1;
  readonly title: string;
  readonly category: CurateCategory;
  readonly scope: CurateScope;
  readonly projectName: string;
  readonly projectRoot: string;
  readonly status: "current" | "superseded";
  /** 被哪条取代（retire 时填）。 */
  readonly supersededBy?: KnowledgeEntryId;
  /** 取代了哪几条。 */
  readonly supersedes?: readonly KnowledgeEntryId[];
  /** 相关条目。 */
  readonly related?: readonly KnowledgeEntryId[];
  /** retire 时写的原因。 */
  readonly retireReason?: string;
  readonly sections: CurateSections;
  /** 谁整理的。 */
  readonly by: { readonly windowTitle: string; readonly taskId?: string };
  readonly createdAt: number;
  readonly updatedAt: number;
}

export function curatedTags(meta: CuratedMeta): readonly string[] {
  return [
    CURATED_TAG,
    projectTag(meta.projectName),
    categoryTag(meta.category),
    meta.scope === "general" ? GENERAL_SCOPE_TAG : PROJECT_SCOPE_TAG,
    ...(meta.status === "superseded" ? [SUPERSEDED_TAG] : []),
    ...(meta.by.taskId !== undefined ? [`任务:${meta.by.taskId}`] : []),
  ];
}

function day(epoch: number): string {
  return new Date(epoch).toISOString().slice(0, 10);
}

/** 条目间的链接：笔记都在同一个目录，用相对文件名，Markdown 编辑器里点得开。 */
export function entryLink(id: KnowledgeEntryId, title: string | undefined): string {
  const label = (title ?? id).replaceAll("[", "（").replaceAll("]", "）");
  return `[${label}](${id}.md)`;
}

/** 按 §3.2 的模板渲染正文。titles 用来给链接配标题，查不到就只写 id。 */
export function renderCuratedMarkdown(
  meta: CuratedMeta,
  titles: (id: KnowledgeEntryId) => string | undefined,
): string {
  const scope = meta.scope === "general" ? "通用" : `本项目「${meta.projectName}」`;
  const status =
    meta.status === "superseded"
      ? `已被取代${meta.supersededBy !== undefined ? `，现在看 ${entryLink(meta.supersededBy, titles(meta.supersededBy))}` : ""}`
      : "现行";
  const by = `AI 整理（窗口「${meta.by.windowTitle}」${meta.by.taskId !== undefined ? `，任务 ${meta.by.taskId}` : ""}，${day(meta.updatedAt)}）`;
  const lines = [`# ${meta.title}`, "", `> ${meta.category} · ${scope} · ${status} · ${by}`, ""];
  const section = (heading: string, body: string | undefined): void => {
    const text = body?.trim() ?? "";
    if (text !== "") {
      lines.push(`## ${heading}`, "", text, "");
    }
  };
  section("结论", meta.sections.conclusion);
  section("背景与经过", meta.sections.background);
  section("为什么", meta.sections.why);
  section("适用范围", meta.sections.applies);
  const replaces = [
    ...(meta.supersedes ?? []).map((id) => `- 取代了 ${entryLink(id, titles(id))}`),
    ...(meta.supersededBy !== undefined
      ? [`- 被 ${entryLink(meta.supersededBy, titles(meta.supersededBy))} 取代`]
      : []),
    ...(meta.retireReason !== undefined ? [`- 原因：${meta.retireReason}`] : []),
  ];
  section("取代关系", replaces.join("\n"));
  section("相关", (meta.related ?? []).map((id) => `- ${entryLink(id, titles(id))}`).join("\n"));
  section("出处", meta.sections.sources);
  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * §3.7 第 1 类：密钥、令牌、带密码的地址不进知识库。代码挡，不靠说明书。
 * 只认常见形状（和设置页的密钥提醒同一批前缀，加上私钥块和 user:pass@ 的地址），不做熵检测。
 */
const SECRET_PATTERNS: readonly { readonly pattern: RegExp; readonly what: string }[] = [
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}/, what: "sk- 开头的密钥" },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i, what: "Bearer 令牌" },
  { pattern: /\bAIza[A-Za-z0-9_-]{16,}/, what: "Google API key" },
  { pattern: /\bxai-[A-Za-z0-9_-]{16,}/, what: "xAI 密钥" },
  { pattern: /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{16,}/, what: "GitHub 令牌" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{16,}/, what: "GitHub 令牌" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/, what: "AWS 访问密钥" },
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/, what: "JWT 令牌" },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, what: "私钥" },
  { pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i, what: "带账号密码的地址" },
  {
    pattern: /(?:password|passwd|pwd|api[_-]?key|secret|token|密码|口令|密钥)\s*[:=：]\s*\S{6,}/i,
    what: "写明的密码或密钥",
  },
];

/** 命中就返回是哪一类；没有返回 undefined。 */
export function findSecretShape(text: string): string | undefined {
  return SECRET_PATTERNS.find(({ pattern }) => pattern.test(text))?.what;
}

/** 检索结果可不可靠（§3.5「查不到要明说」）。 */
export type SearchConfidence = "strong" | "weak" | "none";

/** 把查询拆成词：空白和标点分开，两个字以上才算。 */
export function queryTerms(query: string): readonly string[] {
  return [
    ...new Set(
      query
        .toLowerCase()
        .split(/[\s,，。.、;；:：!?！？()（）[\]【】"'“”‘’《》<>/\\|]+/)
        .map((term) => term.trim())
        .filter((term) => [...term].length >= 2),
    ),
  ];
}

/**
 * 判断一次检索可不可靠。不依赖额外模型：
 * - 没有命中 → none；
 * - 前三条命中的标题和正文里，查询词出现了一半以上 → strong；
 * - 否则 → weak：只是沾边，别当答案。
 * 向量路的相似度不在检索结果里，按同一个词覆盖率判断；纯语义命中、一个词都对不上的算 weak。
 */
export function judgeSearchConfidence(
  query: string,
  hits: readonly { readonly title: string; readonly text: string }[],
): SearchConfidence {
  if (hits.length === 0) {
    return "none";
  }
  const terms = queryTerms(query);
  if (terms.length === 0) {
    return "weak";
  }
  const haystack = hits
    .slice(0, 3)
    .map((hit) => `${hit.title}\n${hit.text}`)
    .join("\n")
    .toLowerCase();
  const covered = terms.filter((term) => haystack.includes(term)).length;
  return covered * 2 >= terms.length ? "strong" : "weak";
}

/**
 * 别的项目的「本项目」条目对这个项目没用，不返回。通用条目、Tony 自己导入的资料都返回。
 */
export function visibleToProject(
  tags: readonly string[] | undefined,
  projectName: string,
): boolean {
  const list = tags ?? [];
  if (!list.includes(CURATED_TAG)) {
    return true;
  }
  return list.includes(GENERAL_SCOPE_TAG) || list.includes(projectTag(projectName));
}
