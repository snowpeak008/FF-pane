/**
 * 读一段对话现在的上下文有多大（docs/对话过长自动换新对话计划.md §4.1）。
 *
 * - Claude / DeepSeek（都是 Claude Code）：对话记录尾部最后一条带 usage 的 assistant 记录。
 * - Codex：rollout 尾部最后一条 token_count。
 *
 * 只读文件尾部，不改任何东西。读不出就返回 undefined，调用方当成没超。
 */

import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface ContextSize {
  /** 这段对话最近一次请求的上下文（输入全部 + 这次的输出）。 */
  readonly tokens: number;
  /** 模型的上下文窗口，自报了才有（Codex）。 */
  readonly windowTokens?: number;
}

/** 从尾部往前读：先读这么多，读不到完整的一条再放大。截图那种大行一行就有几 MB。 */
const TAIL_STEPS = [256 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024] as const;

/** 读文件最后 bytes 字节；文件更小就整个读。返回内容和是否读到了文件开头。 */
function readTail(file: string, bytes: number): { readonly text: string; readonly whole: boolean } {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, start + read);
      if (n <= 0) {
        break;
      }
      read += n;
    }
    return { text: buffer.subarray(0, read).toString("utf8"), whole: start === 0 };
  } finally {
    closeSync(fd);
  }
}

/**
 * 从尾部往前逐行看，pick 返回非 undefined 就停。
 * 返回 "stop" 表示看到了一条让结果作废的记录（比如压缩边界），直接读不出。
 */
function scanTail<T>(
  file: string,
  pick: (record: Record<string, unknown>) => T | "stop" | undefined,
): T | undefined {
  for (const step of TAIL_STEPS) {
    let tail: { readonly text: string; readonly whole: boolean };
    try {
      tail = readTail(file, step);
    } catch {
      return undefined;
    }
    const lines = tail.text.split("\n");
    // 没读到文件开头时，第一行多半是半截，不要。
    const first = tail.whole ? 0 : 1;
    for (let i = lines.length - 1; i >= first; i -= 1) {
      const line = lines[i]?.trim();
      if (line === undefined || line === "") {
        continue;
      }
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record === null || typeof record !== "object") {
        continue;
      }
      const picked = pick(record as Record<string, unknown>);
      if (picked === "stop") {
        return undefined;
      }
      if (picked !== undefined) {
        return picked;
      }
    }
    if (tail.whole) {
      return undefined;
    }
  }
  return undefined;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Claude Code 对话记录里最近一次请求的上下文。 */
export function readClaudeContextSize(file: string): ContextSize | undefined {
  return scanTail<ContextSize>(file, (record) => {
    // 压缩之后还没有新回复：压缩前那条 usage 已经不算数。
    if (record["type"] === "system" && record["subtype"] === "compact_boundary") {
      return "stop";
    }
    if (record["type"] !== "assistant" || record["isSidechain"] === true) {
      return undefined;
    }
    const message = record["message"];
    if (message === null || typeof message !== "object") {
      return undefined;
    }
    const usage = (message as Record<string, unknown>)["usage"];
    if (usage === null || typeof usage !== "object") {
      return undefined;
    }
    const u = usage as Record<string, unknown>;
    const tokens =
      count(u["input_tokens"]) +
      count(u["cache_read_input_tokens"]) +
      count(u["cache_creation_input_tokens"]) +
      count(u["output_tokens"]);
    return tokens > 0 ? { tokens } : undefined;
  });
}

/** Codex rollout 里最近一次请求的上下文。input_tokens 已经含缓存命中的那部分。 */
export function readCodexContextSize(file: string): ContextSize | undefined {
  return scanTail<ContextSize>(file, (record) => {
    if (record["type"] !== "event_msg") {
      return undefined;
    }
    const payload = record["payload"];
    if (payload === null || typeof payload !== "object") {
      return undefined;
    }
    const p = payload as Record<string, unknown>;
    if (p["type"] !== "token_count") {
      return undefined;
    }
    const info = p["info"];
    if (info === null || typeof info !== "object") {
      return undefined;
    }
    const i = info as Record<string, unknown>;
    const last = i["last_token_usage"];
    if (last === null || typeof last !== "object") {
      return undefined;
    }
    const l = last as Record<string, unknown>;
    const tokens = count(l["input_tokens"]) + count(l["output_tokens"]);
    if (tokens <= 0) {
      return undefined;
    }
    const windowTokens = count(i["model_context_window"]);
    return windowTokens > 0 ? { tokens, windowTokens } : { tokens };
  });
}

/** Claude Code 存对话记录的根目录：CLAUDE_CONFIG_DIR，没设就 ~/.claude。 */
export function claudeConfigRoot(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const configured = env["CLAUDE_CONFIG_DIR"]?.trim();
  return configured !== undefined && configured !== "" ? configured : join(home, ".claude");
}

/** Claude 按工作目录分子目录：路径里非字母数字的字符都换成 `-`。 */
export function claudeProjectDirName(cwd: string): string {
  return resolve(cwd).replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * 找 Claude 这段对话的记录文件。先按工作目录拼；拼出来的不在（8.3 短名、subst 盘符、
 * 很长的路径被它截短），就在 projects 下各个子目录里按编号找：编号是 UUID，不会认错。
 */
export function findClaudeTranscript(input: {
  readonly configRoot: string;
  readonly cwd: string;
  readonly sessionId: string;
  readonly exists?: (path: string) => boolean;
  readonly listDirs?: (path: string) => readonly string[];
}): string | undefined {
  const id = input.sessionId.trim();
  if (!/^[A-Za-z0-9-]{8,80}$/.test(id)) {
    return undefined;
  }
  const exists = input.exists ?? existsSync;
  const projects = join(input.configRoot, "projects");
  const direct = join(projects, claudeProjectDirName(input.cwd), `${id}.jsonl`);
  if (exists(direct)) {
    return direct;
  }
  const listDirs =
    input.listDirs ??
    ((path: string): readonly string[] => {
      try {
        return readdirSync(path, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name);
      } catch {
        return [];
      }
    });
  for (const dir of listDirs(projects)) {
    const candidate = join(projects, dir, `${id}.jsonl`);
    if (exists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}
