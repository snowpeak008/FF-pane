/**
 * 远程主机：人手动停了 AI 起的东西之后的来回确认（七-1 第 9 步，docs/远程多平台与联机方式计划.md §15）。
 *
 * A 的人在会话窗口里停掉了执行者在 B 上跑的命令：
 * 1. 告诉 AI：执行者下一次调远程工具时，结果最前面写清楚被停了；它要先回一个「知道了」（带中断编号），
 *    才能接着改东西（跑命令、写文件）；读文件、看输出不受影响。
 * 2. 任务转给用户定：任务账本里记成被用户中断，请用户决定「重跑 / 先放着 / 取消这个任务」，管理者也收到。
 * 3. 用户定之前，这个执行者在这个任务里不能再跑命令（「用户停的，等用户决定」）；选了重跑才解锁。
 *
 * 记在 A 的数据目录里（重启后还在），一个窗口确认过、用户也定了（重跑或取消）的就不再管。
 */

import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeTextAtomic } from "@ff-pane/storage";

export const INTERRUPT_CHOICES = ["重跑", "先放着", "取消这个任务"] as const;

/** 工作台那边给的（查任务、记中断、告诉管理者、请用户决定），远程这边不直接碰工作台。 */
export interface InterruptBridge {
  /** 这个窗口现在的任务；allow 是管理者在任务里允许的事（七-2 §9.3）。 */
  readonly taskOfWindow: (input: {
    readonly projectId: string;
    readonly windowId: string;
  }) => Promise<
    | {
        readonly id: string;
        readonly title: string;
        readonly status: string;
        readonly allow?: {
          readonly recipes?: readonly string[];
          readonly fileTypes?: readonly string[];
          readonly downloads?: string;
        };
      }
    | undefined
  >;
  readonly markTaskInterrupted: (input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly note: string;
  }) => Promise<void>;
  readonly notifyManager: (input: {
    readonly projectId: string;
    readonly text: string;
    readonly fromTitle: string;
  }) => Promise<boolean>;
  readonly requestDecision: (input: {
    readonly projectId: string;
    readonly question: string;
    readonly options: readonly string[];
    readonly onAnswer: (choice: string) => void;
  }) => Promise<string | undefined>;
}
export type InterruptDecision = "pending" | "rerun" | "hold" | "cancel";

/**
 * 怎么停的（七-2 第 5 步，§15.2）：
 * - 没写：人在 FF-pane 的会话窗口里点了停止；
 * - external：做法起的程序被 FF-pane 外面结束了（B 的主人关的，或者不是自己跑完的）；
 * - window-closed：人关掉了这个执行者的窗口，它在 B 上跑着的停掉了。
 */
export type InterruptHow = "external" | "window-closed";

export interface Interruption {
  readonly id: string;
  readonly at: number;
  readonly how?: InterruptHow;
  /** A 这边的项目。 */
  readonly projectId: string;
  /** 起这条命令的执行者窗口。 */
  readonly windowId: string;
  readonly windowTitle: string;
  readonly deviceName: string;
  readonly command: string;
  readonly taskId?: string;
  readonly taskTitle?: string;
  /** 执行者回了「知道了」。 */
  readonly acked: boolean;
  readonly decision: InterruptDecision;
  /** 请用户决定的那件事的编号。 */
  readonly decisionId?: string;
}

/** 用户选的那一项 → 怎么办。只认原样的选项；写了别的话（比如「先不要重跑」）当「先放着」。 */
export function decisionOf(choice: string): InterruptDecision {
  const picked = choice.trim();
  if (picked === INTERRUPT_CHOICES[0]) {
    return "rerun";
  }
  if (picked === INTERRUPT_CHOICES[2]) {
    return "cancel";
  }
  return "hold";
}

