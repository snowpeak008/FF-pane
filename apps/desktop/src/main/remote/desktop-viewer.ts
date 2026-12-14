/**
 * 远程桌面 A 端：看远程桌面的窗口（十第 3 步，docs/远程多平台与联机方式计划.md §14.2、§21）。
 *
 * 每台 B 一个单独的系统窗口（能全屏），里面的小页面（desktop-view.html）用 WebCodecs 解码、画到画布上。
 * - 开窗口时开两条长通道（画面、键鼠）；画面通道上的消息原样转给小页面。
 * - 看的状态由这里按窗口的事件定：有焦点是「正在操作」（满帧），没焦点但开着是「看得见」（2 帧），
 *   最小化、藏起来是「看不见」（B 停截屏、停编码）。同一时间只有一个窗口有焦点，所以只有一台满帧。
 * - 关窗口马上关通道；小页面关掉时释放解码器。
 * - 同一台 B 再点一次，就把已经开着的窗口拿到前面，不开第二个。
 * 只在主进程里用（要 Electron）。界面上的字由这里给（小页面里不放中文）。
 */

import { BrowserWindow, ipcMain } from "electron";
import {
  DesktopMessageReader,
  type DesktopStreamKind,
  type DesktopViewState,
  JsonLineReader,
} from "./desktop-protocol";
import type { ClientChannel } from "./ssh2-lib";

export interface DesktopViewerOptions {
  readonly preload: string;
  readonly page: { readonly url?: string; readonly file?: string };
  /** 开一条长通道（RemoteService.openDesktopStream）。 */
  readonly openStream: (
    deviceId: string,
    kind: DesktopStreamKind,
    screen?: string,
  ) => Promise<ClientChannel>;
  readonly deviceName: (deviceId: string) => Promise<string>;
  readonly log: (message: string) => void;
  /** 本机剪贴板（十，§14.5：只同步文字，只在远程桌面开着时）。没给就不同步。 */
  readonly clipboard?: { read(): string | Promise<string>; write(text: string): void };
}

/** 剪贴板文字最长多少（和 B 那边一样）。 */
const CLIPBOARD_MAX_CHARS = 16_000;

/** 小页面上显示的字（中文写在主进程，小页面里不放）。 */
const LABELS = {
  connecting: "正在连接对方的桌面…",
  live: "",
  ended: "远程桌面断开了",
  fullscreen: "全屏",
  exitFullscreen: "退出全屏",
  screen: "屏幕",
  release: "按 Ctrl+Alt+Shift 把键盘还给本机",
  you: "你在操作",
  other: "{name} 在操作",
  nobody: "没人在操作，点画面就能操作",
  waiting: "已请求操作，等对方放手（对方 30 秒没动就交给你）",
  localBusy: "对方本机有人在操作，远程输入先停一下",
  noInput: "对方的电脑不能被远程操作（只能看）",
  request: "请求操作",
  giveBack: "交出操作",
};

interface ViewerEntry {
  readonly window: BrowserWindow;
  video?: ClientChannel;
  input?: ClientChannel;
  state: DesktopViewState;
}

export class DesktopViewers {
  private readonly entries = new Map<string, ViewerEntry>();
  private clipboardTimer: NodeJS.Timeout | undefined;
  /** 本机剪贴板上次看到的（变了才发；对方发来的写进去后也记在这里，免得又发回去）。 */
  private lastClipboard: string | undefined;

  constructor(private readonly options: DesktopViewerOptions) {
    ipcMain.on("desktop:view-ready", (event) => {
      const entry = this.byWebContents(event.sender.id);
      if (entry !== undefined) {
        void this.connect(entry[0], entry[1]);
      }
    });
    ipcMain.on("desktop:view-input", (event, payload) => {
      const entry = this.byWebContents(event.sender.id)?.[1];
      if (entry?.input !== undefined && typeof payload === "object" && payload !== null) {
        entry.input.write(`${JSON.stringify(payload)}\n`);
      }
    });
    ipcMain.on("desktop:view-control", (event, payload) => {
      const found = this.byWebContents(event.sender.id);
      if (found === undefined || typeof payload !== "object" || payload === null) {
        return;
      }
      const [, entry] = found;
      const control = payload as Record<string, unknown>;
      if (control["type"] === "keyframe") {
        entry.video?.write(`${JSON.stringify({ type: "keyframe" })}\n`);
      } else if (control["type"] === "screen" && typeof control["screen"] === "string") {
        entry.video?.write(`${JSON.stringify({ type: "screen", screen: control["screen"] })}\n`);
      } else if (control["type"] === "fullscreen") {
        entry.window.setFullScreen(!entry.window.isFullScreen());
      }
    });
  }

