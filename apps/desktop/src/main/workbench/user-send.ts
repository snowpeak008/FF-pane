/**
 * 用户从独立输入框发的话，打进这个窗口的终端（docs/独立输入框与文本插件计划.md §4）。
 *
 * - 这是输入框的话唯一往终端写的地方。窗口之间的消息、平台提醒走 idle-deliver.ts，不经过这里。
 * - 发之前看屏幕：看不到 CLI 的输入框（权限确认、选择菜单、还没启动好）不发；框里有没发完的字不发。
 * - 换行用 Alt+Enter。真机（2026-12-24，Claude Code 2.1.330、codex-cli 0.179.0、agy 1.6.1）：
 *   Claude、Codex 收到的原文一字不差。括号粘贴不能用：Codex 把换行全吃掉；Claude 会把多行或
 *   很长的字包成 <pasted_content>，当成粘贴来的材料，不当成用户说的话。直接送 \n 也不行：
 *   Claude 当成提交，Codex 偶尔丢换行。
 * - 看到字再回车，之后看输入框有没有清空。忙的时候 CLI 会先收着这句话，「一轮开始」的信号来得很晚，
 *   所以不靠它。
 * - 补回车只在看得到输入框、字还在里面时做：看不到输入框时屏幕上可能是权限确认，回车会误选。
 * - Grok、Cursor 的屏幕没核对过（没登录）：只按权限信号挡，只收单行，写完就算发出。
 */

import {
  CODEX_SUBMIT_DELAY_MS,
  type DeliverPhase,
  ECHO_POLL_MS,
  ECHO_SETTLE_MS,
  ECHO_WAIT_MAX_MS,
} from "./idle-deliver";
import {
  type PromptRuntime,
  readComposerInput,
  readPromptScreen,
  screenShowsTail,
} from "./prompt-ready";

/** 一次最多发这么多字。再长应该写成文件。 */
export const USER_SEND_MAX_CHARS = 20_000;
/** 换行键：Alt+Enter。 */
export const NEWLINE_KEYS = "\u001b\r";
/**
 * 等 CLI 把字读进框里：框里一直没变化，过这么久就不等了；还在往前读就接着等，最多 ECHO_TOTAL_MAX_MS。
 * Codex 读长文时先不显示、读完才出占位（每个字约 1 毫秒），所以按字数放宽。
 */
export const ECHO_STALL_PER_CHAR_MS = 2;
export const ECHO_TOTAL_MAX_MS = 180_000;
/** 像是读完了但说不准（compareInput 的 maybe）：框里的字这么久没变才按回车。 */
export const MAYBE_SETTLE_MS = 1500;
/** screenFullOfOurs 看屏幕底部这么多行。 */
const FULL_LINES = 10;
/** 认不出输入框时再看这么多眼。 */
const BOX_LOOKS = 5;
const CLEAR_ROUNDS = 5;
const CLEAR_LOOK_MS = 400;
/** 等平台打完字最多这么久。平台核对一次要 4 秒，可能补一次。 */
export const HOLD_WAIT_MAX_MS = 15_000;
export const HOLD_POLL_MS = 100;
/** 回车后看这么久输入框有没有清空。 */
export const VERIFY_MAX_MS = 4000;
export const VERIFY_POLL_MS = 150;
/** 排着的话多久看一次能不能发。 */
export const QUEUE_TICK_MS = 500;
/** 空闲并且输出安静这么久才发排着的。 */
export const QUEUE_QUIET_MS = 1000;
/** 排着的被挡下（菜单、草稿）后隔这么久再试。 */
export const QUEUE_RETRY_MS = 2000;

export type UserSendOutcome =
  /** 发出去了。 */
  | "sent"
  /** 排上了，等空闲。 */
  | "queued"
  /** 回车按了，但没看到输入框清空，也看不到输入框。要用户看一眼。 */
  | "unconfirmed"
  /** 没提交成，字已从终端清掉。 */
  | "not-submitted"
  /** 屏幕上看不到输入框：权限确认、选择菜单，或还没启动好。 */
  | "menu"
  /** CLI 自己的输入框里有没发完的字。 */
  | "draft"
  /** 平台一直在往这个终端打字。 */
  | "platform-typing"
  /** 窗口没在运行。 */
  | "stopped"
  /** 这种 CLI 还不能发多行。 */
  | "multiline"
  | "too-long"
  | "empty";

export interface UserQueueItem {
  readonly id: string;
  readonly text: string;
  /** 不自动发，等用户点：上次没提交成，或是重开软件后留下来的。 */
  readonly held: boolean;
}

