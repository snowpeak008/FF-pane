/**
 * 窗口里的 AI 用的知识库接口（docs/知识库整理计划.md §3.4、§3.5）。由 ffpane_knowledge 调用，跑在主进程：
 * 嵌入用的密钥留在主进程里，窗口里的 AI 也能用上向量检索（以前的 knowledge-mcp 子进程只能走关键词）。
 *
 * 写入只写「AI 整理」的条目：Tony 自己导入的文件、自己新建的笔记，AI 不能改。
 * 谁能写由调用方（工作台工具）按任务的 allow 判断，这里不管。
 */

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import type { Embedder } from "@ff-pane/rag";
import type { KnowledgeEntry, KnowledgeEntryId } from "@ff-pane/shared";
import {
  getKnowledgeEntry,
  listEntryChunks,
  listKnowledgeEntries,
  searchKnowledge,
  type VectorIndex,
} from "@ff-pane/storage";
import type Database from "better-sqlite3";
import type { KnowledgeEmbeddingStatus } from "../../shared-ipc/contracts";
import {
  CURATE_SECTION_MAX_CHARS,
  CURATE_TITLE_MAX_CHARS,
  CURATED_TAG,
  type CurateCategory,
  type CuratedMeta,
  type CurateScope,
  type CurateSections,
  categoryTag,
  curatedTags,
  findSecretShape,
  judgeSearchConfidence,
  queryTerms,
  renderCuratedMarkdown,
  type SearchConfidence,
  SUPERSEDED_TAG,
  visibleToProject,
} from "./curate";
import { joinNotePath } from "./ingest";

/** 检索档位：有嵌入能力是 hybrid（关键词加按意思），没有是 keyword。 */
export type KnowledgeSearchTier = "hybrid" | "keyword";

export interface KnowledgeAgentHit {
  readonly entryId: KnowledgeEntryId;
  readonly title: string;
  readonly tags: readonly string[];
  readonly superseded: boolean;
  /** 命中的块加前后各一块，截到 600 字。 */
  readonly text: string;
  /** 原文在哪：导入的文件路径，或笔记文件路径。 */
  readonly path: string;
  readonly heading?: string;
}

export interface KnowledgeAgentSearchResult {
  readonly hits: readonly KnowledgeAgentHit[];
  readonly confidence: SearchConfidence;
  readonly tier: KnowledgeSearchTier;
  /** 这次实际用上了向量路。 */
  readonly usedVector: boolean;
}

export interface KnowledgeAgentListItem {
  readonly entryId: KnowledgeEntryId;
  readonly title: string;
  readonly category?: string;
  readonly scope: "通用" | "本项目";
  readonly superseded: boolean;
}

export interface KnowledgeWriteInput {
  /** 有就是改这一条，没有就是新建。 */
  readonly entryId?: string;
  readonly title: string;
  readonly category: CurateCategory;
  readonly scope: CurateScope;
  readonly sections: CurateSections;
  readonly supersedes?: readonly string[];
  readonly related?: readonly string[];
  readonly projectName: string;
  readonly projectRoot: string;
  readonly by: { readonly windowTitle: string; readonly taskId?: string };
}

export interface KnowledgeAgentApi {
  readonly search: (input: {
    readonly query: string;
    readonly projectName: string;
    readonly limit: number;
    readonly category?: CurateCategory;
  }) => Promise<KnowledgeAgentSearchResult>;
  readonly read: (
    entryId: string,
    projectName: string,
  ) => Promise<
    { readonly title: string; readonly text: string; readonly path: string } | undefined
  >;
  readonly list: (input: {
    readonly projectName: string;
    readonly category?: CurateCategory;
  }) => Promise<readonly KnowledgeAgentListItem[]>;
  readonly write: (
    input: KnowledgeWriteInput,
  ) => Promise<
    | { readonly ok: true; readonly entryId: KnowledgeEntryId; readonly created: boolean }
    | { readonly ok: false; readonly error: string }
  >;
  readonly retire: (input: {
    readonly entryId: string;
    readonly supersededBy?: string;
    readonly reason: string;
    readonly by: { readonly windowTitle: string; readonly taskId?: string };
  }) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  readonly tier: () => Promise<KnowledgeSearchTier>;
}

export interface KnowledgeAgentDeps {
  readonly db: Database.Database;
  readonly notesDir: string;
  readonly getVectorIndex: () => VectorIndex | undefined;
  readonly resolveEmbedding: () => Promise<{
    readonly embedder?: Embedder;
    readonly status: KnowledgeEmbeddingStatus;
  }>;
  /** 把一篇笔记（已写好的 Markdown）索引进库；同 id 就整条替换，标签按给的这份。 */
  readonly indexNote: (input: {
    readonly entryId: KnowledgeEntryId;
    readonly filePath: string;
    readonly markdown: string;
    readonly title: string;
    readonly tags: readonly string[];
    readonly existing?: KnowledgeEntry;
  }) => Promise<void>;
  readonly newEntryId: () => KnowledgeEntryId;
  readonly now: () => number;
}

