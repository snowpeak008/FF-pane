/**
 * 远程主机：B 端收发文件（七-2 第 1 步，docs/远程多平台与联机方式计划.md §8）。
 *
 * - 「传文件」开关在 host-handler.ts 里先查过了；这里只管收件区、分块、核对、B→A 取文件。
 * - A→B：begin（清单、查上限）→ chunk（一块块写进收件区的 .part）→ finish（核对，成了「已到收件区」）。
 *   同一个编号再 begin 一次就是接着传：回每个文件已经收到多少字节。
 * - B→A：pull（B 回清单）→ read（一块块取）。B 只给项目里的文件（不跟链接、不给 .ffpane、.git）。
 * - 每天的总量按每台电脑算，begin 和 pull 时按整个清单的大小记一次（同一个编号不重复记）。
 * - 放进项目（transfer.place）走执行器，和写文件一样按执行者的档：见 placeTransfer。
 */

import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { writeTextAtomic } from "@ff-pane/storage";
import type { AuditLogger } from "./audit";
import { RemotePathError, resolveRemotePath } from "./fs-ops";
import type { ApprovedRequest } from "./host-handler";
import { remoteDir } from "./identity";
import { type RemoteResponse, remoteError, type TransferRequest } from "./protocol";
import {
  beginInbox,
  cancelInbox,
  checkIncoming,
  chunkSha,
  collectSendFiles,
  finishInbox,
  inboxReceived,
  placeInbox,
  readFileChunk,
  readInboxMeta,
  TRANSFER_DAILY_MAX_BYTES,
  TRANSFER_FILE_MAX_BYTES,
  writeInboxChunk,
} from "./transfer-store";

export interface TransferLimits {
  readonly fileMax: number;
  readonly dailyMax: number;
}

export const DEFAULT_TRANSFER_LIMITS: TransferLimits = {
  fileMax: TRANSFER_FILE_MAX_BYTES,
  dailyMax: TRANSFER_DAILY_MAX_BYTES,
};

/** 本地日期（「每天」按 B 这台电脑的日子算）。 */
function dayOf(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

interface QuotaFile {
  readonly day: string;
  /** 每台电脑今天记了多少字节。 */
  readonly used: Readonly<Record<string, number>>;
  /** 今天已经记过的传输编号（接着传不重复记）。 */
  readonly counted: readonly string[];
}

/** 每台电脑每天的传输总量（§8.4）。存在 `remote/transfer-quota.json`。 */
export class TransferQuota {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly now: () => number,
  ) {}

  private async read(): Promise<QuotaFile> {
    const today = dayOf(this.now());
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Partial<QuotaFile>;
      if (raw.day === today && typeof raw.used === "object" && raw.used !== null) {
        return {
          day: today,
          used: raw.used,
          counted: Array.isArray(raw.counted) ? raw.counted : [],
        };
      }
    } catch {
      // 没有、或者坏了：当今天还没传过
    }
    return { day: today, used: {}, counted: [] };
  }

  /** 今天这台电脑还能传多少字节。 */
  async remaining(deviceId: string, dailyMax: number): Promise<number> {
    const quota = await this.read();
    return Math.max(0, dailyMax - (quota.used[deviceId] ?? 0));
  }

  /** 记一次（同一个编号只记一次）。超了回 false、不记。 */
  reserve(deviceId: string, transferId: string, bytes: number, dailyMax: number): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      const quota = await this.read();
      const key = `${deviceId}|${transferId}`;
      if (quota.counted.includes(key)) {
        return true;
      }
      const used = quota.used[deviceId] ?? 0;
      if (used + bytes > dailyMax) {
        return false;
      }
      const next: QuotaFile = {
        day: quota.day,
        used: { ...quota.used, [deviceId]: used + bytes },
        counted: [...quota.counted, key].slice(-5000),
      };
      await mkdir(dirname(this.file), { recursive: true });
      await writeTextAtomic(this.file, `${JSON.stringify(next)}\n`);
      return true;
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

export function transferQuotaFile(globalRoot: string): string {
  return join(remoteDir(globalRoot), "transfer-quota.json");
}

/** 路径落在项目的 .ffpane 下（收件区、管理记录副本都在这里）：远程不能往这里放东西，也不从这里取。 */
export function inFfpaneDir(projectRoot: string, path: string): boolean {
  const first = relative(resolve(projectRoot), resolve(path)).split(/[\\/]/)[0]?.toLowerCase();
  return first === ".ffpane";
}

