/**
 * 远程主机：B 端的文件读、写、列（R2.4）。由 B 的 FF-pane 自己执行（不经命令会话）。
 *
 * 除了「全放开」，路径解析后必须在项目目录里：先按项目目录解析相对路径，
 * 再跟随链接（已存在的最近一级）比较，`..`、绝对路径、链接都出不去。
 */

import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { REMOTE_FILE_MAX_BYTES } from "./protocol";

const LIST_MAX = 500;

export class RemotePathError extends Error {}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(sep));
}

/** 已存在的最近一级的真实路径，再接上还不存在的部分。 */
async function realTarget(path: string): Promise<string> {
  let current = path;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return rest.length === 0 ? real : resolve(real, ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return path;
      }
      rest.push(current.slice(parent.length).replace(/^[\\/]+/, ""));
      current = parent;
    }
  }
}

/** 把对方给的路径解析成本机路径；不许出项目时出去了就抛错。 */
export async function resolveRemotePath(
  projectRoot: string,
  given: string,
  allowOutside: boolean,
): Promise<string> {
  const target = resolve(projectRoot, given);
  if (allowOutside) {
    return target;
  }
  const rootReal = await realpath(projectRoot).catch(() => resolve(projectRoot));
  const real = await realTarget(target);
  if (!inside(rootReal, real) || !inside(resolve(projectRoot), target)) {
    throw new RemotePathError(`路径不在项目里：${given}`);
  }
  return target;
}

export interface ReadResult {
  readonly path: string;
  readonly size: number;
  readonly encoding: "utf8" | "base64";
  readonly content: string;
  /** 读到的样子（§15.2）。 */
  readonly sha256: string;
}

export async function readRemoteFile(path: string): Promise<ReadResult> {
  const info = await stat(path);
  if (!info.isFile()) {
    throw new RemotePathError("不是文件");
  }
  if (info.size > REMOTE_FILE_MAX_BYTES) {
    throw new RemotePathError(`文件太大（${info.size} 字节），最多 ${REMOTE_FILE_MAX_BYTES} 字节`);
  }
  const data = await readFile(path);
  const text = data.toString("utf8");
  // 读到的样子（§15.2：写的时候带上，读过以后被人改了就拒绝）
  const sha256 = sha256Of(data);
  // 能按 UTF-8 原样还原的当文本，否则给 base64
  if (Buffer.from(text, "utf8").equals(data) && !text.includes("\u0000")) {
    return { path, size: info.size, encoding: "utf8", content: text, sha256 };
  }
  return { path, size: info.size, encoding: "base64", content: data.toString("base64"), sha256 };
}

export function sha256Of(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** 文件现在的样子；不存在回 undefined。 */
export async function currentSha256(path: string): Promise<string | undefined> {
  try {
    return sha256Of(await readFile(path));
  } catch {
    return undefined;
  }
}

export async function writeRemoteFile(
  path: string,
  content: Buffer,
): Promise<{ readonly bytes: number }> {
  if (content.length > REMOTE_FILE_MAX_BYTES) {
    throw new RemotePathError("文件太大");
  }
  try {
    if ((await lstat(path)).isDirectory()) {
      throw new RemotePathError("这是个目录");
    }
  } catch (error) {
    if (error instanceof RemotePathError) {
      throw error;
    }
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  return { bytes: content.length };
}

export interface ListEntry {
  readonly name: string;
  readonly type: "file" | "dir" | "other";
  readonly size?: number;
}

export async function listRemoteDir(
  path: string,
): Promise<{ readonly entries: readonly ListEntry[]; readonly truncated: boolean }> {
  const items = await readdir(path, { withFileTypes: true });
  items.sort((a, b) =>
    a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1,
  );
  const entries: ListEntry[] = [];
  for (const item of items.slice(0, LIST_MAX)) {
    if (item.isDirectory()) {
      entries.push({ name: item.name, type: "dir" });
    } else if (item.isFile()) {
      const size = await stat(resolve(path, item.name)).then(
        (s) => s.size,
        () => undefined,
      );
      entries.push({ name: item.name, type: "file", ...(size !== undefined ? { size } : {}) });
    } else {
      entries.push({ name: item.name, type: "other" });
    }
  }
  return { entries, truncated: items.length > LIST_MAX };
}
