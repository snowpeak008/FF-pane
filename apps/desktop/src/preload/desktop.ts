import { contextBridge, ipcRenderer } from "electron";

/**
 * 远程桌面的两个小窗口（十，docs/远程多平台与联机方式计划.md §14、§21）共用的 preload：
 * B 上隐藏的截屏窗口、A 上看远程桌面的窗口。只放行下面列的几个通道，别的一概不给。
 * 和主窗口的 preload 分开：这两个页面很小，不加载主界面。
 */

const SEND = new Set([
  "desktop:capture-chunk",
  "desktop:capture-config",
  "desktop:capture-error",
  "desktop:view-ready",
  "desktop:view-state",
  "desktop:view-input",
  "desktop:view-control",
  "desktop:view-screen",
  "desktop:view-close",
]);

const RECEIVE = new Set(["desktop:capture-control", "desktop:view-message", "desktop:view-status"]);

contextBridge.exposeInMainWorld("ffpaneDesktop", {
  send(channel: string, payload: unknown): void {
    if (SEND.has(channel)) {
      ipcRenderer.send(channel, payload);
    }
  },
  on(channel: string, listener: (payload: unknown) => void): () => void {
    if (!RECEIVE.has(channel)) {
      return () => {};
    }
    const wrapped = (_event: unknown, payload: unknown): void => {
      listener(payload);
    };
    ipcRenderer.on(channel, wrapped);
    return () => {
      ipcRenderer.removeListener(channel, wrapped);
    };
  },
});
