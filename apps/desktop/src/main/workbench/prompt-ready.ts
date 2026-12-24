/**
 * 从渲染后的屏幕看 CLI 是不是停在空闲的输入提示符上，顺带读出屏幕上显示的模型和思考强度。
 *
 * 只用来补回合信号的空缺：重启过的窗口还没跑过一轮，收不到 Stop；上一轮被 Esc 打断也没有 Stop；
 * 批准过的确认框没有能配对的结束信号，一直显示等批准。
 * 屏幕样子按真机核对（Claude Code 2.1.302、codex-cli 0.162.0，2026-10-21）：
 * - Claude：输入框是上下两条横线夹着的「❯ 」行；干活时上方有「… esc to interrupt」。
 *   信任目录、权限确认这类对话框的「❯ 1. Yes」「❯ No, exit」上面不是横线。
 *   开头横幅「Opus 5.5 with high effort · …」写着模型和强度。
 *   环境里没有 TERM、WT_SESSION 时 Claude 把「❯」画成「>」（2.1.330 实测，2026-12-12），两种都认。
 * - Codex：输入行是「› 」开头，下面一行是「GPT-6.1-Sol high · 目录」或「? for shortcuts」；
 *   干活时上方有「Working (2s • esc to interrupt)」；选择器的行是「› 1. …」，底下有「enter select · esc back」；
 *   还没启动好时打字会出现「Waiting for startup」。/model 选完会打出「Model changed to gpt-6-astra xhigh …」。
 *   有新版本时启动几秒后会弹「1. Update now / 2. Skip」，底下是「enter continue · esc skip」，也不算空闲。
 * - agy（Antigravity CLI 1.5.31，2026-12-15 真机渲染）：输入框是上下两条横线夹着的「> 」行，下沿横线下面
 *   只有一行状态：空闲是「? for shortcuts … Gemini 4 Carbon · medium」，框里有字时只剩「模型 · 强度」，
 *   干活时开头是「esc to cancel」。启动、续接时都不发钩子，要等第一句话才有 SessionStart，
 *   所以平台重启、续接过的 agy 只能靠看屏幕判空闲（2026-12-15 现场：换模型后消息一直等用户点立即发送）。
 *   历史里用户说过的话也是「横线 + > 那句话」，只认最下面那对横线。权限确认框的选项是「> 1. Yes」。
 */

import type { DeliverPhase } from "./idle-deliver";

export type PromptRuntime = "claude-code" | "codex" | "agy";

export interface PromptScreen {
  /** 停在空闲的输入提示符上。 */
  readonly ready: boolean;
  /** 屏幕上有在干活、在启动或在等选择的迹象。 */
  readonly busy: boolean;
  readonly model?: string;
  readonly effort?: string;
}

/** 只看屏幕最后这么多行。 */
const TAIL_LINES = 40;
/** 提示符应当在最后这么多行里。 */
const PROMPT_TAIL_LINES = 16;

