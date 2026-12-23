/**
 * 记忆业务检索 API(W1.3b):面向 UI 与注入策略的一个入口,封装 W1.3a 的
 * 原始 MATCH 查询,补齐三件业务层必须管的事。
 *
 * 1. 转义:用户原始输入一律先经 quoteFtsQueryLiteral,调用方不接触 FTS5 查询语法。
 * 2. 短查询回退:trigram 分词要求查询 ≥3 个码点,更短的查询产生零 token、恒不命中,
 *    而"测试""登录"这类中文双字词恰是最常见的输入。此时回退到影子表 LIKE 子串扫描,
 *    命中标注 matchKind: "like-fallback",与 FTS 路径("fts")区分开——两条路径都是
 *    子串语义,差别只在 LIKE 无 BM25 相关性打分,且随条目数线性扫描(记忆是短文本、
 *    量级在百到千条,可接受)。
 * 3. 回读:索引只存可检索文本,hydrate: true 时凭命中 id 从 Markdown 真实源
 *    (设计文档 §8.4)取回完整条目;读不回的条目进 issues 并从命中中剔除,
 *    不让一个损坏文件毁掉整次检索。
 *
 * 查询前先去掉首尾空白(搜索框语义),空白查询返回空结果而非报错——UI 输入框
 * 清空时不该看到异常。
 */

// 走 ./retrieve 子路径而非 rag 的 barrel（同 knowledge-search 的理由）：
// barrel 连带载入解析层并在 import 时拉起 pdfjs-dist，融合排序是纯函数，不该背这笔开销。
import { fuseByRrf, type RankedList } from "@ff-pane/rag/retrieve";
import type { MemoryCategory, MemoryEntry, MemoryEntryId, MemoryStatus } from "@ff-pane/shared";
import type Database from "better-sqlite3";
import type { ProjectLayout } from "../fs/index.js";
import type { MemoryEntryLoadError } from "../memory/index.js";
import { loadEntry } from "../memory/index.js";
import type { VectorIndex } from "./knowledge-vector.js";
import type { MemoryIndexSearchOptions } from "./memory-index.js";
import { DEFAULT_SEARCH_LIMIT, quoteFtsQueryLiteral, searchMemoryIndex } from "./memory-index.js";
import { MEMORY_CONTENT_TABLE } from "./schema.js";

/**
 * 走 FTS 路径所需的最少码点数(trigram 分词的固有下限)。
 * 更短的查询由 searchMemory 自动回退 LIKE;UI 若要提示"已按子串匹配",
 * 可用 [...query.trim()].length 与本常量比较。
 */
export const MEMORY_FTS_MIN_QUERY_CODE_POINTS = 3;

/** 命中来自哪条匹配路径(见模块注释第 2 条)。 */
export type MemoryMatchKind = "fts" | "like-fallback";

/** 业务检索的一条命中。 */
export interface MemorySearchHit {
  /** 条目 ID(回读真实源的唯一凭据)。 */
  readonly id: MemoryEntryId;
  readonly category: MemoryCategory;
  readonly status: MemoryStatus;
  readonly title: string;
  /** 本条命中所走的匹配路径。 */
  readonly matchKind: MemoryMatchKind;
  /** BM25 原始分(越小越相关)。仅 "fts" 路径有;LIKE 回退无相关性打分,字段缺席。 */
  readonly score?: number;
  /** hydrate: true 时回读的完整条目(读不回的命中已进 issues 并被剔除,故此时必定存在)。 */
  readonly entry?: MemoryEntry;
}

/** searchMemory 的公共参数(过滤与上限语义沿用 W1.3a)。 */
export interface MemorySearchBaseOptions {
  /** 用户原始输入,不需要预处理转义(首尾空白由本层去除)。 */
  readonly query: string;
  /** 类别过滤:列出则仅命中所列类别(OR 语义);省略或空数组均不过滤。 */
  readonly categories?: readonly MemoryCategory[];
  /** 状态过滤:同上。 */
  readonly statuses?: readonly MemoryStatus[];
  /** 返回条数上限,缺省 DEFAULT_SEARCH_LIMIT(两条路径同一口径)。 */
  readonly limit?: number;
}

/**
 * searchMemory 的参数。hydrate: true 必须同时给出 layout(回读真实源的目录布局),
 * 由类型强制——运行到一半才发现少传路径,对 UI 是最糟的失败方式。
 */
