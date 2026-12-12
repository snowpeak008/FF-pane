/**
 * 远程主机：A 端把管理记录同步到 B（七-1 第 7 步，docs/远程多平台与联机方式计划.md §6.1）。
 *
 * - 同步 A 项目的 .ffpane/tasks（不含 backup/）、.ffpane/threads、.ffpane/briefs 到对应的 B 项目。
 * - 每隔几秒看一次哪些文件变了：只在末尾长了的（线程、归档、每天的线程文件）只送新增的部分；
 *   别的整个送（分块、B 最后核对 SHA-256）。每轮最多送 8 MB，第一次全量分几轮送完。
 * - 记着「B 上已经有什么」（每台设备、每个项目一份清单，存在 A 的数据目录里）。每次重新连上先问 B
 *   有哪些、各多大，B 上丢了或对不上的重送。
 * - 断着的时候不送，连上后按清单补齐；每块都走消息确认（同一个编号只执行一次，不会追加两遍）。
 * - 顺便取 B 的主人留言（§6.4），送到这个项目的管理者那里，再告诉 B 送到了。
 *   记着送过哪些（告诉 B 的那一下丢了，B 下次还会给，不能送两遍）。
 */

import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { writeTextAtomic } from "@ff-pane/storage";
import type { RemoteRequest, RemoteResponse } from "./protocol";
import { RECORDS_CHUNK_BYTES, RECORDS_FILE_MAX_BYTES } from "./records-store";

/** 每轮最多送多少字节。 */
export const RECORDS_TICK_BUDGET = 8 * 1024 * 1024;
/** 判断「只在末尾追加」时看原来末尾的多少字节。 */
const TAIL_BYTES = 4096;
/** 对方离线时多久再试。 */
const OFFLINE_BACKOFF_MS = 30_000;
/** 对方不给（项目收回、断开、功能对不上）时多久再试。 */
const REFUSED_BACKOFF_MS = 5 * 60_000;

const CALLER = { permission: "read-only" as const, windowTitle: "管理记录同步" };

export interface RecordsSyncTarget {
  readonly deviceId: string;
  /** A 这边的项目。 */
  readonly projectId: string;
  readonly projectRoot: string;
  /** B 那边的项目。 */
  readonly remoteProjectId: string;
  /** B 的名字（留言写「远程电脑 xxx 的主人」）。 */
  readonly deviceName: string;
}

export interface RecordsSyncDeps {
  readonly targets: () => Promise<readonly RecordsSyncTarget[]>;
  /** 两边都会 records.sync、对方主人没断开。 */
  readonly canSync: (deviceId: string) => boolean;
  /** 发请求（弱网下用同一个编号重发）。 */
  readonly request: (deviceId: string, request: RemoteRequest) => Promise<RemoteResponse>;
  /** 清单存在哪个目录。 */
  readonly manifestDir: string;
  readonly now: () => number;
  readonly log?: (message: string) => void;
  /** 把 B 的主人留言送给 A 这个项目的管理者；送不到（比如没有管理者窗口）回 false，下次再送。 */
  readonly deliverNote?: (input: {
    readonly projectId: string;
    readonly text: string;
    readonly deviceName: string;
  }) => Promise<boolean>;
}

interface ManifestEntry {
  readonly size: number;
  readonly mtimeMs: number;
  /** 文件最后 4 KB 的摘要（下次长了，用它确认前面没改过、只是在末尾追加）。 */
  readonly tail: string;
}

type Manifest = Record<string, ManifestEntry>;

interface LocalFile {
  readonly path: string;
  readonly full: string;
  readonly size: number;
  readonly mtimeMs: number;
}

async function hashRange(file: string, start: number, end: number): Promise<string> {
  const hash = createHash("sha256");
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(Math.min(RECORDS_CHUNK_BYTES, Math.max(1, end - start)));
    let at = start;
    while (at < end) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - at), at);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buffer.subarray(0, bytesRead));
      at += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

async function readRange(file: string, start: number, length: number): Promise<Buffer> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function tailOf(file: string, size: number): Promise<string> {
  return hashRange(file, Math.max(0, size - TAIL_BYTES), size);
}

/** A 项目里要同步的文件（tasks 先、threads、briefs 后；跳过 backup 和写到一半的临时文件）。 */
export async function listLocalRecords(projectRoot: string): Promise<LocalFile[]> {
  const base = join(resolve(projectRoot), ".ffpane");
  const out: LocalFile[] = [];
  const walk = async (dir: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      if (/\.tmp|\.ffpart$|~$/i.test(name)) {
        continue;
      }
      const full = join(dir, name);
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(full);
      } catch {
        continue;
      }
      const path = relative(base, full).split(sep).join("/");
      if (info.isDirectory()) {
        if (path !== "tasks/backup") {
          await walk(full);
        }
      } else if (info.size <= RECORDS_FILE_MAX_BYTES) {
        out.push({ path, full, size: info.size, mtimeMs: info.mtimeMs });
      }
    }
  };
  for (const top of ["tasks", "threads", "briefs"]) {
    await walk(join(base, top));
  }
  return out;
}

