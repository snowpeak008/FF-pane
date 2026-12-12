/**
 * 远程主机：B 端存 A 同步过来的管理记录（七-1 第 7 步，docs/远程多平台与联机方式计划.md §6）。
 *
 * 管理记录的原件在 A（管理者在 A）。A 把任务账本、线程、说明同步一份到 B 项目的
 * `.ffpane/remote/<A 的名字>-<A 的编号前 8 位>/` 下，B 不连远程也能看到管理者做了什么、做到了哪里。
 *
 * - 只收 tasks/、threads/、briefs/ 三个目录下的文件；路径只能往下走，不能出这个目录。
 * - 整个文件分块送（put）：先写 `.ffpart`，最后一块到了核对大小和 SHA-256 再换上；
 *   只在末尾追加的文件（线程、归档）送新增的部分（append）：B 上的文件大小必须正好是 offset，
 *   对不上回 mismatch，A 改成整个文件重送。
 * - 一次同步完写 `sync.json`（最后同步时间、A 的名字），B 的面板显示「最后同步：几分钟前」。
 * - 每块都带消息编号，经消息账只执行一次（重发不会追加两遍）。
 */

import { createHash } from "node:crypto";
import {
  appendFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeTextAtomic } from "@ff-pane/storage";

export const RECORDS_DIRS = ["tasks", "threads", "briefs"] as const;
/** 一块最多多大（原始字节；base64 后约 1.4 MB，在一个请求的上限里）。 */
export const RECORDS_CHUNK_BYTES = 1024 * 1024;
/** 一个文件最大多大（说明里偶尔有大文件；再大的不同步）。 */
export const RECORDS_FILE_MAX_BYTES = 256 * 1024 * 1024;
const PATH_MAX = 400;

/** B 上放某台 A 的记录的目录名：名字（去掉怪字符）+ 设备编号前 8 位，免得重名。 */
export function recordsFolderName(deviceName: string, deviceId: string): string {
  const clean =
    deviceName
      // biome-ignore lint/suspicious/noControlCharactersInRegex: 有意剔除控制字符
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
      .trim()
      .slice(0, 40) || "A";
  return `${clean}-${deviceId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8)}`;
}

/** 这台 A 的记录目录：已经有按它的编号建过的就用那个（改了名字也不另起一份），没有按现在的名字建。 */
export async function findRecordsFolder(
  projectRoot: string,
  deviceName: string,
  deviceId: string,
): Promise<string> {
  const suffix = `-${deviceId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8)}`;
  try {
    const existing = (await readdir(join(resolve(projectRoot), ".ffpane", "remote"))).find((name) =>
      name.endsWith(suffix),
    );
    if (existing !== undefined) {
      return existing;
    }
  } catch {
    // 还没有
  }
  return recordsFolderName(deviceName, deviceId);
}

export function recordsRoot(projectRoot: string, folder: string): string {
  return join(resolve(projectRoot), ".ffpane", "remote", folder);
}

/**
 * 检查 A 给的相对路径：用 / 分隔，第一段是 tasks、threads 或 briefs，不能有 .. 和空段。
 * 合格回规范化的相对路径，不合格回 undefined。
 */
export function cleanRecordsPath(path: string): string | undefined {
  if (path.length === 0 || path.length > PATH_MAX || path.includes("\\") || path.startsWith("/")) {
    return undefined;
  }
  const parts = path.split("/");
  if (
    parts.length < 2 ||
    !(RECORDS_DIRS as readonly string[]).includes(parts[0] ?? "") ||
    parts.some(
      (part) =>
        part === "" ||
        part === "." ||
        part === ".." ||
        part.endsWith(".ffpart") ||
        // biome-ignore lint/suspicious/noControlCharactersInRegex: 有意拒绝控制字符
        /[<>:"|?*\u0000-\u001f]/.test(part),
    )
  ) {
    return undefined;
  }
  return parts.join("/");
}

/** 相对路径 → B 上的绝对路径（再核一次在记录目录里）。 */
function targetOf(root: string, path: string): string | undefined {
  const clean = cleanRecordsPath(path);
  if (clean === undefined) {
    return undefined;
  }
  const target = resolve(root, ...clean.split("/"));
  const rel = relative(root, target);
  return rel.startsWith("..") || rel.includes(`..${sep}`) ? undefined : target;
}

/**
 * 真正写之前再核一次：路上不能有链接（junction、符号链接）把写入引到记录目录外面去。
 * 记录是 B 的主进程写的（不在沙盒里），A 的 AI 可能在沙盒里先建一个链接再让同步往里写。
 * 建好要写的那一层目录，看它的真实路径还在记录目录里；文件本身、写到一半的 .ffpart 也不能是链接。
 */
async function safeTarget(root: string, path: string): Promise<string | undefined> {
  const target = targetOf(root, path);
  if (target === undefined) {
    return undefined;
  }
  await mkdir(dirname(target), { recursive: true });
  const realRoot = await realpath(root);
  const realDir = await realpath(dirname(target));
  const rel = relative(realRoot, realDir);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return undefined;
  }
  for (const file of [target, `${target}.ffpart`]) {
    try {
      if ((await lstat(file)).isSymbolicLink()) {
        return undefined;
      }
    } catch {
      // 还没有：正常
    }
  }
  return target;
}

