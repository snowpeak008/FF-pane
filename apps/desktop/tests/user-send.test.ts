/**
 * 独立输入框发话（docs/独立输入框与文本插件计划.md §4）。
 * 用一个模拟的 CLI：收到字就画进两条横线夹着的框里，收到回车就清空。屏幕样子照真机抄。
 */

import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  COMPOSER_FILE_KEEP_MS,
  readComposerQueue,
  saveComposerImage,
} from "../src/main/workbench/composer-files";
import { createIdleDeliverQueue, type DeliverPhase } from "../src/main/workbench/idle-deliver";
import { type PromptRuntime, readComposerInput } from "../src/main/workbench/prompt-ready";
import {
  cleanUserText,
  compareInput,
  createUserSender,
  NEWLINE_KEYS,
} from "../src/main/workbench/user-send";

const RULE = "─".repeat(60);
const CODEX_FOOT = "  probe-model default · D:\\work\n  ← for agents · ? for shortcuts";
const CLAUDE_FOOT = "  ⏸ manual mode on · ? for shortcuts · ← for agents";

const box = (body: string, runtime: PromptRuntime): string =>
  [
    RULE,
    `${runtime === "codex" ? "›" : "❯"} ${body.split("\n").join("\n  ")}`,
    RULE,
    runtime === "codex" ? CODEX_FOOT : CLAUDE_FOOT,
  ].join("\n");

const CLAUDE_PERMISSION = [
  "❯ 请跑命令",
  "● Write(zzz.txt)",
  RULE,
  " Create file",
  " Do you want to create zzz.txt?",
  " ❯ 1. Yes",
  "   2. Yes, and switch to accept edits",
  "   3. No",
  " Esc to cancel · Tab to amend",
].join("\n");
const CODEX_PERMISSION = [
  "› 请跑命令",
  "  Would you like to run the following command?",
  "› 1. Yes, proceed (y)",
  "  2. No, and tell Codex what to do differently (esc)",
  "  Press enter to confirm or esc to cancel",
].join("\n");

