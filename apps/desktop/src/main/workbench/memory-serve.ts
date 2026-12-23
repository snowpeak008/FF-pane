/**
 * 记忆按时机送达（docs/记忆按时机送达计划.md，2026-12-23）。
 *
 * 不靠 AI 想起来去查：平台在固定时机把这类活的已知坑递过去——
 * 建任务、拆任务（plan）、带 taskId 开窗派活（assign）、写验收结论（verdict）、跑沙盒外程序（tool:<名字>）。
 * 开场只放一份目录。验收时 must 条目要逐条回答，没过的记一次违反；同一条违反到 2 次，记忆页提示升级。
 *
 * 违反次数和最近一次递出的时间记在 .workbench/memory/usage.json，不写进记忆文件（不然每派一次活都改一遍）。
 * 上半部分是纯函数，createMemoryServe 负责读写文件。
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { MemoryEntry, MemoryMoment } from "@ff-pane/shared";

export { MEMORY_REPEAT_VIOLATIONS, MEMORY_STALE_DAYS, memoryUsageHints } from "@ff-pane/shared";

import { listEntries, resolveProjectLayout } from "@ff-pane/storage";

/** 一次最多递这么多条。 */
export const MEMORY_SERVE_MAX_ITEMS = 8;
/** 一次递出去的标题加正文，UTF-8 合计不超过这么多。 */
export const MEMORY_SERVE_MAX_BYTES = 4 * 1024;
/** 开场目录的上限。 */
export const MEMORY_CATALOG_MAX_BYTES = 4 * 1024;
/** 验收清单里每条回答的备注上限。 */
export const MEMORY_CHECK_NOTE_MAX_CHARS = 200;

export interface MemoryUsage {
  readonly lastServed?: number;
  readonly violations?: number;
}

export type MemoryUsageMap = Readonly<Record<string, MemoryUsage>>;

