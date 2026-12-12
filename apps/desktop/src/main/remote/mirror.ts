/**
 * 远程主机：A 上留一份 B 项目源码的只读镜像（七-2 第 4 步，docs/远程多平台与联机方式计划.md §6.3、§4.5）。
 *
 * - B 的主人给这台 A 开了「存代码」才有；关掉时 A 上的镜像整个删掉。
 * - 按 .gitignore 排除（根目录和子目录的都认），另外总是不要 .git、.ffpane 和 Unity 的 Library、Temp 这些；
 *   单个文件太大的不要（镜像是给 AI 读代码、搜代码的，不是备份）。
 * - A 定时问 B 要清单（路径、大小、修改时间），和本机记的比，只取变了的，B 上没了的删掉。
 * - 镜像放在 A 的 FF-pane 数据目录里，不在项目里：执行者的写入规则只放行项目，写不到这里；
 *   文件还设成只读，全放开的窗口也不会顺手改。
 */

import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { writeTextAtomic } from "@ff-pane/storage";
import type { RemoteRequest, RemoteResponse } from "./protocol";

// ---------- .gitignore ----------

interface IgnoreRule {
  /** 规则所在的目录（相对项目根，"" 是根）。 */
  readonly base: string;
  readonly regex: RegExp;
  readonly negate: boolean;
  readonly dirOnly: boolean;
}

function globToRegex(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // ** ：任意多层（含零层）
        const slashAfter = glob[i + 2] === "/";
        out += slashAfter ? "(?:.*/)?" : ".*";
        i += slashAfter ? 2 : 1;
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end < 0) {
        out += "\\[";
      } else {
        const body = glob
          .slice(i + 1, end)
          .replace(/^!/, "^")
          .replace(/\\/g, "\\\\");
        out += `[${body}]`;
        i = end;
      }
    } else if (c === "\\" && i + 1 < glob.length) {
      out += `\\${glob[i + 1]}`;
      i += 1;
    } else {
      out += c.replace(/[.+^${}()|]/g, "\\$&");
    }
  }
  return out;
}

/** 读一份 .gitignore 的内容（base 是它所在的目录，相对项目根）。 */
export function parseGitignore(text: string, base: string): readonly IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.replace(/(?<!\\)\s+$/, "");
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (line === "") {
      continue;
    }
    // 中间（或开头）有斜杠：相对 .gitignore 所在目录；没有：哪一层都算
    const anchored = line.includes("/");
    const glob = line.replace(/^\//, "");
    const body = globToRegex(glob);
    const regex = new RegExp(anchored ? `^${body}(?:/.*)?$` : `^(?:.*/)?${body}(?:/.*)?$`);
    rules.push({ base, regex, negate, dirOnly });
  }
  return rules;
}

/** 这个路径（相对项目根，/ 分隔）被规则排除了没有。后面的规则说了算（和 git 一样）。 */
export function ignoredBy(rules: readonly IgnoreRule[], path: string, isDir: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.base !== "" && !path.startsWith(`${rule.base}/`)) {
      continue;
    }
    if (rule.dirOnly && !isDir) {
      // 目录规则：文件本身不算，但它在被排除的目录里的情况在遍历目录时就跳过了
      continue;
    }
    const rel = rule.base === "" ? path : path.slice(rule.base.length + 1);
    if (rule.regex.test(rel)) {
      ignored = !rule.negate;
    }
  }
  return ignored;
}

/** 不管 .gitignore 写没写，镜像里都不要的（§6.3：Unity 的 Library、Temp 不同步）。 */
export const MIRROR_ALWAYS_SKIP = [
  ".git",
  ".ffpane",
  "node_modules",
  "Library",
  "Temp",
  "Obj",
  "obj",
  "Logs",
  "UserSettings",
  "Build",
  "Builds",
  ".vs",
];
/** 单个文件超过这么大的不进镜像。 */
export const MIRROR_FILE_MAX = 5 * 1024 * 1024;
export const MIRROR_FILES_MAX = 50_000;

export interface MirrorEntry {
  readonly path: string;
  readonly size: number;
  readonly mtime: number;
}

