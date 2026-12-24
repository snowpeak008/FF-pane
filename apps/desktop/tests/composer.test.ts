/** 独立输入框：文本处理入口（现在没有插件，用假的验证这条路通）、消息拼接、草稿。 */

import { afterEach, describe, expect, it } from "vitest";
import {
  composeMessage,
  giveBack,
  isImagePath,
  stepHistory,
} from "../src/renderer/src/composer/message";
import { useComposerStore } from "../src/renderer/src/composer/store";
import {
  listTransforms,
  registerTransform,
  runBeforeSend,
  type TextTransform,
} from "../src/renderer/src/composer/transforms";

const input = (text: string) => ({ text, cli: "claude", locale: "zh-CN" });
const fake = (patch: Partial<TextTransform>): TextTransform => ({
  id: "fake",
  name: "假插件",
  mode: "before-send",
  run: async ({ text }) => ({ text: `${text}！`, note: "加了感叹号" }),
  ...patch,
});

describe("文本处理入口", () => {
  const offs: (() => void)[] = [];
  const add = (transform: TextTransform): void => {
    offs.push(registerTransform(transform));
  };
  afterEach(() => {
    for (const off of offs.splice(0)) {
      off();
    }
    expect(listTransforms()).toEqual([]);
  });

  it("没有插件：直接发", async () => {
    expect(listTransforms()).toEqual([]);
    expect(await runBeforeSend(input("你好"))).toEqual({ kind: "unchanged" });
  });

  it("登记了就先处理，撤掉立即恢复", async () => {
    const off = registerTransform(fake({}));
    expect(await runBeforeSend(input("你好"))).toEqual({
      kind: "changed",
      text: "你好！",
      notes: ["加了感叹号"],
    });
    off();
    expect(await runBeforeSend(input("你好"))).toEqual({ kind: "unchanged" });
  });

  it("手动的不自动跑，/命令 不处理，没改就直接发", async () => {
    add(fake({ id: "a", mode: "manual" }));
    expect(await runBeforeSend(input("你好"))).toEqual({ kind: "unchanged" });
    add(fake({ id: "b" }));
    expect(await runBeforeSend(input("/model"))).toEqual({ kind: "unchanged" });
    add(fake({ id: "b", run: async ({ text }) => ({ text }) }));
    expect(await runBeforeSend(input("你好"))).toEqual({ kind: "unchanged" });
  });

  it("多个按登记顺序接着处理", async () => {
    add(fake({ id: "a", run: async ({ text }) => ({ text: `${text}1` }) }));
    add(fake({ id: "b", run: async ({ text }) => ({ text: `${text}2` }) }));
    expect(await runBeforeSend(input("x"))).toMatchObject({ kind: "changed", text: "x12" });
  });

  it("出错、返回空、超时：报失败，超时会通知插件停", async () => {
    add(
      fake({
        run: () => {
          throw new Error("坏了");
        },
      }),
    );
    expect(await runBeforeSend(input("x"))).toEqual({
      kind: "failed",
      name: "假插件",
      reason: "坏了",
    });
    add(fake({ run: async () => ({ text: "  " }) }));
    expect(await runBeforeSend(input("x"))).toMatchObject({ kind: "failed" });
    let aborted = false;
    add(
      fake({
        run: (_input, signal) =>
          new Promise(() => {
            signal.addEventListener("abort", () => {
              aborted = true;
            });
          }),
      }),
    );
    expect(await runBeforeSend(input("x"), 20)).toMatchObject({ kind: "failed" });
    expect(aborted).toBe(true);
  });
});

describe("消息和草稿", () => {
  it("附件各占一行，带空格的加引号；单行的用空格隔开", () => {
    expect(composeMessage(" 看图 ", ["D:\\a b\\c.png", "D:\\d.txt"], true)).toBe(
      '看图\n"D:\\a b\\c.png"\nD:\\d.txt',
    );
    expect(composeMessage("看图", ["D:\\d.txt"], false)).toBe("看图 D:\\d.txt");
    expect(composeMessage("", ["D:\\d.txt"], true)).toBe("D:\\d.txt");
    expect(isImagePath("D:\\A.PNG")).toBe(true);
  });

  it("没发成的放回来，不盖掉新写的", () => {
    expect(giveBack("旧", "")).toBe("旧");
    expect(giveBack("旧", "新")).toBe("旧\n新");
  });

  it("上下键翻发过的话", () => {
    const history = ["一", "二"];
    expect(stepHistory(history, null, "older")).toEqual({ index: 1, text: "二" });
    expect(stepHistory(history, 1, "older")).toEqual({ index: 0, text: "一" });
    expect(stepHistory(history, 0, "older")).toBeNull();
    expect(stepHistory(history, 1, "newer")).toEqual({ index: null, text: "" });
    expect(stepHistory(history, null, "newer")).toBeNull();
    expect(stepHistory([], null, "older")).toBeNull();
  });

  it("空草稿不留；改默认显示后各窗口都按新的来", () => {
    const store = useComposerStore;
    store.getState().setDraft("w1", { text: "写一半" });
    expect(store.getState().drafts["w1"]?.text).toBe("写一半");
    store.getState().setDraft("w1", { text: "" });
    expect(store.getState().drafts).toEqual({});
    store.getState().setOpen("w1", false);
    expect(store.getState().open).toEqual({ w1: false });
    store.getState().setDefaultOpen(false);
    expect(store.getState().open).toEqual({});
    store.getState().setDefaultOpen(true);
  });
});