export interface ServeQuery {
  readonly moment: MemoryMoment;
  /** 任务类型。不给时只挑不限类型的条目（调用沙盒外程序时不看类型）。 */
  readonly types?: readonly string[];
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

const MOMENT_LABEL: Record<string, string> = {
  plan: "出方案",
  assign: "派活",
  verdict: "验收",
};

export function momentLabel(moment: MemoryMoment): string {
  return MOMENT_LABEL[moment] ?? moment.replace(/^tool:/, "调用 ");
}

/** 这条该不该在这个时机、这类任务递出去。 */
export function memoryMatches(entry: MemoryEntry, query: ServeQuery): boolean {
  if (entry.status !== "active") {
    return false;
  }
  const moments = entry.when?.moments ?? [];
  if (!moments.includes(query.moment)) {
    return false;
  }
  if (query.moment.startsWith("tool:")) {
    return true;
  }
  const types = entry.when?.types ?? [];
  if (types.length === 0) {
    return true;
  }
  return (query.types ?? []).some((type) => types.includes(type));
}

/** 排序：必查在前，违反多的在前，最近更新的在前。 */
function servePriority(usage: MemoryUsageMap) {
  return (a: MemoryEntry, b: MemoryEntry): number =>
    Number(b.level === "must") - Number(a.level === "must") ||
    (usage[b.id]?.violations ?? 0) - (usage[a.id]?.violations ?? 0) ||
    b.updatedAt - a.updatedAt ||
    a.id.localeCompare(b.id);
}

/** 挑出这次要递的条目，按条数和字节装箱。一条装不下就跳过它，看下一条。 */
export function pickServedMemories(
  entries: readonly MemoryEntry[],
  query: ServeQuery,
  usage: MemoryUsageMap,
): MemoryEntry[] {
  const out: MemoryEntry[] = [];
  let used = 0;
  for (const entry of entries
    .filter((item) => memoryMatches(item, query))
    .sort(servePriority(usage))) {
    if (out.length >= MEMORY_SERVE_MAX_ITEMS) {
      break;
    }
    const size = utf8Bytes(entry.title) + utf8Bytes(entry.body) + 64;
    if (used + size > MEMORY_SERVE_MAX_BYTES) {
      continue;
    }
    out.push(entry);
    used += size;
  }
  return out;
}

/** 递出去的那一段文字。没有条目返回 undefined。 */
export function renderServedMemories(
  entries: readonly MemoryEntry[],
  query: ServeQuery,
): string | undefined {
  if (entries.length === 0) {
    return undefined;
  }
  const scope =
    query.types !== undefined && query.types.length > 0 && !query.moment.startsWith("tool:")
      ? `${query.types.join("/")} 类任务`
      : "";
  const lines = [
    `【已知坑：项目记忆里${scope}${momentLabel(query.moment)}时要注意的，平台自动附上】`,
  ];
  entries.forEach((entry, index) => {
    const mark = entry.level === "must" ? "［必查］" : "";
    lines.push(`${index + 1}. ${mark}${entry.title}（${entry.id}）`);
    const body = entry.body.trim();
    if (body !== "") {
      lines.push(...body.split("\n").map((line) => `   ${line}`));
    }
  });
  return lines.join("\n");
}

/** 这类任务验收时必须逐条回答的条目。 */
export function mustChecksFor(
  entries: readonly MemoryEntry[],
  types: readonly string[],
  usage: MemoryUsageMap,
): MemoryEntry[] {
  return entries
    .filter((entry) => entry.level === "must" && memoryMatches(entry, { moment: "verdict", types }))
    .sort(servePriority(usage));
}

export interface MemoryCheckAnswer {
  readonly id: string;
  readonly pass: boolean;
  readonly note?: string;
}

export type CheckAnswersResult =
  | { readonly ok: true; readonly answers: readonly MemoryCheckAnswer[] }
  | { readonly ok: false; readonly error: string };

/** 必查清单写给检查的人看的样子。 */
export function renderMustChecklist(entries: readonly MemoryEntry[]): string {
  return entries.map((entry) => `- ${entry.id}：${entry.title}`).join("\n");
}

/**
 * 核对验收时交上来的 checks：清单里每条都要回答（pass true/false），不在清单里的不收。
 * 有一条没过就不能判通过。
 */
export function readCheckAnswers(
  required: readonly MemoryEntry[],
  raw: unknown,
  result: "pass" | "rework",
): CheckAnswersResult {
  const checklist = renderMustChecklist(required);
  const usage = `checks 写成 [{"id":"记忆编号","pass":true 或 false,"note":"可选，一句话"}]，清单里每条都要有：\n${checklist}`;
  if (!Array.isArray(raw)) {
    return { ok: false, error: `这类任务有必查项，先逐条核对再写结论。${usage}` };
  }
  const wanted = new Set(required.map((entry) => entry.id as string));
  const answers: MemoryCheckAnswer[] = [];
  for (const item of raw) {
    const record = (item !== null && typeof item === "object" ? item : {}) as Record<
      string,
      unknown
    >;
    const id = typeof record["id"] === "string" ? record["id"].trim() : "";
    if (!wanted.has(id)) {
      return {
        ok: false,
        error: `${id === "" ? "有一条没写 id" : `${id} 不在必查清单里`}。${usage}`,
      };
    }
    if (typeof record["pass"] !== "boolean") {
      return { ok: false, error: `${id} 要写 pass: true 或 false。${usage}` };
    }
    if (answers.some((answer) => answer.id === id)) {
      continue;
    }
    const note =
      typeof record["note"] === "string" && record["note"].trim() !== ""
        ? [...record["note"].trim()].slice(0, MEMORY_CHECK_NOTE_MAX_CHARS).join("")
        : undefined;
    answers.push({ id, pass: record["pass"], ...(note !== undefined ? { note } : {}) });
  }
  const missing = required.filter((entry) => !answers.some((answer) => answer.id === entry.id));
  if (missing.length > 0) {
    return {
      ok: false,
      error: `还有 ${missing.length} 条必查项没回答：${missing.map((entry) => entry.id).join("、")}。${usage}`,
    };
  }
  if (result === "pass" && answers.some((answer) => !answer.pass)) {
    return { ok: false, error: "有必查项没过，不能判通过；判 rework，在 reason 里写清要改什么。" };
  }
  return { ok: true, answers };
}

/**
 * 开场目录：每条一行（编号、标题、时机、必查）。必查、带时机的在前，装不下的只报个数。
 * 没有生效条目返回 undefined。
 */
export function renderMemoryCatalog(
  entries: readonly MemoryEntry[],
  usage: MemoryUsageMap,
): string | undefined {
  const active = entries.filter((entry) => entry.status === "active");
  if (active.length === 0) {
    return undefined;
  }
  const timed = (entry: MemoryEntry): number => Number((entry.when?.moments?.length ?? 0) > 0);
  const sorted = [...active].sort(
    (a, b) =>
      Number(b.level === "must") - Number(a.level === "must") ||
      timed(b) - timed(a) ||
      servePriority(usage)(a, b),
  );
  const header = [
    `## 项目记忆目录（${active.length} 条，已生效）`,
    "平台会在建任务、派活、验收、跑沙盒外程序时自动附上相关条目；要看正文或别的条目，用 ffpane_memory_search 查（多个关键词用空格隔开）。",
  ];
  const lines: string[] = [];
  let used = utf8Bytes(header.join("\n"));
  let shown = 0;
  for (const entry of sorted) {
    const when = entry.when;
    const tags = [
      ...(when?.types !== undefined && when.types.length > 0 ? [when.types.join("/")] : []),
      ...(when?.moments ?? []).map(momentLabel),
      ...(entry.level === "must" ? ["必查"] : []),
    ];
    const line = `- ${entry.id}｜${entry.title}${tags.length > 0 ? `｜${tags.join("，")}` : ""}`;
    const size = utf8Bytes(line) + 1;
    if (used + size > MEMORY_CATALOG_MAX_BYTES - 120) {
      break;
    }
    lines.push(line);
    used += size;
    shown += 1;
  }
  const rest = active.length - shown;
  return [
    ...header,
    ...lines,
    ...(rest > 0 ? [`（还有 ${rest} 条没列出，用 ffpane_memory_search 查。）`] : []),
  ].join("\n");
}

// ---------- 读写 ----------

export function memoryUsageFile(projectRoot: string): string {
  return join(dirname(resolveProjectLayout(projectRoot).memoryStateFile), "usage.json");
}

export async function readMemoryUsage(projectRoot: string): Promise<Record<string, MemoryUsage>> {
  try {
    const parsed = JSON.parse(await readFile(memoryUsageFile(projectRoot), "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, MemoryUsage> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === null || typeof value !== "object") {
        continue;
      }
      const record = value as Record<string, unknown>;
      const lastServed = record["lastServed"];
      const violations = record["violations"];
      out[id] = {
        ...(typeof lastServed === "number" && Number.isFinite(lastServed) ? { lastServed } : {}),
        ...(typeof violations === "number" && Number.isInteger(violations) && violations > 0
          ? { violations }
          : {}),
      };
    }
    return out;
  } catch {
    return {};
  }
}

/** 同一个项目的改动排队写，避免两次改动互相覆盖。 */
const usageWrites = new Map<string, Promise<void>>();

export function updateMemoryUsage(
  projectRoot: string,
  change: (usage: Record<string, MemoryUsage>) => void,
): Promise<void> {
  const file = memoryUsageFile(projectRoot);
  const previous = usageWrites.get(file) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const usage = await readMemoryUsage(projectRoot);
      change(usage);
      await mkdir(dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      await writeFile(temp, `${JSON.stringify(usage, null, 2)}\n`, "utf8");
      await rename(temp, file);
    });
  usageWrites.set(file, next);
  return next.finally(() => {
    if (usageWrites.get(file) === next) {
      usageWrites.delete(file);
    }
  });
}