function harness(runtime: PromptRuntime = "codex") {
  let now = 1000;
  let typed = "";
  let overlay: string | undefined;
  let phase: DeliverPhase = "idle";
  let terminalId: string | undefined = "t1";
  let swallow = 0;
  let onType: (() => void) | undefined;
  let onScreen: (() => void) | undefined;
  let onWrite: ((data: string) => void) | undefined;
  let sticky = false;
  let held = false;
  let waiting = false;
  let ids = 0;
  const submitted: string[] = [];
  const writes: string[] = [];
  const changes: number[] = [];
  const sender = createUserSender({
    target: () => (terminalId === undefined ? undefined : { terminalId, lastOutputAt: 0, runtime }),
    write: (_id, data) => {
      writes.push(data);
      onWrite?.(data);
      if (data === "\r") {
        if (swallow > 0) {
          swallow -= 1;
        } else if (overlay === undefined) {
          submitted.push(typed);
          typed = "";
        }
      } else if (data.startsWith("\u0015")) {
        typed = sticky ? typed : "";
      } else {
        typed += data.replaceAll(NEWLINE_KEYS, "\n");
        onType?.();
      }
    },
    screen: async () => {
      onScreen?.();
      return overlay ?? box(typed, runtime);
    },
    phaseOf: () => phase,
    hold: () => {
      if (held) {
        return undefined;
      }
      held = true;
      return () => {
        held = false;
      };
    },
    setUserWaiting: (_id, value) => {
      waiting = value;
    },
    noteSubmit: () => undefined,
    isWaitingEvents: () => false,
    newId: () => `q${++ids}`,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    onQueueChanged: (_id, items) => {
      changes.push(items.length);
    },
  });
  return {
    sender,
    submitted,
    writes,
    changes,
    typed: () => typed,
    waiting: () => waiting,
    setTyped: (value: string) => {
      typed = value;
    },
    setOverlay: (value: string | undefined) => {
      overlay = value;
    },
    setPhase: (value: DeliverPhase) => {
      phase = value;
    },
    setTerminal: (value: string | undefined) => {
      terminalId = value;
    },
    swallowEnters: (count: number) => {
      swallow = count;
    },
    onType: (fn: () => void) => {
      onType = fn;
    },
    onWrite: (fn: (data: string) => void) => {
      onWrite = fn;
    },
    onScreen: (fn: () => void) => {
      onScreen = fn;
    },
    stickyClear: () => {
      sticky = true;
    },
    setHeld: (value: boolean) => {
      held = value;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("readComposerInput", () => {
  it("空行、很多行都读得全", () => {
    const text = `第一行\n\n${Array.from({ length: 30 }, (_, i) => `行${i}`).join("\n")}`;
    for (const runtime of ["claude-code", "codex"] as const) {
      expect(readComposerInput(box(text, runtime), runtime)).toBe(text.replaceAll("\n", ""));
      expect(readComposerInput(box("", runtime), runtime)).toBe("");
    }
  });
  it("Codex 的底色框：没有横线，靠空行和状态行认", () => {
    const foot = "  GPT-6.1-Sol high · D:\\work · 标题\n  tab to queue message";
    const history = "› 上一句\n\n• ok\n\n  Worked for 2s • 19:32\n";
    const shaded = (body: string): string =>
      `${history}\n› ${body.split("\n").join("\n  ")}\n\n${foot}\n`;
    expect(readComposerInput(shaded(""), "codex")).toBe("");
    expect(readComposerInput(shaded("第一行\n\n第三行"), "codex")).toBe("第一行第三行");
    expect(readComposerInput(shaded("1. 先改这个\n2. 再改那个"), "codex")).toBe(
      "1. 先改这个2. 再改那个",
    );
    // 开头滚出去了：只有露出来的那截。
    expect(readComposerInput(`  第8行\n  第9行\n\n${foot}`, "codex")).toBe("第8行第9行");
    const menu = "  Select Model\n\n› 1. GPT-6.3\n  2. GPT-6.2\n  enter select · esc back";
    expect(readComposerInput(menu, "codex")).toBeUndefined();
    expect(readComposerInput(`${menu}\n\n  enter select · esc back`, "codex")).toBeUndefined();
  });

  it("权限确认、选择菜单不是输入框", () => {
    expect(readComposerInput(CLAUDE_PERMISSION, "claude-code")).toBeUndefined();
    expect(readComposerInput(CODEX_PERMISSION, "codex")).toBeUndefined();
    const agyMenu = `${RULE}\n>\n${RULE}\nSwitch Model\n  Search:\n> Gemini Carbon     (current)`;
    expect(readComposerInput(agyMenu, "agy")).toBeUndefined();
    expect(readComposerInput(`${RULE}\n> 你好\n${RULE}\n   Gemini Carbon · medium`, "agy")).toBe(
      "你好",
    );
  });
});

describe("cleanUserText", () => {
  it("控制字符去掉，换行统一，Tab 变空格", () => {
    expect(cleanUserText("a\u001b[31mb\r\nc\td\u0003\n\n")).toBe("a[31mb\nc  d");
  });
});

describe("compareInput", () => {
  const lines = Array.from({ length: 45 }, (_, i) => `第${i}行：写长一点看会不会丢字。`);
  const text = lines.join("\n");
  it("每行结尾一样时，只读了几行不算读完", () => {
    expect(compareInput(lines.slice(0, 5).join(""), text)).toBe("part");
    expect(compareInput(lines.join(""), text)).toBe("all");
  });
  it("框只露出最后一截也算读完", () => {
    expect(compareInput(lines.slice(-10).join(""), text)).toBe("all");
    expect(compareInput(lines.slice(5, 15).join(""), text)).toBe("part");
  });
  it("Codex 的占位核对字数", () => {
    const size = [...text].length;
    expect(compareInput(`[Pasted Content ${size} chars]`, text)).toBe("all");
    expect(compareInput("[Pasted Content 300 chars]", text)).toBe("part");
    expect(compareInput(`第0[Pasted Content ${size - 2} chars]`, text)).toBe("all");
    expect(compareInput("[Pasted text #1 +4 lines]", text)).toBe("maybe");
  });
  it("文字自己重复：说不准，要等久一点", () => {
    expect(compareInput("哈哈", "哈哈哈哈")).toBe("maybe");
    expect(compareInput("重复一句重复一句", `开头${"重复一句".repeat(9)}`)).toBe("maybe");
  });
  it("表情、标点画得不一样不影响；别人的字认得出", () => {
    expect(compareInput("好的👍 走", "好的👍🏽，走！")).toBe("all");
    expect(compareInput("？？", "？？")).toBe("all");
    expect(compareInput("别的话", "你好")).toBe("other");
  });
});

describe("发送", () => {
  it("多行用 Alt+Enter，不用括号粘贴，原文不变", async () => {
    const h = harness();
    const text = "第一行\n\n第三行：- 列表";
    expect(await h.sender.send("w", text)).toBe("sent");
    expect(h.submitted).toEqual([text]);
    expect(h.writes[0]).toBe("第一行\u001b\r\u001b\r第三行：- 列表");
    expect(h.writes.join("")).not.toContain("[200~");
  });

  it("以「1. 」开头的话不会被当成菜单", async () => {
    for (const runtime of ["claude-code", "codex"] as const) {
      const h = harness(runtime);
      expect(await h.sender.send("w", "1. 先改这个\n2. 再改那个")).toBe("sent");
      expect(h.submitted).toEqual(["1. 先改这个\n2. 再改那个"]);
    }
  });

  it("权限确认在屏幕上：一个键都不按", async () => {
    for (const [runtime, screen] of [
      ["claude-code", CLAUDE_PERMISSION],
      ["codex", CODEX_PERMISSION],
    ] as const) {
      const h = harness(runtime);
      h.setOverlay(screen);
      expect(await h.sender.send("w", "1")).toBe("menu");
      expect(h.writes).toEqual([]);
    }
  });

  it("终端框里有没发完的字：不接在后面", async () => {
    const h = harness("claude-code");
    h.setTyped("半句话");
    expect(await h.sender.send("w", "你好")).toBe("draft");
    expect(h.writes).toEqual([]);
  });

  it("打完字时弹出权限确认：不按回车", async () => {
    const h = harness("claude-code");
    h.onType(() => h.setOverlay(CLAUDE_PERMISSION));
    expect(await h.sender.send("w", "你好")).toBe("unconfirmed");
    expect(h.writes).not.toContain("\r");
  });

  it("回车被吞：补一次；还不行就清掉，报没提交", async () => {
    const once = harness();
    once.swallowEnters(1);
    expect(await once.sender.send("w", "你好")).toBe("sent");
    expect(once.submitted).toEqual(["你好"]);

    const always = harness();
    always.swallowEnters(9);
    expect(await always.sender.send("w", "你好")).toBe("not-submitted");
    expect(always.typed()).toBe("");
    expect(always.writes.filter((data) => data === "\r")).toHaveLength(2);
  });

  it("CLI 一批批地读：读完才按回车", async () => {
    const h = harness();
    const text = Array.from({ length: 6 }, (_, i) => `第${i}行：结尾都一样。`).join("\n");
    // 打字后先只显示前两行，看过几次才全。
    let looks = 0;
    h.onType(() => {
      h.setTyped(text.split("\n").slice(0, 2).join("\n"));
    });
    h.onScreen(() => {
      looks += 1;
      if (looks === 20) {
        h.setTyped(text);
      }
    });
    expect(await h.sender.send("w", text)).toBe("sent");
    expect(h.submitted).toEqual([text]);
  });

  it("字撑满整屏、连状态行都没有：等稳定了再回车；没清空不说发出去了", async () => {
    const text = Array.from({ length: 40 }, (_, i) => `第${i}句话都不一样`).join("，");
    const screen = Array.from({ length: 20 }, (_, i) => `  第${i + 15}句话都不一样，`).join("\n");
    const h = harness();
    h.onType(() => h.setOverlay(screen));
    h.onWrite((data) => {
      if (data === "\r") {
        h.setOverlay(undefined);
      }
    });
    expect(await h.sender.send("w", text)).toBe("sent");
    const stuck = harness();
    stuck.onType(() => stuck.setOverlay(screen));
    expect(await stuck.sender.send("w", text)).toBe("unconfirmed");
  });

  it("CLI 卡在一半不动：不按回车，请用户看一眼", async () => {
    const h = harness();
    const text = Array.from({ length: 6 }, (_, i) => `第${i}行：结尾都一样。`).join("\n");
    h.onType(() => {
      h.setTyped(text.split("\n").slice(0, 2).join("\n"));
    });
    expect(await h.sender.send("w", text)).toBe("unconfirmed");
    expect(h.writes).not.toContain("\r");
  });

  it("清不掉就不说「放回来了」，请用户看一眼", async () => {
    const h = harness();
    h.swallowEnters(9);
    h.stickyClear();
    expect(await h.sender.send("w", "你好")).toBe("unconfirmed");
  });

  it("框太高只露出后半截时，没提交也认得出是自己的字", async () => {
    const h = harness();
    h.swallowEnters(9);
    const text = Array.from({ length: 40 }, (_, i) => `第${i}行的内容各不相同`).join("\n");
    h.onType(() => {
      h.setTyped(text.split("\n").slice(-10).join("\n"));
    });
    expect(await h.sender.send("w", text)).toBe("not-submitted");
  });

  it("平台正在打字：等它放开；一直不放就不发", async () => {
    const h = harness();
    h.setHeld(true);
    expect(await h.sender.send("w", "你好")).toBe("platform-typing");
    expect(h.writes).toEqual([]);
  });

  it("没核对过屏幕的 CLI：多行不发，等权限时不发", async () => {
    const writes: string[] = [];
    let phase: DeliverPhase = "idle";
    const sender = createUserSender({
      target: () => ({ terminalId: "t", lastOutputAt: 0 }),
      write: (_id, data) => {
        writes.push(data);
      },
      screen: async () => undefined,
      phaseOf: () => phase,
      hold: () => () => undefined,
      setUserWaiting: () => undefined,
      noteSubmit: () => undefined,
      isWaitingEvents: () => false,
      newId: () => "1",
      now: () => 0,
      sleep: async () => undefined,
      onQueueChanged: () => undefined,
    });
    expect(await sender.send("w", "a\nb")).toBe("multiline");
    phase = "blocked";
    expect(await sender.send("w", "a")).toBe("menu");
    expect(writes).toEqual([]);
    phase = "idle";
    expect(await sender.send("w", "a")).toBe("sent");
    expect(writes).toEqual(["a", "\r"]);
  });

  it("窗口没在跑、空的、太长", async () => {
    const h = harness();
    expect(await h.sender.send("w", "  \n ")).toBe("empty");
    expect(await h.sender.send("w", "字".repeat(20_001))).toBe("too-long");
    h.setTerminal(undefined);
    expect(await h.sender.send("w", "你好")).toBe("stopped");
  });
});

describe("排队", () => {
  it("忙时不发，空闲后按顺序一次一条；有话排着时平台让路", async () => {
    const h = harness();
    h.setPhase("busy");
    h.advance(5000);
    expect(h.sender.enqueue("w", "一")).toBe("queued");
    h.sender.enqueue("w", "二");
    await h.sender.tick();
    expect(h.submitted).toEqual([]);
    expect(h.waiting()).toBe(true);
    h.setPhase("idle");
    await h.sender.tick();
    expect(h.submitted).toEqual(["一"]);
    await h.sender.tick();
    expect(h.submitted).toEqual(["一", "二"]);
    await h.sender.tick();
    expect(h.waiting()).toBe(false);
  });

  it("被菜单挡下：留着，过一会儿再试", async () => {
    const h = harness();
    h.advance(5000);
    h.sender.enqueue("w", "一");
    h.setOverlay(CODEX_PERMISSION);
    await h.sender.tick();
    expect(h.sender.queue("w")).toHaveLength(1);
    h.setOverlay(undefined);
    h.advance(3000);
    await h.sender.tick();
    expect(h.submitted).toEqual(["一"]);
  });

  it("没提交成的不再自动发，平台也不再让路", async () => {
    const h = harness();
    h.advance(5000);
    h.swallowEnters(9);
    h.sender.enqueue("w", "一");
    await h.sender.tick();
    expect(h.sender.queue("w")).toMatchObject([{ text: "一", held: true }]);
    h.advance(5000);
    await h.sender.tick();
    expect(h.waiting()).toBe(false);
  });

  it("重开软件：放回来但不自动发，点了才发", async () => {
    const h = harness();
    h.advance(5000);
    h.sender.restore({ w: ["上次的"] });
    await h.sender.tick();
    expect(h.submitted).toEqual([]);
    expect(h.sender.snapshot()).toEqual({ w: ["上次的"] });
    const id = h.sender.queue("w")[0]?.id ?? "";
    expect(await h.sender.sendQueued("w", id)).toBe("sent");
    expect(h.submitted).toEqual(["上次的"]);
    expect(h.sender.queue("w")).toEqual([]);
  });
});

describe("平台投递给用户让路", () => {
  const make = () => {
    let now = 10_000;
    const writes: string[] = [];
    const timers: { at: number; fn: () => void; off: boolean }[] = [];
    const queue = createIdleDeliverQueue({
      isIdle: () => true,
      isAlive: () => true,
      write: (_id, data) => {
        writes.push(data);
      },
      now: () => now,
      schedule: (ms, fn) => {
        const timer = { at: now + ms, fn, off: false };
        timers.push(timer);
        return () => {
          timer.off = true;
        };
      },
    });
    queue.attach("t", { windowId: "w" });
    queue.noteHook("t", "stop");
    const run = (ms: number): void => {
      const end = now + ms;
      for (;;) {
        const next = timers.filter((t) => !t.off && t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (next === undefined) {
          break;
        }
        next.off = true;
        now = next.at;
        next.fn();
      }
      now = end;
    };
    return { queue, writes, run };
  };

  it("占住期间不投，放开后原样投出", () => {
    const { queue, writes, run } = make();
    const release = queue.holdForUser("t");
    expect(release).toBeDefined();
    expect(queue.holdForUser("t")).toBeUndefined();
    queue.enqueue({ terminalId: "t", text: "平台的提醒" });
    run(3000);
    expect(writes).toEqual([]);
    release?.();
    run(3000);
    expect(writes).toEqual(["平台的提醒", "\r"]);
  });

  it("用户有话排着时不投，发完再投", () => {
    const { queue, writes, run } = make();
    queue.setUserWaiting("t", true);
    queue.enqueue({ terminalId: "t", text: "平台的提醒" });
    run(3000);
    expect(writes).toEqual([]);
    queue.setUserWaiting("t", false);
    run(3000);
    expect(writes).toEqual(["平台的提醒", "\r"]);
  });

  it("平台正在按键（换模型）时占不到", () => {
    const { queue } = make();
    queue.setPaused("t", true);
    expect(queue.holdForUser("t")).toBeUndefined();
  });
});

describe("截图和排队存盘", () => {
  const dirs: string[] = [];
  const temp = async (): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "ff-composer-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("存进 .ffpane/composer，只清自己存的过期图", async () => {
    const root = await temp();
    const now = 1_800_000_000_000;
    const first = await saveComposerImage(root, "image/png", new Uint8Array([1]), now);
    const dir = join(root, ".ffpane", "composer");
    expect(first.startsWith(dir)).toBe(true);
    await writeFile(join(dir, "mine.png"), "x");
    await saveComposerImage(root, "image/jpeg", new Uint8Array([1]), now + COMPOSER_FILE_KEEP_MS);
    const names = await readdir(dir);
    expect(names).toHaveLength(2);
    expect(names).toContain("mine.png");
  });

  it("不是图片、空的不存", async () => {
    const root = await temp();
    await expect(saveComposerImage(root, "text/html", new Uint8Array([1]), 1)).rejects.toThrow();
    await expect(saveComposerImage(root, "image/png", new Uint8Array(), 1)).rejects.toThrow();
  });

  it("排队文件：只认还在的窗口，坏文件当没有", async () => {
    const root = await temp();
    const file = join(root, "q.json");
    expect(await readComposerQueue(file, ["w"])).toEqual({});
    await writeFile(file, JSON.stringify({ w: ["一", 2], gone: ["二"] }));
    expect(await readComposerQueue(file, ["w"])).toEqual({ w: ["一"] });
    await writeFile(file, "{坏");
    expect(await readComposerQueue(file, ["w"])).toEqual({});
  });
});