const BUSY_MARKERS = [
  /esc to interrupt/i,
  /waiting for startup/i,
  /\bWorking \(/,
  /enter select/i,
  /enter continue/i,
  /esc skip/i,
  /esc back/i,
  /enter to confirm/i,
  /esc to cancel/i,
  /\bs session\b/i,
  /do you want to/i,
];

const RULE = /^\s*─{12,}\s*$/;
/** Claude 输入框的提示符。 */
const CLAUDE_PROMPT = /^[❯>](\s|$)/;
/** 对话框里的选项行「❯ 1. Yes」，不是输入框。 */
const CHOICE_LINE = /^[❯>›]\s*\d+\./;
const EFFORT_WORD = "(none|minimal|low|medium|high|xhigh|extra high|max|ultra)";
const CODEX_STATUS = new RegExp(`^\\s*([A-Za-z][\\w.\\-]*)\\s+${EFFORT_WORD}\\s+·`, "i");
const CODEX_CHANGED = new RegExp(
  `Model changed to\\s+([\\w.\\-]+)\\s+${EFFORT_WORD}(?:\\s|$)`,
  "i",
);
const CLAUDE_BANNER = new RegExp(`([A-Z][\\w.\\- ]*?)\\s+with\\s+${EFFORT_WORD}\\s+effort`, "i");

function normalizeEffortWord(word: string): string {
  const lower = word.toLowerCase();
  return lower === "extra high" ? "xhigh" : lower;
}

function findLast<T>(
  lines: readonly string[],
  pick: (line: string) => T | undefined,
): T | undefined {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const found = pick(lines[index] ?? "");
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function claudeReady(lines: readonly string[]): boolean {
  const start = Math.max(0, lines.length - PROMPT_TAIL_LINES);
  for (let index = lines.length - 1; index >= start; index -= 1) {
    const line = lines[index] ?? "";
    if (!CLAUDE_PROMPT.test(line) || CHOICE_LINE.test(line)) {
      continue;
    }
    if (!RULE.test(lines[index - 1] ?? "")) {
      continue;
    }
    // 输入框可能换行成几行，下沿横线在后面几行里。
    for (let next = index + 1; next < Math.min(lines.length, index + 8); next += 1) {
      if (RULE.test(lines[next] ?? "")) {
        return true;
      }
    }
  }
  return false;
}

/** agy 的输入框：最下面那条横线之下最多一行状态，往上到「> 」行，它上面也是横线。 */
const AGY_PROMPT = /^>(\s|$)/;

function agyInputBox(
  lines: readonly string[],
): { readonly prompt: number; readonly lowerRule: number } | undefined {
  // 渲染出来的屏幕底部常有空行，从最后一行有字的往上数。
  let end = lines.length;
  while (end > 0 && (lines[end - 1] ?? "").trim() === "") {
    end -= 1;
  }
  const start = Math.max(0, end - PROMPT_TAIL_LINES);
  let lowerRule = -1;
  let below = 0;
  for (let index = end - 1; index >= start; index -= 1) {
    const line = lines[index] ?? "";
    if (RULE.test(line)) {
      lowerRule = index;
      break;
    }
    if (line.trim() !== "") {
      below += 1;
      if (below > 1) {
        // 横线下面不止一行状态：在弹菜单、选择器，或者根本不是输入框。
        return undefined;
      }
    }
  }
  if (lowerRule < 0) {
    return undefined;
  }
  for (
    let index = lowerRule - 1;
    index >= Math.max(start, lowerRule - INPUT_MAX_LINES);
    index -= 1
  ) {
    const line = lines[index] ?? "";
    if (RULE.test(line)) {
      return undefined;
    }
    if (AGY_PROMPT.test(line) && !CHOICE_LINE.test(line) && RULE.test(lines[index - 1] ?? "")) {
      return { prompt: index, lowerRule };
    }
  }
  return undefined;
}

function codexReady(lines: readonly string[]): boolean {
  const start = Math.max(0, lines.length - PROMPT_TAIL_LINES);
  for (let index = lines.length - 1; index >= start; index -= 1) {
    const line = lines[index] ?? "";
    if (!/^›(\s|$)/.test(line) || /^›\s*\d+\./.test(line)) {
      continue;
    }
    for (let next = index + 1; next < Math.min(lines.length, index + 6); next += 1) {
      const footer = lines[next] ?? "";
      if (/\? for shortcuts/.test(footer) || CODEX_STATUS.test(footer)) {
        return true;
      }
    }
  }
  return false;
}

export function readPromptScreen(text: string, runtime: PromptRuntime): PromptScreen {
  const all = text.split("\n").map((line) => line.replace(/\s+$/, ""));
  const lines = all.slice(Math.max(0, all.length - TAIL_LINES));
  const bottom = lines.slice(Math.max(0, lines.length - PROMPT_TAIL_LINES));
  const busy = bottom.some((line) => BUSY_MARKERS.some((marker) => marker.test(line)));
  const ready =
    !busy &&
    (runtime === "codex"
      ? codexReady(lines)
      : runtime === "agy"
        ? agyInputBox(lines) !== undefined
        : claudeReady(lines));
  let seen: { model: string; effort: string } | undefined;
  if (runtime === "agy") {
    // 屏幕上是「Gemini 4 Neon · high」，和启动参数 gemini-4-neon-high 对不上号，不从屏幕读模型。
    return { ready, busy };
  }
  if (runtime === "codex") {
    // /model 之后状态行不一定重画（真机见过切完还显示旧强度），有「Model changed」就以它为准。
    const pick =
      (pattern: RegExp) =>
      (line: string): { model: string; effort: string } | undefined => {
        const match = pattern.exec(line);
        return match?.[1] !== undefined && match[2] !== undefined
          ? { model: match[1].toLowerCase(), effort: normalizeEffortWord(match[2]) }
          : undefined;
      };
    seen = findLast(all, pick(CODEX_CHANGED)) ?? findLast(lines, pick(CODEX_STATUS));
  } else {
    seen = findLast(all, (line) => {
      const match = CLAUDE_BANNER.exec(line);
      return match?.[1] !== undefined && match[2] !== undefined
        ? {
            model: match[1].replace(/^[^A-Za-z]+/, "").trim(),
            effort: normalizeEffortWord(match[2]),
          }
        : undefined;
    });
  }
  return {
    ready,
    busy,
    ...(seen !== undefined ? { model: seen.model, effort: seen.effort } : {}),
  };
}

/** 输入框折行后最多看这么多行。 */
const INPUT_MAX_LINES = 8;

/**
 * 输入框里是不是还留着这段文字（回车没提交）。看不到输入框返回 undefined。
 * 只找开头一小段：长文字会折行，粘贴后 Claude 也可能把它显示成「[Pasted text …]」。
 * 不要求在最前面：输入框里原先就有别的字（比如终端应答漏进来的 `[?1;2c…`）时，
 * 这段接在后面，只看开头会误判成已经提交，文字其实还卡在框里（2026-10-23 实录）。
 */
export function inputStillHolds(
  text: string,
  runtime: PromptRuntime,
  wanted: string,
): boolean | undefined {
  const body = readInputBody(text, runtime);
  if (body === undefined) {
    return undefined;
  }
  if (body === "") {
    return false;
  }
  const head = wanted.trim().slice(0, 12).replace(/\s+/g, "");
  return body.replace(/\s+/g, "").includes(head) || /\[Pasted (text|Content)/i.test(body);
}

/**
 * 这段文字是不是已经整段显示在输入框里：看结尾一小段。看不到输入框返回 undefined。
 * Codex 显示出来，说明它已经把这些字读进去了；这之后再按回车，才不会被当成粘贴里的换行（2026-12-23 真机）。
 * 字很多时 Codex 会显示成「[Pasted Content …]」，也算显示了。
 */
export function inputShowsAll(
  text: string,
  runtime: PromptRuntime,
  wanted: string,
): boolean | undefined {
  const body = readInputBody(text, runtime);
  if (body === undefined) {
    return undefined;
  }
  const compact = wanted.replace(/\s+/g, "");
  const tail = compact.slice(Math.max(0, compact.length - 12));
  return (
    (tail !== "" && body.replace(/\s+/g, "").includes(tail)) ||
    /\[Pasted (text|Content)/i.test(body)
  );
}

/** 不认输入框时看屏幕最下面这么多行。 */
const BOTTOM_LINES_FOR_ECHO = 15;

/**
 * 输入框样子没核对过的 CLI（Grok、Cursor）：不认输入框，只看屏幕最下面 BOTTOM_LINES_FOR_ECHO 行里
 * 有没有这段字的结尾（docs/收尾五项计划.md §5）。屏幕是空的返回 undefined。
 */
export function screenShowsTail(text: string, wanted: string): boolean | undefined {
  const lines = text
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line !== "");
  if (lines.length === 0) {
    return undefined;
  }
  const bottom = lines
    .slice(Math.max(0, lines.length - BOTTOM_LINES_FOR_ECHO))
    .join("")
    .replace(/\s+/g, "");
  const compact = wanted.replace(/\s+/g, "");
  const tail = compact.slice(Math.max(0, compact.length - 12));
  return tail !== "" && bottom.includes(tail);
}

/**
 * 输入框里有没有用户打的字（T11.0：有字就不投递）。看不到输入框返回 undefined。
 * screen 要用 renderTerminalText 的 solidOnly 渲染：提示文字是暗色、光标格是反色，已换成空格，
 * 剩下的才是用户的字。
 */
export function inputHasText(screen: string, runtime: PromptRuntime): boolean | undefined {
  const body = readInputBody(screen, runtime);
  return body === undefined ? undefined : body !== "";
}

/** 横线夹着的输入框，下沿横线下面最多有这么多行字（状态行、提示）。再多就是弹了菜单。 */
const RULED_BOX_BELOW: Readonly<Record<PromptRuntime, number>> = {
  "claude-code": 8,
  codex: 5,
  agy: 1,
};

/**
 * 输入框里的字（去掉提示符，折行拼起来，空行也认，不限高度）。
 * 看不到输入框返回 undefined：权限确认、选择菜单，或者还没启动好。
 * 给独立输入框用：用户的话可以有很多行、有空行，readInputBody 遇到空行就停、最多看 8 行。
 * 真机核对：Claude Code 2.1.330、codex-cli 0.179.0、agy 1.6.1（2026-12-24）。
 *
 * 字以「1. 」开头时照样返回，不当成选项：是不是我们打进去的由调用方比对原文。
 */
export function readComposerInput(screen: string, runtime: PromptRuntime): string | undefined {
  const lines = screen.split("\n").map((line) => line.replace(/\s+$/, ""));
  return (
    readRuledInput(lines, runtime) ?? (runtime === "codex" ? readShadedInput(lines) : undefined)
  );
}

const joinBody = (lines: readonly string[]): string => lines.map((line) => line.trim()).join("");

/** 上下两条横线夹着的输入框：Claude、agy，以及问不到终端颜色时的 Codex。 */
function readRuledInput(lines: readonly string[], runtime: PromptRuntime): string | undefined {
  let lower = lines.length - 1;
  let below = 0;
  while (lower >= 0 && !RULE.test(lines[lower] ?? "")) {
    if ((lines[lower] ?? "") !== "") {
      below += 1;
    }
    lower -= 1;
  }
  if (lower < 0 || below > RULED_BOX_BELOW[runtime]) {
    return undefined;
  }
  let upper = lower - 1;
  while (upper >= 0 && !RULE.test(lines[upper] ?? "")) {
    upper -= 1;
  }
  const first = lines[upper + 1] ?? "";
  const marker = runtime === "codex" ? CODEX_PROMPT : CLAUDE_PROMPT;
  if (upper < 0 || !marker.test(first)) {
    return undefined;
  }
  return joinBody([first.slice(1), ...lines.slice(upper + 2, lower)]);
}

const CODEX_PROMPT = /^›(\s|$)/;
/** 输入框下面的状态行：「  GPT-6.1-Sol high · 目录」，或只有快捷键提示。 */
const CODEX_FOOTER = /^ {2}\S.* · \S|for shortcuts/;
/** 选择器底下也是「enter select · esc back」这种带点的行。 */
const CODEX_MENU_FOOTER = /\b(enter|esc)\b.*\b(select|back|confirm|cancel|continue|skip)\b/i;

/**
 * Codex 知道终端背景色时（FF-pane 里就是）不画横线，输入框是一块底色：
 * 「› 」开头、后面几行缩进两格，隔一个空行是状态行。底色在文字里看不出来，靠空行和状态行认。
 */
function readShadedInput(lines: readonly string[]): string | undefined {
  let end = lines.length - 1;
  while (end >= 0 && lines[end] === "") {
    end -= 1;
  }
  let footer = end;
  while (footer > 0 && lines[footer - 1] !== "") {
    footer -= 1;
  }
  const status = lines[footer] ?? "";
  if (
    footer < 1 ||
    end - footer >= RULED_BOX_BELOW.codex ||
    !CODEX_FOOTER.test(status) ||
    CODEX_MENU_FOOTER.test(status)
  ) {
    return undefined;
  }
  const body: string[] = [];
  for (let index = footer - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (CODEX_PROMPT.test(line)) {
      return joinBody([line.slice(1), ...body]);
    }
    if (line !== "" && !line.startsWith("  ")) {
      break;
    }
    body.unshift(line);
  }
  // 字太多，开头滚出去了：返回露出来的这一截。
  const shown = joinBody(body);
  return shown === "" ? undefined : shown;
}

/** 屏幕最下面那个输入框里的文字（去掉提示符，折行拼起来）。看不到输入框返回 undefined。 */
function readInputBody(text: string, runtime: PromptRuntime): string | undefined {
  const lines = text.split("\n").map((line) => line.replace(/\s+$/, ""));
  if (runtime === "agy") {
    const box = agyInputBox(lines);
    if (box === undefined) {
      return undefined;
    }
    return lines
      .slice(box.prompt, box.lowerRule)
      .map((part, index) => (index === 0 ? part.slice(1) : part).trim())
      .join("");
  }
  const start = Math.max(0, lines.length - PROMPT_TAIL_LINES);
  const marker = runtime === "codex" ? /^›(\s|$)/ : CLAUDE_PROMPT;
  for (let index = lines.length - 1; index >= start; index -= 1) {
    const line = lines[index] ?? "";
    if (!marker.test(line) || CHOICE_LINE.test(line)) {
      continue;
    }
    if (runtime === "claude-code" && !RULE.test(lines[index - 1] ?? "")) {
      continue;
    }
    return [line.slice(1), ...inputContinuation(lines, index + 1, runtime)]
      .map((part) => part.trim())
      .join("");
  }
  return undefined;
}

/** 输入框折到下面几行的部分：到下沿横线、Codex 状态行或空行为止。 */
function inputContinuation(
  lines: readonly string[],
  from: number,
  runtime: PromptRuntime,
): string[] {
  const out: string[] = [];
  for (let index = from; index < Math.min(lines.length, from + INPUT_MAX_LINES); index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "" || RULE.test(line)) {
      break;
    }
    if (runtime === "codex" && (/\? for shortcuts/.test(line) || CODEX_STATUS.test(line))) {
      break;
    }
    out.push(line);
  }
  return out;
}

/** 显示名（GPT-6.1-Sol）和模型名（gpt-6.1-sol）按同一个写法比较。 */
export function sameModelName(a: string, b: string): boolean {
  const norm = (value: string): string => value.trim().toLowerCase().replace(/\s+/g, "-");
  return norm(a) === norm(b);
}

export interface PromptWatchTarget {
  readonly terminalId: string;
  readonly windowId: string;
  readonly runtime: PromptRuntime;
  readonly lastOutputAt: number;
}

export interface PromptWatchDeps {
  readonly targets: () => readonly PromptWatchTarget[];
  readonly phaseOf: (terminalId: string) => DeliverPhase;
  readonly render: (terminalId: string) => Promise<string | undefined>;
  readonly notePromptReady: (terminalId: string, options: { readonly settled: boolean }) => boolean;
  /** 因为看到提示符而判成了空闲。 */
  readonly onReady?: (windowId: string, terminalId: string) => void;
  readonly now: () => number;
  /** 状态未知时输出安静多久才看屏幕。 */
  readonly quietMs?: number;
  /** 忙着时输出安静多久才算被打断。CLI 干活时加载动画每秒都在刷新。 */
  readonly settledMs?: number;
}

export const PROMPT_WATCH_QUIET_MS = 800;
export const PROMPT_WATCH_SETTLED_MS = 8000;

export interface PromptWatch {
  tick(): Promise<void>;
  /** 读屏幕上的模型和强度。输出没变就用上次读到的。 */
  observe(terminalId: string, runtime: PromptRuntime): Promise<PromptScreen | undefined>;
  forget(terminalId: string): void;
}

export function createPromptWatch(deps: PromptWatchDeps): PromptWatch {
  const quietMs = deps.quietMs ?? PROMPT_WATCH_QUIET_MS;
  const settledMs = deps.settledMs ?? PROMPT_WATCH_SETTLED_MS;
  /** 每个终端上次看屏幕时的依据，依据没变不重看。 */
  const checked = new Map<string, string>();
  const observed = new Map<string, { readonly at: number; readonly screen: PromptScreen }>();
  let running = false;

  const read = async (
    terminalId: string,
    runtime: PromptRuntime,
    lastOutputAt: number,
  ): Promise<PromptScreen | undefined> => {
    const cached = observed.get(terminalId);
    if (cached !== undefined && cached.at === lastOutputAt) {
      return cached.screen;
    }
    const text = await deps.render(terminalId);
    if (text === undefined) {
      return undefined;
    }
    const screen = readPromptScreen(text, runtime);
    // 横幅滚走后读不到模型：沿用上次读到的。
    const merged =
      screen.model === undefined && cached?.screen.model !== undefined
        ? {
            ...screen,
            model: cached.screen.model,
            ...(cached.screen.effort !== undefined ? { effort: cached.screen.effort } : {}),
          }
        : screen;
    observed.set(terminalId, { at: lastOutputAt, screen: merged });
    return merged;
  };

  return {
    async tick() {
      if (running) {
        return;
      }
      running = true;
      try {
        const now = deps.now();
        const live = new Set<string>();
        for (const target of deps.targets()) {
          live.add(target.terminalId);
          const phase = deps.phaseOf(target.terminalId);
          if (phase === "idle") {
            continue;
          }
          const quiet = now - target.lastOutputAt;
          const settled = quiet >= settledMs;
          // 忙和等批准都要安静很久才看：批准过的确认框关了，按摘要记的权限闩靠这里放开。
          if (quiet < quietMs || (phase !== "unknown" && !settled)) {
            continue;
          }
          const key = `${target.lastOutputAt}:${phase}:${settled ? 1 : 0}`;
          if (checked.get(target.terminalId) === key) {
            continue;
          }
          checked.set(target.terminalId, key);
          const screen = await read(target.terminalId, target.runtime, target.lastOutputAt);
          if (screen === undefined || !screen.ready) {
            continue;
          }
          if (deps.notePromptReady(target.terminalId, { settled })) {
            deps.onReady?.(target.windowId, target.terminalId);
          }
        }
        for (const id of [...checked.keys()]) {
          if (!live.has(id)) {
            checked.delete(id);
            observed.delete(id);
          }
        }
        // observe() 读过、但从没进 checked 的终端，关掉后也要清（T11.0d）。
        for (const id of [...observed.keys()]) {
          if (!live.has(id)) {
            observed.delete(id);
          }
        }
      } finally {
        running = false;
      }
    },
    async observe(terminalId, runtime) {
      const target = deps.targets().find((item) => item.terminalId === terminalId);
      if (target === undefined) {
        return undefined;
      }
      return read(terminalId, runtime, target.lastOutputAt);
    },
    forget(terminalId) {
      checked.delete(terminalId);
      observed.delete(terminalId);
    },
  };
}
