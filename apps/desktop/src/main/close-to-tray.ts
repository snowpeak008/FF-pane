/**
 * 点右上角 X 时问一句：最小化到托盘还是退出（Tony 2026-12-24 要的，只在 Windows）。
 *
 * - 最小化只是把窗口藏起来，进程照常跑：AI 窗口继续干活，消息投递、排队的话照常发。
 *   不提权，藏起来前后都是用户自己的权限。
 * - 不是用户点的关闭不问，直接走退出：软件自己退出、Windows 关机注销、安装新版本时安装程序
 *   叫它关（taskkill 直接发 WM_CLOSE）。问了只会卡住对方，安装程序等不及就强杀，布局反而来不及存。
 * - 托盘图标没建起来就不提供最小化，免得藏起来以后找不回来。
 * - 弹框用软件自己的界面（renderer/layout/CloseRequestDialog.tsx，Tony 嫌系统弹框不好看）。
 *   界面卡住、没在 ASK_SHOWN_MS 内显示出来，才用系统弹框，不然就关不掉了。
 */

import type { WindowCloseAction } from "@ff-pane/shared";
import { Menu, nativeImage, Tray } from "electron";
import type { AppMenuLanguage } from "./app-menu";

export type { WindowCloseAction } from "@ff-pane/shared";

const WM_CLOSE = 0x0010;
const WM_SYSCOMMAND = 0x0112;
const SC_CLOSE = 0xf060;
/** 同一次关闭里几条窗口消息前后脚到，隔这么久以上就不是同一次。 */
const SAME_CLOSE_MS = 1000;

/** hookWindowMessage 的最小形状，单测用假的。 */
export interface MessageHookTarget {
  hookWindowMessage(message: number, callback: (wParam: Buffer) => void): void;
}

/**
 * 分清是谁要关：点 X、Alt+F4、任务栏右键关闭会先来 WM_SYSCOMMAND/SC_CLOSE，再来 WM_CLOSE；
 * 别的程序叫它关，只有 WM_CLOSE。
 */
export function watchExternalClose(
  window: MessageHookTarget,
  now: () => number = Date.now,
): () => boolean {
  let userAt = Number.NEGATIVE_INFINITY;
  let externalAt = Number.NEGATIVE_INFINITY;
  window.hookWindowMessage(WM_SYSCOMMAND, (wParam) => {
    // 低 4 位是系统自己用的。
    if ((wParam.readUInt32LE(0) & 0xfff0) === SC_CLOSE) {
      userAt = now();
    }
  });
  window.hookWindowMessage(WM_CLOSE, () => {
    if (now() - userAt > SAME_CLOSE_MS) {
      externalAt = now();
    }
  });
  return () => now() - externalAt <= SAME_CLOSE_MS;
}

export interface CloseAnswer {
  readonly choice: "tray" | "quit" | "cancel";
  readonly remember: boolean;
}

export interface CloseDecisionDeps {
  /** 软件正在退出、系统在关机，或者是别的程序叫它关：不问。 */
  readonly mustQuit: () => boolean;
  readonly trayReady: () => boolean;
  readonly readAction: () => Promise<WindowCloseAction>;
  readonly saveAction: (action: WindowCloseAction) => Promise<void>;
  readonly ask: () => Promise<CloseAnswer>;
  readonly hide: () => void;
}

/** 返回 quit 就接着走原来的退出流程；stay 就什么都不做。 */
export async function decideClose(deps: CloseDecisionDeps): Promise<"quit" | "stay"> {
  if (deps.mustQuit() || !deps.trayReady()) {
    return "quit";
  }
  // 设置读不出来就问。
  const action = await deps.readAction().catch((): WindowCloseAction => "ask");
  if (action === "quit") {
    return "quit";
  }
  if (action === "tray") {
    deps.hide();
    return "stay";
  }
  const answer = await deps.ask();
  if (answer.choice === "cancel") {
    return "stay";
  }
  if (answer.remember) {
    await deps.saveAction(answer.choice).catch((error: unknown) => {
      console.error("[tray] close choice not saved", error);
    });
  }
  if (answer.choice === "tray") {
    deps.hide();
    return "stay";
  }
  return "quit";
}

/** 界面这么久没说弹框出来了，就当它卡住了。 */
export const ASK_SHOWN_MS = 2_000;

export type CloseRespond =
  | { readonly id: number; readonly kind: "shown" }
  | ({ readonly id: number; readonly kind: "answer" } & CloseAnswer);

export interface CloseAsker {
  ask(): Promise<CloseAnswer>;
  /** 界面的回话。过期的不理。 */
  respond(message: CloseRespond): void;
}

