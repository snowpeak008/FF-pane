/**
 * 截窗口给 AI 看（十二，docs/远程多平台与联机方式计划.md §9.4、§23）。
 *
 * B 的主人在做法里写死「截哪个窗口」（标题里包含的字，比如 Unity 编辑器的「- Unity」）；A 的 AI 只能按做法的名字要，
 * B 只截标题对得上的那一个窗口，回一张图。不截整个屏幕，也不截 FF-pane 自己的窗口。
 * - 对得上的窗口没有：Unity 没开或者最小化了；有好几个：要 B 的主人把标题写得更具体（不把别的窗口标题告诉 A）。
 * - Mac 要「屏幕录制」权限；Linux Wayland 截不了指定窗口（系统每次要人选），直接说做不了。
 * 只在主进程里用（要 Electron）；挑窗口、压图大小的规则是纯函数，单测在 tests/remote-window-capture.test.ts。
 */

import { BrowserWindow, desktopCapturer, nativeImage, systemPreferences } from "electron";
import type { RemoteErrorCode } from "./protocol";

/** 截图的长边最多多少像素（给模型看够了，也不会太大）。 */
export const WINDOW_SHOT_MAX_EDGE = 1568;
/** 截图最多多大（编码后的字节）；超过就降质量、再缩小。 */
export const WINDOW_SHOT_MAX_BYTES = 3 * 1024 * 1024;

export interface WindowShot {
  /** base64。 */
  readonly data: string;
  readonly mimeType: "image/jpeg" | "image/png";
  readonly width: number;
  readonly height: number;
  /** 截到的窗口的标题。 */
  readonly title: string;
}

export type WindowCaptureResult =
  | { readonly ok: true; readonly shot: WindowShot }
  | { readonly ok: false; readonly code: RemoteErrorCode; readonly error: string };

/** 按做法里写的「标题里包含的字」截一个窗口。 */
export type CaptureWindow = (titleContains: string) => Promise<WindowCaptureResult>;

export interface WindowSource {
  readonly id: string;
  readonly name: string;
}

/**
 * 挑窗口：标题里包含 pattern（不分大小写）、不是 FF-pane 自己的窗口；正好一个才算。
 * 好几个对得上时只回个数，不把别的窗口的标题告诉 A。
 */
export function pickWindow(
  sources: readonly WindowSource[],
  pattern: string,
  exclude: ReadonlySet<string>,
):
  | { readonly ok: true; readonly source: WindowSource }
  | { readonly ok: false; readonly matches: number } {
  const want = pattern.trim().toLowerCase();
  if (want === "") {
    return { ok: false, matches: 0 };
  }
  const found = sources.filter((s) => !exclude.has(s.id) && s.name.toLowerCase().includes(want));
  const only = found[0];
  return found.length === 1 && only !== undefined
    ? { ok: true, source: only }
    : { ok: false, matches: found.length };
}

export function notFoundText(pattern: string, matches: number): string {
  return matches === 0
    ? `B 上没有标题里有「${pattern}」的窗口（程序没开、窗口最小化了，或者标题变了）。先按做法把程序跑起来，等窗口出来再截；还是不行就汇报给管理者`
    : `B 上标题里有「${pattern}」的窗口有 ${matches} 个，不知道截哪个：要 B 的主人在做法里把「截窗口」写得更具体（比如加上项目名）。汇报给管理者`;
}

/** 编码一张图：先 JPEG 85，太大降到 60，还太大缩一半再来（最多缩三次）。 */
export function encodeWithinLimit<T>(
  image: T,
  ops: {
    readonly jpeg: (image: T, quality: number) => Buffer;
    readonly half: (image: T) => T;
  },
  maxBytes: number = WINDOW_SHOT_MAX_BYTES,
): { readonly image: T; readonly bytes: Buffer } | undefined {
  let current = image;
  for (let round = 0; round < 4; round += 1) {
    for (const quality of [85, 60]) {
      const bytes = ops.jpeg(current, quality);
      if (bytes.length <= maxBytes) {
        return { image: current, bytes };
      }
    }
    current = ops.half(current);
  }
  return undefined;
}

export interface WindowCaptureOptions {
  /** e2e：假的窗口（不截开发机上真的窗口）。 */
  readonly fake: boolean;
}