export interface UserSendTarget {
  readonly terminalId: string;
  /** 屏幕样子核对过的 CLI。Grok、Cursor 为 undefined。 */
  readonly runtime?: PromptRuntime;
  readonly lastOutputAt: number;
}

export interface UserSendDeps {
  /** 这个窗口正在跑的终端。 */
  readonly target: (windowId: string) => UserSendTarget | undefined;
  readonly write: (terminalId: string, data: string) => void;
  /** 渲染后的屏幕。solid 只留正常颜色的字。 */
  readonly screen: (terminalId: string, solid: boolean) => Promise<string | undefined>;
  readonly phaseOf: (terminalId: string) => DeliverPhase;
  readonly hold: (terminalId: string) => (() => void) | undefined;
  readonly setUserWaiting: (terminalId: string, waiting: boolean) => void;
  /** 替用户按了回车：和用户自己在终端里按一样记。 */
  readonly noteSubmit: (terminalId: string) => void;
  /** 窗口停在「等事件」里（在线监管）：一直算忙，但随时可以插话。 */
  readonly isWaitingEvents: (windowId: string) => boolean;
  readonly newId: () => string;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly onQueueChanged: (windowId: string, items: readonly UserQueueItem[]) => void;
}

export interface UserSender {
  send(windowId: string, text: string): Promise<UserSendOutcome>;
  enqueue(windowId: string, text: string): UserSendOutcome;
  queue(windowId: string): readonly UserQueueItem[];
  remove(windowId: string, id: string): boolean;
  /** 立即发排着的这条。没发成就放回原位。 */
  sendQueued(windowId: string, id: string): Promise<UserSendOutcome>;
  /** 定时调用：空闲了就发排着的第一条。 */
  tick(): Promise<void>;
  /** 存盘用：窗口 → 排着的话。 */
  snapshot(): Readonly<Record<string, readonly string[]>>;
  /** 重开软件后放回来，都不自动发。 */
  restore(saved: Readonly<Record<string, readonly string[]>>): void;
}

/** 去掉控制字符（ESC 会变成按键），换行统一成 \n，去掉末尾空白。 */
export function cleanUserText(text: string): string {
  let out = "";
  for (const char of text.replace(/\r\n?/g, "\n")) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\n") {
      out += char;
    } else if (char === "\t") {
      // Tab 在 CLI 里是补全键。
      out += "  ";
    } else if (code >= 0x20 && !(code >= 0x7f && code <= 0x9f)) {
      out += char;
    }
  }
  return out.replace(/^\n+/, "").trimEnd();
}

/** 屏幕最下面有「❯ 1. …」这样的选项：权限确认或选择菜单。 */
const CHOICE = /^\s*[❯>›]\s*\d+\.\s/;
export function screenHasChoices(screen: string): boolean {
  const lines = screen.split("\n").filter((line) => line.trim() !== "");
  return lines.slice(-16).some((line) => CHOICE.test(line));
}

/**
 * 只留文字和数字来比：空白、折行、标点、表情在屏幕上画出来可能不一样。
 * 全是标点或表情的，退回只去空白。
 */
function essence(text: string): string {
  const words = text.replace(/[^\p{L}\p{N}]+/gu, "");
  return words === "" ? text.replace(/\s+/g, "") : words;
}

/** 字很多时 CLI 只显示一个占位：Codex 是「[Pasted Content 1972 chars]」。 */
const PLACEHOLDER = /\[Pasted (?:text|Content)[^\]]*\]/gi;

/**
 * 框里的字是不是我们打的那段，读到哪了。
 * - all：整段都在。part：还没读完。maybe：像是读完了，但文字自己重复，或占位没写字数，说不准。
 * - other：不是我们的字。
 * 框有最高高度，字多时只露出最后一截，所以露出来的整段要对得上原文的结尾；
 * 只比最后几个字不行：每行结尾一样时，才读到第 4 行就会认成读完了（2026-12-24 满载时复现）。
 */