/** B 端：项目里要进镜像的文件清单。 */
export async function mirrorManifest(projectRoot: string): Promise<{
  readonly files: readonly MirrorEntry[];
  readonly skipped: number;
  readonly truncated: boolean;
}> {
  const root = resolve(projectRoot);
  const files: MirrorEntry[] = [];
  let skipped = 0;
  let truncated = false;
  const walk = async (dir: string, rel: string, rules: readonly IgnoreRule[]): Promise<void> => {
    let names: string[];
    try {
      names = (await readdir(dir)).sort();
    } catch {
      return;
    }
    let here = rules;
    if (names.includes(".gitignore")) {
      const text = await readFile(join(dir, ".gitignore"), "utf8").catch(() => "");
      here = [...rules, ...parseGitignore(text, rel)];
    }
    for (const name of names) {
      if (files.length >= MIRROR_FILES_MAX) {
        truncated = true;
        return;
      }
      const childRel = rel === "" ? name : `${rel}/${name}`;
      if (rel === "" ? MIRROR_ALWAYS_SKIP.includes(name) : name === ".git" || name === ".ffpane") {
        continue;
      }
      const full = join(dir, name);
      const info = await lstat(full).catch(() => undefined);
      if (info === undefined || info.isSymbolicLink()) {
        continue;
      }
      if (info.isDirectory()) {
        if (!ignoredBy(here, childRel, true)) {
          await walk(full, childRel, here);
        }
      } else if (info.isFile() && !ignoredBy(here, childRel, false)) {
        if (info.size > MIRROR_FILE_MAX) {
          skipped += 1;
          continue;
        }
        files.push({ path: childRel, size: info.size, mtime: Math.round(info.mtimeMs) });
      }
    }
  };
  await walk(root, "", []);
  return { files, skipped, truncated };
}

/** B 端：清单里的一个文件能不能读（防止拿镜像去读清单外的东西）。 */
export async function mirrorReadable(
  projectRoot: string,
  path: string,
): Promise<string | undefined> {
  if (path.includes("\\") || path.split("/").some((p) => p === "" || p === "." || p === "..")) {
    return undefined;
  }
  const root = resolve(projectRoot);
  const full = resolve(root, ...path.split("/"));
  const rel = relative(root, full);
  if (rel.startsWith("..") || rel === "") {
    return undefined;
  }
  const parts = rel.split(sep);
  if (
    MIRROR_ALWAYS_SKIP.includes(parts[0] as string) ||
    parts.includes(".git") ||
    parts.includes(".ffpane")
  ) {
    return undefined;
  }
  const info = await lstat(full).catch(() => undefined);
  if (info === undefined || !info.isFile() || info.size > MIRROR_FILE_MAX) {
    return undefined;
  }
  return full;
}

// ---------- A 端：同步 ----------

export interface MirrorTarget {
  readonly workspaceId: string;
  readonly label: string;
  readonly deviceId: string;
  readonly remoteProjectId: string;
  /** 对方给本机开了「存代码」没有（undefined：还不知道）。 */
  readonly allowed: boolean | undefined;
}

export interface MirrorStatus {
  readonly workspaceId: string;
  readonly dir: string;
  readonly lastSyncAt?: number;
  readonly files: number;
  readonly skipped: number;
  readonly error?: string;
}

interface Manifest {
  readonly lastSyncAt?: number;
  readonly files: Readonly<Record<string, string>>;
  readonly skipped: number;
}

const READ_CHUNK = 1024 * 1024;

function signature(entry: MirrorEntry): string {
  return `${entry.size}|${entry.mtime}`;
}

export function mirrorDirName(
  target: Pick<MirrorTarget, "label" | "deviceId" | "remoteProjectId">,
): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40);
  return `${clean(target.label)}-${clean(target.deviceId).slice(0, 8)}-${clean(target.remoteProjectId).slice(0, 8)}`;
}

export interface MirrorSyncerDeps {
  readonly root: string;
  readonly targets: () => Promise<readonly MirrorTarget[]>;
  readonly request: (
    deviceId: string,
    request: RemoteRequest,
    timeoutMs?: number,
  ) => Promise<RemoteResponse>;
  readonly now: () => number;
  readonly onChanged?: () => void;
  readonly log?: (message: string) => void;
}

async function writable(path: string): Promise<void> {
  await chmod(path, 0o644).catch(() => undefined);
}

export class MirrorSyncer {
  /** 一轮一轮排着跑（定时的、对方改了开关时的、测试里手动的不会撞在一起，也不会被跳过）。 */
  private queue: Promise<void> = Promise.resolve();
  private readonly errors = new Map<string, string>();

  constructor(private readonly deps: MirrorSyncerDeps) {}

  dirOf(target: Pick<MirrorTarget, "label" | "deviceId" | "remoteProjectId">): string {
    return join(this.deps.root, mirrorDirName(target));
  }

  private manifestFile(dir: string): string {
    return join(dir, ".ffpane-mirror.json");
  }

  private async readManifest(dir: string): Promise<Manifest | undefined> {
    try {
      return JSON.parse(await readFile(this.manifestFile(dir), "utf8")) as Manifest;
    } catch {
      return undefined;
    }
  }

  async status(target: MirrorTarget): Promise<MirrorStatus | undefined> {
    const dir = this.dirOf(target);
    const manifest = await this.readManifest(dir);
    if (manifest === undefined) {
      return undefined;
    }
    const error = this.errors.get(target.workspaceId);
    return {
      workspaceId: target.workspaceId,
      dir,
      ...(manifest.lastSyncAt !== undefined ? { lastSyncAt: manifest.lastSyncAt } : {}),
      files: Object.keys(manifest.files).length,
      skipped: manifest.skipped,
      ...(error !== undefined ? { error } : {}),
    };
  }

