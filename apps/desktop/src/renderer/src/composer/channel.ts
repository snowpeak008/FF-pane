/**
 * 输入框和「把话送到哪」之间的接口（docs/独立输入框与文本插件计划.md §2）。
 * 输入框只认这个接口，不知道对面是终端还是别的。现在只有终端一种
 * （pages/workbench/terminal-composer-channel.ts）；以后的对话窗口另写一个。
 */

import type { ComposerQueueItem, ComposerSendOutcome } from "../../../shared-ipc/contracts";

export interface ComposerChannel {
  /** 对面是哪种 AI，给文本处理用。 */
  readonly cli: string;
  /** 能不能发多行。 */
  readonly multiline: boolean;
  /** 已停止：发送变成「续接并发送」。 */
  readonly stopped: boolean;
  /** 排着等空闲的话。 */
  readonly queued: readonly ComposerQueueItem[];
  send(text: string): Promise<ComposerSendOutcome>;
  queue(text: string): Promise<ComposerSendOutcome>;
  removeQueued(id: string): Promise<void>;
  sendQueued(id: string): Promise<ComposerSendOutcome>;
  /** 存一张粘贴的图片，返回路径。 */
  saveImage(image: Blob): Promise<string>;
}

/** 这些结果说明话已经交出去了，草稿不用留。unconfirmed 的字在对面的框里，也不留。 */
export function isHandedOver(outcome: ComposerSendOutcome): boolean {
  return outcome === "sent" || outcome === "queued" || outcome === "unconfirmed";
}
