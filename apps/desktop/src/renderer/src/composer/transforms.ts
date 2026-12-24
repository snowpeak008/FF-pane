/**
 * 文本处理入口（docs/独立输入框与文本插件计划.md §3）：给以后的插件留的位置，现在没有任何插件。
 *
 * - 只管用户在独立输入框里写的话。窗口之间的投递在主进程（idle-deliver.ts），到不了这里。
 * - 只经手文字：碰不到终端、窗口、附件、密钥。
 * - 随时登记、随时撤掉，不用重启。表是空的时候按发送就直接发。
 */

export interface TextTransformInput {
  readonly text: string;
  readonly cli: string;
  readonly locale: string;
}

export interface TextTransformResult {
  readonly text: string;
  /** 给用户看的一句话，例如「合并了 2 处重复」。 */
  readonly note?: string;
}

export interface TextTransform {
  readonly id: string;
  readonly name: string;
  /** manual：用户点了才跑；before-send：按发送时先跑，结果放回框里，再按一次才发。 */
  readonly mode: "manual" | "before-send";
  run(input: TextTransformInput, signal: AbortSignal): Promise<TextTransformResult>;
}

/** 一个处理最多跑这么久。 */
export const TRANSFORM_TIMEOUT_MS = 60_000;

const registry = new Map<string, TextTransform>();

/** 登记一个。同名的换成新的。返回撤掉它的函数。 */
export function registerTransform(transform: TextTransform): () => void {
  registry.set(transform.id, transform);
  return () => {
    if (registry.get(transform.id) === transform) {
      registry.delete(transform.id);
    }
  };
}

export function listTransforms(): readonly TextTransform[] {
  return [...registry.values()];
}

export type BeforeSendResult =
  /** 没有要处理的，或处理完没变：直接发。 */
  | { readonly kind: "unchanged" }
  /** 变了：放回框里给用户看，再按一次才发。 */
  | { readonly kind: "changed"; readonly text: string; readonly notes: readonly string[] }
  /** 出错、超时、返回空：原文不动，不发。 */
  | { readonly kind: "failed"; readonly name: string; readonly reason: string };

function withTimeout<T>(work: Promise<T>, controller: AbortController, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error("timeout"));
    }, ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** 按发送时调用。依次跑登记了 before-send 的。/命令 不处理。 */
export async function runBeforeSend(
  input: TextTransformInput,
  timeoutMs: number = TRANSFORM_TIMEOUT_MS,
): Promise<BeforeSendResult> {
  if (input.text.startsWith("/")) {
    return { kind: "unchanged" };
  }
  let text = input.text;
  const notes: string[] = [];
  for (const transform of listTransforms()) {
    if (transform.mode !== "before-send") {
      continue;
    }
    const controller = new AbortController();
    try {
      const result = await withTimeout(
        // 插件同步抛错也走下面的 catch。
        Promise.resolve().then(() => transform.run({ ...input, text }, controller.signal)),
        controller,
        timeoutMs,
      );
      if (typeof result.text !== "string" || result.text.trim() === "") {
        return { kind: "failed", name: transform.name, reason: "empty result" };
      }
      text = result.text;
      if (result.note !== undefined && result.note !== "") {
        notes.push(result.note);
      }
    } catch (error) {
      return {
        kind: "failed",
        name: transform.name,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return text === input.text ? { kind: "unchanged" } : { kind: "changed", text, notes };
}