async function sizeOf(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).size;
  } catch {
    return undefined;
  }
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash("sha256");
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(RECORDS_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

export type RecordsResult =
  | { readonly ok: true; readonly size: number }
  | {
      readonly ok: false;
      /** bad：路径或参数不对；mismatch：B 上的大小和 A 以为的不一样（A 整个重送）；too-large；failed。 */
      readonly reason: "bad" | "mismatch" | "too-large" | "failed";
      readonly error: string;
      readonly size?: number;
    };

/** 整个文件的一块。offset 0 是第一块（清掉没写完的旧块）；最后一块到了核对后换上。 */
export async function putRecordsChunk(
  root: string,
  input: {
    readonly path: string;
    readonly offset: number;
    readonly data: Buffer;
    readonly size: number;
    readonly sha256: string;
  },
): Promise<RecordsResult> {
  if (targetOf(root, input.path) === undefined) {
    return { ok: false, reason: "bad", error: `记录的路径不对：${input.path}` };
  }
  if (input.size > RECORDS_FILE_MAX_BYTES) {
    return { ok: false, reason: "too-large", error: "文件太大，不同步" };
  }
  if (input.offset < 0 || input.offset + input.data.length > input.size) {
    return { ok: false, reason: "bad", error: "块的位置不对" };
  }
  try {
    const target = await safeTarget(root, input.path);
    if (target === undefined) {
      return { ok: false, reason: "bad", error: `记录的路径不对（路上有链接）：${input.path}` };
    }
    const part = `${target}.ffpart`;
    if (input.offset === 0) {
      await rm(part, { force: true });
    }
    const have = (await sizeOf(part)) ?? 0;
    if (have !== input.offset) {
      return {
        ok: false,
        reason: "mismatch",
        error: `B 上这一块之前的部分是 ${have} 字节，不是 ${input.offset}`,
        size: have,
      };
    }
    await appendFile(part, input.data);
    const now = have + input.data.length;
    if (now < input.size) {
      return { ok: true, size: now };
    }
    if ((await sha256Of(part)) !== input.sha256) {
      await rm(part, { force: true });
      return { ok: false, reason: "mismatch", error: "整个文件的校验对不上，重送", size: 0 };
    }
    await rename(part, target);
    return { ok: true, size: now };
  } catch (error) {
    return {
      ok: false,
      reason: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 只在末尾追加：B 上的文件必须正好 offset 字节。 */
export async function appendRecords(
  root: string,
  input: { readonly path: string; readonly offset: number; readonly data: Buffer },
): Promise<RecordsResult> {
  if (targetOf(root, input.path) === undefined) {
    return { ok: false, reason: "bad", error: `记录的路径不对：${input.path}` };
  }
  try {
    const target = await safeTarget(root, input.path);
    if (target === undefined) {
      return { ok: false, reason: "bad", error: `记录的路径不对（路上有链接）：${input.path}` };
    }
    const have = await sizeOf(target);
    if (have !== input.offset) {
      return {
        ok: false,
        reason: "mismatch",
        error: `B 上这个文件是 ${have ?? "没有"} 字节，不是 ${input.offset}`,
        ...(have !== undefined ? { size: have } : {}),
      };
    }
    if (have + input.data.length > RECORDS_FILE_MAX_BYTES) {
      return { ok: false, reason: "too-large", error: "文件太大，不同步" };
    }
    await appendFile(target, input.data);
    return { ok: true, size: have + input.data.length };
  } catch (error) {
    return {
      ok: false,
      reason: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** B 上已有的记录：相对路径 → 大小（A 重连后先问一次，B 上丢了的会重送）。 */
export async function recordsSizes(root: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const walk = async (dir: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(dir, name);
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(full);
      } catch {
        continue;
      }
      if (info.isDirectory()) {
        await walk(full);
      } else if (!name.endsWith(".ffpart")) {
        out[relative(root, full).split(sep).join("/")] = info.size;
      }
    }
  };
  for (const top of RECORDS_DIRS) {
    await walk(join(root, top));
  }
  return out;
}

export interface RecordsSyncInfo {
  /** B 的时间。 */
  readonly lastSyncAt: number;
  readonly deviceName: string;
  readonly deviceId: string;
}

export async function markRecordsSynced(root: string, info: RecordsSyncInfo): Promise<void> {
  await mkdir(root, { recursive: true });
  await writeTextAtomic(join(root, "sync.json"), `${JSON.stringify(info, null, 2)}\n`);
}

export async function readRecordsSynced(root: string): Promise<RecordsSyncInfo | undefined> {
  try {
    const raw = JSON.parse(
      await readFile(join(root, "sync.json"), "utf8"),
    ) as Partial<RecordsSyncInfo>;
    return typeof raw.lastSyncAt === "number" &&
      typeof raw.deviceName === "string" &&
      typeof raw.deviceId === "string"
      ? (raw as RecordsSyncInfo)
      : undefined;
  } catch {
    return undefined;
  }
}

/** B 项目下所有 A 同步来的记录目录（B 的面板用）。 */
export async function listRecordsFolders(
  projectRoot: string,
): Promise<
  readonly { readonly folder: string; readonly root: string; readonly info?: RecordsSyncInfo }[]
> {
  const base = join(resolve(projectRoot), ".ffpane", "remote");
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return [];
  }
  const out: { folder: string; root: string; info?: RecordsSyncInfo }[] = [];
  for (const folder of names) {
    const root = join(base, folder);
    try {
      if (!(await stat(root)).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }
    const info = await readRecordsSynced(root);
    out.push({ folder, root, ...(info !== undefined ? { info } : {}) });
  }
  return out;
}

// ---------- B 主人留言（§6.4）：存在 B 上这台 A 的记录目录里，A 同步时取走、送到管理者那里 ----------

export interface OwnerNote {
  readonly id: string;
  readonly at: number;
  readonly text: string;
  /** A 已经送到管理者那里了。 */
  readonly delivered: boolean;
}

export const OWNER_NOTE_MAX_CHARS = 4000;

function notesFile(root: string): string {
  return join(root, "notes.jsonl");
}

/** 读留言：每条留言一行，送到了另记一行 ack。 */
export async function listOwnerNotes(root: string): Promise<readonly OwnerNote[]> {
  let text = "";
  try {
    text = await readFile(notesFile(root), "utf8");
  } catch {
    return [];
  }
  const notes = new Map<string, { id: string; at: number; text: string; delivered: boolean }>();
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    try {
      const raw = JSON.parse(line) as { id?: unknown; at?: unknown; text?: unknown; ack?: unknown };
      if (typeof raw.ack === "string") {
        const note = notes.get(raw.ack);
        if (note !== undefined) {
          note.delivered = true;
        }
      } else if (
        typeof raw.id === "string" &&
        typeof raw.at === "number" &&
        typeof raw.text === "string"
      ) {
        notes.set(raw.id, { id: raw.id, at: raw.at, text: raw.text, delivered: false });
      }
    } catch {
      // 坏行跳过
    }
  }
  return [...notes.values()];
}

/** B 的主人留一条言。 */
export async function addOwnerNote(root: string, text: string, now: number): Promise<OwnerNote> {
  const clean = text.trim().slice(0, OWNER_NOTE_MAX_CHARS);
  if (clean === "") {
    throw new Error("留言不能空");
  }
  const note = {
    id: `n-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    at: now,
    text: clean,
  };
  await mkdir(root, { recursive: true });
  await appendFile(notesFile(root), `${JSON.stringify(note)}\n`, "utf8");
  return { ...note, delivered: false };
}

/** A 送到了：记下来，以后不再给 A。 */
export async function ackOwnerNotes(
  root: string,
  ids: readonly string[],
  now: number,
): Promise<void> {
  const known = new Set((await listOwnerNotes(root)).filter((n) => !n.delivered).map((n) => n.id));
  const lines = ids
    .filter((id) => known.has(id))
    .map((id) => `${JSON.stringify({ ack: id, at: now })}\n`);
  if (lines.length > 0) {
    await appendFile(notesFile(root), lines.join(""), "utf8");
  }
}
