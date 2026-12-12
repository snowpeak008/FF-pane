/**
 * 远程主机：A 端在后台传文件（七-2 第 1 步，docs/远程多平台与联机方式计划.md §8.3）。
 *
 * - 发（A→B）：本机项目里的一个文件或目录，传进 B 的收件区；取（B→A）：B 项目里的，传进本机项目的收件区。
 *   两个方向都是 A 发起，A 记账（`remote/transfers.json`），B 只管收件区。
 * - AI 发起后马上拿到编号，不干等；之后按编号查。人在远程面板的「传输」一栏看、取消、重试。
 * - 断网、对方暂停：标「断网暂停」，过一会儿自己接着传（从断的那块接着）；重启 FF-pane 后也接着传。
 * - 整个文件传完再核对一次 SHA-256，对不上的那个文件从头再传（最多 3 轮）。
 * - 一次只传一个（不和命令、文件读写抢太多带宽）。
 */

import { mkdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { writeTextAtomic } from "@ff-pane/storage";
import { RemotePathError, resolveRemotePath } from "./fs-ops";
import type { RemoteCaller, RemoteRequest, RemoteResponse } from "./protocol";
import { inFfpaneDir, placeTransfer } from "./transfer-host";
import {
  beginInbox,
  cancelInbox,
  checkIncoming,
  chunkSha,
  collectSendFiles,
  finishInbox,
  inboxReceived,
  readFileChunk,
  sha256File,
  TRANSFER_CHUNK_BYTES,
  TRANSFER_FILE_MAX_BYTES,
  writeInboxChunk,
} from "./transfer-store";

export type TransferStatus =
  | "queued"
  | "sending"
  | "waiting"
  | "verifying"
  | "arrived"
  | "placed"
  | "failed"
  | "cancelled";

export const TRANSFER_STATUS_TEXT: Readonly<Record<TransferStatus, string>> = {
  queued: "排队",
  sending: "传输中",
  waiting: "断网暂停",
  verifying: "校验中",
  arrived: "已到收件区",
  placed: "已放入项目",
  failed: "失败",
  cancelled: "已取消",
};

export interface TransferRecordFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  /** 发：本机的绝对路径；取：B 上的路径（相对 B 项目根）。 */
  readonly from: string;
}

export interface TransferRecord {
  readonly id: string;
  /** push：A→B；pull：B→A。 */
  readonly direction: "push" | "pull";
  readonly workspaceId: string;
  readonly deviceId: string;
  /** 本机项目。 */
  readonly projectId: string;
  /** 对方项目。 */
  readonly remoteProjectId: string;
  /** 发的是什么（发：相对本机项目根；取：相对 B 项目根）。 */
  readonly source: string;
  readonly files: readonly TransferRecordFile[];
  readonly total: number;
  readonly done: number;
  readonly status: TransferStatus;
  readonly error?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** 谁发起的。 */
  readonly caller: RemoteCaller;
  /** 任务里允许传的可执行文件类型（§9.3）。 */
  readonly allowTypes?: readonly string[];
  readonly placedTo?: string;
  readonly placed?: readonly string[];
}

export interface TransferRunnerDeps {
  readonly file: string;
  readonly request: (
    deviceId: string,
    request: RemoteRequest,
    timeoutMs?: number,
  ) => Promise<RemoteResponse>;
  readonly projectRoot: (projectId: string) => Promise<string | undefined>;
  readonly deviceName: (deviceId: string) => Promise<string>;
  readonly now: () => number;
  readonly onChanged?: () => void;
  readonly log?: (message: string) => void;
  /** 断网暂停后多久再试（毫秒）。 */
  readonly retryMs?: number;
  readonly chunkBytes?: number;
}

const KEEP = 200;
const KEEP_DONE_MS = 7 * 24 * 60 * 60 * 1000;
const VERIFY_ROUNDS = 3;
/** 这些错误过一会儿自己再试；别的直接失败。 */
const WAIT_CODES = new Set(["transport", "offline", "unconfirmed", "paused", "busy"]);

class Stop extends Error {}

type Patch = { readonly [K in keyof TransferRecord]?: TransferRecord[K] | undefined };

