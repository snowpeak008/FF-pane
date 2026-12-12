/**
 * 远程主机：传文件的收件区和发送清单（七-2 第 1 步，docs/远程多平台与联机方式计划.md §8）。
 *
 * - 收的一方先放进收件区 `<项目>/.ffpane/transfer/in/<传输编号>/`，不直接动项目里的文件；
 *   每个文件先写 `.part`，每块带校验、位置要正好接上（重发同一块不会写两遍）；
 *   全部到了核对每个文件的大小和 SHA-256，对上了才算「已到收件区」。
 * - 从收件区「放进项目」是另一回事：按执行者的档和路径限制走（由调用方核对目标路径）。
 * - 可执行文件（.exe、.dll、.bat、.ps1、.sh……）默认不收：传过去就能运行，等于绕出沙盒。
 * - 文件名、路径：只能是相对路径，不许 ..、不许绝对路径，路上不许有链接指到外面。
 *
 * 纯文件操作，不碰网络。
 */

import { createHash } from "node:crypto";
import {
  appendFile,
  copyFile,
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
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeTextAtomic } from "@ff-pane/storage";

/** 一块多大（原始字节；base64 后约 1.4 MB，在一个请求的上限里）。 */
export const TRANSFER_CHUNK_BYTES = 1024 * 1024;
/** 默认：单个文件上限、每台电脑每天总量上限（§8.4）。 */
export const TRANSFER_FILE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const TRANSFER_DAILY_MAX_BYTES = 20 * 1024 * 1024 * 1024;
/** 一次最多多少个文件（传整个目录时）。 */
export const TRANSFER_MAX_FILES = 10_000;

/** 传过去就能运行的文件：默认不收（§8.4）。 */
const EXECUTABLE_EXT = new Set([
  ".exe",
  ".dll",
  ".bat",
  ".cmd",
  ".ps1",
  ".psm1",
  ".vbs",
  ".js",
  ".jse",
  ".wsf",
  ".msi",
  ".msp",
  ".scr",
  ".com",
  ".lnk",
  ".reg",
  ".sh",
  ".app",
  ".command",
  ".jar",
]);

export function extensionOf(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot >= 0 ? lower.slice(dot) : "";
}

export function isExecutableName(name: string): boolean {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot >= 0 && EXECUTABLE_EXT.has(lower.slice(dot));
}

const ID = /^t-[a-z0-9-]{4,48}$/;

export function isTransferId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

/** 传输里的相对路径：/ 分隔，不能有 ..、空段、绝对路径、怪字符。 */
export function cleanTransferPath(path: string): string | undefined {
  if (path.length === 0 || path.length > 400 || path.includes("\\") || path.startsWith("/")) {
    return undefined;
  }
  const parts = path.split("/");
  if (
    parts.some(
      (part) =>
        part === "" ||
        part === "." ||
        part === ".." ||
        part.endsWith(".part") ||
        // biome-ignore lint/suspicious/noControlCharactersInRegex: 有意拒绝控制字符
        /[<>:"|?*\u0000-\u001f]/.test(part),
    )
  ) {
    return undefined;
  }
  return parts.join("/");
}

export interface TransferFile {
  /** 相对路径（传整个目录时带目录名）。 */
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

export type InboxStatus = "receiving" | "arrived" | "placed" | "failed" | "cancelled";

export interface InboxMeta {
  readonly id: string;
  /** 从哪台电脑来的。 */
  readonly from: { readonly deviceId: string; readonly name: string };
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly files: readonly TransferFile[];
  readonly status: InboxStatus;
  readonly error?: string;
  /** 放进项目的哪里（相对项目根）。 */
  readonly placedTo?: string;
}

export function transferRoot(projectRoot: string): string {
  return join(resolve(projectRoot), ".ffpane", "transfer");
}

export function inboxDir(projectRoot: string, id: string): string {
  return join(transferRoot(projectRoot), "in", id);
}

function metaFile(projectRoot: string, id: string): string {
  return join(inboxDir(projectRoot, id), "transfer.json");
}

function filesDir(projectRoot: string, id: string): string {
  return join(inboxDir(projectRoot, id), "files");
}

async function readMeta(projectRoot: string, id: string): Promise<InboxMeta | undefined> {
  try {
    return JSON.parse(await readFile(metaFile(projectRoot, id), "utf8")) as InboxMeta;
  } catch {
    return undefined;
  }
}

async function writeMeta(projectRoot: string, meta: InboxMeta): Promise<void> {
  await mkdir(inboxDir(projectRoot, meta.id), { recursive: true });
  await writeTextAtomic(metaFile(projectRoot, meta.id), `${JSON.stringify(meta, null, 2)}\n`);
}

/** 收件区里某个文件的路径；路上有链接指到外面回 undefined。 */
async function safeInboxPath(
  projectRoot: string,
  id: string,
  rel: string,
  suffix = "",
): Promise<string | undefined> {
  const clean = cleanTransferPath(rel);
  if (clean === undefined) {
    return undefined;
  }
  const base = filesDir(projectRoot, id);
  const target = resolve(base, ...clean.split("/")) + suffix;
  await mkdir(dirname(target), { recursive: true });
  const realBase = await realpath(base);
  const realDir = await realpath(dirname(target));
  const rel2 = relative(realBase, realDir);
  if (rel2.startsWith("..") || isAbsolute(rel2)) {
    return undefined;
  }
  try {
    if ((await lstat(target)).isSymbolicLink()) {
      return undefined;
    }
  } catch {
    // 还没有
  }
  return target;
}

async function sizeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).size;
  } catch {
    return 0;
  }
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(TRANSFER_CHUNK_BYTES);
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

