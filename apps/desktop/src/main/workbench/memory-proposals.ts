/**
 * 管理者给已有记忆提议时机（docs/补挂衍生任务与提议记忆时机计划.md §2.2）。
 *
 * 提议不直接改记忆：存在 .workbench/memory/proposals.json（记忆编号 → 提议），同一条再提就覆盖。
 * Tony 在记忆页逐条「用这个 / 不用」或「全部采用」；采用时整份替换这条的时机和强度，改记忆文件并通知索引。
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { MemoryEntry, MemoryEntryId, MemoryLevel, MemoryWhen } from "@ff-pane/shared";
import { isMemoryLevel, isMemoryMoment } from "@ff-pane/shared";
import { listEntries, resolveProjectLayout, saveEntry } from "@ff-pane/storage";

/** 一次最多提这么多条（够整理一个项目现有的记忆）。 */
export const MEMORY_PROPOSALS_MAX = 80;
/** 理由的码点上限。 */
export const MEMORY_PROPOSAL_REASON_MAX_CHARS = 200;

export interface MemoryProposal {
  readonly entryId: string;
  /** 提议的时机；没有 = 提议去掉时机（只能被检索到）。 */
  readonly when?: MemoryWhen;
  readonly level?: MemoryLevel;
  readonly reason?: string;
  /** 谁提的（窗口标题）。 */
  readonly by: string;
  readonly at: number;
}

export function memoryProposalsFile(projectRoot: string): string {
  return join(dirname(resolveProjectLayout(projectRoot).memoryStateFile), "proposals.json");
}

function parseWhen(value: unknown): MemoryWhen | undefined {
  if (value === null || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const types = Array.isArray(record["types"])
    ? (record["types"] as unknown[]).filter((item): item is string => typeof item === "string")
    : [];
  const moments = Array.isArray(record["moments"])
    ? (record["moments"] as unknown[]).filter(isMemoryMoment)
    : [];
  if (types.length === 0 && moments.length === 0) {
    return undefined;
  }
  return {
    ...(types.length > 0 ? { types } : {}),
    ...(moments.length > 0 ? { moments } : {}),
  };
}

export async function readMemoryProposals(projectRoot: string): Promise<MemoryProposal[]> {
  try {
    const parsed = JSON.parse(await readFile(memoryProposalsFile(projectRoot), "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [];
    }
    const out: MemoryProposal[] = [];
    for (const [entryId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === null || typeof value !== "object") {
        continue;
      }
      const record = value as Record<string, unknown>;
      const when = parseWhen(record["when"]);
      const level = record["level"];
      const reason = record["reason"];
      out.push({
        entryId,
        ...(when !== undefined ? { when } : {}),
        ...(isMemoryLevel(level) ? { level } : {}),
        ...(typeof reason === "string" && reason !== "" ? { reason } : {}),
        by: typeof record["by"] === "string" ? record["by"] : "",
        at: typeof record["at"] === "number" ? record["at"] : 0,
      });
    }
    return out.sort((a, b) => a.at - b.at || a.entryId.localeCompare(b.entryId));
  } catch {
    return [];
  }
}

/** 同一个项目的改动排队写。 */
const writes = new Map<string, Promise<void>>();

function updateProposals(
  projectRoot: string,
  change: (current: Map<string, MemoryProposal>) => void,
): Promise<void> {
  const file = memoryProposalsFile(projectRoot);
  const previous = writes.get(file) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const current = new Map(
        (await readMemoryProposals(projectRoot)).map((item) => [item.entryId, item]),
      );
      change(current);
      const out: Record<string, Omit<MemoryProposal, "entryId">> = {};
      for (const [id, item] of current) {
        const { entryId: _id, ...rest } = item;
        out[id] = rest;
      }
      await mkdir(dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      await writeFile(temp, `${JSON.stringify(out, null, 2)}\n`, "utf8");
      await rename(temp, file);
    });
  writes.set(file, next);
  return next.finally(() => {
    if (writes.get(file) === next) {
      writes.delete(file);
    }
  });
}

/** 存一批提议（同一条覆盖旧的）。调用方已经核对过编号存在、时机写法对。 */
export function saveMemoryProposals(
  projectRoot: string,
  proposals: readonly MemoryProposal[],
): Promise<void> {
  return updateProposals(projectRoot, (current) => {
    for (const item of proposals) {
      current.set(item.entryId, item);
    }
  });
}

/** 记忆还在的提议（记忆删了的不显示，也不能采用）。 */
export async function listLiveProposals(projectRoot: string): Promise<
  readonly {
    readonly proposal: MemoryProposal;
    readonly entry: MemoryEntry;
  }[]
> {
  const proposals = await readMemoryProposals(projectRoot);
  if (proposals.length === 0) {
    return [];
  }
  const { entries } = await listEntries(resolveProjectLayout(projectRoot));
  const byId = new Map(entries.map((entry) => [entry.id as string, entry]));
  return proposals.flatMap((proposal) => {
    const entry = byId.get(proposal.entryId);
    return entry === undefined ? [] : [{ proposal, entry }];
  });
}

/** 采用：整份替换时机和强度。 */
export function applyProposal(
  entry: MemoryEntry,
  proposal: MemoryProposal,
  now: number,
): MemoryEntry {
  const { when: _when, level: _level, ...rest } = entry;
  return {
    ...rest,
    ...(proposal.when !== undefined ? { when: proposal.when } : {}),
    ...(proposal.level === "must" ? { level: "must" as const } : {}),
    updatedAt: now,
  };
}

/**
 * 处理提议：accept 为 true 采用（改记忆文件、通知索引），false 不用；都把提议删掉。
 * entryIds 不给 = 全部。返回处理了几条。
 */
export async function resolveMemoryProposals(
  projectRoot: string,
  options: {
    readonly entryIds?: readonly string[];
    readonly accept: boolean;
    readonly now: number;
    readonly saved?: (projectRoot: string, entry: MemoryEntry) => Promise<void>;
  },
): Promise<number> {
  const live = await listLiveProposals(projectRoot);
  const wanted =
    options.entryIds === undefined
      ? live
      : live.filter((item) => options.entryIds?.includes(item.proposal.entryId) === true);
  const done: string[] = [];
  for (const { proposal, entry } of wanted) {
    if (options.accept) {
      const next = applyProposal(entry, proposal, options.now);
      await saveEntry(resolveProjectLayout(projectRoot), next);
      await options.saved?.(projectRoot, next);
    }
    done.push(proposal.entryId);
  }
  // 记忆已经删了的提议顺手清掉。
  const liveIds = new Set(live.map((item) => item.proposal.entryId));
  await updateProposals(projectRoot, (current) => {
    for (const id of done) {
      current.delete(id);
    }
    for (const id of [...current.keys()]) {
      if (!liveIds.has(id)) {
        current.delete(id);
      }
    }
  });
  return done.length;
}

/** 编号是不是这个项目里的记忆。 */
export async function existingMemoryIds(projectRoot: string): Promise<ReadonlySet<string>> {
  const { entries } = await listEntries(resolveProjectLayout(projectRoot));
  return new Set(entries.map((entry) => entry.id as MemoryEntryId as string));
}