export interface MemoryServe {
  /** 挑出这个时机要递的条目，记下递出时间，返回要附上的文字。没有就返回 undefined。 */
  serve(projectRoot: string, query: ServeQuery): Promise<string | undefined>;
  /** 这类任务验收时的必查条目。 */
  mustChecks(projectRoot: string, types: readonly string[]): Promise<MemoryEntry[]>;
  /** 验收里没过的必查项，各记一次违反。 */
  noteViolations(projectRoot: string, ids: readonly string[]): Promise<void>;
  /** 开场目录。 */
  catalog(projectRoot: string): Promise<string | undefined>;
}

export function createMemoryServe(
  deps: {
    readonly now?: () => number;
    readonly load?: (projectRoot: string) => Promise<readonly MemoryEntry[]>;
  } = {},
): MemoryServe {
  const now = deps.now ?? Date.now;
  const load =
    deps.load ??
    (async (projectRoot: string) =>
      (await listEntries(resolveProjectLayout(projectRoot), { status: "active" })).entries);
  const safeLoad = async (projectRoot: string): Promise<readonly MemoryEntry[]> => {
    try {
      return await load(projectRoot);
    } catch {
      return [];
    }
  };
  return {
    async serve(projectRoot, query) {
      const usage = await readMemoryUsage(projectRoot);
      const picked = pickServedMemories(await safeLoad(projectRoot), query, usage);
      if (picked.length === 0) {
        return undefined;
      }
      const at = now();
      await updateMemoryUsage(projectRoot, (current) => {
        for (const entry of picked) {
          current[entry.id] = { ...current[entry.id], lastServed: at };
        }
      }).catch(() => undefined);
      return renderServedMemories(picked, query);
    },
    async mustChecks(projectRoot, types) {
      return mustChecksFor(await safeLoad(projectRoot), types, await readMemoryUsage(projectRoot));
    },
    async noteViolations(projectRoot, ids) {
      if (ids.length === 0) {
        return;
      }
      await updateMemoryUsage(projectRoot, (current) => {
        for (const id of ids) {
          current[id] = { ...current[id], violations: (current[id]?.violations ?? 0) + 1 };
        }
      });
    },
    async catalog(projectRoot) {
      return renderMemoryCatalog(await safeLoad(projectRoot), await readMemoryUsage(projectRoot));
    },
  };
}