export type MemorySearchOptions =
  | (MemorySearchBaseOptions & { readonly hydrate?: false; readonly layout?: ProjectLayout })
  | (MemorySearchBaseOptions & { readonly hydrate: true; readonly layout: ProjectLayout });

/** hydrate 阶段被跳过的命中:索引里有、真实源读不回(索引陈旧或文件损坏)。 */
export interface MemoryHydrateIssue {
  /** 读不回的条目 ID。 */
  readonly entryId: MemoryEntryId;
  /** 具体失败原因(文件路径 / 字段等上下文在 error 自身携带)。 */
  readonly error: MemoryEntryLoadError;
}

/** searchMemory 的结果。 */
export interface MemorySearchResult {
  /** 命中列表,已按路径各自的确定性顺序排好(FTS 按 BM25,LIKE 按命中列优先级)。 */
  readonly hits: readonly MemorySearchHit[];
  /**
   * hydrate 阶段跳过的条目;hydrate: false 时恒为空。
   * 非空说明索引与真实源已不同步,调用方宜上报并考虑 rebuildIndexFromStore。
   */
  readonly issues: readonly MemoryHydrateIssue[];
}

/** LIKE 的转义符。SQLite 字符串字面量不处理反斜杠转义,故 '\' 就是单个反斜杠。 */
const LIKE_ESCAPE_CHAR = "\\";

/** 把任意文本转成「包含该文本」的 LIKE 模式:转义符自身与通配符 % _ 全部按字面处理。 */
function toLikeContainsPattern(text: string): string {
  const escaped = text
    .replaceAll(LIKE_ESCAPE_CHAR, `${LIKE_ESCAPE_CHAR}${LIKE_ESCAPE_CHAR}`)
    .replaceAll("%", `${LIKE_ESCAPE_CHAR}%`)
    .replaceAll("_", `${LIKE_ESCAPE_CHAR}_`);
  return `%${escaped}%`;
}

function likeMatches(column: string): string {
  return `${column} LIKE @pattern ESCAPE '${LIKE_ESCAPE_CHAR}'`;
}

/** LIKE 回退的命中行(影子表列,不含打分)。 */
interface LikeRow {
  readonly id: MemoryEntryId;
  readonly category: MemoryCategory;
  readonly status: MemoryStatus;
  readonly title: string;
}

/**
 * 影子表 LIKE 子串扫描:title / body / tags 任一命中即返回。
 * 排序没有 BM25 可用,取「标题命中 > 标签命中 > 正文命中」的确定性次序
 * (与 W1.3a 的 BM25 列权重同一取向:短标题命中更能代表条目主题),同档按 id 升序。
 */
function searchByLike(
  db: Database.Database,
  query: string,
  options: MemorySearchBaseOptions,
): MemorySearchHit[] {
  const params: Record<string, string | number> = {
    pattern: toLikeContainsPattern(query),
    limit: options.limit ?? DEFAULT_SEARCH_LIMIT,
  };
  const conditions = [
    `(${likeMatches("title")} OR ${likeMatches("body")} OR ${likeMatches("tags")})`,
  ];

  for (const [column, values] of [
    ["category", options.categories],
    ["status", options.statuses],
  ] as const) {
    if (values !== undefined && values.length > 0) {
      const names: string[] = [];
      for (const [index, value] of values.entries()) {
        const name = `${column}${index}`;
        names.push(`@${name}`);
        params[name] = value;
      }
      conditions.push(`${column} IN (${names.join(", ")})`);
    }
  }

  const sql = `
    SELECT id, category, status, title
    FROM ${MEMORY_CONTENT_TABLE}
    WHERE ${conditions.join(" AND ")}
    ORDER BY
      CASE
        WHEN ${likeMatches("title")} THEN 0
        WHEN ${likeMatches("tags")} THEN 1
        ELSE 2
      END,
      id
    LIMIT @limit
  `;

  const rows = db.prepare(sql).all(params) as LikeRow[];
  return rows.map((row) => ({ ...row, matchKind: "like-fallback" as const }));
}

