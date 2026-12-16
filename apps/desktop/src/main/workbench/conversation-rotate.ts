/**
 * 对话过长自动换新对话（docs/对话过长自动换新对话计划.md §4.2、§5）。
 *
 * 每个窗口一个小状态机，挂在「一轮正常结束」上：
 * 1. 空闲时量一次上下文，没超不动；
 * 2. 超了，请它把交接写进自己的交接页，写完停下；
 * 3. 交接页写成后，下一次一轮结束、窗口空闲且没有排队的消息，就开新对话并补发交接；
 * 4. 请了 20 分钟还没写，就不换了，提示用户，1 小时内不再请；
 * 5. 上次换完不到 20 分钟又要换（交接材料太大，换完起步就超），停用这个窗口的自动换，提示用户。
 *
 * 只给管理者窗口用，默认关（Tony 2026-12-17：执行者干活中途不能被强制重开）。
 * 关软件时另有一步（§4.3）：超了的先请它写交接，写成了下次打开才开新对话。
 *
 * 只管状态和时机；量、投递、重启、提示都由调用方注入。
 */

import type { WorkbenchRole } from "@ff-pane/shared";
import type { WorkbenchRotateNotice } from "../../shared-ipc/contracts";
import type { ContextSize } from "./context-size";
import { rotateHandoffPageName, tokensInWan } from "./resume-handoff";

/** 请它写交接后最多等这么久。 */
export const ROTATE_ASK_TIMEOUT_MS = 20 * 60_000;
/** 请了没写成，这么久之内不再请。 */
export const ROTATE_COOLDOWN_MS = 60 * 60_000;
/** 上次换完不到这么久又要换，就当是在循环换，停用。 */
export const ROTATE_MIN_GAP_MS = 20 * 60_000;
/** 交接页最多这么多字。再长新对话一开场就背着它。 */
export const ROTATE_HANDOFF_MAX_CHARS = 4000;
/** 模型自报了上下文窗口（Codex）时，阈值不超过窗口的这个比例。 */
export const ROTATE_WINDOW_SHARE = 0.6;

/** 读得出上下文大小的窗口种类。 */
const MEASURABLE_KINDS: ReadonlySet<string> = new Set(["claude", "deepseek", "codex"]);

/** 实际阈值：0 表示不换。模型窗口小（Codex）时按窗口比例封顶。 */
export function rotateThreshold(rotateAtTokens: number, windowTokens?: number): number {
  if (!(rotateAtTokens > 0)) {
    return 0;
  }
  if (windowTokens !== undefined && windowTokens > 0) {
    return Math.min(rotateAtTokens, Math.floor(windowTokens * ROTATE_WINDOW_SHARE));
  }
  return rotateAtTokens;
}

/** 这个窗口归不归自动换管：管理者、读得出上下文、阈值开着。 */
export function rotateApplies(input: {
  readonly role: WorkbenchRole | undefined;
  readonly kind: string | undefined;
  readonly rotateAtTokens: number;
}): boolean {
  return (
    input.role === "manager" &&
    input.kind !== undefined &&
    MEASURABLE_KINDS.has(input.kind) &&
    input.rotateAtTokens > 0
  );
}

/** 请窗口写交接的那一句。一行，不带换行。 */
export function rotateAskText(windowId: string, tokens: number): string {
  return `[换新对话] 这段对话的上下文已经约 ${tokensInWan(tokens)} 万 token，平台马上给你换一段新对话（省用量）。先用 ffpane_write_status 覆盖写「${rotateHandoffPageName(windowId)}」，最多 ${ROTATE_HANDOFF_MAX_CHARS} 字，写这五项：①你是谁、目标是什么 ②手上在做什么、做到哪一步 ③在等谁、谁在等你 ④定了的事、要守的规矩（只写结论，不抄过程和记录）⑤下一步。写完就停下，不要开始新的活。`;
}

/** 关软件前请它写交接的那一句。一行，不带换行。 */
export function rotateQuitAskText(windowId: string, tokens: number): string {
  return `[换新对话] 软件马上要关了。这段对话的上下文已经约 ${tokensInWan(tokens)} 万 token，下次打开时平台会给你开新对话（省用量）。现在先用 ffpane_write_status 覆盖写「${rotateHandoffPageName(windowId)}」，最多 ${ROTATE_HANDOFF_MAX_CHARS} 字，写这五项：①你是谁、目标是什么 ②手上在做什么、做到哪一步 ③在等谁、谁在等你 ④定了的事、要守的规矩（只写结论，不抄过程和记录）⑤下一步。写完就停下，不要开始新的活。`;
}

