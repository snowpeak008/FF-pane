/**
 * 远程主机：B 端的消息账（七-1 第 5 步，docs/远程多平台与联机方式计划.md §7）。
 *
 * 会改东西的消息（跑命令、停命令、写文件）带编号。B 给每个编号记三种状态：
 * 收到 → 在跑 → 跑完（带结果），写进磁盘，留 24 小时。所以：
 * - 同一个编号重发（A 没等到回复、换条连接再发）：跑完的直接回当时的结果，不再执行；
 *   正在跑的等同一次执行的结果；
 * - B 的 FF-pane 重启后，旧编号重发也认得出来，不再执行；重启时正跑到一半的，回「结果不明」。
 *
 * 文件是一行一条的 JSON（只追加），打开时去掉 24 小时以前的、每个编号只留最后一行。
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeTextAtomic } from "@ff-pane/storage";
import { type RemoteResponse, remoteError } from "./protocol";

export const MSG_KEEP_MS = 24 * 60 * 60 * 1000;
/** 记多少条整理一次文件。 */
const COMPACT_EVERY = 500;

export type MsgState = "received" | "running" | "done";

export interface MsgEntry {
  readonly id: string;
  readonly state: MsgState;
  readonly at: number;
  /** 跑完的结果。 */
  readonly response?: RemoteResponse;
}

/** 重启时正跑到一半的消息。 */
export const MSG_LOST_MESSAGE =
  "这条消息上次在 B 上执行到一半，B 的 FF-pane 重启了，结果不明：先看会话记录（log）再决定要不要重跑";

function duplicateNote(id: string): string {
  return `这条消息（编号 ${id}）之前已经执行过，这次没有再执行，回的是当时的结果`;
}

function withNote(response: RemoteResponse, note: string): RemoteResponse {
  return { ...response, notes: [note, ...(response.notes ?? [])] };
}

function parseEntry(line: string): MsgEntry | undefined {
  try {
    const raw = JSON.parse(line) as Partial<MsgEntry> | null;
    if (
      raw !== null &&
      typeof raw === "object" &&
      typeof raw.id === "string" &&
      (raw.state === "received" || raw.state === "running" || raw.state === "done") &&
      typeof raw.at === "number"
    ) {
      return raw as MsgEntry;
    }
  } catch {
    // 坏的一行（比如写到一半断电）跳过
  }
  return undefined;
}

export class MsgLedger {
  private readonly entries = new Map<string, MsgEntry>();
  private readonly inflight = new Map<string, Promise<RemoteResponse>>();
  private writing: Promise<void> = Promise.resolve();
  private recorded = 0;

  private constructor(
    private readonly file: string,
    private readonly now: () => number,
  ) {}

  /** 读磁盘上的账（没有就是空的），去掉 24 小时以前的，整理后写回。 */
  static async open(file: string, now: () => number = Date.now): Promise<MsgLedger> {
    const ledger = new MsgLedger(file, now);
    let text = "";
    try {
      text = await readFile(file, "utf8");
    } catch {
      // 第一次用
    }
    const cutoff = now() - MSG_KEEP_MS;
    for (const line of text.split(/\r?\n/)) {
      const entry = line.trim() === "" ? undefined : parseEntry(line);
      if (entry !== undefined && entry.at >= cutoff) {
        ledger.entries.set(entry.id, entry);
      }
    }
    await mkdir(dirname(file), { recursive: true });
    await writeTextAtomic(
      file,
      [...ledger.entries.values()].map((entry) => `${JSON.stringify(entry)}\n`).join(""),
    );
    return ledger;
  }

  /** 按编号查状态（AI 没等到确认时用）。 */
  status(id: string): MsgEntry | undefined {
    const entry = this.entries.get(id);
    return entry !== undefined && entry.at >= this.now() - MSG_KEEP_MS ? entry : undefined;
  }

  /**
   * 执行一条带编号的消息：同一个编号只执行一次。
   * exec 只在第一次见到这个编号时调用。
   */
  async run(id: string, exec: () => Promise<RemoteResponse>): Promise<RemoteResponse> {
    const known = this.status(id);
    if (known?.state === "done" && known.response !== undefined) {
      return withNote(known.response, duplicateNote(id));
    }
    const pending = this.inflight.get(id);
    if (pending !== undefined) {
      return withNote(await pending, duplicateNote(id));
    }
    if (known !== undefined) {
      // 收到了、或在跑，但这次启动里没在跑：是上次跑到一半 B 重启了。
      const lost = remoteError("failed", MSG_LOST_MESSAGE);
      await this.record({ id, state: "done", at: this.now(), response: lost });
      return lost;
    }
    const execution = (async (): Promise<RemoteResponse> => {
      await this.record({ id, state: "received", at: this.now() });
      await this.record({ id, state: "running", at: this.now() });
      let response: RemoteResponse;
      try {
        response = await exec();
      } catch (error) {
        response = remoteError("failed", error instanceof Error ? error.message : String(error));
      }
      await this.record({ id, state: "done", at: this.now(), response });
      return response;
    })();
    this.inflight.set(id, execution);
    try {
      return await execution;
    } finally {
      this.inflight.delete(id);
    }
  }

  /** 等写盘都完成（测试、退出时用）。 */
  flush(): Promise<void> {
    return this.writing;
  }

  private record(entry: MsgEntry): Promise<void> {
    this.entries.set(entry.id, entry);
    this.recorded += 1;
    const line = `${JSON.stringify(entry)}\n`;
    // 每记 COMPACT_EVERY 条整理一次：去掉 24 小时以前的，每个编号只留最后一行（一直开着也不会越攒越多）
    const compact = this.recorded % COMPACT_EVERY === 0;
    const write = async (): Promise<void> => {
      if (!compact) {
        await appendFile(this.file, line, "utf8");
        return;
      }
      const cutoff = this.now() - MSG_KEEP_MS;
      for (const [id, kept] of this.entries) {
        if (kept.at < cutoff && !this.inflight.has(id)) {
          this.entries.delete(id);
        }
      }
      await writeTextAtomic(
        this.file,
        [...this.entries.values()].map((kept) => `${JSON.stringify(kept)}\n`).join(""),
      );
    };
    this.writing = this.writing.then(write, write);
    return this.writing;
  }
}