export type TransferCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "bad" | "too-large" | "executable" | "quota";
      readonly error: string;
    };

/** 收之前查一遍：路径、大小、个数、可执行文件、今天还剩多少（§8.4）。 */
export function checkIncoming(
  files: readonly TransferFile[],
  limits: {
    readonly fileMax: number;
    readonly dailyRemaining: number;
    /** 管理者在任务里允许传的可执行文件类型（扩展名，带点，小写，§9.3）。 */
    readonly allowedTypes: readonly string[];
  },
): TransferCheck {
  if (files.length === 0 || files.length > TRANSFER_MAX_FILES) {
    return { ok: false, reason: "bad", error: `一次传 1 到 ${TRANSFER_MAX_FILES} 个文件` };
  }
  let total = 0;
  const seen = new Set<string>();
  for (const file of files) {
    const clean = cleanTransferPath(file.path);
    if (clean === undefined || seen.has(clean.toLowerCase())) {
      return { ok: false, reason: "bad", error: `文件路径不对或重复：${file.path}` };
    }
    seen.add(clean.toLowerCase());
    if (!Number.isSafeInteger(file.size) || file.size < 0 || !/^[0-9a-f]{64}$/.test(file.sha256)) {
      return { ok: false, reason: "bad", error: `文件大小或校验不对：${file.path}` };
    }
    if (file.size > limits.fileMax) {
      return {
        ok: false,
        reason: "too-large",
        error: `${file.path} 超过单个文件上限（${Math.round(limits.fileMax / 1024 / 1024)} MB）`,
      };
    }
    if (isExecutableName(clean) && !limits.allowedTypes.includes(extensionOf(clean))) {
      return {
        ok: false,
        reason: "executable",
        error: `${file.path} 是可执行文件（传过去就能运行），默认不收；要传得管理者在任务里明确允许`,
      };
    }
    total += file.size;
  }
  if (total > limits.dailyRemaining) {
    return {
      ok: false,
      reason: "quota",
      error: `超过今天的传输总量上限（还剩 ${Math.round(limits.dailyRemaining / 1024 / 1024)} MB）`,
    };
  }
  return { ok: true };
}

/** 开始收（同一个编号再来一次：清单一样就接着收，回现在收到哪了）。 */
export async function beginInbox(
  projectRoot: string,
  input: {
    readonly id: string;
    readonly from: { readonly deviceId: string; readonly name: string };
    readonly files: readonly TransferFile[];
    readonly now: number;
  },
): Promise<InboxMeta> {
  const before = await readMeta(projectRoot, input.id);
  if (before !== undefined) {
    const same =
      before.files.length === input.files.length &&
      before.files.every(
        (f, i) => f.path === input.files[i]?.path && f.sha256 === input.files[i]?.sha256,
      );
    if (same && before.status !== "cancelled") {
      return before;
    }
    throw new Error("这个传输编号已经用过了（清单不一样）");
  }
  const meta: InboxMeta = {
    id: input.id,
    from: input.from,
    createdAt: input.now,
    updatedAt: input.now,
    files: input.files.map((f) => ({ ...f, path: cleanTransferPath(f.path) ?? f.path })),
    status: "receiving",
  };
  await writeMeta(projectRoot, meta);
  return meta;
}

/** 每个文件现在收到多少字节（断网后接着传用）。 */
export async function inboxReceived(projectRoot: string, id: string): Promise<readonly number[]> {
  const meta = await readMeta(projectRoot, id);
  if (meta === undefined) {
    return [];
  }
  const out: number[] = [];
  for (const file of meta.files) {
    if (meta.status === "arrived" || meta.status === "placed") {
      out.push(file.size);
      continue;
    }
    const part = await safeInboxPath(projectRoot, id, file.path, ".part");
    out.push(part === undefined ? 0 : await sizeOf(part));
  }
  return out;
}