/** e2e 里的假窗口：一个像 Unity 编辑器，一个像 Unity Hub（模板的「- Unity」只对得上前一个）。 */
export const FAKE_WINDOWS: readonly WindowSource[] = [
  {
    id: "window:fake:1",
    name: "SampleScene - FakeGame - Windows, Mac, Linux - Unity 2022.3.10f1 <DX11>",
  },
  { id: "window:fake:2", name: "Unity Hub 3.8.0" },
  { id: "window:fake:3", name: "记事本" },
];

export function createWindowCapture(options: WindowCaptureOptions): CaptureWindow {
  if (options.fake) {
    return async (pattern) => {
      const picked = pickWindow(FAKE_WINDOWS, pattern, new Set());
      if (!picked.ok) {
        return { ok: false, code: "not-found", error: notFoundText(pattern, picked.matches) };
      }
      // 一张 64×40 的纯色小图（BGRA），够 e2e 认出是图
      const width = 64;
      const height = 40;
      const pixels = Buffer.alloc(width * height * 4);
      for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = 0x40;
        pixels[i + 1] = 0x80;
        pixels[i + 2] = 0xc0;
        pixels[i + 3] = 0xff;
      }
      const image = nativeImage.createFromBitmap(pixels, { width, height });
      return {
        ok: true,
        shot: {
          data: image.toPNG().toString("base64"),
          mimeType: "image/png",
          width,
          height,
          title: picked.source.name,
        },
      };
    };
  }
  return async (pattern) => {
    if (process.platform === "linux" && process.env["XDG_SESSION_TYPE"] === "wayland") {
      return {
        ok: false,
        code: "unsupported",
        error:
          "B 是 Linux 的 Wayland 桌面：截不了指定的窗口（系统每次都要人选）。要截窗口，B 的主人登录时得换成 X11 会话。汇报给管理者",
      };
    }
    if (
      process.platform === "darwin" &&
      systemPreferences.getMediaAccessStatus("screen") !== "granted"
    ) {
      return {
        ok: false,
        code: "denied",
        error:
          "B 的 Mac 没给 FF-pane 开「屏幕录制」权限，截不了窗口：要 B 的主人在系统设置 → 隐私与安全性 → 屏幕录制里打开，再重开 FF-pane。汇报给管理者",
      };
    }
    let sources: Electron.DesktopCapturerSource[];
    try {
      sources = await desktopCapturer.getSources({
        types: ["window"],
        thumbnailSize: { width: WINDOW_SHOT_MAX_EDGE, height: WINDOW_SHOT_MAX_EDGE },
        fetchWindowIcons: false,
      });
    } catch (error) {
      return {
        ok: false,
        code: "failed",
        error: `B 上截窗口出错：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const own = new Set(
      BrowserWindow.getAllWindows()
        .filter((w) => !w.isDestroyed())
        .map((w) => w.getMediaSourceId()),
    );
    const picked = pickWindow(sources, pattern, own);
    if (!picked.ok) {
      return { ok: false, code: "not-found", error: notFoundText(pattern, picked.matches) };
    }
    const source = sources.find((s) => s.id === picked.source.id);
    const thumbnail = source?.thumbnail;
    if (thumbnail === undefined || thumbnail.isEmpty()) {
      return {
        ok: false,
        code: "not-found",
        error: `截到的「${picked.source.name}」是空的（窗口可能最小化了）。等窗口显示出来再截`,
      };
    }
    const encoded = encodeWithinLimit(thumbnail, {
      jpeg: (image, quality) => image.toJPEG(quality),
      half: (image) => {
        const size = image.getSize();
        return image.resize({
          width: Math.max(1, Math.round(size.width / 2)),
          height: Math.max(1, Math.round(size.height / 2)),
        });
      },
    });
    if (encoded === undefined) {
      return { ok: false, code: "too-large", error: "截图压不到 3 MB 以内" };
    }
    const size = encoded.image.getSize();
    return {
      ok: true,
      shot: {
        data: encoded.bytes.toString("base64"),
        mimeType: "image/jpeg",
        width: size.width,
        height: size.height,
        title: picked.source.name,
      },
    };
  };
}