  private byWebContents(id: number): [string, ViewerEntry] | undefined {
    for (const [deviceId, entry] of this.entries) {
      if (!entry.window.isDestroyed() && entry.window.webContents.id === id) {
        return [deviceId, entry];
      }
    }
    return undefined;
  }

  /** 现在开着的远程桌面（e2e、设置里看）。 */
  open(): readonly string[] {
    return [...this.entries.keys()];
  }

  /** 开（或拿到前面）这台设备的远程桌面窗口。 */
  async show(deviceId: string): Promise<void> {
    const existing = this.entries.get(deviceId);
    if (existing !== undefined && !existing.window.isDestroyed()) {
      if (existing.window.isMinimized()) {
        existing.window.restore();
      }
      existing.window.show();
      existing.window.focus();
      return;
    }
    const name = await this.options.deviceName(deviceId);
    const window = new BrowserWindow({
      title: `远程桌面 - ${name}`,
      width: 1280,
      height: 800,
      backgroundColor: "#111111",
      autoHideMenuBar: true,
      webPreferences: {
        preload: this.options.preload,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    // 去掉菜单：不然 Ctrl+R 这类快捷键被本机吃掉，发不到对方
    window.setMenu(null);
    const entry: ViewerEntry = { window, state: "focused" };
    this.entries.set(deviceId, entry);
    const setState = (state: DesktopViewState): void => {
      if (entry.state === state) {
        return;
      }
      entry.state = state;
      entry.video?.write(`${JSON.stringify({ type: "view", state })}\n`);
      this.status(entry, { viewState: state });
    };
    // 标题一直写看的是哪台电脑（页面里的 <title> 不许盖掉）
    window.on("page-title-updated", (event) => event.preventDefault());
    window.on("focus", () => setState("focused"));
    // 最小化时 Windows 也发 blur，而且可能在 minimize 后面到：已经看不见了就不改回「看得见」
    window.on("blur", () =>
      setState(
        entry.state === "hidden" || window.isMinimized() || !window.isVisible()
          ? "hidden"
          : "visible",
      ),
    );
    window.on("minimize", () => setState("hidden"));
    window.on("hide", () => setState("hidden"));
    window.on("restore", () => setState(window.isFocused() ? "focused" : "visible"));
    window.on("show", () => setState(window.isFocused() ? "focused" : "visible"));
    window.on("closed", () => {
      if (this.entries.get(deviceId) === entry) {
        this.entries.delete(deviceId);
      }
      // 关窗口马上关通道（只 end 是半关，对方等不到关闭）
      for (const channel of [entry.video, entry.input]) {
        channel?.end();
        channel?.close();
      }
    });
    const query = { device: deviceId };
    if (this.options.page.url !== undefined) {
      await window.loadURL(`${this.options.page.url}?${new URLSearchParams(query).toString()}`);
    } else if (this.options.page.file !== undefined) {
      await window.loadFile(this.options.page.file, { query });
    }
  }

  private status(entry: ViewerEntry, status: Record<string, unknown>): void {
    if (!entry.window.isDestroyed()) {
      entry.window.webContents.send("desktop:view-status", { labels: LABELS, ...status });
    }
  }

  private async connect(deviceId: string, entry: ViewerEntry): Promise<void> {
    this.status(entry, { state: "connecting", text: LABELS.connecting });
    let video: ClientChannel;
    try {
      video = await this.options.openStream(deviceId, "video");
    } catch (error) {
      this.status(entry, {
        state: "error",
        text: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (entry.window.isDestroyed()) {
      video.end();
      return;
    }
    entry.video = video;
    // 先告诉 B 现在看的状态（开的时候一般是有焦点的）
    const initial: DesktopViewState = entry.window.isFocused()
      ? "focused"
      : entry.window.isMinimized()
        ? "hidden"
        : "visible";
    entry.state = initial;
    video.write(`${JSON.stringify({ type: "view", state: initial })}\n`);
    const reader = new DesktopMessageReader();
    video.on("data", (chunk: Buffer) => {
      let messages: ReturnType<DesktopMessageReader["push"]>;
      try {
        messages = reader.push(chunk);
      } catch (error) {
        this.options.log(`远程桌面的画面数据不对：${String(error)}`);
        video.end();
        return;
      }
      for (const message of messages) {
        if (entry.window.isDestroyed()) {
          return;
        }
        if (message.kind === "json") {
          if (message.value["type"] === "error") {
            this.status(entry, { state: "error", text: String(message.value["error"] ?? "") });
          } else {
            entry.window.webContents.send("desktop:view-message", {
              kind: "json",
              value: message.value,
            });
            if (message.value["type"] === "ready") {
              this.status(entry, { state: "live", text: "" });
            }
          }
        } else {
          entry.window.webContents.send("desktop:view-message", {
            kind: "frame",
            key: message.frame.key,
            timestamp: message.frame.timestamp,
            data: message.frame.data.buffer.slice(
              message.frame.data.byteOffset,
              message.frame.data.byteOffset + message.frame.data.byteLength,
            ),
          });
        }
      }
    });
    video.on("close", () => {
      if (entry.video === video) {
        delete entry.video;
        this.status(entry, { state: "ended", text: LABELS.ended });
      }
    });
    // 键鼠通道（第 4 步用）：B 回的状态（谁在操作、对方本机有人在动）转给小页面
    try {
      const input = await this.options.openStream(deviceId, "input");
      if (entry.window.isDestroyed()) {
        input.end();
        return;
      }
      entry.input = input;
      this.startClipboard();
      const lines = new JsonLineReader();
      input.on("data", (chunk: Buffer) => {
        try {
          for (const value of lines.push(chunk)) {
            if (value["type"] === "clipboard" && typeof value["text"] === "string") {
              const text = value["text"].slice(0, CLIPBOARD_MAX_CHARS);
              this.lastClipboard = text;
              this.options.clipboard?.write(text);
              continue;
            }
            this.status(entry, { input: value });
          }
        } catch {
          input.end();
        }
      });
      input.on("close", () => {
        if (entry.input === input) {
          delete entry.input;
        }
      });
    } catch (error) {
      this.options.log(`远程桌面的键鼠通道没开起来：${String(error)}`);
    }
  }

  /** 远程桌面开着时每秒看一眼本机剪贴板，变了发给开着的远程桌面（只发文字）。 */
  private startClipboard(): void {
    const clipboard = this.options.clipboard;
    if (this.clipboardTimer !== undefined || clipboard === undefined) {
      return;
    }
    void Promise.resolve(clipboard.read()).then((text) => {
      this.lastClipboard ??= text;
    });
    this.clipboardTimer = setInterval(async () => {
      if (this.entries.size === 0) {
        clearInterval(this.clipboardTimer);
        this.clipboardTimer = undefined;
        return;
      }
      const text = await Promise.resolve(clipboard.read()).catch(() => this.lastClipboard ?? "");
      if (text === this.lastClipboard) {
        return;
      }
      this.lastClipboard = text;
      if (text === "" || text.length > CLIPBOARD_MAX_CHARS) {
        return;
      }
      for (const entry of this.entries.values()) {
        entry.input?.write(`${JSON.stringify({ t: "clipboard", text })}\n`);
      }
    }, 1000);
    this.clipboardTimer.unref?.();
  }

  closeAll(): void {
    if (this.clipboardTimer !== undefined) {
      clearInterval(this.clipboardTimer);
      this.clipboardTimer = undefined;
    }
    for (const entry of this.entries.values()) {
      if (!entry.window.isDestroyed()) {
        entry.window.destroy();
      }
    }
    this.entries.clear();
  }
}