export type ChunkResult =
  | { readonly ok: true; readonly received: number }
  | {
      readonly ok: false;
      readonly reason: "bad" | "mismatch" | "gone";
      readonly error: string;
      readonly received?: number;
    };

/** 收一块：位置要正好接上；块的校验要对。 */
export async function writeInboxChunk(
  projectRoot: string,
  input: {
    readonly id: string;
    readonly fileIndex: number;
    readonly offset: number;
    readonly data: Buffer;
    readonly sha256: string;
  },
): Promise<ChunkResult> {
  const meta = await readMeta(projectRoot, input.id);
  if (meta === undefined || meta.status === "cancelled" || meta.status === "failed") {
    return { ok: false, reason: "gone", error: "这次传输没有了（取消了，或者失败了）" };
  }
  if (meta.status !== "receiving") {
    return { ok: true, received: meta.files[input.fileIndex]?.size ?? 0 };
  }
  const file = meta.files[input.fileIndex];
  if (file === undefined) {
    return { ok: false, reason: "bad", error: "没有这个文件" };
  }
  if (createHash("sha256").update(input.data).digest("hex") !== input.sha256) {
    return { ok: false, reason: "bad", error: "这一块的校验对不上（传的路上坏了），重传这一块" };
  }
  const part = await safeInboxPath(projectRoot, input.id, file.path, ".part");
  if (part === undefined) {
    return { ok: false, reason: "bad", error: "收件区的路径不对（路上有链接）" };
  }
  const have = await sizeOf(part);
  if (have !== input.offset) {
    return {
      ok: false,
      reason: "mismatch",
      error: `这个文件收到了 ${have} 字节，不是 ${input.offset}`,
      received: have,
    };
  }
  if (have + input.data.length > file.size) {
    return { ok: false, reason: "bad", error: "比说好的大小多了" };
  }
  await appendFile(part, input.data);
  return { ok: true, received: have + input.data.length };
}

/** 收完了：核对每个文件；对上了换成正式文件、标「已到收件区」；对不上的那个从头再收。 */
export async function finishInbox(
  projectRoot: string,
  id: string,
  now: number,
): Promise<
  | { readonly ok: true; readonly meta: InboxMeta }
  | { readonly ok: false; readonly bad: readonly number[]; readonly error: string }
> {
  const meta = await readMeta(projectRoot, id);
  if (meta === undefined || meta.status === "cancelled") {
    return { ok: false, bad: [], error: "这次传输没有了" };
  }
  if (meta.status !== "receiving") {
    return { ok: true, meta };
  }
  const bad: number[] = [];
  for (const [index, file] of meta.files.entries()) {
    const part = await safeInboxPath(projectRoot, id, file.path, ".part");
    if (
      part === undefined ||
      (await sizeOf(part)) !== file.size ||
      (await sha256File(part)) !== file.sha256
    ) {
      bad.push(index);
      if (part !== undefined) {
        await rm(part, { force: true });
      }
    }
  }
  if (bad.length > 0) {
    return { ok: false, bad, error: `${bad.length} 个文件校验对不上，从头重传` };
  }
  for (const file of meta.files) {
    const part = await safeInboxPath(projectRoot, id, file.path, ".part");
    const final = await safeInboxPath(projectRoot, id, file.path);
    if (part !== undefined && final !== undefined) {
      await rename(part, final);
    }
  }
  const next: InboxMeta = { ...meta, status: "arrived", updatedAt: now };
  await writeMeta(projectRoot, next);
  return { ok: true, meta: next };
}

export async function cancelInbox(projectRoot: string, id: string, now: number): Promise<void> {
  const meta = await readMeta(projectRoot, id);
  if (meta === undefined || meta.status === "placed") {
    return;
  }
  await rm(filesDir(projectRoot, id), { recursive: true, force: true });
  await writeMeta(projectRoot, { ...meta, status: "cancelled", updatedAt: now });
}

/**
 * 从收件区放进项目：destDir 是已经按执行者的档核对过的目录（绝对路径）。
 * 一个文件就放成 destDir/文件名；整个目录照原来的结构放。已有的同名文件被覆盖（和写文件一样）。
 * check 再核对每个目标（子目录可能是指到外面的链接）；放到一半断了，再放一次接着放。
 */
