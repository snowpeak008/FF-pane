/// <reference types="vite/client" />
import type { FfPaneIpcApi } from "../../shared-ipc/client";

declare global {
  interface Window {
    /** preload（contextBridge）暴露的唯一受控 IPC API，见 src/preload/index.ts。 */
    readonly ffpane: FfPaneIpcApi;
    /** 拖入、粘贴的文件的磁盘路径；截图没有路径，返回空串。单测里没有这个对象。 */
    readonly ffpaneFiles?: { pathOf(file: File): string };
  }
}
