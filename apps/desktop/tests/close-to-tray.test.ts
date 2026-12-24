/** 点 X 时问最小化还是退出；不是用户点的关闭不问。 */

import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ Menu: {}, nativeImage: {}, Tray: class {} }));

import { resolveWindowCloseAction } from "@ff-pane/shared";
import {
  type CloseAnswer,
  closeAnswerOf,
  closeDialogOptions,
  createCloseAsker,
  decideClose,
  type WindowCloseAction,
  watchExternalClose,
} from "../src/main/close-to-tray";

function deps(input: {
  action?: WindowCloseAction;
  answer?: CloseAnswer;
  mustQuit?: boolean;
  trayReady?: boolean;
  readFails?: boolean;
}) {
  const log: string[] = [];
  return {
    log,
    mustQuit: () => input.mustQuit ?? false,
    trayReady: () => input.trayReady ?? true,
    readAction: async () => {
      if (input.readFails === true) {
        throw new Error("bad json");
      }
      return input.action ?? "ask";
    },
    saveAction: async (action: WindowCloseAction) => {
      log.push(`save:${action}`);
    },
    ask: async () => {
      log.push("ask");
      return input.answer ?? { choice: "cancel" as const, remember: false };
    },
    hide: () => {
      log.push("hide");
    },
  };
}

describe("decideClose", () => {
  it("按设置来：退出、最小化都不问", async () => {
    const quit = deps({ action: "quit" });
    expect(await decideClose(quit)).toBe("quit");
    expect(quit.log).toEqual([]);
    const tray = deps({ action: "tray" });
    expect(await decideClose(tray)).toBe("stay");
    expect(tray.log).toEqual(["hide"]);
  });

  it("问：取消什么都不做；勾了以后都这样才记", async () => {
    const cancel = deps({ answer: { choice: "cancel", remember: true } });
    expect(await decideClose(cancel)).toBe("stay");
    expect(cancel.log).toEqual(["ask"]);
    const tray = deps({ answer: { choice: "tray", remember: true } });
    expect(await decideClose(tray)).toBe("stay");
    expect(tray.log).toEqual(["ask", "save:tray", "hide"]);
    const quit = deps({ answer: { choice: "quit", remember: false } });
    expect(await decideClose(quit)).toBe("quit");
    expect(quit.log).toEqual(["ask"]);
  });

  it("系统关机、安装程序叫关、没有托盘：直接退出，不弹框", async () => {
    for (const input of [{ mustQuit: true }, { trayReady: false }]) {
      const d = deps({ action: "tray", ...input });
      expect(await decideClose(d)).toBe("quit");
      expect(d.log).toEqual([]);
    }
  });

  it("设置读不出来就问", async () => {
    const d = deps({ readFails: true });
    await decideClose(d);
    expect(d.log).toEqual(["ask"]);
  });
});

describe("createCloseAsker", () => {
  const make = () => {
    const published: number[] = [];
    let native = 0;
    let fire: (() => void) | undefined;
    const asker = createCloseAsker({
      publish: (id) => published.push(id),
      askNative: async () => {
        native += 1;
        return { choice: "quit", remember: false };
      },
      schedule: (_ms, fn) => {
        fire = fn;
        return () => {
          fire = undefined;
        };
      },
    });
    return { asker, published, native: () => native, timeout: () => fire?.() };
  };

  it("界面里选了就按选的来，过期的回话不理", async () => {
    const h = make();
    const first = h.asker.ask();
    h.asker.respond({ id: 1, kind: "shown" });
    h.timeout();
    h.asker.respond({ id: 99, kind: "answer", choice: "quit", remember: false });
    h.asker.respond({ id: 1, kind: "answer", choice: "tray", remember: true });
    expect(await first).toEqual({ choice: "tray", remember: true });
    expect(h.native()).toBe(0);
  });

  it("再点一次 X：重新问，上一次算取消", async () => {
    const h = make();
    const first = h.asker.ask();
    const second = h.asker.ask();
    expect((await first).choice).toBe("cancel");
    h.asker.respond({ id: 2, kind: "answer", choice: "quit", remember: false });
    expect((await second).choice).toBe("quit");
    expect(h.published).toEqual([1, 2]);
  });

  it("界面卡住没显示出来：改用系统弹框", async () => {
    const h = make();
    const asked = h.asker.ask();
    h.timeout();
    expect((await asked).choice).toBe("quit");
    expect(h.native()).toBe(1);
  });
});

describe("watchExternalClose", () => {
  const make = () => {
    let now = 5000;
    const hooks = new Map<number, (wParam: Buffer) => void>();
    const isExternal = watchExternalClose(
      { hookWindowMessage: (message, callback) => hooks.set(message, callback) },
      () => now,
    );
    const send = (message: number, wParam = 0): void => {
      const buffer = Buffer.alloc(8);
      buffer.writeUInt32LE(wParam, 0);
      hooks.get(message)?.(buffer);
    };
    return {
      isExternal,
      send,
      advance: (ms: number) => {
        now += ms;
      },
    };
  };

  it("点 X：先 SC_CLOSE 再 WM_CLOSE，是用户", () => {
    const w = make();
    w.send(0x0112, 0xf063);
    w.send(0x0010);
    expect(w.isExternal()).toBe(false);
  });

  it("只有 WM_CLOSE：别的程序叫它关；过一会儿再点 X 又算用户", () => {
    const w = make();
    w.send(0x0010);
    expect(w.isExternal()).toBe(true);
    w.advance(3000);
    w.send(0x0112, 0xf060);
    w.send(0x0010);
    expect(w.isExternal()).toBe(false);
  });

  it("最小化、最大化按钮不算关", () => {
    const w = make();
    w.send(0x0112, 0xf020);
    w.send(0x0010);
    expect(w.isExternal()).toBe(true);
  });
});

describe("弹框和设置值", () => {
  it("按钮对应的选择", () => {
    expect(closeAnswerOf(0, true)).toEqual({ choice: "tray", remember: true });
    expect(closeAnswerOf(1, false).choice).toBe("quit");
    expect(closeAnswerOf(2, false).choice).toBe("cancel");
    const options = closeDialogOptions("zh-CN", 3);
    expect(options.buttons[options.cancelId]).toBe("取消");
    expect(options.detail).toContain("3 个终端");
    expect(closeDialogOptions("en-US", 0).detail).not.toContain("0");
  });

  it("不认识的设置值按每次问", () => {
    expect(resolveWindowCloseAction("tray")).toBe("tray");
    expect(resolveWindowCloseAction(undefined)).toBe("ask");
    expect(resolveWindowCloseAction("bogus")).toBe("ask");
  });
});
