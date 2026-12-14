/**
 * 远程桌面 B 端：截屏、编码（十第 2 步，docs/远程多平台与联机方式计划.md §14.2、§14.3、§21）。
 *
 * 每个来看的 A 开一个隐藏的小窗口（desktop-capture.html），在里面截屏、编码；这里把编好的帧写进画面通道。
 * - A 说正在操作 / 看得见 / 看不见，按 qualityFor 换算成帧数、大小、码率告诉小窗口；看不见时它停截屏、停编码。
 * - 画面通道写不进去了（网慢、积压）：先让小窗口停编，通了再接着（第一帧是关键帧）；堵着的时候来的帧直接丢。
 * - A 要关键帧、换屏，照着做。
 * 只在主进程里用（要 Electron）。
 */

import { BrowserWindow, desktopCapturer, ipcMain } from "electron";
import type { DesktopHostDeps } from "./desktop-host";
import {
  type DesktopQuality,
  encodeFrameMessage,
  encodeJsonMessage,
  parseVideoControl,
  qualityFor,
} from "./desktop-protocol";

export interface DesktopCaptureOptions {
  /** desktop 的 preload（out/preload/desktop.cjs）。 */
  readonly preload: string;
  /** 开发时给网址，打包后给文件。 */
  readonly page: { readonly url?: string; readonly file?: string };
  /** e2e：假画面，不截真屏幕。 */
  readonly fake: boolean;
  readonly log: (message: string) => void;
}

interface CaptureSink {
  chunk(payload: { key: boolean; timestamp: number; data: ArrayBuffer }): void;
  config(payload: { codec: string; width: number; height: number }): void;
  error(message: string): void;
}

const FAKE_SCREEN = { id: "fake:1", name: "Fake screen" };

export interface DesktopCapture {
  readonly screens: NonNullable<DesktopHostDeps["screens"]>;
  readonly attachVideo: NonNullable<DesktopHostDeps["attachVideo"]>;
  /** 这台 A 现在在看哪块屏（截屏来源的编号、对应的显示器编号）。 */
  screenOf(deviceId: string): { readonly id: string; readonly displayId?: string } | undefined;
}

export function createDesktopCapture(options: DesktopCaptureOptions): DesktopCapture {
  const sinks = new Map<number, CaptureSink>();
  /** 截屏来源编号 → 显示器编号（键鼠要换到那块屏上）。 */
  const displayOf = new Map<string, string>();
  /** 每台 A 在看的屏。 */
  const watching = new Map<string, string>();
  ipcMain.on("desktop:capture-chunk", (event, payload) => {
    sinks.get(event.sender.id)?.chunk(payload as never);
  });
  ipcMain.on("desktop:capture-config", (event, payload) => {
    sinks.get(event.sender.id)?.config(payload as never);
  });
  ipcMain.on("desktop:capture-error", (event, payload) => {
    sinks.get(event.sender.id)?.error(String(payload).slice(0, 500));
  });

  const screens = async (): Promise<readonly { readonly id: string; readonly name: string }[]> => {
    if (options.fake) {
      return [FAKE_SCREEN];
    }
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: 0, height: 0 },
    });
    for (const s of sources) {
      if (s.display_id !== "") {
        displayOf.set(s.id, s.display_id);
      }
    }
    return sources.map((s) => ({ id: s.id, name: s.name }));
  };

  return {
    screens,
    screenOf: (deviceId) => {
      const id = watching.get(deviceId);
      if (id === undefined) {
        return undefined;
      }
      const displayId = displayOf.get(id);
      return displayId !== undefined ? { id, displayId } : { id };
    },
    attachVideo: (session) => {
      let stopped = false;
      let window: BrowserWindow | undefined;
      let quality: DesktopQuality = qualityFor("visible");
      let writable = true;
      const channel = session.channel;

      const send = (extra: Record<string, unknown> = {}): void => {
        if (window !== undefined && !window.isDestroyed()) {
          window.webContents.send("desktop:capture-control", { ...quality, ...extra });
        }
      };
      const onDrain = (): void => {
        writable = true;
        send({ paused: false });
      };
      const sink: CaptureSink = {
        chunk: (payload) => {
          if (!writable) {
            return;
          }
          const ok = channel.write(
            encodeFrameMessage({
              key: payload.key,
              timestamp: payload.timestamp,
              data: new Uint8Array(payload.data),
            }),
          );
          if (!ok) {
            // 通道堵了：先停编，通了再接着
            writable = false;
            send({ paused: true });
            channel.once("drain", onDrain);
          }
        },
        config: (payload) => {
          channel.write(encodeJsonMessage({ type: "config", ...payload }));
        },
        error: (message) => {
          options.log(`远程桌面截屏出错：${message}`);
          channel.write(encodeJsonMessage({ type: "warning", error: message }));
        },
      };

      const open = async (screenId: string | undefined): Promise<void> => {
        const id = screenId ?? (await screens())[0]?.id;
        if (stopped) {
          return;
        }
        if (id === undefined) {
          channel.write(encodeJsonMessage({ type: "warning", error: "no screen" }));
          return;
        }
        watching.set(session.deviceId, id);
        if (window !== undefined && !window.isDestroyed()) {
          sinks.delete(window.webContents.id);
          window.destroy();
        }
        const created = new BrowserWindow({
          show: false,
          width: 320,
          height: 200,
          webPreferences: {
            preload: options.preload,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            // 隐藏窗口默认会被降频，截屏要按时跑
            backgroundThrottling: false,
          },
        });
        window = created;
        sinks.set(created.webContents.id, sink);
        created.webContents.once("did-finish-load", () => send());
        const query = { source: id, fake: options.fake ? "1" : "0" };
        if (options.page.url !== undefined) {
          await created.loadURL(`${options.page.url}?${new URLSearchParams(query).toString()}`);
        } else if (options.page.file !== undefined) {
          await created.loadFile(options.page.file, { query });
        }
        channel.write(encodeJsonMessage({ type: "screen", screen: id }));
      };

      session.onControl((raw) => {
        const control = parseVideoControl(raw);
        if (control === undefined) {
          return;
        }
        if (control.type === "view") {
          quality = qualityFor(control.state, control.slow === true);
          send();
        } else if (control.type === "keyframe") {
          send({ keyframe: true });
        } else {
          void open(control.screen).catch((error: unknown) => {
            options.log(`远程桌面换屏没成功：${String(error)}`);
          });
        }
      });
      void open(session.screen).catch((error: unknown) => {
        options.log(`远程桌面截屏窗口没开起来：${String(error)}`);
      });

      return () => {
        stopped = true;
        watching.delete(session.deviceId);
        channel.removeListener("drain", onDrain as never);
        if (window !== undefined && !window.isDestroyed()) {
          sinks.delete(window.webContents.id);
          window.destroy();
        }
      };
    },
  };
}
