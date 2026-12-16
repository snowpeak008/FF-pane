/**
 * 关软件前写好了交接的管理者（docs/对话过长自动换新对话计划.md §4.3）。
 *
 * 关之前它写成了交接页，就记一条「窗口 + 当时的对话编号」。下次打开、用户点续接时，
 * 编号对得上才开新对话并补发交接；没有这一条（没写成、没开功能、软件是被直接杀掉的）就照旧续接。
 * 用掉就删。只记编号、大小和时间，不记内容。
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const ROTATE_ON_LAUNCH_FILE = "rotate-on-launch.json";

/** 记下太久的不算（比如关了很久，项目早就换了人在管）。 */
export const ROTATE_ON_LAUNCH_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

export interface RotateOnLaunchEntry {
  readonly sessionId: string;
  readonly tokens: number;
  readonly at: number;
}

export function rotateOnLaunchPath(rootDir: string): string {
  return join(rootDir, ROTATE_ON_LAUNCH_FILE);
}

function parseEntries(raw: string): Record<string, RotateOnLaunchEntry> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return {};
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, RotateOnLaunchEntry> = {};
  for (const [windowId, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === null || typeof entry !== "object") {
      continue;
    }
    const e = entry as Record<string, unknown>;
    if (
      typeof e["sessionId"] === "string" &&
      e["sessionId"].trim() !== "" &&
      typeof e["tokens"] === "number" &&
      typeof e["at"] === "number"
    ) {
      out[windowId] = { sessionId: e["sessionId"], tokens: e["tokens"], at: e["at"] };
    }
  }
  return out;
}

export async function readRotateOnLaunch(
  file: string,
): Promise<Record<string, RotateOnLaunchEntry>> {
  try {
    return parseEntries(await readFile(file, "utf8"));
  } catch {
    return {};
  }
}

async function save(file: string, entries: Record<string, RotateOnLaunchEntry>): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  await writeFile(temp, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
  await rename(temp, file);
}

/** 关之前写成了交接：记一条（同一窗口覆盖）。 */
export async function noteRotateOnLaunch(
  file: string,
  windowId: string,
  entry: RotateOnLaunchEntry,
): Promise<void> {
  const entries = await readRotateOnLaunch(file);
  await save(file, { ...entries, [windowId]: entry });
}

/**
 * 续接前取这个窗口的一条：编号对得上、没过期才算，取了就删。
 * 编号对不上（用户在别处换过对话）也删掉，免得以后误用。
 */
export async function takeRotateOnLaunch(
  file: string,
  windowId: string,
  sessionId: string,
  now: number,
): Promise<RotateOnLaunchEntry | undefined> {
  const entries = await readRotateOnLaunch(file);
  const entry = entries[windowId];
  if (entry === undefined) {
    return undefined;
  }
  const { [windowId]: _taken, ...rest } = entries;
  void _taken;
  await save(file, rest);
  if (entry.sessionId !== sessionId || now - entry.at > ROTATE_ON_LAUNCH_MAX_AGE_MS) {
    return undefined;
  }
  return entry;
}