  /** 对方关了「存代码」（或者工作区没了）：本机的镜像整个删掉。 */
  async remove(
    target: Pick<MirrorTarget, "label" | "deviceId" | "remoteProjectId">,
  ): Promise<void> {
    const dir = this.dirOf(target);
    if ((await stat(dir).catch(() => undefined)) === undefined) {
      return;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    this.deps.onChanged?.();
  }

  /** 同步一轮（正在同步就排在它后面）。 */
  tick(): Promise<void> {
    const run = (): Promise<void> => this.round();
    this.queue = this.queue.then(run).catch((error: unknown) => {
      this.deps.log?.(
        `代码镜像同步出错：${error instanceof Error ? error.message : String(error)}`,
      );
    });
    return this.queue;
  }

  private async round(): Promise<void> {
    const targets = await this.deps.targets();
    const keep = new Set(targets.map((t) => mirrorDirName(t)));
    // 工作区删了的镜像也删掉
    for (const name of await readdir(this.deps.root).catch(() => [] as string[])) {
      if (!keep.has(name)) {
        await rm(join(this.deps.root, name), { recursive: true, force: true, maxRetries: 3 });
      }
    }
    for (const target of targets) {
      if (target.allowed === false) {
        await this.remove(target);
        continue;
      }
      if (target.allowed === undefined) {
        continue;
      }
      await this.syncOne(target).catch((error: unknown) => {
        this.errors.set(target.workspaceId, error instanceof Error ? error.message : String(error));
      });
    }
  }

  private async syncOne(target: MirrorTarget): Promise<void> {
    const dir = this.dirOf(target);
    const caller = { permission: "read-only" as const, windowTitle: "代码镜像" };
    const listed = await this.deps.request(
      target.deviceId,
      { op: "mirror.list", projectId: target.remoteProjectId, caller },
      120_000,
    );
    if (!listed.ok) {
      if (listed.code === "denied") {
        // B 关了「存代码」：镜像整个删掉（§4.5）
        await this.remove(target);
        this.errors.delete(target.workspaceId);
        return;
      }
      this.errors.set(target.workspaceId, listed.error);
      return;
    }
    const files = (Array.isArray(listed["files"]) ? listed["files"] : []) as MirrorEntry[];
    const before = (await this.readManifest(dir))?.files ?? {};
    const next: Record<string, string> = {};
    await mkdir(dir, { recursive: true });
    let changed = false;
    for (const entry of files) {
      const local = resolve(dir, ...entry.path.split("/"));
      const rel = relative(dir, local);
      if (rel.startsWith("..") || rel === "" || entry.path.includes("\\")) {
        continue;
      }
      if (before[entry.path] === signature(entry)) {
        next[entry.path] = signature(entry);
        continue;
      }
      const data = await this.fetchFile(target, entry);
      if (data === undefined) {
        continue;
      }
      await mkdir(dirname(local), { recursive: true });
      await writable(local);
      const tmp = `${local}.ffpane-tmp`;
      await writeFile(tmp, data);
      await rename(tmp, local);
      // 只读：全放开的窗口也不会顺手改了镜像
      await chmod(local, 0o444).catch(() => undefined);
      next[entry.path] = signature(entry);
      changed = true;
    }
    for (const path of Object.keys(before)) {
      if (next[path] === undefined && files.every((f) => f.path !== path)) {
        const local = resolve(dir, ...path.split("/"));
        await writable(local);
        await rm(local, { force: true });
        changed = true;
      }
    }
    await writeTextAtomic(
      this.manifestFile(dir),
      `${JSON.stringify({ lastSyncAt: this.deps.now(), files: next, skipped: Number(listed["skipped"] ?? 0) })}\n`,
    );
    this.errors.delete(target.workspaceId);
    if (changed) {
      this.deps.onChanged?.();
    }
  }

  private async fetchFile(target: MirrorTarget, entry: MirrorEntry): Promise<Buffer | undefined> {
    const parts: Buffer[] = [];
    let offset = 0;
    do {
      const response = await this.deps.request(
        target.deviceId,
        {
          op: "mirror.read",
          projectId: target.remoteProjectId,
          path: entry.path,
          offset,
          length: Math.max(1, Math.min(READ_CHUNK, entry.size - offset)),
          caller: { permission: "read-only", windowTitle: "代码镜像" },
        },
        120_000,
      );
      if (!response.ok) {
        return undefined;
      }
      const data = Buffer.from(String(response["dataBase64"] ?? ""), "base64");
      if (createHash("sha256").update(data).digest("hex") !== response["sha256"]) {
        return undefined;
      }
      if (response["size"] !== entry.size) {
        // 取的时候变了：下一轮再取
        return undefined;
      }
      parts.push(data);
      offset += data.length;
      if (data.length === 0) {
        break;
      }
    } while (offset < entry.size);
    const whole = Buffer.concat(parts);
    return whole.length === entry.size ? whole : undefined;
  }
}
