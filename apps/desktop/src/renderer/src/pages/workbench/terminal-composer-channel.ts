/** 输入框的发送通道：打进这个窗口的终端。真正的活在主进程 main/workbench/user-send.ts。 */

import type { ProjectId, WorkbenchWindowKind } from "@ff-pane/shared";
import { useEffect, useState } from "react";
import type { ComposerQueueItem, ComposerSendOutcome } from "../../../../shared-ipc/contracts";
import type { ComposerChannel } from "../../composer/channel";
import { invokeQuery } from "../../ipc/query";
import { useSubscription } from "../../ipc/useSubscription";

/** 多行真机核对过的（2026-12-24）。Grok、Cursor 没登录，没法核对，先只发单行。 */
const MULTILINE_KINDS: readonly WorkbenchWindowKind[] = ["claude", "codex", "deepseek", "gemini"];

/** 出错就抛，由输入框显示原因并把字放回来。 */
function dataOf<T>(
  settled:
    | { readonly status: "success"; readonly data: T }
    | { readonly status: "error"; readonly error: { readonly message: string } },
): T {
  if (settled.status === "error") {
    throw new Error(settled.error.message);
  }
  return settled.data;
}

export function useTerminalComposerChannel(input: {
  readonly windowId: string;
  readonly projectId: ProjectId;
  readonly kind: WorkbenchWindowKind;
  readonly stopped: boolean;
  /** 续接这个窗口。返回 false = 用户没同意。 */
  readonly resume: () => Promise<boolean>;
}): ComposerChannel {
  const { windowId, projectId, kind, stopped, resume } = input;
  const [queued, setQueued] = useState<readonly ComposerQueueItem[]>([]);

  useEffect(() => {
    let live = true;
    void invokeQuery("composer:queue", { windowId }).then((settled) => {
      if (live && settled.status === "success") {
        setQueued(settled.data.items);
      }
    });
    return () => {
      live = false;
    };
  }, [windowId]);
  useSubscription("composer:queue-changed", (payload) => {
    if (payload.windowId === windowId) {
      setQueued(payload.items);
    }
  });

  const post = async (text: string, mode: "now" | "queue"): Promise<ComposerSendOutcome> =>
    dataOf(await invokeQuery("composer:send", { windowId, text, mode })).outcome;

  return {
    cli: kind,
    multiline: MULTILINE_KINDS.includes(kind),
    stopped,
    queued,
    send: async (text) => {
      if (!stopped) {
        return await post(text, "now");
      }
      // 先问过、续接起来，话排着等它准备好就发。
      if (!(await resume())) {
        return "stopped";
      }
      return await post(text, "queue");
    },
    queue: (text) => post(text, "queue"),
    removeQueued: async (id) => {
      dataOf(await invokeQuery("composer:queue-action", { windowId, id, action: "remove" }));
    },
    sendQueued: async (id) =>
      dataOf(await invokeQuery("composer:queue-action", { windowId, id, action: "send" })).outcome,
    saveImage: async (image) => {
      const data = new Uint8Array(await image.arrayBuffer());
      return dataOf(await invokeQuery("composer:save-image", { projectId, mime: image.type, data }))
        .path;
    },
  };
}