export function compareInput(body: string, text: string): "all" | "part" | "maybe" | "other" {
  const holders = body.match(PLACEHOLDER);
  if (holders !== null) {
    const counts = holders.map((holder) => /(\d+) chars/i.exec(holder)?.[1]);
    if (counts.some((count) => count === undefined)) {
      return "maybe";
    }
    const rest = [...body.replace(PLACEHOLDER, "").trim()].length;
    const read = counts.reduce((sum, count) => sum + Number(count), rest);
    // 占位外面的字去过折行，允许差几个。
    return read >= [...text].length - 8 ? "all" : "part";
  }
  const shown = essence(body);
  const ours = essence(text);
  if (shown === ours) {
    return "all";
  }
  if (shown === "") {
    return "other";
  }
  if (ours.startsWith(shown)) {
    return ours.endsWith(shown) ? "maybe" : "part";
  }
  if (ours.endsWith(shown)) {
    // 原文自己重复，前面也有一样的一段：分不清是读到了前面还是读完了。
    return ours.indexOf(shown) === ours.length - shown.length ? "all" : "maybe";
  }
  return ours.includes(shown) ? "part" : "other";
}

/** 屏幕最下面几行有字的。 */
function bottomOf(screen: string): readonly string[] {
  return screen
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-FULL_LINES);
}

/**
 * 字多到撑满整个屏幕：Codex 把状态行都挤没了，认不出框，最后一行也可能没露出来。
 * 屏幕底部这一大段全是我们的原文、也没有选项，就是这种情况。
 */
function screenFullOfOurs(screen: string, text: string): boolean {
  if (screenHasChoices(screen)) {
    return false;
  }
  const bottom = bottomOf(screen);
  return (
    bottom.length === FULL_LINES &&
    essence(text).includes(essence(bottom.join("").replaceAll("›", "")))
  );
}

/** 末尾是 @路径 时 CLI 会弹补全，回车先被补全吃掉；补一个空格把它关掉。 */
function keysFor(text: string): string {
  const body = text.replaceAll("\n", NEWLINE_KEYS);
  return /(^|\s)@\S*$/.test(text) ? `${body} ` : body;
}