/** 在软件自己的界面里问。再点一次 X 就重新问，上一次算取消（界面重新加载过也不会卡住）。 */
export function createCloseAsker(deps: {
  readonly publish: (id: number) => void;
  readonly askNative: () => Promise<CloseAnswer>;
  readonly schedule: (ms: number, fn: () => void) => () => void;
}): CloseAsker {
  let lastId = 0;
  let nativeOpen = false;
  let current: { id: number; resolve: (answer: CloseAnswer) => void; stop: () => void } | undefined;
  const cancelled: CloseAnswer = { choice: "cancel", remember: false };
  const finish = (answer: CloseAnswer): void => {
    const done = current;
    current = undefined;
    done?.stop();
    done?.resolve(answer);
  };
  return {
    ask() {
      if (nativeOpen) {
        return Promise.resolve(cancelled);
      }
      finish(cancelled);
      lastId += 1;
      const id = lastId;
      return new Promise((resolve) => {
        const stop = deps.schedule(ASK_SHOWN_MS, () => {
          if (current?.id !== id) {
            return;
          }
          current = undefined;
          nativeOpen = true;
          console.error("[tray] renderer did not show the close dialog; using the system one");
          void deps
            .askNative()
            .catch(() => cancelled)
            .then((answer) => {
              nativeOpen = false;
              resolve(answer);
            });
        });
        current = { id, resolve, stop };
        deps.publish(id);
      });
    },
    respond(message) {
      if (current?.id !== message.id) {
        return;
      }
      if (message.kind === "shown") {
        current.stop();
        return;
      }
      finish({ choice: message.choice, remember: message.remember });
    },
  };
}

const TEXT = {
  "zh-CN": {
    message: "要最小化到托盘，还是退出 FF-pane？",
    running: (count: number) =>
      `有 ${count} 个终端在运行。最小化后它们继续工作，点右下角的托盘图标就能打开窗口；退出会把它们一起停掉。`,
    none: "最小化后 FF-pane 在后台继续运行，点右下角的托盘图标就能打开窗口。",
    remember: "以后都这样（设置 → 通用里能改）",
    tray: "最小化到托盘",
    quit: "退出",
    cancel: "取消",
    open: "打开 FF-pane",
  },
  "en-US": {
    message: "Minimize to the tray, or quit FF-pane?",
    running: (count: number) =>
      `${count} terminal(s) are running. If you minimize, they keep working and the tray icon brings the window back. Quitting stops them.`,
    none: "If you minimize, FF-pane keeps running in the background. The tray icon brings the window back.",
    remember: "Always do this (change it in Settings → General)",
    tray: "Minimize to tray",
    quit: "Quit",
    cancel: "Cancel",
    open: "Open FF-pane",
  },
} as const;

/** 系统弹框（界面卡住时才用）的内容。按钮顺序：最小化、退出、取消；按 Esc 或关掉弹框算取消。 */
export function closeDialogOptions(language: AppMenuLanguage, runningCount: number) {
  const text = TEXT[language];
  return {
    type: "question" as const,
    title: "FF-pane",
    message: text.message,
    detail: runningCount > 0 ? text.running(runningCount) : text.none,
    buttons: [text.tray, text.quit, text.cancel],
    defaultId: 0,
    cancelId: 2,
    checkboxLabel: text.remember,
    checkboxChecked: false,
    noLink: true,
  };
}

export function closeAnswerOf(response: number, checkboxChecked: boolean): CloseAnswer {
  return {
    choice: response === 0 ? "tray" : response === 1 ? "quit" : "cancel",
    remember: checkboxChecked,
  };
}

export interface AppTray {
  setLanguage(language: AppMenuLanguage): void;
}

/** 右下角的托盘图标：点一下打开窗口，右键有打开、退出。图标读不出来返回 undefined。 */
export function createAppTray(options: {
  readonly iconPath: string;
  readonly language: AppMenuLanguage;
  readonly onOpen: () => void;
  readonly onQuit: () => void;
}): AppTray | undefined {
  const icon = nativeImage.createFromPath(options.iconPath);
  if (icon.isEmpty()) {
    console.error(`[tray] icon not readable: ${options.iconPath}`);
    return undefined;
  }
  const tray = new Tray(icon);
  tray.setToolTip("FF-pane");
  tray.on("click", options.onOpen);
  const setLanguage = (language: AppMenuLanguage): void => {
    const text = TEXT[language];
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: text.open, click: options.onOpen },
        { type: "separator" },
        { label: text.quit, click: options.onQuit },
      ]),
    );
  };
  setLanguage(options.language);
  return { setLanguage };
}
