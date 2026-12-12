/**
 * 远程主机：A 端在弱网下发消息（七-1 第 5 步，docs/远程多平台与联机方式计划.md §7）。
 *
 * - 会改东西的消息（跑命令、停命令、写文件）发出前分配编号：A 的设备 ID、通道、序号、随机数。
 *   重发时编号不变，B 按编号只执行一次（msg-ledger.ts）。
 * - 连接断了、回复丢了（transport）：断开旧连接，按 1、2、4……秒（最长 30 秒）用同一个编号重发。
 * - 一开始就连不上（offline）：马上回「对方离线」，不攒着等网好再跑（等到了可能已经不合时宜）。
 * - 重发几次都没等到：告诉 AI「可能没执行，也可能执行了」和编号，AI 按编号查一次（msg.status）就知道。
 * - 只读的消息丢了直接重发，不用编号。
 */

import { randomBytes } from "node:crypto";
import { MUTATING_OPS, type RemoteRequest, type RemoteResponse } from "./protocol";

/** 重发前等多久（毫秒）：1、2、4、8、16、30 秒，加起来约一分钟。 */
export const RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000, 16_000, 30_000];

/** 消息编号：A 的设备 ID + 通道 + 序号 + 随机数。 */
export function newMsgId(deviceId: string, channel: string, seq: number): string {
  const short = (value: string) => value.replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  return `${short(deviceId)}:${short(channel)}:${seq}:${randomBytes(4).toString("hex")}`;
}

export function unconfirmedMessage(msgId: string): string {
  return `没能确认对方收到这条消息：可能没执行，也可能执行了。消息编号 ${msgId}——用 status 按这个编号查一次就知道，不要直接重跑`;
}

export interface ReliableOptions {
  /** 发一次。连不上回 code=offline，发了没等到回复回 code=transport。 */
  readonly send: (request: RemoteRequest) => Promise<RemoteResponse>;
  /** 重发前断开旧连接（下次重新连）。 */
  readonly reset: () => void;
  /** 两边都会 msg.ack 才给会改东西的消息编号（2.2.x 不认编号）。 */
  readonly ack: boolean;
  /** 给会改东西的消息分配编号。 */
  readonly makeMsgId: () => string;
  readonly delays?: readonly number[];
  readonly sleep?: (ms: number) => Promise<void>;
}

/** 发一条消息，弱网下用同一个编号重发，直到 B 回了（不管回的是成功还是错误）。 */
export async function sendReliably(
  request: RemoteRequest,
  options: ReliableOptions,
): Promise<RemoteResponse> {
  const delays = options.delays ?? RETRY_DELAYS_MS;
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const mutating = MUTATING_OPS.has(request.op);
  const existing = "msgId" in request ? request.msgId : undefined;
  const msgId = options.ack && mutating ? (existing ?? options.makeMsgId()) : undefined;
  const outgoing: RemoteRequest =
    msgId !== undefined ? ({ ...request, msgId } as RemoteRequest) : request;
  let last: RemoteResponse | undefined;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (attempt > 0) {
      options.reset();
      await sleep(delays[attempt - 1] ?? 0);
    }
    const response = await options.send(outgoing);
    if (response.ok || (response.code !== "transport" && response.code !== "offline")) {
      return msgId !== undefined && response.ok ? { ...response, msgId } : response;
    }
    if (attempt === 0 && response.code === "offline") {
      // 一开始就连不上：消息肯定没发出去，马上告诉 AI 对方离线。
      return response;
    }
    last = response;
  }
  if (msgId !== undefined && mutating) {
    return {
      ok: false,
      code: "unconfirmed",
      error: unconfirmedMessage(msgId),
      msgId,
    } as RemoteResponse;
  }
  return last ?? { ok: false, code: "transport", error: "没等到对方回复" };
}

/**
 * A 端：每个窗口读到的每个远程文件的样子（七-1 第 8 步，§15.2）。
 * 读了以后记下来；同一个窗口写这个文件时自动带上，读过以后被人改了 B 会拒绝；
 * 写成功了记成新的样子（接着写不用再读）；被拒了忘掉，要它重新读。没读过就写（比如新文件）不带。
 */
/** 「被拒了、要先重新读」的记号：不会和任何文件的 SHA-256 一样。 */
const MUST_REREAD = "0".repeat(64);

export class ReadHashes {
  private readonly hashes = new Map<string, string>();

  private key(scope: string, request: RemoteRequest): string | undefined {
    if (request.op !== "fs.read" && request.op !== "fs.write") {
      return undefined;
    }
    const path = request.path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
    return `${scope}|${request.projectId}|${request.caller.windowId ?? ""}|${path}`;
  }

  /** 要发出去的请求：写文件时带上这个窗口读到的样子。 */
  outgoing(scope: string, request: RemoteRequest): RemoteRequest {
    if (request.op !== "fs.write" || request.expectSha256 !== undefined) {
      return request;
    }
    const key = this.key(scope, request);
    const hash = key === undefined ? undefined : this.hashes.get(key);
    return hash === undefined ? request : { ...request, expectSha256: hash };
  }

  /** 收到回复：读、写成功记下现在的样子；被拒说读过以后被改了就忘掉。 */
  observe(scope: string, request: RemoteRequest, response: RemoteResponse): void {
    const key = this.key(scope, request);
    if (key === undefined) {
      return;
    }
    if (response.ok && typeof response["sha256"] === "string") {
      this.hashes.set(key, response["sha256"]);
    } else if (!response.ok && response.code === "conflict") {
      // 要它重新读：在读到新样子之前，这个窗口再写这个文件也带上一个对不上的样子，B 照样拒，
      // 不会因为忘了旧样子就不带检查直接覆盖别人改的（§15.2）。
      this.hashes.set(key, MUST_REREAD);
    }
  }
}