export function createUserSender(deps: UserSendDeps): UserSender {
  const queues = new Map<string, UserQueueItem[]>();
  const retryAt = new Map<string, number>();
  /** 正在往这个窗口发。同一个窗口一次只发一条。 */
  const sending = new Set<string>();

  const changed = (windowId: string): void => {
    deps.onQueueChanged(windowId, queues.get(windowId) ?? []);
  };

  /** 输入框里有没有字。undefined = 看不到输入框。 */
  const draftOf = async (
    terminalId: string,
    runtime: PromptRuntime,
  ): Promise<boolean | undefined> => {
    const screen = await deps.screen(terminalId, true);
    const body = screen === undefined ? undefined : readComposerInput(screen, runtime);
    return body === undefined ? undefined : body !== "";
  };

  const alive = (windowId: string, terminalId: string): boolean =>
    deps.target(windowId)?.terminalId === terminalId;

  /** 等 CLI 把字读进输入框。false = 等满了也没看到，或者中途弹出了选项。 */
  const waitEcho = async (
    windowId: string,
    terminalId: string,
    runtime: PromptRuntime,
    text: string,
  ): Promise<boolean> => {
    const deadline = deps.now() + ECHO_TOTAL_MAX_MS;
    const stall = ECHO_WAIT_MAX_MS + text.length * ECHO_STALL_PER_CHAR_MS;
    let last = "";
    let sameSince = deps.now();
    let match: ReturnType<typeof compareInput> = "part";
    while (deps.now() < deadline && deps.now() - sameSince < stall && alive(windowId, terminalId)) {
      await deps.sleep(ECHO_POLL_MS);
      const screen = await deps.screen(terminalId, false);
      if (screen === undefined) {
        continue;
      }
      const body = readComposerInput(screen, runtime);
      if (body !== undefined) {
        if (body !== last) {
          last = body;
          sameSince = deps.now();
        }
        match = compareInput(body, text);
        const still = deps.now() - sameSince;
        if (
          (match === "all" && still >= ECHO_SETTLE_MS) ||
          (match === "maybe" && still >= MAYBE_SETTLE_MS)
        ) {
          return true;
        }
      } else if (!screenHasChoices(screen)) {
        // 认不出框：框撑满了整屏，或者 agy 的 /命令 补全列表挡在下面。看屏幕底部，同样要等它不再变。
        const full = screenFullOfOurs(screen, text);
        if (full || screenShowsTail(screen, text)) {
          const bottom = bottomOf(screen).join("");
          if (bottom !== last) {
            last = bottom;
            sameSince = deps.now();
          } else if (deps.now() - sameSince >= (full ? MAYBE_SETTLE_MS : ECHO_SETTLE_MS)) {
            return true;
          }
        }
      }
    }
    // 停住很久、也认不出是读了一半：多半是画出来的样子特别，框里确实有字就照常按回车。
    // 认得出没读完（part）的绝不按，按了只会多出一行或发出半截。
    return match === "other" && (await draftOf(terminalId, runtime)) === true;
  };

  /** 清掉我们打进去的字，看到框空了才算。Ctrl+U 一次清一行。 */
  const clearInput = async (
    terminalId: string,
    runtime: PromptRuntime,
    text: string,
  ): Promise<boolean> => {
    for (let round = 0; round < CLEAR_ROUNDS; round += 1) {
      deps.write(terminalId, "\u0015".repeat(Math.min(200, text.split("\n").length * 2 + 4)));
      await deps.sleep(CLEAR_LOOK_MS);
      const draft = await draftOf(terminalId, runtime);
      if (draft !== true) {
        return draft === false;
      }
    }
    return false;
  };

  /** 回车之后：输入框空了就是发出去了。 */
  const waitCleared = async (
    windowId: string,
    terminalId: string,
    runtime: PromptRuntime,
  ): Promise<boolean | undefined> => {
    const deadline = deps.now() + VERIFY_MAX_MS;
    let last: boolean | undefined;
    while (deps.now() < deadline) {
      await deps.sleep(VERIFY_POLL_MS);
      if (!alive(windowId, terminalId)) {
        return undefined;
      }
      last = await draftOf(terminalId, runtime);
      if (last === false) {
        return false;
      }
    }
    return last;
  };

  const typeInto = async (
    windowId: string,
    terminalId: string,
    runtime: PromptRuntime,
    text: string,
  ): Promise<UserSendOutcome> => {
    let draft = await draftOf(terminalId, runtime);
    // CLI 正画到一半时可能一下子认不出，多看几眼再下结论。
    for (let look = 0; draft === undefined && look < BOX_LOOKS; look += 1) {
      await deps.sleep(ECHO_POLL_MS);
      draft = await draftOf(terminalId, runtime);
    }
    if (draft !== false) {
      return draft === true ? "draft" : "menu";
    }
    const slash = text.startsWith("/");
    deps.write(terminalId, keysFor(text));
    if (!(await waitEcho(windowId, terminalId, runtime, text))) {
      // 弹出了权限确认，或者电脑太卡、CLI 还没读完：不按回车，请用户看一眼。
      return alive(windowId, terminalId) ? "unconfirmed" : "stopped";
    }
    deps.write(terminalId, "\r");
    deps.noteSubmit(terminalId);
    for (let retried = false; ; retried = true) {
      const left = await waitCleared(windowId, terminalId, runtime);
      if (left === false) {
        return "sent";
      }
      if (left === undefined) {
        if (!alive(windowId, terminalId)) {
          return "stopped";
        }
        // /model 之类回车后弹出菜单，本来就看不到输入框。
        const screen = await deps.screen(terminalId, false);
        const stillThere =
          screen !== undefined &&
          !screenHasChoices(screen) &&
          (screenShowsTail(screen, text) || screenFullOfOurs(screen, text));
        return slash || !stillThere ? "sent" : "unconfirmed";
      }
      const plain = await deps.screen(terminalId, false);
      const body = plain === undefined ? undefined : readComposerInput(plain, runtime);
      if (body === undefined || compareInput(body, text) === "other") {
        // 框里是别的字（用户正在终端里打，或 CLI 自己填的）：我们的那段已经走了。
        return "sent";
      }
      if (retried) {
        // 不留在 CLI 的框里，草稿还给输入框。清不掉就请用户看一眼，免得两边都有。
        return (await clearInput(terminalId, runtime, text)) ? "not-submitted" : "unconfirmed";
      }
      deps.write(terminalId, "\r");
    }
  };

  const send = async (windowId: string, raw: string): Promise<UserSendOutcome> => {
    const text = cleanUserText(raw);
    if (text === "") {
      return "empty";
    }
    if (text.length > USER_SEND_MAX_CHARS) {
      return "too-long";
    }
    const target = deps.target(windowId);
    if (target === undefined) {
      return "stopped";
    }
    const { terminalId, runtime } = target;
    if (runtime === undefined && text.includes("\n")) {
      return "multiline";
    }
    if (sending.has(windowId)) {
      return "platform-typing";
    }
    sending.add(windowId);
    let release: (() => void) | undefined;
    try {
      const deadline = deps.now() + HOLD_WAIT_MAX_MS;
      release = deps.hold(terminalId);
      while (release === undefined) {
        if (deps.now() >= deadline) {
          return "platform-typing";
        }
        await deps.sleep(HOLD_POLL_MS);
        if (!alive(windowId, terminalId)) {
          return "stopped";
        }
        release = deps.hold(terminalId);
      }
      if (runtime !== undefined) {
        return await typeInto(windowId, terminalId, runtime, text);
      }
      if (deps.phaseOf(terminalId) === "blocked") {
        return "menu";
      }
      deps.write(terminalId, keysFor(text));
      await deps.sleep(CODEX_SUBMIT_DELAY_MS);
      deps.write(terminalId, "\r");
      deps.noteSubmit(terminalId);
      return "sent";
    } catch {
      // 终端刚好没了，写不进去。
      return "stopped";
    } finally {
      release?.();
      sending.delete(windowId);
    }
  };

  /** 从队列里拿出来发，没发成放回原位。 */
  const sendItem = async (windowId: string, item: UserQueueItem): Promise<UserSendOutcome> => {
    const outcome = await send(windowId, item.text);
    const items = queues.get(windowId);
    const index = items?.findIndex((entry) => entry.id === item.id) ?? -1;
    if (items === undefined || index < 0) {
      return outcome;
    }
    if (outcome === "sent" || outcome === "unconfirmed" || outcome === "empty") {
      items.splice(index, 1);
      changed(windowId);
    } else if (outcome === "not-submitted" || outcome === "multiline" || outcome === "too-long") {
      items[index] = { ...item, held: true };
      changed(windowId);
    }
    return outcome;
  };

  const readyForQueue = async (windowId: string, target: UserSendTarget): Promise<boolean> => {
    if (deps.now() - target.lastOutputAt < QUEUE_QUIET_MS) {
      return false;
    }
    if (deps.isWaitingEvents(windowId)) {
      return true;
    }
    const phase = deps.phaseOf(target.terminalId);
    if (phase === "idle") {
      return true;
    }
    // 刚启动或续接、还没跑过一轮：看屏幕。
    if (phase !== "unknown" || target.runtime === undefined) {
      return false;
    }
    const screen = await deps.screen(target.terminalId, false);
    return screen !== undefined && readPromptScreen(screen, target.runtime).ready;
  };

  return {
    send,
    enqueue(windowId, raw) {
      const text = cleanUserText(raw);
      if (text === "") {
        return "empty";
      }
      if (text.length > USER_SEND_MAX_CHARS) {
        return "too-long";
      }
      const items = queues.get(windowId) ?? [];
      items.push({ id: deps.newId(), text, held: false });
      queues.set(windowId, items);
      changed(windowId);
      return "queued";
    },
    queue: (windowId) => [...(queues.get(windowId) ?? [])],
    remove(windowId, id) {
      const items = queues.get(windowId) ?? [];
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) {
        return false;
      }
      items.splice(index, 1);
      changed(windowId);
      return true;
    },
    async sendQueued(windowId, id) {
      const item = queues.get(windowId)?.find((entry) => entry.id === id);
      return item === undefined ? "empty" : await sendItem(windowId, item);
    },
    async tick() {
      await Promise.all(
        [...queues.entries()].map(async ([windowId, items]) => {
          const target = deps.target(windowId);
          const next = items.find((item) => !item.held);
          if (target !== undefined) {
            deps.setUserWaiting(target.terminalId, next !== undefined);
          }
          if (items.length === 0) {
            queues.delete(windowId);
            return;
          }
          if (
            next === undefined ||
            target === undefined ||
            sending.has(windowId) ||
            deps.now() < (retryAt.get(windowId) ?? 0) ||
            !(await readyForQueue(windowId, target))
          ) {
            return;
          }
          const outcome = await sendItem(windowId, next);
          if (outcome === "sent") {
            retryAt.delete(windowId);
          } else {
            retryAt.set(windowId, deps.now() + QUEUE_RETRY_MS);
          }
        }),
      );
    },
    snapshot() {
      const out: Record<string, readonly string[]> = {};
      for (const [windowId, items] of queues) {
        if (items.length > 0) {
          out[windowId] = items.map((item) => item.text);
        }
      }
      return out;
    },
    restore(saved) {
      for (const [windowId, texts] of Object.entries(saved)) {
        if (texts.length > 0 && !queues.has(windowId)) {
          queues.set(
            windowId,
            texts.map((text) => ({ id: deps.newId(), text, held: true })),
          );
        }
      }
    },
  };
}