function newTransferId(now: number): string {
  return `t-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function posixRel(root: string, path: string): string {
  return relative(resolve(root), path).split(sep).join("/");
}

export class TransferRunner {
  private records: TransferRecord[] = [];
  private loaded: Promise<void> | undefined;
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  private readonly cancelled = new Set<string>();
  /** 速度：最近一段时间传了多少（只在内存里）。 */
  private readonly speed = new Map<string, { at: number; bytes: number; rate: number }>();
  private writeQueue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly deps: TransferRunnerDeps) {}

  private load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const raw = JSON.parse(await readFile(this.deps.file, "utf8")) as unknown;
        this.records = Array.isArray(raw) ? (raw as TransferRecord[]) : [];
      } catch {
        this.records = [];
      }
      // 上次没传完的（FF-pane 关了）：接着传
      this.records = this.records.map((r) =>
        r.status === "sending" || r.status === "verifying" ? { ...r, status: "waiting" } : r,
      );
    })();
    return this.loaded;
  }

  private save(): Promise<void> {
    const now = this.deps.now();
    const finished = (r: TransferRecord) =>
      r.status === "placed" || r.status === "failed" || r.status === "cancelled";
    this.records = this.records
      .filter((r) => !finished(r) || now - r.updatedAt < KEEP_DONE_MS)
      .slice(-KEEP);
    const snapshot = JSON.stringify(this.records, null, 1);
    const run = async (): Promise<void> => {
      await mkdir(dirname(this.deps.file), { recursive: true });
      await writeTextAtomic(this.deps.file, `${snapshot}\n`);
    };
    this.writeQueue = this.writeQueue.then(run, run).catch(() => undefined);
    return this.writeQueue;
  }

  private get(id: string): TransferRecord | undefined {
    return this.records.find((r) => r.id === id);
  }

  private async update(id: string, patch: Patch): Promise<TransferRecord> {
    const index = this.records.findIndex((r) => r.id === id);
    const before = this.records[index];
    if (before === undefined) {
      throw new Stop();
    }
    const next = { ...before, ...patch, updatedAt: this.deps.now() } as Record<string, unknown>;
    for (const key of Object.keys(next)) {
      if (next[key] === undefined) {
        delete next[key];
      }
    }
    this.records[index] = next as unknown as TransferRecord;
    await this.save();
    this.deps.onChanged?.();
    return this.records[index] as TransferRecord;
  }

  async list(): Promise<readonly (TransferRecord & { readonly rate?: number })[]> {
    await this.load();
    return [...this.records].reverse().map((r) => {
      const speed = this.speed.get(r.id);
      return r.status === "sending" && speed !== undefined ? { ...r, rate: speed.rate } : r;
    });
  }

  async find(id: string): Promise<TransferRecord | undefined> {
    await this.load();
    return this.get(id);
  }

  /** 发起：先把清单定下来（发：本机文件；取：先登记，开始传时问 B 要清单），马上回编号。 */
  async start(input: {
    readonly direction: "push" | "pull";
    readonly workspaceId: string;
    readonly deviceId: string;
    readonly projectId: string;
    readonly remoteProjectId: string;
    readonly path: string;
    readonly caller: RemoteCaller;
    readonly allowTypes?: readonly string[];
  }): Promise<TransferRecord> {
    await this.load();
    const path = input.path.trim();
    if (path === "") {
      throw new Error("要给 path");
    }
    let files: TransferRecordFile[] = [];
    let source = path;
    if (input.direction === "push") {
      // §8.2：只能发自己项目里的文件
      const root = await this.deps.projectRoot(input.projectId);
      if (root === undefined) {
        throw new Error("本机没有这个项目");
      }
      let abs: string;
      try {
        abs = await resolveRemotePath(root, path, false);
      } catch (error) {
        throw new Error(
          error instanceof RemotePathError ? `只能发本项目里的文件：${path}` : String(error),
        );
      }
      if (inFfpaneDir(root, abs) || resolve(abs) === resolve(root)) {
        throw new Error("不能发整个项目或 .ffpane 里的东西，指一个文件或子目录");
      }
      const collected = await collectSendFiles(abs).catch((error: unknown) => {
        throw new Error(
          `读不到要发的东西：${error instanceof Error ? error.message : String(error)}`,
        );
      });
      if (collected.length === 0) {
        throw new Error("这个目录里没有文件");
      }
      // 先在本机查一遍对方也会查的：大小、可执行文件（省得传了一半被拒）
      const check = checkIncoming(collected, {
        fileMax: TRANSFER_FILE_MAX_BYTES,
        dailyRemaining: Number.POSITIVE_INFINITY,
        allowedTypes: input.allowTypes ?? [],
      });
      if (!check.ok) {
        throw new Error(check.error);
      }
      files = collected.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256, from: f.abs }));
      source = posixRel(root, abs);
    }
    const now = this.deps.now();
    const record: TransferRecord = {
      id: newTransferId(now),
      direction: input.direction,
      workspaceId: input.workspaceId,
      deviceId: input.deviceId,
      projectId: input.projectId,
      remoteProjectId: input.remoteProjectId,
      source,
      files,
      total: files.reduce((sum, f) => sum + f.size, 0),
      done: 0,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      caller: input.caller,
      ...(input.allowTypes !== undefined && input.allowTypes.length > 0
        ? { allowTypes: input.allowTypes }
        : {}),
    };
    this.records.push(record);
    await this.save();
    this.deps.onChanged?.();
    this.kick();
    return record;
  }

  /** 取消：停下来，两边的收件区里这次的东西删掉。 */
  async cancel(id: string): Promise<void> {
    await this.load();
    const record = this.get(id);
    if (record === undefined) {
      throw new Error("没有这次传输");
    }
    if (record.status === "placed" || record.status === "cancelled") {
      return;
    }
    this.cancelled.add(id);
    await this.update(id, { status: "cancelled", error: undefined });
    await this.cleanup(record);
  }

  /** 重试：失败、取消、断网暂停的，用新编号从头来（断网暂停的会自己接着传，点重试就是马上试）。 */
  async retry(id: string): Promise<TransferRecord> {
    await this.load();
    const record = this.get(id);
    if (record === undefined) {
      throw new Error("没有这次传输");
    }
    if (record.status === "waiting" || record.status === "queued") {
      this.kick(true);
      return record;
    }
    if (record.status !== "failed" && record.status !== "cancelled") {
      throw new Error("这次传输没有失败，不用重试");
    }
    return this.start({
      direction: record.direction,
      workspaceId: record.workspaceId,
      deviceId: record.deviceId,
      projectId: record.projectId,
      remoteProjectId: record.remoteProjectId,
      path: record.source,
      caller: record.caller,
      ...(record.allowTypes !== undefined ? { allowTypes: record.allowTypes } : {}),
    });
  }

  /** 放进项目：发的放进 B 项目（B 按执行者的档核对）；取的放进本机项目（按调用者的档）。 */
  async place(
    id: string,
    dest: string,
    caller: RemoteCaller,
  ): Promise<
    | { readonly ok: true; readonly placed: readonly string[] }
    | { readonly ok: false; readonly error: string; readonly code?: string }
  > {
    await this.load();
    const record = this.get(id);
    if (record === undefined) {
      return { ok: false, error: "没有这次传输" };
    }
    if (record.status === "placed") {
      return { ok: true, placed: record.placed ?? [] };
    }
    if (record.status !== "arrived") {
      return {
        ok: false,
        error: `还没到收件区（现在是「${TRANSFER_STATUS_TEXT[record.status]}」），到了才能放进项目`,
      };
    }
    if (record.direction === "push") {
      const response = await this.deps.request(
        record.deviceId,
        {
          op: "transfer.place",
          projectId: record.remoteProjectId,
          transferId: record.id,
          dest,
          caller,
        },
        120_000,
      );
      if (!response.ok) {
        return { ok: false, error: response.error, code: response.code };
      }
      const placed = Array.isArray(response["placed"]) ? (response["placed"] as string[]) : [];
      await this.update(id, { status: "placed", placedTo: dest, placed });
      return { ok: true, placed };
    }
    const root = await this.deps.projectRoot(record.projectId);
    if (root === undefined) {
      return { ok: false, error: "本机没有这个项目" };
    }
    if (caller.permission === "read-only") {
      return { ok: false, error: "只读档不能往项目里放文件", code: "denied" };
    }
    const result = await placeTransfer({
      projectRoot: root,
      transferId: record.id,
      dest,
      allowOutside: caller.permission === "yolo",
      now: this.deps.now(),
    });
    if (!result.ok) {
      return {
        ok: false,
        error: result.error,
        ...(result.denied === true ? { code: "denied" } : {}),
      };
    }
    await this.update(id, { status: "placed", placedTo: dest, placed: result.placed });
    return { ok: true, placed: result.placed };
  }

  /** 有活就开始传（已经在传就不管）；force 时不等断网暂停的计时。 */
  kick(force = false): void {
    if (this.closed) {
      return;
    }
    if (force && this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.running) {
      return;
    }
    this.running = true;
    void this.loop().finally(() => {
      this.running = false;
    });
  }

  /** 启动时：接着传上次没传完的。 */
  async resume(): Promise<void> {
    await this.load();
    if (this.records.some((r) => r.status === "queued" || r.status === "waiting")) {
      this.kick();
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
    }
  }

  private async loop(): Promise<void> {
    await this.load();
    const tried = new Set<string>();
    for (;;) {
      if (this.closed) {
        return;
      }
      // 先传排队的，再试断网暂停的（同一轮里每个断网暂停的只试一次）
      const next =
        this.records.find((r) => r.status === "queued") ??
        this.records.find((r) => r.status === "waiting" && !tried.has(r.id));
      if (next === undefined) {
        break;
      }
      tried.add(next.id);
      try {
        await this.run(next.id);
      } catch (error) {
        if (!(error instanceof Stop)) {
          const message = error instanceof Error ? error.message : String(error);
          this.deps.log?.(`传文件出错：${message}`);
          if (this.get(next.id)?.status !== "cancelled") {
            await this.update(next.id, { status: "failed", error: message }).catch(() => undefined);
          }
        }
      }
    }
    if (this.records.some((r) => r.status === "waiting") && this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.kick();
      }, this.deps.retryMs ?? 15_000);
      this.timer.unref?.();
    }
  }

  /** 这次请求的结果：没成功就决定是暂停还是失败，都抛 Stop 结束这一轮。 */
  private async expect(id: string, response: RemoteResponse): Promise<Record<string, unknown>> {
    if (this.cancelled.has(id)) {
      throw new Stop();
    }
    if (response.ok) {
      return response;
    }
    if (WAIT_CODES.has(response.code)) {
      await this.update(id, { status: "waiting", error: response.error });
    } else {
      const failed = await this.update(id, { status: "failed", error: response.error });
      await this.cleanup(failed);
    }
    throw new Stop();
  }

  private progress(id: string, bytes: number): void {
    const now = this.deps.now();
    const before = this.speed.get(id);
    if (before === undefined || now - before.at > 10_000) {
      this.speed.set(id, { at: now, bytes, rate: before?.rate ?? 0 });
      return;
    }
    const seconds = (now - before.at) / 1000;
    if (seconds >= 1) {
      this.speed.set(id, { at: now, bytes, rate: Math.max(0, (bytes - before.bytes) / seconds) });
    }
  }

  private async run(id: string): Promise<void> {
    const record = this.get(id);
    if (record === undefined) {
      return;
    }
    await this.update(id, { status: "sending", error: undefined });
    if (record.direction === "push") {
      await this.runPush(id);
    } else {
      await this.runPull(id);
    }
    this.speed.delete(id);
  }

  private chunk(): number {
    return this.deps.chunkBytes ?? TRANSFER_CHUNK_BYTES;
  }

  private async runPush(id: string): Promise<void> {
    for (let round = 0; round < VERIFY_ROUNDS; round += 1) {
      const record = this.get(id);
      if (record === undefined) {
        throw new Stop();
      }
      const base = {
        projectId: record.remoteProjectId,
        transferId: record.id,
        caller: record.caller,
      };
      const begun = await this.expect(
        id,
        await this.deps.request(
          record.deviceId,
          {
            op: "transfer.begin",
            ...base,
            files: record.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
            ...(record.allowTypes !== undefined ? { allowTypes: record.allowTypes } : {}),
          },
          60_000,
        ),
      );
      if (begun["status"] === "arrived" || begun["status"] === "placed") {
        await this.update(id, { status: "arrived", done: record.total });
        return;
      }
      const received = Array.isArray(begun["received"]) ? (begun["received"] as number[]) : [];
      let done = received.reduce((sum, n) => sum + (typeof n === "number" ? n : 0), 0);
      await this.update(id, { done });
      for (const [index, file] of record.files.entries()) {
        let offset = received[index] ?? 0;
        while (offset < file.size) {
          if (this.cancelled.has(id)) {
            throw new Stop();
          }
          const data = await readFileChunk(
            file.from,
            offset,
            Math.min(this.chunk(), file.size - offset),
          );
          if (data.length === 0) {
            await this.update(id, {
              status: "failed",
              error: `${file.path} 在传的时候变小了（被改了），重新发起一次`,
            });
            throw new Stop();
          }
          const response = await this.deps.request(
            record.deviceId,
            {
              op: "transfer.chunk",
              ...base,
              fileIndex: index,
              offset,
              dataBase64: data.toString("base64"),
              sha256: chunkSha(data),
            },
            120_000,
          );
          if (!response.ok && response.code === "mismatch") {
            // B 收到的和以为的不一样（上一块其实到了、回复丢了）：从 B 说的地方接着
            const at = (response as unknown as { received?: unknown }).received;
            const next = typeof at === "number" ? at : 0;
            done += next - offset;
            offset = next;
            continue;
          }
          const ok = await this.expect(id, response);
          const next = typeof ok["received"] === "number" ? ok["received"] : offset + data.length;
          done += next - offset;
          offset = next;
          this.progress(id, done);
          await this.update(id, { done });
        }
      }
      await this.update(id, { status: "verifying" });
      const finished = await this.expect(
        id,
        await this.deps.request(record.deviceId, { op: "transfer.finish", ...base }, 600_000),
      );
      if (finished["status"] !== "retry") {
        await this.update(id, { status: "arrived", done: record.total });
        return;
      }
      // 对不上的文件 B 删了：看是不是本机的文件被改了，不是就从头再传这几个
      const bad = Array.isArray(finished["bad"]) ? (finished["bad"] as number[]) : [];
      for (const index of bad) {
        const file = record.files[index];
        if (file !== undefined && (await sha256File(file.from).catch(() => "")) !== file.sha256) {
          await this.update(id, {
            status: "failed",
            error: `${file.path} 在传的时候被改了，重新发起一次`,
          });
          throw new Stop();
        }
      }
      await this.update(id, { status: "sending" });
    }
    await this.update(id, { status: "failed", error: `核对 ${VERIFY_ROUNDS} 次都对不上` });
    throw new Stop();
  }

  private async runPull(id: string): Promise<void> {
    const root = await this.deps.projectRoot(this.get(id)?.projectId ?? "");
    if (root === undefined) {
      await this.update(id, { status: "failed", error: "本机没有这个项目" });
      throw new Stop();
    }
    let record = this.get(id);
    if (record === undefined) {
      throw new Stop();
    }
    if (record.files.length === 0) {
      const pulled = await this.expect(
        id,
        await this.deps.request(
          record.deviceId,
          {
            op: "transfer.pull",
            projectId: record.remoteProjectId,
            transferId: record.id,
            path: record.source,
            caller: record.caller,
          },
          600_000,
        ),
      );
      const files = (Array.isArray(pulled["files"]) ? pulled["files"] : []) as {
        path: string;
        size: number;
        sha256: string;
        source: string;
      }[];
      // 本机收：和 B 收一样查（可执行文件默认不收）
      const check = checkIncoming(files, {
        fileMax: TRANSFER_FILE_MAX_BYTES,
        dailyRemaining: Number.POSITIVE_INFINITY,
        allowedTypes: record.allowTypes ?? [],
      });
      if (!check.ok) {
        await this.update(id, { status: "failed", error: check.error });
        throw new Stop();
      }
      record = await this.update(id, {
        files: files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256, from: f.source })),
        total: files.reduce((sum, f) => sum + f.size, 0),
      });
    }
    await beginInbox(root, {
      id: record.id,
      from: { deviceId: record.deviceId, name: await this.deps.deviceName(record.deviceId) },
      files: record.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
      now: this.deps.now(),
    });
    for (let round = 0; round < VERIFY_ROUNDS; round += 1) {
      const received = await inboxReceived(root, record.id);
      let done = received.reduce((sum, n) => sum + n, 0);
      await this.update(id, { done });
      for (const [index, file] of record.files.entries()) {
        let offset = received[index] ?? 0;
        while (offset < file.size) {
          if (this.cancelled.has(id)) {
            throw new Stop();
          }
          const ok = await this.expect(
            id,
            await this.deps.request(
              record.deviceId,
              {
                op: "transfer.read",
                projectId: record.remoteProjectId,
                path: file.from,
                offset,
                length: Math.min(this.chunk(), file.size - offset),
                caller: record.caller,
              },
              120_000,
            ),
          );
          if (ok["size"] !== file.size) {
            await this.update(id, {
              status: "failed",
              error: `${file.path} 在对方那里被改了（大小变了），重新发起一次`,
            });
            throw new Stop();
          }
          const data = Buffer.from(String(ok["dataBase64"] ?? ""), "base64");
          const written = await writeInboxChunk(root, {
            id: record.id,
            fileIndex: index,
            offset,
            data,
            sha256: String(ok["sha256"] ?? ""),
          });
          if (!written.ok) {
            if (written.reason === "bad") {
              // 这一块路上坏了：再取一次
              continue;
            }
            await this.update(id, { status: "failed", error: written.error });
            throw new Stop();
          }
          done += written.received - offset;
          offset = written.received;
          this.progress(id, done);
          await this.update(id, { done });
        }
      }
      await this.update(id, { status: "verifying" });
      const finished = await finishInbox(root, record.id, this.deps.now());
      if (finished.ok) {
        await this.update(id, { status: "arrived", done: record.total });
        return;
      }
      await this.update(id, { status: "sending" });
    }
    await this.update(id, {
      status: "failed",
      error: `核对 ${VERIFY_ROUNDS} 次都对不上（对方的文件可能在传的时候被改了）`,
    });
    throw new Stop();
  }

  /** 取消、失败以后：两边收件区里这次的东西删掉（对方连不上就算了，B 的主人能在面板里清）。 */
  private async cleanup(record: TransferRecord): Promise<void> {
    if (record.direction === "push") {
      await this.deps
        .request(
          record.deviceId,
          {
            op: "transfer.cancel",
            projectId: record.remoteProjectId,
            transferId: record.id,
            caller: record.caller,
          },
          30_000,
        )
        .catch(() => undefined);
      return;
    }
    const root = await this.deps.projectRoot(record.projectId);
    if (root !== undefined) {
      await cancelInbox(root, record.id, this.deps.now()).catch(() => undefined);
    }
  }
}

/** 给 AI 看的一行：编号、方向、什么、进度、状态。 */
export function transferLine(record: TransferRecord & { readonly rate?: number }): string {
  const what =
    record.direction === "push"
      ? `本机 ${record.source} → 对方收件区`
      : `对方 ${record.source} → 本机收件区`;
  const pct = record.total > 0 ? Math.floor((record.done / record.total) * 100) : 100;
  const size =
    record.total >= 1024 * 1024
      ? `${(record.total / 1024 / 1024).toFixed(1)} MB`
      : `${Math.max(1, Math.round(record.total / 1024))} KB`;
  const rate =
    record.rate !== undefined && record.rate > 0
      ? `，${(record.rate / 1024 / 1024).toFixed(1)} MB/s`
      : "";
  const files = record.files.length > 1 ? `${record.files.length} 个文件，` : "";
  return `${record.id}：${what}（${files}${size}）｜${TRANSFER_STATUS_TEXT[record.status]}${
    record.status === "sending" || record.status === "waiting" ? ` ${pct}%${rate}` : ""
  }${record.error !== undefined ? `｜${record.error}` : ""}${
    record.status === "placed" && record.placedTo !== undefined ? `｜放在 ${record.placedTo}` : ""
  }`;
}
