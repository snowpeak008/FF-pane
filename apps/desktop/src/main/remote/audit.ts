/**
 * 远程主机：审计日志（R2.6）。两端各记一份，一行一条 JSON，超过 1 MB 换新文件（留一份旧的）。
 * B 记每个收到的请求；A 记每次发出的远程调用。命令原文要记（这是审计的意义），文件内容不记。
 */

import { appendFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { remoteDir } from "./identity";

export const AUDIT_LOG_MAX_BYTES = 1024 * 1024;
export const AUDIT_VIEW_MAX = 300;
const COMMAND_LOG_MAX = 2000;

export interface AuditEntry {
  readonly at: number;
  /** B 端：收到的；A 端：发出的。 */
  readonly side: "host" | "client";
  /** 对方设备（B 端是 A 的设备 ID，A 端是 B 的）。 */
  readonly deviceId?: string;
  readonly deviceName?: string;
  readonly windowId?: string;
  readonly windowTitle?: string;
  /** 谁敲的：远程（A 的窗口）还是 B 的主人自己。 */
  readonly by?: "remote" | "owner";
  readonly projectId?: string;
  readonly op: string;
  readonly command?: string;
  readonly path?: string;
  readonly bytes?: number;
  readonly exitCode?: number;
  readonly ok: boolean;
  readonly error?: string;
}

export function auditFile(globalRoot: string): string {
  return join(remoteDir(globalRoot), "audit.log");
}

export type AuditLogger = (entry: AuditEntry) => Promise<void>;

export function createAuditLogger(file: string): AuditLogger {
  let queue: Promise<void> = Promise.resolve();
  return (entry) => {
    const clean: AuditEntry = {
      ...entry,
      ...(entry.command !== undefined ? { command: entry.command.slice(0, COMMAND_LOG_MAX) } : {}),
    };
    const run = async (): Promise<void> => {
      await mkdir(dirname(file), { recursive: true });
      try {
        if ((await stat(file)).size > AUDIT_LOG_MAX_BYTES) {
          await rm(`${file}.1`, { force: true });
          await rename(file, `${file}.1`);
        }
      } catch {
        // 文件还不存在
      }
      await appendFile(file, `${JSON.stringify(clean)}\n`, "utf8");
    };
    queue = queue.then(run, run).catch(() => undefined);
    return queue;
  };
}

/** 最近的若干条，新的在前，坏行跳过。 */
export async function readAuditEntries(
  file: string,
  max = AUDIT_VIEW_MAX,
): Promise<readonly AuditEntry[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return [];
  }
  const out: AuditEntry[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0 && out.length < max; i -= 1) {
    const line = lines[i];
    if (line === undefined || line.trim() === "") {
      continue;
    }
    try {
      const raw = JSON.parse(line) as Partial<AuditEntry>;
      if (typeof raw.at === "number" && typeof raw.op === "string" && typeof raw.ok === "boolean") {
        out.push(raw as AuditEntry);
      }
    } catch {
      // 坏行跳过
    }
  }
  return out;
}

export async function clearAuditLog(file: string): Promise<void> {
  await rm(file, { force: true });
  await rm(`${file}.1`, { force: true });
}