export interface RotateFacts {
  readonly role: WorkbenchRole | undefined;
  readonly kind: string | undefined;
  /** 窗口设置的阈值，0 = 关。 */
  readonly rotateAtTokens: number;
  /** 可以动它：空闲、没有排队要投的消息、不在等批准、不在线等事件、没在重启。 */
  readonly ready: boolean;
}

export type RotateNotice = WorkbenchRotateNotice;

export interface ConversationRotatorDeps {
  readonly now: () => number;
  readonly facts: (windowId: string) => Promise<RotateFacts | undefined>;
  readonly measure: (windowId: string) => Promise<ContextSize | undefined>;
  /** 把一句话投给窗口（空闲时送达）。 */
  readonly ask: (windowId: string, text: string) => void;
  /** 开新对话并补发交接。 */
  readonly rotate: (
    windowId: string,
    tokens: number,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  readonly notify: (windowId: string, notice: RotateNotice) => void;
}

type WindowState =
  | {
      readonly phase: "watch";
      readonly cooldownUntil?: number;
      readonly lastRotatedAt?: number;
      readonly stuck?: boolean;
    }
  | {
      readonly phase: "asked";
      readonly askedAt: number;
      readonly tokens: number;
      readonly written: boolean;
      readonly lastRotatedAt?: number;
    }
  | { readonly phase: "rotating"; readonly tokens: number };

export interface ConversationRotator {
  /** 一轮正常结束（不是出错结束）。 */
  onTurnEnd(windowId: string): Promise<void>;
  /** 窗口写了自己的交接页。 */
  onHandoffWritten(windowId: string): void;
  /** 平台给它开了新对话（重启时因为太长没续接）：从这时起算两次换之间的间隔。 */
  noteRotated(windowId: string): void;
  /** 正在换（重启进程中）。别的流程这时不要插手。 */
  isRotating(windowId: string): boolean;
  /** 设置改了：清掉停用和冷却。 */
  reset(windowId: string): void;
  /**
   * 关软件前：请它写交接。已经写好（运行中请过、写了还没换）回 written；否则投一句、回 asked。
   * 之后用 handoffWritten 查有没有写成。
   */
  askForQuit(windowId: string, tokens: number): "written" | "asked";
  /** 这次请的交接写成了没有。 */
  handoffWritten(windowId: string): boolean;
  /** 软件在关：一轮结束时不再量、不再换。 */
  setClosing(closing: boolean): void;
  forget(windowId: string): void;
}

export function createConversationRotator(deps: ConversationRotatorDeps): ConversationRotator {
  const states = new Map<string, WindowState>();
  const inFlight = new Set<string>();
  let closing = false;
  /** 上次看到的阈值设置：用户改了就清掉停用和冷却。 */
  const settingSeen = new Map<string, number>();
  const stateOf = (windowId: string): WindowState => states.get(windowId) ?? { phase: "watch" };
  const lastRotatedOf = (state: WindowState): number | undefined =>
    state.phase === "rotating" ? undefined : state.lastRotatedAt;

  const doRotate = async (windowId: string, tokens: number, previous: WindowState) => {
    states.set(windowId, { phase: "rotating", tokens });
    let outcome: { readonly ok: true } | { readonly ok: false; readonly error: string };
    try {
      outcome = await deps.rotate(windowId, tokens);
    } catch (error) {
      outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (outcome.ok) {
      states.set(windowId, { phase: "watch", lastRotatedAt: deps.now() });
      deps.notify(windowId, {
        kind: "rotated",
        tokens,
        handoffPagePath: `.ffpane/briefs/${rotateHandoffPageName(windowId)}.md`,
      });
      return;
    }
    const lastRotatedAt = lastRotatedOf(previous);
    states.set(windowId, {
      phase: "watch",
      cooldownUntil: deps.now() + ROTATE_COOLDOWN_MS,
      ...(lastRotatedAt !== undefined ? { lastRotatedAt } : {}),
    });
    deps.notify(windowId, { kind: "failed", tokens, error: outcome.error });
  };

  const step = async (windowId: string): Promise<void> => {
    const state = stateOf(windowId);
    if (state.phase === "rotating") {
      return;
    }
    const facts = await deps.facts(windowId);
    if (facts !== undefined) {
      const seen = settingSeen.get(windowId);
      settingSeen.set(windowId, facts.rotateAtTokens);
      if (seen !== undefined && seen !== facts.rotateAtTokens && state.phase === "watch") {
        states.delete(windowId);
        return step(windowId);
      }
    }
    if (facts === undefined || !rotateApplies(facts)) {
      // 角色改成普通窗口或关了：请过的也作罢。
      if (state.phase === "asked") {
        const lastRotatedAt = lastRotatedOf(state);
        states.set(windowId, {
          phase: "watch",
          ...(lastRotatedAt !== undefined ? { lastRotatedAt } : {}),
        });
      }
      return;
    }
    const now = deps.now();
    if (state.phase === "asked") {
      if (state.written) {
        if (facts.ready) {
          await doRotate(windowId, state.tokens, state);
        }
        return;
      }
      if (now - state.askedAt > ROTATE_ASK_TIMEOUT_MS) {
        const lastRotatedAt = lastRotatedOf(state);
        states.set(windowId, {
          phase: "watch",
          cooldownUntil: now + ROTATE_COOLDOWN_MS,
          ...(lastRotatedAt !== undefined ? { lastRotatedAt } : {}),
        });
        deps.notify(windowId, { kind: "not-written", tokens: state.tokens });
      }
      return;
    }
    if (state.stuck === true || !facts.ready) {
      return;
    }
    if (state.cooldownUntil !== undefined && now < state.cooldownUntil) {
      return;
    }
    const size = await deps.measure(windowId);
    if (size === undefined) {
      return;
    }
    const threshold = rotateThreshold(facts.rotateAtTokens, size.windowTokens);
    if (threshold <= 0 || size.tokens < threshold) {
      return;
    }
    if (state.lastRotatedAt !== undefined && now - state.lastRotatedAt < ROTATE_MIN_GAP_MS) {
      states.set(windowId, { ...state, stuck: true });
      deps.notify(windowId, { kind: "stuck", tokens: size.tokens, threshold });
      return;
    }
    deps.ask(windowId, rotateAskText(windowId, size.tokens));
    states.set(windowId, {
      phase: "asked",
      askedAt: now,
      tokens: size.tokens,
      written: false,
      ...(state.lastRotatedAt !== undefined ? { lastRotatedAt: state.lastRotatedAt } : {}),
    });
  };

  return {
    async onTurnEnd(windowId) {
      if (closing || inFlight.has(windowId)) {
        return;
      }
      inFlight.add(windowId);
      try {
        await step(windowId);
      } catch (error) {
        console.error(`[wb-rotate] ${windowId}: ${String(error)}`);
      } finally {
        inFlight.delete(windowId);
      }
    },
    onHandoffWritten(windowId) {
      const state = stateOf(windowId);
      if (state.phase === "asked" && !state.written) {
        states.set(windowId, { ...state, written: true });
      }
    },
    noteRotated(windowId) {
      states.set(windowId, { phase: "watch", lastRotatedAt: deps.now() });
    },
    isRotating(windowId) {
      return stateOf(windowId).phase === "rotating";
    },
    reset(windowId) {
      // 用户改了设置就是要它重新算：停用、冷却、上次换的时间都清掉。
      if (stateOf(windowId).phase === "watch") {
        states.delete(windowId);
      }
    },
    askForQuit(windowId, tokens) {
      const state = stateOf(windowId);
      if (state.phase === "asked") {
        // 运行中已经请过：写了就直接用，没写就等它（那一句还在路上，不再发一遍）。
        return state.written ? "written" : "asked";
      }
      deps.ask(windowId, rotateQuitAskText(windowId, tokens));
      const lastRotatedAt = lastRotatedOf(state);
      states.set(windowId, {
        phase: "asked",
        askedAt: deps.now(),
        tokens,
        written: false,
        ...(lastRotatedAt !== undefined ? { lastRotatedAt } : {}),
      });
      return "asked";
    },
    handoffWritten(windowId) {
      const state = stateOf(windowId);
      return state.phase === "asked" && state.written;
    },
    setClosing(value) {
      closing = value;
    },
    forget(windowId) {
      states.delete(windowId);
      settingSeen.delete(windowId);
      inFlight.delete(windowId);
    },
  };
}
