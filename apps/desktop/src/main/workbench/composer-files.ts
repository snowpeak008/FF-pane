/**
 * 独立输入框里粘贴的截图：存到 `<项目根>/.ffpane/composer/`，发送时把路径写进正文。
 * 拖进来的已有文件只引用原路径，不经过这里。超过 30 天的在下次存图时清掉。
 */

import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const COMPOSER_FILES_SUBDIR = "composer";
export const COMPOSER_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const COMPOSER_FILE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

const EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};
/** 只清自己起的名字，别人放进来的不动。 */
const OWN_NAME = /^paste-\d{13}-[0-9a-f]{6}\.(png|jpg|webp|gif)$/;

export async function saveComposerImage(
  projectRoot: string,
  mime: string,
  data: Uint8Array,
  now: number,
): Promise<string> {
  const extension = EXTENSIONS[mime];
  if (extension === undefined) {
    throw new Error("只支持 PNG、JPG、WebP、GIF 图片。");
  }
  if (data.byteLength === 0 || data.byteLength > COMPOSER_IMAGE_MAX_BYTES) {
    throw new Error("图片是空的，或者超过 20 MB。");
  }
  const dir = join(resolve(projectRoot), ".ffpane", COMPOSER_FILES_SUBDIR);
  await mkdir(dir, { recursive: true });
  // 目录被换成符号链接或 junction 时不写。
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("项目的 .ffpane/composer 不是普通目录，没有存图。");
  }
  await pruneComposerFiles(dir, now);
  const file = join(dir, `paste-${now}-${randomBytes(3).toString("hex")}.${extension}`);
  await writeFile(file, data, { flag: "wx" });
  return file;
}

export async function pruneComposerFiles(dir: string, now: number): Promise<void> {
  for (const name of await readdir(dir)) {
    if (!OWN_NAME.test(name) || now - Number(name.slice(6, 19)) < COMPOSER_FILE_KEEP_MS) {
      continue;
    }
    await unlink(join(dir, name)).catch(() => undefined);
  }
}

/** 上次没发完的排队（重开软件后放回输入框上方，不自动发）。只留还在的窗口。 */
export async function readComposerQueue(
  file: string,
  windowIds: readonly string[],
): Promise<Record<string, readonly string[]>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch {
    // 没有这个文件，或者写坏了：当作没有排队。
    return {};
  }
  const out: Record<string, readonly string[]> = {};
  if (typeof parsed !== "object" || parsed === null) {
    return out;
  }
  for (const windowId of windowIds) {
    const texts = (parsed as Record<string, unknown>)[windowId];
    if (Array.isArray(texts)) {
      out[windowId] = texts.filter((text): text is string => typeof text === "string");
    }
  }
  return out;
}