/** FTS 路径:用户输入经 quoteFtsQueryLiteral 转成短语字面量后下传 W1.3a。 */
function searchByFts(
  db: Database.Database,
  query: string,
  options: MemorySearchBaseOptions,
): MemorySearchHit[] {
  const indexOptions: MemoryIndexSearchOptions = {
    match: quoteFtsQueryLiteral(query),
    ...(options.categories === undefined ? {} : { categories: options.categories }),
    ...(options.statuses === undefined ? {} : { statuses: options.statuses }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  };
  return searchMemoryIndex(db, indexOptions).map((hit) => ({
    ...hit,
    matchKind: "fts" as const,
  }));
}

/** 一次查询最多拆成这么多个词。 */
export const MEMORY_QUERY_MAX_TERMS = 12;

/** 拆词用的分隔：空白与中英文标点。 */
const TERM_SEPARATORS = /[\s,，。、;；:：/\\|()（）[\]【】"'“”‘’!?！？<>《》]+/u;

/**
 * 把查询拆成词（2026-12-23）：AI 习惯用空格隔开几个关键词来查（「音效 测试不得外放声音 MainMixer」），
 * 整句当一个短语去匹配时几乎都查不到（海上生存 12-21 起 30 次里 24 次为 0 条）。
 * 去重，保留原顺序，最多 MEMORY_QUERY_MAX_TERMS 个。
 */
export function splitMemoryQuery(query: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of query.split(TERM_SEPARATORS)) {
    const term = raw.trim();
    if (term === "" || seen.has(term.toLowerCase())) {
      continue;
    }
    seen.add(term.toLowerCase());
    out.push(term);
    if (out.length >= MEMORY_QUERY_MAX_TERMS) {
      break;
    }
  }
  return out;
}

/** 一个词：够长走 FTS，太短走 LIKE。 */
function searchTerm(
  db: Database.Database,
  term: string,
  options: MemorySearchBaseOptions,
): MemorySearchHit[] {
  return [...term].length < MEMORY_FTS_MIN_QUERY_CODE_POINTS
    ? searchByLike(db, term, options)
    : searchByFts(db, term, options);
}

/**
 * 关键词检索：只有一个词时和原来一样；多个词时每个词各查一遍，
 * 命中词数多的排前面，同样多时按各词里的名次之和（越小越前）。
 */
function searchByKeywords(
  db: Database.Database,
  query: string,
  options: MemorySearchBaseOptions,
): MemorySearchHit[] {
  const terms = splitMemoryQuery(query);
  if (terms.length <= 1) {
    return searchTerm(db, terms[0] ?? query, options);
  }
  const limit = Math.max(0, options.limit ?? DEFAULT_SEARCH_LIMIT);
  const perTerm: MemorySearchBaseOptions = {
    ...options,
    limit: Math.max(limit * MEMORY_RECALL_MULTIPLIER, limit),
  };
  const merged = new Map<MemoryEntryId, { hit: MemorySearchHit; terms: number; rankSum: number }>();
  for (const term of terms) {
    searchTerm(db, term, perTerm).forEach((hit, index) => {
      const known = merged.get(hit.id);
      if (known === undefined) {
        merged.set(hit.id, { hit, terms: 1, rankSum: index });
        return;
      }
      known.terms += 1;
      known.rankSum += index;
    });
  }
  return [...merged.values()]
    .sort((a, b) => b.terms - a.terms || a.rankSum - b.rankSum || a.hit.id.localeCompare(b.hit.id))
    .slice(0, limit)
    .map((item) => item.hit);
}

async function hydrateHits(
  layout: ProjectLayout,
  hits: readonly MemorySearchHit[],
): Promise<MemorySearchResult> {
  const hydrated: MemorySearchHit[] = [];
  const issues: MemoryHydrateIssue[] = [];
  for (const hit of hits) {
    const loaded = await loadEntry(layout, hit.id);
    if (!loaded.ok) {
      issues.push({ entryId: hit.id, error: loaded.error });
      continue;
    }
    hydrated.push({ ...hit, entry: loaded.value });
  }
  return { hits: hydrated, issues };
}

/**
 * 检索记忆条目:自动选择 FTS 或 LIKE 回退路径(见模块注释),
 * 可选按 id 从真实源回读完整条目。空白 query 返回空结果。
 */
export async function searchMemory(
  db: Database.Database,
  options: MemorySearchOptions,
): Promise<MemorySearchResult> {
  const query = options.query.trim();
  if (query === "") {
    return { hits: [], issues: [] };
  }

  const hits = searchByKeywords(db, query, options);

  if (options.hydrate !== true) {
    return { hits, issues: [] };
  }
  return await hydrateHits(options.layout, hits);
}

// ── 混合检索（T8.7）：关键词 + 向量双路召回 → RRF 融合，照 knowledge-search 款式 ──

/**
 * 单路召回的取数倍率（同 knowledge-search 的 RECALL_MULTIPLIER）：
 * 每路各取 limit × 本值再融合，免得「A 路第 21 名但 B 路第 1 名」的强结果进不了融合池。
 */
export const MEMORY_RECALL_MULTIPLIER = 4;

/** 混合检索里一条命中可能来自的路：关键词两态 + 向量。 */
export type MemoryHybridMatchSource = MemoryMatchKind | "vector";

/** 混合检索的一条命中。融合结果只带索引列，完整条目由调用方凭 id 取。 */
export interface MemoryHybridHit {
  readonly id: MemoryEntryId;
  readonly category: MemoryCategory;
  readonly status: MemoryStatus;
  readonly title: string;
  /** RRF 融合分（越大越靠前）。 */
  readonly score: number;
  /** 命中它的召回路径。两路都有说明关键词与语义一致，通常最可信。 */
  readonly sources: readonly MemoryHybridMatchSource[];
  /** 各路名次（从 1 起），未命中的路缺席。 */
  readonly ranks: Readonly<Record<string, number>>;
}

/** searchMemoryHybrid 的参数。 */
export interface MemoryHybridSearchOptions extends MemorySearchBaseOptions {
  /**
   * 查询向量（调用方用与建索引同一嵌入模型对 query 编码）。
   * 省略即向量路整条缺席，退化为纯关键词检索——「未配嵌入模型」的表达（§8.3.3 同款）。
   */
  readonly queryVector?: readonly number[];
  /** 记忆向量索引；省略同上。 */
  readonly vectorIndex?: VectorIndex;
}

/** 混合检索结果 + 本次实际走了哪些路（界面据此说明「语义检索未启用」）。 */
export interface MemoryHybridSearchResult {
  readonly hits: readonly MemoryHybridHit[];
  /** 关键词路是否走了 FTS（false = 查询过短、回退 LIKE 子串扫描）。 */
  readonly usedFts: boolean;
  /** 向量路是否参与。 */
  readonly usedVector: boolean;
}

/** 命中行的展示列（融合后按 rowid/id 批量回读用）。 */
interface HybridMetaRow {
  readonly id: MemoryEntryId;
  readonly category: MemoryCategory;
  readonly status: MemoryStatus;
  readonly title: string;
}

/** 过滤条件编译成影子表上的 WHERE 片段（向量路预过滤与元数据回读共用）。 */
function compileMemoryFilters(options: MemorySearchBaseOptions): {
  readonly conditions: readonly string[];
  readonly bindings: readonly string[];
} {
  const conditions: string[] = [];
  const bindings: string[] = [];
  for (const [column, values] of [
    ["category", options.categories],
    ["status", options.statuses],
  ] as const) {
    if (values !== undefined && values.length > 0) {
      conditions.push(`${column} IN (${values.map(() => "?").join(", ")})`);
      bindings.push(...values);
    }
  }
  return { conditions, bindings };
}

/**
 * 向量路召回：过滤先于召回（精确前置，同 knowledge-search 决策 1）。
 * 记忆量级在百到千条（§8.2.5 软上限），候选集恒在绑定参数上限之内，
 * 不需要知识库那条「超额召回 + 事后过滤」的退路。返回按距离升序的条目 id。
 */
function recallByVector(
  db: Database.Database,
  vectorIndex: VectorIndex,
  queryVector: readonly number[],
  options: MemorySearchBaseOptions,
  limit: number,
): MemoryEntryId[] {
  const compiled = compileMemoryFilters(options);
  let candidates: number[] | undefined;
  if (compiled.conditions.length > 0) {
    candidates = (
      db
        .prepare(
          `SELECT entry_rowid AS rowid FROM ${MEMORY_CONTENT_TABLE}
           WHERE ${compiled.conditions.join(" AND ")}`,
        )
        .all(...compiled.bindings) as { readonly rowid: number }[]
    ).map((row) => row.rowid);
  }
  const neighbors = vectorIndex.search({
    vector: queryVector,
    limit,
    ...(candidates === undefined ? {} : { candidates }),
  });
  if (neighbors.length === 0) {
    return [];
  }
  const rows = db
    .prepare(
      `SELECT entry_rowid AS rowid, id FROM ${MEMORY_CONTENT_TABLE}
       WHERE entry_rowid IN (${neighbors.map(() => "?").join(", ")})`,
    )
    .all(...neighbors.map((neighbor) => neighbor.chunkRowid)) as {
    readonly rowid: number;
    readonly id: MemoryEntryId;
  }[];
  const idByRowid = new Map(rows.map((row) => [row.rowid, row.id]));
  const ids: MemoryEntryId[] = [];
  for (const neighbor of neighbors) {
    const id = idByRowid.get(neighbor.chunkRowid);
    if (id !== undefined) {
      // 向量存在但影子行已删（钩子漏调的陈旧向量）：跳过而不是命中空气
      ids.push(id);
    }
  }
  return ids;
}

/** 融合后批量回读展示列（保持 id 键控，顺序由融合结果决定）。 */
function loadHybridMeta(
  db: Database.Database,
  ids: readonly MemoryEntryId[],
): Map<MemoryEntryId, HybridMetaRow> {
  const found = new Map<MemoryEntryId, HybridMetaRow>();
  if (ids.length === 0) {
    return found;
  }
  const rows = db
    .prepare(
      `SELECT id, category, status, title FROM ${MEMORY_CONTENT_TABLE}
       WHERE id IN (${ids.map(() => "?").join(", ")})`,
    )
    .all(...ids) as HybridMetaRow[];
  for (const row of rows) {
    found.set(row.id, row);
  }
  return found;
}

/**
 * 混合检索：关键词（FTS / LIKE 回退）与向量双路召回 → RRF 融合（rag 的 fuseByRrf，
 * 与知识库同一融合规则，不另写一套）。
 *
 * 未配嵌入来源（queryVector / vectorIndex 缺席）时向量路整条缺席，结果顺序即
 * 关键词顺序——功能完整可用，纯 FTS 是一等状态不是缺陷（§8.3.3）。
 * 空白查询返回空结果（搜索框清空不该看到异常）。
 */
export function searchMemoryHybrid(
  db: Database.Database,
  options: MemoryHybridSearchOptions,
): MemoryHybridSearchResult {
  const query = options.query.trim();
  const limit = Math.max(0, options.limit ?? DEFAULT_SEARCH_LIMIT);
  if (query === "" || limit === 0) {
    return { hits: [], usedFts: false, usedVector: false };
  }
  const recallLimit = Math.max(limit * MEMORY_RECALL_MULTIPLIER, limit);
  const recallOptions: MemorySearchBaseOptions = { ...options, limit: recallLimit };

  const keywordHits = searchByKeywords(db, query, recallOptions);
  const useFts = splitMemoryQuery(query).some(
    (term) => [...term].length >= MEMORY_FTS_MIN_QUERY_CODE_POINTS,
  );

  const lists: RankedList<MemoryEntryId>[] = [
    { source: useFts ? "fts" : "like-fallback", ids: keywordHits.map((hit) => hit.id) },
  ];

  let usedVector = false;
  if (options.vectorIndex !== undefined && options.queryVector !== undefined) {
    const vectorIds = recallByVector(
      db,
      options.vectorIndex,
      options.queryVector,
      options,
      recallLimit,
    );
    lists.push({ source: "vector", ids: vectorIds });
    usedVector = true;
  }

  const fused = fuseByRrf(lists, { limit });
  const meta = loadHybridMeta(
    db,
    fused.map((hit) => hit.id),
  );

  const hits: MemoryHybridHit[] = [];
  for (const entry of fused) {
    const row = meta.get(entry.id);
    if (row === undefined) {
      // 融合池里的 id 读不回影子行：索引内部不一致，跳过而不是让整次检索失败
      continue;
    }
    hits.push({
      ...row,
      score: entry.score,
      sources: entry.sources as readonly MemoryHybridMatchSource[],
      ranks: entry.ranks,
    });
  }
  return { hits, usedFts: useFts, usedVector };
}