export async function placeInbox(
  projectRoot: string,
  id: string,
  options: {
    readonly destDir: string;
    readonly destRel: string;
    readonly now: number;
    readonly check?: (target: string) => Promise<void>;
  },
): Promise<
  | { readonly ok: true; readonly placed: readonly string[] }
  | { readonly ok: false; readonly error: string }
> {
  const meta = await readMeta(projectRoot, id);
  if (meta === undefined) {
    return { ok: false, error: "没有这次传输" };
  }
  const shown = (to: string): string => relative(projectRoot, to).split(sep).join("/");
  if (meta.status === "placed") {
    const base = resolve(projectRoot, meta.placedTo ?? ".");
    return { ok: true, placed: meta.files.map((f) => shown(resolve(base, ...f.path.split("/")))) };
  }
  if (meta.status !== "arrived") {
    return { ok: false, error: "还没收完，不能放进项目" };
  }
  const placed: string[] = [];
  for (const file of meta.files) {
    const from = await safeInboxPath(projectRoot, id, file.path);
    if (from === undefined) {
      return { ok: false, error: "收件区的路径不对" };
    }
    const to = resolve(options.destDir, ...file.path.split("/"));
    const rel = relative(options.destDir, to);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      return { ok: false, error: `放不进去：${file.path}` };
    }
    try {
      await options.check?.(to);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const fromSize = await stat(from).then(
      (info) => info.size,
      () => undefined,
    );
    if (fromSize === undefined) {
      // 上次放到一半：这个已经放过去了
      if ((await sizeOf(to)) === file.size) {
        placed.push(shown(to));
        continue;
      }
      return { ok: false, error: `收件区里没有 ${file.path} 了` };
    }
    await mkdir(dirname(to), { recursive: true });
    try {
      const info = await lstat(to);
      if (info.isSymbolicLink() || info.isDirectory()) {
        return { ok: false, error: `目标是链接或目录，不放：${file.path}` };
      }
    } catch {
      // 还没有
    }
    await rm(to, { force: true });
    try {
      await rename(from, to);
    } catch (error) {
      // 不在一个盘上（全放开时放到项目外）：复制过去再删
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") {
        throw error;
      }
      await copyFile(from, to);
      await rm(from, { force: true });
    }
    placed.push(shown(to));
  }
  await writeMeta(projectRoot, {
    ...meta,
    status: "placed",
    placedTo: options.destRel,
    updatedAt: options.now,
  });
  return { ok: true, placed };
}

export async function listInbox(projectRoot: string): Promise<readonly InboxMeta[]> {
  let names: string[];
  try {
    names = await readdir(join(transferRoot(projectRoot), "in"));
  } catch {
    return [];
  }
  const out: InboxMeta[] = [];
  for (const name of names) {
    if (isTransferId(name)) {
      const meta = await readMeta(projectRoot, name);
      if (meta !== undefined) {
        out.push(meta);
      }
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

export async function readInboxMeta(
  projectRoot: string,
  id: string,
): Promise<InboxMeta | undefined> {
  return readMeta(projectRoot, id);
}

// ---------- 发的一方 ----------

export interface SendFile extends TransferFile {
  /** 本机上的绝对路径。 */
  readonly abs: string;
}

/**
 * 要发的文件：一个文件，或者一个目录下的全部文件（不跟链接、跳过 .ffpane）。
 * 相对路径以这个文件或目录的名字开头。
 */
export async function collectSendFiles(abs: string): Promise<readonly SendFile[]> {
  const info = await lstat(abs);
  if (info.isSymbolicLink()) {
    throw new Error("不发链接");
  }
  const top = basename(abs);
  if (info.isFile()) {
    return [{ path: top, abs, size: info.size, sha256: await sha256File(abs) }];
  }
  if (!info.isDirectory()) {
    throw new Error("只能发文件或目录");
  }
  const out: SendFile[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      if (name === ".ffpane" || name === ".git") {
        continue;
      }
      const full = join(dir, name);
      const child = await lstat(full);
      if (child.isSymbolicLink()) {
        continue;
      }
      const childRel = `${rel}/${name}`;
      if (child.isDirectory()) {
        await walk(full, childRel);
      } else if (child.isFile()) {
        if (out.length >= TRANSFER_MAX_FILES) {
          throw new Error(`文件太多（最多 ${TRANSFER_MAX_FILES} 个）`);
        }
        out.push({ path: childRel, abs: full, size: child.size, sha256: await sha256File(full) });
      }
    }
  };
  await walk(abs, top);
  return out;
}

export async function readFileChunk(abs: string, offset: number, length: number): Promise<Buffer> {
  const handle = await open(abs, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export function chunkSha(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}