function clock(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** 怎么停的，给 AI、管理者、用户看的说法。 */
export function howText(how: InterruptHow | undefined): string {
  return how === "external"
    ? "被外部结束了（B 的主人关的，或者不是自己跑完的）"
    : how === "window-closed"
      ? "因为用户关掉了执行者的窗口被停了"
      : "被用户手动停了";
}

/** 执行者调远程工具时结果最前面的那段话。 */
export function interruptNotice(item: Interruption): string {
  const task = item.taskTitle !== undefined ? `在任务「${item.taskTitle}」里` : "";
  return `【先看这条】你${task}在 ${item.deviceName} 上起的「${item.command.slice(0, 120)}」在 ${clock(item.at)} ${howText(item.how)}（中断编号 ${item.id}）。不是你出错了，不要重试。先调 ffpane_remote，action=ack、interruption=${item.id}，回一声「知道了」，才能接着跑命令、写文件；读文件、看输出不受影响。${item.taskTitle !== undefined ? "这个任务已经转给用户决定（重跑 / 先放着 / 取消），" : ""}用户定之前不能再跑命令。`;
}

/** 用户定之前不能跑命令的那段话。 */
export function lockedText(item: Interruption): string {
  return `${item.how === "external" ? "被外部结束的" : "用户停的"}，等用户决定（中断编号 ${item.id}${item.taskTitle !== undefined ? `，任务「${item.taskTitle}」` : ""}）：用户选「重跑」之前，你在这个任务里不能再在 ${item.deviceName} 上跑命令、按做法跑程序。可以先汇报情况、做别的不跑命令的事。`;
}

export class InterruptionBook {
  private items: Interruption[] = [];
  private loaded = false;

  constructor(private readonly file: string) {}

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as unknown;
      if (Array.isArray(raw)) {
        this.items = raw.filter(
          (item): item is Interruption =>
            typeof item === "object" &&
            item !== null &&
            typeof (item as Interruption).id === "string" &&
            typeof (item as Interruption).windowId === "string",
        );
      }
    } catch {
      this.items = [];
    }
  }

  private async save(): Promise<void> {
    // 处理完的（确认过、用户也定了不再锁的）不留
    this.items = this.items.filter(
      (item) => !(item.acked && (item.decision === "rerun" || item.decision === "cancel")),
    );
    await mkdir(dirname(this.file), { recursive: true });
    await writeTextAtomic(this.file, `${JSON.stringify(this.items, null, 2)}\n`);
  }

  async add(item: Interruption): Promise<void> {
    await this.load();
    this.items.push(item);
    await this.save();
  }

  /** 这个窗口还没处理完的中断。 */
  async forWindow(projectId: string, windowId: string): Promise<readonly Interruption[]> {
    await this.load();
    return this.items.filter((item) => item.projectId === projectId && item.windowId === windowId);
  }

  /** 执行者回了「知道了」。不是它的、没这个编号的回 undefined。 */
  async ack(id: string, windowId: string): Promise<Interruption | undefined> {
    await this.load();
    const index = this.items.findIndex((item) => item.id === id && item.windowId === windowId);
    const item = this.items[index];
    if (item === undefined) {
      return undefined;
    }
    const next = { ...item, acked: true };
    this.items[index] = next;
    await this.save();
    return next;
  }

  async setDecisionId(id: string, decisionId: string): Promise<void> {
    await this.load();
    this.items = this.items.map((item) => (item.id === id ? { ...item, decisionId } : item));
    await this.save();
  }

  /** 还在等用户决定的（A 重启后要重新请用户决定：上次的决定只在内存里）。 */
  async pending(): Promise<readonly Interruption[]> {
    await this.load();
    return this.items.filter((item) => item.decision === "pending");
  }

  /** 用户定了。 */
  async decide(id: string, decision: InterruptDecision): Promise<Interruption | undefined> {
    await this.load();
    const index = this.items.findIndex((item) => item.id === id);
    const item = this.items[index];
    if (item === undefined) {
      return undefined;
    }
    const next = { ...item, decision };
    this.items[index] = next;
    await this.save();
    return next;
  }
}

/**
 * 这次调用要不要拦：
 * - 还没确认的：会改东西的（跑命令、停命令、写文件）拦下，结果最前面写清楚；读的放行但也写上；
 * - 用户还没定（或选了先放着）、而且还是那个任务：跑命令拦下。
 */
export function checkInterruptions(
  items: readonly Interruption[],
  action: string,
  currentTask: { readonly id: string; readonly status: string } | undefined,
): { readonly block?: string; readonly prefix: string } {
  const unacked = items.filter((item) => !item.acked);
  const prefix = unacked.map(interruptNotice).join("\n");
  // 会改东西的（跑命令、停命令、写文件、按做法跑、传文件、放进项目）：没确认之前都拦
  const mutating = [
    "shell",
    "write",
    "interrupt",
    "recipe",
    "recipe_stop",
    "send",
    "fetch",
    "place",
  ].includes(action);
  if (mutating && unacked.length > 0) {
    return { block: prefix, prefix };
  }
  // 用户定之前：跑命令、按做法跑都不行（选了「重跑」才解锁）
  if (action === "shell" || action === "recipe") {
    // 锁跟着任务走：任务还卡在被中断那里才锁；管理者按用户的意思把任务接着派（不再卡住）就解了，
    // 不会因为决定丢了（比如 A 重启）一直锁着。没有任务的，只在真的在等用户决定时锁。
    const locked = items.find((item) => {
      if (item.decision !== "pending" && item.decision !== "hold") {
        return false;
      }
      if (item.taskId !== undefined) {
        return currentTask?.id === item.taskId && currentTask.status === "blocked";
      }
      return item.decision === "pending" && item.decisionId !== undefined;
    });
    if (locked !== undefined) {
      return { block: lockedText(locked), prefix };
    }
  }
  return { prefix };
}
