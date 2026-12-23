/**
 * 记忆页视图逻辑（W3.8）：搜索过滤 + 按类别分组。纯函数，可单测。
 *
 * T8.7 起搜索框走主进程 `memory:search` 混合检索（FTS/LIKE + 向量 → RRF 融合）；
 * 本地子串过滤（matchesMemorySearch）保留为**回退路径**——服务响应未到或检索失败时
 * 用它兜底，搜索框不因嵌入端点抖动而坏掉。
 */

import {
  MEMORY_CATEGORIES,
  MEMORY_FIXED_MOMENTS,
  type MemoryCategory,
  type MemoryEntry,
  type MemoryLevel,
  type MemoryMoment,
  type MemoryWhen,
} from "@ff-pane/shared";

/** 分组展示的类别顺序（§8.1 四类）。 */
export const MEMORY_CATEGORY_ORDER: readonly MemoryCategory[] = MEMORY_CATEGORIES;

/** 条目是否命中搜索（标题 / 正文 / 标签，大小写不敏感）。空查询恒命中。 */
export function matchesMemorySearch(entry: MemoryEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q.length === 0) {
    return true;
  }
  if (entry.title.toLowerCase().includes(q) || entry.body.toLowerCase().includes(q)) {
    return true;
  }
  return (entry.tags ?? []).some((tag) => tag.toLowerCase().includes(q));
}

/** 按类别分组（返回覆盖全部类别的记录，空类别为 []）。入参应已按需过滤/排序。 */
export function groupByCategory(
  entries: readonly MemoryEntry[],
): Readonly<Record<MemoryCategory, readonly MemoryEntry[]>> {
  const groups: Record<MemoryCategory, MemoryEntry[]> = {
    decision: [],
    rule: [],
    lesson: [],
    state: [],
  };
  for (const entry of entries) {
    groups[entry.category].push(entry);
  }
  return groups;
}

/**
 * 用 `memory:search` 的命中 id 列表过滤条目（T8.7）：
 * - `ids === undefined` 表示混合检索结果不可用（无查询 / 在飞 / 失败），
 *   回退本地子串过滤（matchesMemorySearch）——搜索框永远有结果可给；
 * - 命中列表可用时按**命中顺序**返回（RRF 融合排序是检索结果的一部分，
 *   打乱它等于丢掉「语义更相关的排前面」这一信息）。
 */
export function applyMemorySearch(
  entries: readonly MemoryEntry[],
  query: string,
  ids: readonly string[] | undefined,
): readonly MemoryEntry[] {
  if (query.trim().length === 0) {
    return entries;
  }
  if (ids === undefined) {
    return entries.filter((entry) => matchesMemorySearch(entry, query));
  }
  const byId = new Map(entries.map((entry) => [entry.id as string, entry]));
  const matched: MemoryEntry[] = [];
  for (const id of ids) {
    const entry = byId.get(id);
    if (entry !== undefined) {
      matched.push(entry);
    }
  }
  return matched;
}

// ---------- 适用时机（记忆按时机送达，2026-12-23） ----------

/** 任务类型，和任务编号的前缀一致（main/workbench/task-ledger.ts 的 TASK_TYPES）。 */
export const MEMORY_TASK_TYPES = ["FEAT", "BUG", "ART", "PERF", "TEST", "RES"] as const;

export type FixedMemoryMoment = (typeof MEMORY_FIXED_MOMENTS)[number];

/** 编辑框里的样子：程序名用逗号隔开写在一个输入框里。 */
export interface MemoryWhenForm {
  readonly types: readonly string[];
  readonly moments: readonly FixedMemoryMoment[];
  readonly tools: string;
  readonly level: MemoryLevel;
}

export function whenFormOf(entry: MemoryEntry): MemoryWhenForm {
  const moments = entry.when?.moments ?? [];
  return {
    types: entry.when?.types ?? [],
    moments: moments.filter((moment): moment is FixedMemoryMoment =>
      (MEMORY_FIXED_MOMENTS as readonly string[]).includes(moment),
    ),
    tools: moments
      .filter((moment) => moment.startsWith("tool:"))
      .map((moment) => moment.slice(5))
      .join(", "),
    level: entry.level ?? "remind",
  };
}

/** 程序名规整：只取文件名，去扩展名，小写（同主进程 programMomentName）。 */
export function normalizeToolName(raw: string): string {
  const base = raw.trim().split(/[\\/]/).pop() ?? "";
  return base
    .replace(/\.(exe|cmd|bat|ps1|sh)$/i, "")
    .trim()
    .toLowerCase()
    .replace(/[\s:]+/g, "-");
}

/** 把编辑框写回条目。必查要带验收时机。 */
export function applyWhenForm(
  entry: MemoryEntry,
  form: MemoryWhenForm,
): { readonly ok: true; readonly entry: MemoryEntry } | { readonly ok: false } {
  if (form.level === "must" && !form.moments.includes("verdict")) {
    return { ok: false };
  }
  const tools = [
    ...new Set(
      form.tools
        .split(/[,\uFF0C\u3001\s]+/)
        .map(normalizeToolName)
        .filter((name) => name !== ""),
    ),
  ].map((name) => `tool:${name}` as MemoryMoment);
  const moments: MemoryMoment[] = [...form.moments, ...tools];
  const types = MEMORY_TASK_TYPES.filter((type) => form.types.includes(type));
  const { when: _when, level: _level, ...rest } = entry;
  const when: MemoryWhen | undefined =
    types.length === 0 && moments.length === 0
      ? undefined
      : {
          ...(types.length > 0 ? { types } : {}),
          ...(moments.length > 0 ? { moments } : {}),
        };
  return {
    ok: true,
    entry: {
      ...rest,
      ...(when !== undefined ? { when } : {}),
      ...(form.level === "must" ? { level: "must" as const } : {}),
    },
  };
}

/** 按来历拟出来的时机 → 编辑框的样子。 */
export function whenFormOfDraft(draft: {
  readonly when: MemoryWhen;
  readonly level: MemoryLevel;
}): MemoryWhenForm {
  return whenFormOf({ when: draft.when, level: draft.level } as MemoryEntry);
}

/** 编辑框 → 要写进条目的时机和强度。必查要带验收时机。 */
export function formToWhen(
  form: MemoryWhenForm,
):
  | { readonly ok: true; readonly when?: MemoryWhen; readonly level?: MemoryLevel }
  | { readonly ok: false } {
  const applied = applyWhenForm({} as MemoryEntry, form);
  if (!applied.ok) {
    return { ok: false };
  }
  return {
    ok: true,
    ...(applied.entry.when !== undefined ? { when: applied.entry.when } : {}),
    ...(applied.entry.level !== undefined ? { level: applied.entry.level } : {}),
  };
}
