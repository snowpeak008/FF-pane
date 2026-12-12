/**
 * B 端「远程开发记录」面板的数据（七-1 第 7 步，docs/远程多平台与联机方式计划.md §6.2）。
 *
 * 读 A 同步到本机项目 .ffpane/remote/<A>/ 下的副本：任务账本、管理者和执行者的消息；
 * 加上本机的操作记录里这台 A 在这个项目上跑过的命令、写过的文件。只读。
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RemoteRecordsFolderView, RemoteRecordsView } from "../../shared-ipc/contracts";
import { readRecentClosedIn, TASK_BOARD_DONE_LIMIT, toItem } from "../workbench/task-board";
import { parseActiveLedger } from "../workbench/task-ledger-store";
import { readThreadIndexTailAt } from "../workbench/thread-store";
import type { AuditEntry } from "./audit";
import { listOwnerNotes, listRecordsFolders } from "./records-store";

const THREADS_SHOWN = 80;
const OPS_SHOWN = 80;
const TEXT_MAX = 2000;

async function readTasks(root: string): Promise<RemoteRecordsFolderView["tasks"]> {
  let open: ReturnType<typeof parseActiveLedger> = [];
  try {
    open = parseActiveLedger(await readFile(join(root, "tasks", "active.json"), "utf8")) ?? [];
  } catch {
    open = [];
  }
  const closed = await readRecentClosedIn(
    join(root, "tasks", "archive"),
    TASK_BOARD_DONE_LIMIT,
    new Set(open.map((task) => task.id)),
  );
  return [...open.map(toItem), ...closed];
}

export async function readRemoteRecords(
  projectRoot: string,
  projectId: string,
  audit: readonly AuditEntry[],
): Promise<RemoteRecordsView> {
  const folders: RemoteRecordsFolderView[] = [];
  for (const folder of await listRecordsFolders(projectRoot)) {
    const threads = (await readThreadIndexTailAt(join(folder.root, "threads", "index.jsonl")))
      .slice(-THREADS_SHOWN)
      .reverse()
      .map((record) => ({
        id: record.id,
        ts: record.ts,
        from: record.from.title,
        to: record.to.title,
        kind: record.kind,
        ...(record.status !== undefined ? { status: record.status } : {}),
        text: record.text.length > TEXT_MAX ? `${record.text.slice(0, TEXT_MAX)}…` : record.text,
      }));
    const deviceId = folder.info?.deviceId;
    const ops = audit
      .filter(
        (entry) =>
          entry.side === "host" &&
          entry.projectId === projectId &&
          (deviceId === undefined || entry.deviceId === deviceId),
      )
      .slice(-OPS_SHOWN)
      .reverse()
      .map((entry) => ({
        at: entry.at,
        op: entry.op,
        ok: entry.ok,
        ...(entry.command !== undefined ? { command: entry.command } : {}),
        ...(entry.path !== undefined ? { path: entry.path } : {}),
        ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
        ...(entry.error !== undefined ? { error: entry.error } : {}),
        ...(entry.by !== undefined ? { by: entry.by } : {}),
        ...(entry.windowTitle !== undefined ? { windowTitle: entry.windowTitle } : {}),
      }));
    folders.push({
      folder: folder.folder,
      deviceName: folder.info?.deviceName ?? folder.folder,
      ...(deviceId !== undefined ? { deviceId } : {}),
      ...(folder.info !== undefined ? { lastSyncAt: folder.info.lastSyncAt } : {}),
      tasks: await readTasks(folder.root),
      notes: (await listOwnerNotes(folder.root)).slice(-50).reverse(),
      threads,
      ops,
    });
  }
  return { folders };
}