/** 一次读回的正文上限。更长的只给开头，并说明。 */
const READ_MAX_CHARS = 16_000;
const HIT_TEXT_MAX_CHARS = 600;

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join("")}…`;
}

function metaPath(notesDir: string, id: KnowledgeEntryId): string {
  return joinNotePath(notesDir, id).replace(/\.md$/, ".curate.json");
}

function isCurated(entry: KnowledgeEntry | undefined): entry is KnowledgeEntry {
  return entry !== undefined && (entry.tags ?? []).includes(CURATED_TAG);
}

export function createKnowledgeAgent(deps: KnowledgeAgentDeps): KnowledgeAgentApi {
  const { db, notesDir } = deps;

  const titleOf = (id: KnowledgeEntryId): string | undefined => getKnowledgeEntry(db, id)?.title;

  async function readMeta(id: KnowledgeEntryId): Promise<CuratedMeta | undefined> {
    try {
      return JSON.parse(await readFile(metaPath(notesDir, id), "utf8")) as CuratedMeta;
    } catch {
      return undefined;
    }
  }

  async function save(id: KnowledgeEntryId, meta: CuratedMeta): Promise<void> {
    const markdown = renderCuratedMarkdown(meta, titleOf);
    const filePath = joinNotePath(notesDir, id);
    await writeFile(metaPath(notesDir, id), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    await writeFile(filePath, markdown, "utf8");
    const existing = getKnowledgeEntry(db, id);
    await deps.indexNote({
      entryId: id,
      filePath,
      markdown,
      title: meta.title,
      tags: curatedTags(meta),
      ...(existing !== undefined ? { existing } : {}),
    });
  }

  async function tier(): Promise<KnowledgeSearchTier> {
    const { embedder } = await deps.resolveEmbedding();
    return embedder !== undefined && deps.getVectorIndex() !== undefined ? "hybrid" : "keyword";
  }

  function checkText(input: KnowledgeWriteInput): string | undefined {
    const title = input.title.trim();
    if (title === "" || [...title].length > CURATE_TITLE_MAX_CHARS) {
      return `title 必填，最多 ${CURATE_TITLE_MAX_CHARS} 字。`;
    }
    if (input.sections.conclusion.trim() === "" || input.sections.sources.trim() === "") {
      return "conclusion（结论）和 sources（出处）必填。";
    }
    for (const [name, value] of Object.entries(input.sections)) {
      if (typeof value === "string" && [...value].length > CURATE_SECTION_MAX_CHARS) {
        return `${name} 最多 ${CURATE_SECTION_MAX_CHARS} 字。一条经验写不下就拆成两条，用 related 互相链接。`;
      }
    }
    const secret = findSecretShape([title, ...Object.values(input.sections)].join("\n"));
    if (secret !== undefined) {
      return `没有写入：内容里像是有${secret}。密钥、令牌、账号密码不进知识库，删掉后再写。`;
    }
    return undefined;
  }

  return {
    tier,

    async search({ query, projectName, limit, category }) {
      const { embedder } = await deps.resolveEmbedding();
      const vectorIndex = deps.getVectorIndex();
      let queryVector: readonly number[] | undefined;
      if (embedder !== undefined && vectorIndex !== undefined) {
        try {
          [queryVector] = await embedder.embed([query]);
        } catch (thrown) {
          console.warn(`[knowledge] agent query embedding failed: ${String(thrown)}`);
        }
      }
      // 多召回一些再按项目、类别筛：别的项目的「本项目」条目不要。
      const filters = category !== undefined ? { filters: { tags: [categoryTag(category)] } } : {};
      const result = searchKnowledge(db, {
        query,
        ...(queryVector !== undefined && vectorIndex !== undefined
          ? { queryVector, vectorIndex }
          : {}),
        ...filters,
        limit: limit * 3,
        contextBefore: 1,
        contextAfter: 1,
      });
      // 关键词路把整句当一个短语查，AI 常写「碰撞 凸包」这种几个词的查询，整句对不上就一条都没有。
      // 再按每个词各查一次，命中词多的排前面；整句的结果仍排最前。
      const terms = queryTerms(query);
      const merged = new Map<
        string,
        { hit: (typeof result.hits)[number]; terms: number; rank: number }
      >();
      result.hits.forEach((hit, rank) => {
        merged.set(hit.chunk.id, { hit, terms: terms.length + 1, rank });
      });
      if (terms.length > 1) {
        for (const term of terms) {
          const byTerm = searchKnowledge(db, {
            query: term,
            ...filters,
            limit: limit * 3,
            contextBefore: 1,
            contextAfter: 1,
          });
          byTerm.hits.forEach((hit, rank) => {
            const seen = merged.get(hit.chunk.id);
            if (seen === undefined) {
              merged.set(hit.chunk.id, { hit, terms: 1, rank });
            } else if (seen.terms <= terms.length) {
              merged.set(hit.chunk.id, {
                ...seen,
                terms: seen.terms + 1,
                rank: Math.min(seen.rank, rank),
              });
            }
          });
        }
      }
      const ranked = [...merged.values()]
        .sort((a, b) => b.terms - a.terms || a.rank - b.rank)
        .map((item) => item.hit);
      const cache = new Map<KnowledgeEntryId, KnowledgeEntry | undefined>();
      const lookup = (id: KnowledgeEntryId): KnowledgeEntry | undefined => {
        if (!cache.has(id)) {
          cache.set(id, getKnowledgeEntry(db, id));
        }
        return cache.get(id);
      };
      const hits: KnowledgeAgentHit[] = [];
      // 一条只给最靠前的那一块，别让一篇长文档占满结果。
      const seenEntries = new Set<KnowledgeEntryId>();
      for (const hit of ranked) {
        const entry = lookup(hit.chunk.entryId);
        if (
          entry === undefined ||
          seenEntries.has(entry.id) ||
          !visibleToProject(entry.tags, projectName)
        ) {
          continue;
        }
        seenEntries.add(entry.id);
        const tags = entry.tags ?? [];
        const heading = hit.chunk.provenance.headingPath?.join(" / ");
        hits.push({
          entryId: entry.id,
          title: entry.title,
          tags,
          superseded: tags.includes(SUPERSEDED_TAG),
          text: clip(
            [...hit.before, hit.chunk, ...hit.after].map((chunk) => chunk.text).join("\n"),
            HIT_TEXT_MAX_CHARS,
          ),
          path:
            entry.origin.kind === "file_import"
              ? entry.origin.sourcePath
              : joinNotePath(notesDir, entry.id),
          ...(heading !== undefined && heading !== "" ? { heading } : {}),
        });
      }
      // 已被取代的不删，排到现行的后面（旧条目降权，§7）。
      const ordered = [
        ...hits.filter((hit) => !hit.superseded),
        ...hits.filter((h) => h.superseded),
      ].slice(0, limit);
      return {
        hits: ordered,
        confidence: judgeSearchConfidence(
          query,
          ordered
            .filter((hit) => !hit.superseded)
            .map((hit) => ({ title: hit.title, text: hit.text })),
        ),
        tier: embedder !== undefined && vectorIndex !== undefined ? "hybrid" : "keyword",
        usedVector: result.usedVector,
      };
    },

    async read(entryId, projectName) {
      const entry = getKnowledgeEntry(db, entryId as KnowledgeEntryId);
      if (entry === undefined || !visibleToProject(entry.tags, projectName)) {
        return undefined;
      }
      const notePath = joinNotePath(notesDir, entry.id);
      let text: string;
      let path: string;
      if (entry.origin.kind !== "file_import" && existsSync(notePath)) {
        text = await readFile(notePath, "utf8");
        path = notePath;
      } else {
        text = listEntryChunks(db, entry.id)
          .map((chunk) => chunk.text)
          .join("\n\n");
        path = entry.origin.kind === "file_import" ? entry.origin.sourcePath : notePath;
      }
      const clipped = [...text].length > READ_MAX_CHARS;
      return {
        title: entry.title,
        text: clipped
          ? `（全文超过 ${READ_MAX_CHARS} 字，下面只是开头；要看全文用自己的工具打开 ${path}）\n\n${clip(text, READ_MAX_CHARS)}`
          : text,
        path,
      };
    },

    async list({ projectName, category }) {
      return listKnowledgeEntries(db)
        .map((row) => row.entry)
        .filter((entry) => isCurated(entry) && visibleToProject(entry.tags, projectName))
        .filter(
          (entry) => category === undefined || (entry.tags ?? []).includes(categoryTag(category)),
        )
        .map((entry) => {
          const tags = entry.tags ?? [];
          const categoryLabel = tags.find((tag) => tag.startsWith("类别:"))?.slice(3);
          return {
            entryId: entry.id,
            title: entry.title,
            ...(categoryLabel !== undefined ? { category: categoryLabel } : {}),
            scope: tags.includes("范围:通用") ? ("通用" as const) : ("本项目" as const),
            superseded: tags.includes(SUPERSEDED_TAG),
          };
        })
        .sort((a, b) => Number(a.superseded) - Number(b.superseded));
    },

    async write(input) {
      const problem = checkText(input);
      if (problem !== undefined) {
        return { ok: false, error: problem };
      }
      const now = deps.now();
      const supersedes = [...new Set(input.supersedes ?? [])] as KnowledgeEntryId[];
      const related = [...new Set(input.related ?? [])] as KnowledgeEntryId[];
      for (const id of supersedes) {
        if (!isCurated(getKnowledgeEntry(db, id))) {
          return { ok: false, error: `supersedes 里的 ${id} 不是 AI 整理的条目，或者不存在。` };
        }
      }
      for (const id of related) {
        if (getKnowledgeEntry(db, id) === undefined) {
          return { ok: false, error: `related 里的 ${id} 不存在。` };
        }
      }
      let id: KnowledgeEntryId;
      let previous: CuratedMeta | undefined;
      if (input.entryId !== undefined) {
        id = input.entryId as KnowledgeEntryId;
        if (!isCurated(getKnowledgeEntry(db, id))) {
          return {
            ok: false,
            error: `${input.entryId} 不是 AI 整理的条目（或者不存在）。Tony 自己导入和新建的资料不能改。`,
          };
        }
        previous = await readMeta(id);
      } else {
        id = deps.newEntryId();
      }
      if (supersedes.includes(id) || related.includes(id)) {
        return { ok: false, error: "supersedes、related 里不能有这一条自己。" };
      }
      const meta: CuratedMeta = {
        version: 1,
        title: input.title.trim(),
        category: input.category,
        scope: input.scope,
        projectName: previous?.projectName ?? input.projectName,
        projectRoot: previous?.projectRoot ?? input.projectRoot,
        status: previous?.status ?? "current",
        ...(previous?.supersededBy !== undefined ? { supersededBy: previous.supersededBy } : {}),
        ...(previous?.retireReason !== undefined ? { retireReason: previous.retireReason } : {}),
        ...(supersedes.length > 0 || previous?.supersedes !== undefined
          ? { supersedes: [...new Set([...(previous?.supersedes ?? []), ...supersedes])] }
          : {}),
        ...(related.length > 0
          ? { related }
          : previous?.related !== undefined
            ? { related: previous.related }
            : {}),
        sections: {
          conclusion: input.sections.conclusion.trim(),
          sources: input.sections.sources.trim(),
          ...(input.sections.background?.trim()
            ? { background: input.sections.background.trim() }
            : {}),
          ...(input.sections.why?.trim() ? { why: input.sections.why.trim() } : {}),
          ...(input.sections.applies?.trim() ? { applies: input.sections.applies.trim() } : {}),
        },
        by: input.by,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      };
      await save(id, meta);
      // 被它取代的旧条目：标成已被取代、指向这一条，不删。
      for (const old of supersedes) {
        const oldMeta = await readMeta(old);
        if (oldMeta !== undefined) {
          await save(old, {
            ...oldMeta,
            status: "superseded",
            supersededBy: id,
            updatedAt: now,
          });
        }
      }
      return { ok: true, entryId: id, created: input.entryId === undefined };
    },

    async retire({ entryId, supersededBy, reason, by }) {
      const id = entryId as KnowledgeEntryId;
      if (!isCurated(getKnowledgeEntry(db, id))) {
        return { ok: false, error: `${entryId} 不是 AI 整理的条目，或者不存在。` };
      }
      if (reason.trim() === "") {
        return { ok: false, error: "retire 要写 reason（为什么不再这样做）。" };
      }
      if (supersededBy !== undefined) {
        if (
          supersededBy === entryId ||
          getKnowledgeEntry(db, supersededBy as KnowledgeEntryId) === undefined
        ) {
          return { ok: false, error: `supersededBy 的 ${supersededBy} 不存在。` };
        }
      }
      const meta = await readMeta(id);
      if (meta === undefined) {
        return { ok: false, error: `${entryId} 的整理记录不见了，没法改。` };
      }
      const secret = findSecretShape(reason);
      if (secret !== undefined) {
        return { ok: false, error: `没有写入：原因里像是有${secret}。` };
      }
      await save(id, {
        ...meta,
        status: "superseded",
        ...(supersededBy !== undefined ? { supersededBy: supersededBy as KnowledgeEntryId } : {}),
        retireReason: reason.trim(),
        // 整理人不变；谁标的取代记在原因后面
        ...(by.windowTitle !== meta.by.windowTitle
          ? {
              retireReason: `${reason.trim()}（${by.windowTitle}${by.taskId !== undefined ? `，任务 ${by.taskId}` : ""} 标记）`,
            }
          : {}),
        updatedAt: deps.now(),
      });
      return { ok: true };
    },
  };
}