export class RecordsSyncer {
  /** 这次连上以后问过 B 有什么的（设备|项目）。 */
  private readonly verified = new Set<string>();
  private readonly manifests = new Map<string, Manifest>();
  private readonly offlineUntil = new Map<string, number>();
  private running = false;

  constructor(private readonly deps: RecordsSyncDeps) {}

  /** 连接断过：下次先问 B 有什么。 */
  invalidate(deviceId: string): void {
    for (const key of [...this.verified]) {
      if (key.startsWith(`${deviceId}|`)) {
        this.verified.delete(key);
      }
    }
  }

  /** 同步一轮。同时只跑一轮；返回这轮送了多少字节。 */
  async tick(budget = RECORDS_TICK_BUDGET): Promise<number> {
    if (this.running) {
      return 0;
    }
    this.running = true;
    let sent = 0;
    try {
      for (const target of await this.deps.targets()) {
        if (sent >= budget) {
          break;
        }
        if (
          !this.deps.canSync(target.deviceId) ||
          (this.offlineUntil.get(target.deviceId) ?? 0) > this.deps.now()
        ) {
          continue;
        }
        sent += await this.syncTarget(target, budget - sent);
        if ((this.offlineUntil.get(target.deviceId) ?? 0) <= this.deps.now()) {
          await this.pullNotes(target);
        }
      }
    } catch (error) {
      this.deps.log?.(
        `管理记录同步出错：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.running = false;
    }
    return sent;
  }

  private key(target: RecordsSyncTarget): string {
    return `${target.deviceId}|${target.projectId}|${target.remoteProjectId}`;
  }

  private manifestFile(target: RecordsSyncTarget): string {
    const safe = this.key(target)
      .replace(/[^A-Za-z0-9|-]/g, "")
      .replace(/\|/g, "_");
    return join(this.deps.manifestDir, `${safe}.json`);
  }

  private async manifestOf(target: RecordsSyncTarget): Promise<Manifest> {
    const key = this.key(target);
    const cached = this.manifests.get(key);
    if (cached !== undefined) {
      return cached;
    }
    let manifest: Manifest = {};
    try {
      manifest = JSON.parse(await readFile(this.manifestFile(target), "utf8")) as Manifest;
    } catch {
      // 第一次
    }
    this.manifests.set(key, manifest);
    return manifest;
  }

  private async saveManifest(target: RecordsSyncTarget, manifest: Manifest): Promise<void> {
    await mkdir(this.deps.manifestDir, { recursive: true });
    await writeTextAtomic(this.manifestFile(target), `${JSON.stringify(manifest)}\n`);
  }

  private notesFile(target: RecordsSyncTarget): string {
    return this.manifestFile(target).replace(/\.json$/, ".notes.json");
  }

  /** 取 B 的主人留言，送到管理者那里，再告诉 B 送到了（§6.4）。 */
  private async pullNotes(target: RecordsSyncTarget): Promise<void> {
    const deliver = this.deps.deliverNote;
    if (deliver === undefined) {
      return;
    }
    const projectId = target.remoteProjectId;
    const response = await this.send(target, { op: "records.notes", projectId, caller: CALLER });
    if (response === undefined || !response.ok || !Array.isArray(response["ownerNotes"])) {
      return;
    }
    const notes = (response["ownerNotes"] as unknown[]).filter(
      (n): n is { id: string; text: string } =>
        typeof n === "object" &&
        n !== null &&
        typeof (n as { id?: unknown }).id === "string" &&
        typeof (n as { text?: unknown }).text === "string",
    );
    if (notes.length === 0) {
      return;
    }
    let delivered: string[] = [];
    try {
      delivered = JSON.parse(await readFile(this.notesFile(target), "utf8")) as string[];
    } catch {
      delivered = [];
    }
    const done = new Set(delivered);
    const ack: string[] = [];
    for (const note of notes) {
      if (!done.has(note.id)) {
        const ok = await deliver({
          projectId: target.projectId,
          text: note.text,
          deviceName: target.deviceName,
        }).catch(() => false);
        if (!ok) {
          continue;
        }
        done.add(note.id);
        delivered = [...delivered, note.id].slice(-500);
        await mkdir(this.deps.manifestDir, { recursive: true });
        await writeTextAtomic(this.notesFile(target), `${JSON.stringify(delivered)}\n`);
      }
      ack.push(note.id);
    }
    if (ack.length > 0) {
      await this.send(target, { op: "records.notes-ack", projectId, ids: ack, caller: CALLER });
    }
  }

  /** 发一个请求；对方离线就记下，过一会再试。回 undefined 表示这一轮先不送了。 */
  private async send(
    target: RecordsSyncTarget,
    request: RemoteRequest,
  ): Promise<RemoteResponse | undefined> {
    const response = await this.deps.request(target.deviceId, request);
    if (
      !response.ok &&
      (response.code === "offline" ||
        response.code === "transport" ||
        response.code === "unconfirmed")
    ) {
      this.offlineUntil.set(target.deviceId, this.deps.now() + OFFLINE_BACKOFF_MS);
      this.invalidate(target.deviceId);
      return undefined;
    }
    // 对方不给了（项目收回、给了别的电脑、主人断开、功能对不上）：过 5 分钟再看，别每 5 秒问一次
    if (
      !response.ok &&
      (response.code === "no-project" ||
        response.code === "denied" ||
        response.code === "disconnected" ||
        response.code === "missing-required" ||
        response.code === "unsupported")
    ) {
      this.offlineUntil.set(target.deviceId, this.deps.now() + REFUSED_BACKOFF_MS);
      this.invalidate(target.deviceId);
      return undefined;
    }
    return response;
  }

  private async syncTarget(target: RecordsSyncTarget, budget: number): Promise<number> {
    const key = this.key(target);
    const manifest = await this.manifestOf(target);
    const projectId = target.remoteProjectId;
    if (!this.verified.has(key)) {
      const state = await this.send(target, { op: "records.state", projectId, caller: CALLER });
      if (state === undefined || !state.ok) {
        return 0;
      }
      const sizes = (state["sizes"] ?? {}) as Record<string, number>;
      for (const path of Object.keys(manifest)) {
        if (sizes[path] !== manifest[path]?.size) {
          delete manifest[path];
        }
      }
      this.verified.add(key);
    }
    let sent = 0;
    let changed = false;
    for (const file of await listLocalRecords(target.projectRoot)) {
      if (sent >= budget) {
        break;
      }
      const prev = manifest[file.path];
      if (prev !== undefined && prev.size === file.size && prev.mtimeMs === file.mtimeMs) {
        continue;
      }
      const result = await this.sendFile(target, file, prev);
      if (result === undefined) {
        break;
      }
      sent += result.bytes;
      if (result.entry !== undefined) {
        manifest[file.path] = result.entry;
        changed = true;
      }
    }
    if (changed) {
      await this.saveManifest(target, manifest);
      await this.send(target, { op: "records.done", projectId, caller: CALLER });
    }
    return sent;
  }

  /** 送一个文件。回 undefined 表示对方离线了，这一轮停下。 */
  private async sendFile(
    target: RecordsSyncTarget,
    file: LocalFile,
    prev: ManifestEntry | undefined,
  ): Promise<{ readonly bytes: number; readonly entry?: ManifestEntry } | undefined> {
    const projectId = target.remoteProjectId;
    const entry = async (): Promise<ManifestEntry> => ({
      size: file.size,
      mtimeMs: file.mtimeMs,
      tail: await tailOf(file.full, file.size),
    });
    // 只在末尾长了：确认原来的末尾没变，只送新增的部分。
    if (
      prev !== undefined &&
      file.size > prev.size &&
      (await hashRange(file.full, Math.max(0, prev.size - TAIL_BYTES), prev.size)) === prev.tail
    ) {
      let at = prev.size;
      let bytes = 0;
      while (at < file.size) {
        const data = await readRange(file.full, at, Math.min(RECORDS_CHUNK_BYTES, file.size - at));
        if (data.length === 0) {
          break;
        }
        const response = await this.send(target, {
          op: "records.append",
          projectId,
          path: file.path,
          offset: at,
          dataBase64: data.toString("base64"),
          caller: CALLER,
        });
        if (response === undefined) {
          return undefined;
        }
        if (!response.ok) {
          // B 上对不上（被删了、或别的原因）：整个重送
          return this.putWhole(target, file, entry);
        }
        at += data.length;
        bytes += data.length;
      }
      return { bytes, entry: await entry() };
    }
    return this.putWhole(target, file, entry);
  }

  private async putWhole(
    target: RecordsSyncTarget,
    file: LocalFile,
    entry: () => Promise<ManifestEntry>,
  ): Promise<{ readonly bytes: number; readonly entry?: ManifestEntry } | undefined> {
    const sha256 = await hashRange(file.full, 0, file.size);
    let at = 0;
    for (;;) {
      const data = await readRange(file.full, at, Math.min(RECORDS_CHUNK_BYTES, file.size - at));
      const response = await this.send(target, {
        op: "records.put",
        projectId: target.remoteProjectId,
        path: file.path,
        offset: at,
        dataBase64: data.toString("base64"),
        size: file.size,
        sha256,
        caller: CALLER,
      });
      if (response === undefined) {
        return undefined;
      }
      if (!response.ok) {
        // 文件在送的时候又变了（校验对不上）或者 B 不收：这一轮跳过它，下一轮再看
        this.deps.log?.(`管理记录 ${file.path} 没送成：${response.error}`);
        return { bytes: at };
      }
      at += data.length;
      if (at >= file.size) {
        return { bytes: file.size, entry: await entry() };
      }
    }
  }
}