/** 能取走的：项目里的，不在 .ffpane 下；只有做法的任务目录 .ffpane/runs/ 例外（结果、日志、截图在那里，§9.4）。 */
export function pullable(projectRoot: string, path: string): boolean {
  const parts = relative(resolve(projectRoot), resolve(path))
    .split(/[\\/]/)
    .map((part) => part.toLowerCase());
  return parts[0] !== ".ffpane" || (parts[1] === "runs" && parts.length > 2);
}

function mb(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

export interface TransferHostDeps {
  readonly quota: TransferQuota;
  readonly limits?: () => TransferLimits;
  readonly audit?: AuditLogger;
  readonly now: () => number;
  /** 收件区有变化（远程面板刷新）。 */
  readonly onChanged?: () => void;
}

/** B 端处理传文件的请求（transfer.place 除外，它走执行器）。 */
export function createTransferHost(deps: TransferHostDeps) {
  return async (
    approved: ApprovedRequest,
    request: Exclude<TransferRequest, { op: "transfer.place" }>,
  ): Promise<RemoteResponse> => {
    const root = approved.project.rootPath;
    const limits = deps.limits?.() ?? DEFAULT_TRANSFER_LIMITS;
    const audit = (ok: boolean, extra: { path?: string; bytes?: number; error?: string }): void => {
      void deps.audit?.({
        at: deps.now(),
        side: "host",
        deviceId: approved.peer.deviceId,
        deviceName: approved.peer.name,
        ...(request.caller.windowId !== undefined ? { windowId: request.caller.windowId } : {}),
        ...(request.caller.windowTitle !== undefined
          ? { windowTitle: request.caller.windowTitle }
          : {}),
        by: "remote",
        projectId: approved.project.id,
        op: request.op,
        ...extra,
        ok,
      });
    };
    switch (request.op) {
      case "transfer.begin": {
        const before = await readInboxMeta(root, request.transferId);
        if (before === undefined) {
          const check = checkIncoming(request.files, {
            fileMax: limits.fileMax,
            dailyRemaining: await deps.quota.remaining(approved.peer.deviceId, limits.dailyMax),
            // A 的管理者在任务里允许的类型（§9.3）：只进收件区，不会自动运行
            allowedTypes: request.allowTypes ?? [],
          });
          if (!check.ok) {
            audit(false, { error: check.error });
            return remoteError(
              check.reason === "too-large" || check.reason === "quota" ? "too-large" : "denied",
              check.error,
            );
          }
          const total = request.files.reduce((sum, f) => sum + f.size, 0);
          if (
            !(await deps.quota.reserve(
              approved.peer.deviceId,
              request.transferId,
              total,
              limits.dailyMax,
            ))
          ) {
            audit(false, { error: "超过今天的总量" });
            return remoteError("too-large", `超过今天的传输总量上限（${mb(limits.dailyMax)}）`);
          }
        }
        try {
          const meta = await beginInbox(root, {
            id: request.transferId,
            from: { deviceId: approved.peer.deviceId, name: approved.peer.name },
            files: request.files,
            now: deps.now(),
          });
          if (before === undefined) {
            audit(true, {
              path:
                request.files.length === 1
                  ? (request.files[0]?.path ?? "")
                  : `${request.files.length} 个文件`,
              bytes: request.files.reduce((sum, f) => sum + f.size, 0),
            });
            deps.onChanged?.();
          }
          return {
            ok: true,
            status: meta.status,
            received: await inboxReceived(root, request.transferId),
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          audit(false, { error: message });
          return remoteError("bad-request", message);
        }
      }
      case "transfer.chunk": {
        const result = await writeInboxChunk(root, {
          id: request.transferId,
          fileIndex: request.fileIndex,
          offset: request.offset,
          data: Buffer.from(request.dataBase64, "base64"),
          sha256: request.sha256,
        });
        if (result.ok) {
          return { ok: true, received: result.received };
        }
        return result.reason === "mismatch"
          ? ({
              ok: false,
              code: "mismatch",
              error: result.error,
              received: result.received ?? 0,
            } as RemoteResponse)
          : remoteError(result.reason === "gone" ? "not-found" : "bad-request", result.error);
      }
      case "transfer.finish": {
        const result = await finishInbox(root, request.transferId, deps.now());
        if (result.ok) {
          audit(true, { path: result.meta.id });
          deps.onChanged?.();
          return { ok: true, status: result.meta.status };
        }
        if (result.bad.length === 0) {
          return remoteError("not-found", result.error);
        }
        // 对不上的文件 B 已经删了，A 从头再传这几个
        return { ok: true, status: "retry", bad: result.bad, note: result.error };
      }
      case "transfer.state": {
        const meta = await readInboxMeta(root, request.transferId);
        if (meta === undefined) {
          return { ok: true, status: "unknown" };
        }
        return {
          ok: true,
          status: meta.status,
          received: await inboxReceived(root, request.transferId),
          ...(meta.placedTo !== undefined ? { placedTo: meta.placedTo } : {}),
        };
      }
      case "transfer.cancel": {
        await cancelInbox(root, request.transferId, deps.now());
        audit(true, { path: request.transferId });
        deps.onChanged?.();
        return { ok: true, status: "cancelled" };
      }
      case "transfer.pull": {
        try {
          const abs = await resolveRemotePath(root, request.path, false);
          if (!pullable(root, abs) || resolve(abs) === resolve(root)) {
            throw new RemotePathError(
              "不能取整个项目或 .ffpane 里的东西（做法的任务目录 .ffpane/runs/ 除外），指一个文件或子目录",
            );
          }
          const files = await collectSendFiles(abs);
          const big = files.find((f) => f.size > limits.fileMax);
          if (big !== undefined) {
            audit(false, { path: request.path, error: "单个文件太大" });
            return remoteError(
              "too-large",
              `${big.path} 超过单个文件上限（${mb(limits.fileMax)}）`,
            );
          }
          const total = files.reduce((sum, f) => sum + f.size, 0);
          if (
            !(await deps.quota.reserve(
              approved.peer.deviceId,
              request.transferId,
              total,
              limits.dailyMax,
            ))
          ) {
            audit(false, { path: request.path, error: "超过今天的总量" });
            return remoteError("too-large", `超过今天的传输总量上限（${mb(limits.dailyMax)}）`);
          }
          audit(true, { path: request.path, bytes: total });
          const base = dirname(abs);
          return {
            ok: true,
            files: files.map((f) => ({
              path: f.path,
              size: f.size,
              sha256: f.sha256,
              // 取的时候用的路径（相对 B 项目根）
              source: relative(resolve(root), join(base, ...f.path.split("/")))
                .split(sep)
                .join("/"),
            })),
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          audit(false, { path: request.path, error: message });
          return remoteError(error instanceof RemotePathError ? "denied" : "not-found", message);
        }
      }
      case "transfer.read": {
        try {
          const abs = await resolveRemotePath(root, request.path, false);
          if (!pullable(root, abs)) {
            throw new RemotePathError("不从 .ffpane 里取东西（做法的任务目录 .ffpane/runs/ 除外）");
          }
          const info = await stat(abs);
          if (!info.isFile()) {
            throw new RemotePathError("不是文件");
          }
          const data = await readFileChunk(abs, request.offset, request.length);
          return {
            ok: true,
            dataBase64: data.toString("base64"),
            sha256: chunkSha(data),
            size: info.size,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return remoteError(error instanceof RemotePathError ? "denied" : "not-found", message);
        }
      }
    }
  };
}

/**
 * 从收件区放进项目（B 端执行器、A 端本机都用）：dest 是项目里的目录，按调用者的档解析
 * （全放开可以出项目，和写文件一样）；不能放进 .ffpane。
 */
export async function placeTransfer(input: {
  readonly projectRoot: string;
  readonly transferId: string;
  readonly dest: string;
  readonly allowOutside: boolean;
  readonly now: number;
}): Promise<
  | { readonly ok: true; readonly placed: readonly string[] }
  | { readonly ok: false; readonly error: string; readonly denied?: true }
> {
  let destDir: string;
  try {
    destDir = await resolveRemotePath(input.projectRoot, input.dest, input.allowOutside);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      denied: true,
    };
  }
  if (inFfpaneDir(input.projectRoot, destDir)) {
    return { ok: false, error: "不能放进 .ffpane（那里是 FF-pane 自己的东西）", denied: true };
  }
  await mkdir(destDir, { recursive: true });
  const destRel = relative(resolve(input.projectRoot), destDir).split(sep).join("/") || ".";
  return placeInbox(input.projectRoot, input.transferId, {
    destDir,
    destRel,
    now: input.now,
    // 每个目标再核对一次：子目录可能是指到项目外的链接
    check: async (target) => {
      await resolveRemotePath(input.projectRoot, target, input.allowOutside);
    },
  });
}
