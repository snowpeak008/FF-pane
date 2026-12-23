/**
 * MemoryEntry 条目文件编解码（W1.2c）：一条一文件（<id>.md）。
 *
 * 文件格式 = 受控 frontmatter（frontmatter.ts 子集）+ Markdown 正文：
 * - frontmatter 承载 id / category / status / source / confidence / created /
 *   updated / supersedes / tags；title 不入 frontmatter——正文首行一级标题
 *   `# <标题>` 即标题（§8.4 人类可读），标题行之后空一行接 body，body 允许为空。
 * - created / updated 序列化为 ISO 8601 UTC 字符串（毫秒精度，与 EpochMillis
 *   无损往返），供任意编辑器直接阅读。
 * - source 序列化格式（本工单定义，作为持久层约定）：
 *   `user_manual` | `agent_proposed` | `task:<taskId>` | `plan:<正整数版本>` |
 *   `workbench:` 后接 JSON（windowId、windowTitle、role）。
 *   与设计文档 §8.1 原文 task_<id> 的差异：改用冒号分隔，避免与 user_manual /
 *   agent_proposed 自身的下划线产生解析歧义。
 * - 读入容忍策略（W1.2c 决策）：未知 frontmatter key 一律忽略，不导致拒读——
 *   用户手加的扩展键不破坏系统；但条目重写（saveEntry / updateEntryStatus）
 *   按规范形态重新生成，未知 key 不保留。
 * - 编解码类别无关：无任何按 category 的分支，Phase 5 习惯条目可复用同一套
 *   frontmatter + 标题行正文的组合；落位规则全部在 store.ts。
 */

import type {
  EpochMillis,
  MemoryEntry,
  MemoryEntryId,
  MemoryMoment,
  MemorySource,
  MemoryWhen,
  PlanVersion,
  TaskId,
} from "@ff-pane/shared";
import {
  isMemoryCategory,
  isMemoryConfidence,
  isMemoryLevel,
  isMemoryMoment,
  isMemoryStatus,
  isWorkbenchRole,
  MEMORY_CATEGORIES,
  MEMORY_CONFIDENCES,
  MEMORY_STATUSES,
} from "@ff-pane/shared";
import type { MemoryEntryDecodeError, MemoryResult } from "./errors.js";
import { MemoryEncodeError, MemoryEntryFieldError, MemoryFrontmatterError } from "./errors.js";
import type { FrontmatterValue } from "./frontmatter.js";
import { encodeFrontmatterDocument, parseFrontmatterDocument } from "./frontmatter.js";

/** source 合法编码提示（错误信息与文档共用）。 */
export const MEMORY_SOURCE_ENCODING_HINT =
  "user_manual | agent_proposed | task:<taskId> | plan:<正整数版本> | workbench:<JSON>";

/** 序列化 MemorySource（格式见模块注释）。 */
export function encodeMemorySource(source: MemorySource): string {
  switch (source.kind) {
    case "user_manual":
      return "user_manual";
    case "agent_proposed":
      return "agent_proposed";
    case "task":
      return `task:${source.taskId}`;
    case "plan":
      return `plan:${source.planVersion}`;
    case "workbench":
      return `workbench:${JSON.stringify({
        windowId: source.windowId,
        windowTitle: source.windowTitle,
        role: source.role,
      })}`;
  }
}

const WORKBENCH_SOURCE_JSON_MAX = 2048;

function hasControlChar(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** 工作台来源必须能还原窗口 id、标题和角色；残缺或带控制字符的编码拒读。 */
function decodeWorkbenchSource(raw: string): MemorySource | undefined {
  if (raw.length === 0 || raw.length > WORKBENCH_SOURCE_JSON_MAX) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const windowId = record["windowId"];
  const windowTitle = record["windowTitle"];
  const role = record["role"];
  if (typeof windowId !== "string" || windowId.trim() === "" || windowId.length > 128) {
    return undefined;
  }
  if (
    typeof windowTitle !== "string" ||
    windowTitle.trim() === "" ||
    [...windowTitle].length > 80
  ) {
    return undefined;
  }
  if (hasControlChar(windowId) || hasControlChar(windowTitle)) {
    return undefined;
  }
  if (!isWorkbenchRole(role)) {
    return undefined;
  }
  return { kind: "workbench", windowId, windowTitle, role };
}

/** 反序列化 MemorySource；不合法返回 undefined（由调用方转成带字段的 typed error）。 */
export function decodeMemorySource(text: string): MemorySource | undefined {
  if (text === "user_manual") {
    return { kind: "user_manual" };
  }
  if (text === "agent_proposed") {
    return { kind: "agent_proposed" };
  }
  if (text.startsWith("workbench:")) {
    return decodeWorkbenchSource(text.slice("workbench:".length));
  }
  if (text.startsWith("task:")) {
    const taskId = text.slice("task:".length);
    return taskId === "" ? undefined : { kind: "task", taskId: taskId as TaskId };
  }
  if (text.startsWith("plan:")) {
    const raw = text.slice("plan:".length);
    if (!/^[1-9]\d*$/.test(raw)) {
      return undefined;
    }
    return { kind: "plan", planVersion: Number(raw) as PlanVersion };
  }
  return undefined;
}

/** EpochMillis → ISO 8601 UTC（毫秒精度，无损往返）。 */
export function encodeIsoTimestamp(epochMillis: EpochMillis): string {
  return new Date(epochMillis).toISOString();
}

/** ISO 8601 字符串 → EpochMillis；缺失 / 非字符串 / 不可解析返回 undefined。 */
export function decodeIsoTimestamp(value: FrontmatterValue | undefined): EpochMillis | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const epochMillis = Date.parse(value);
  return Number.isNaN(epochMillis) ? undefined : epochMillis;
}

const TITLE_LINE_PATTERN = /^# (.*)$/;

/**
 * 组装「一级标题 + 正文」的 Markdown 文本：`# <title>`，非空 body 前空一行，
 * 文件以换行收尾。decodeTitledMarkdownBody 的精确逆运算。
 */
export function encodeTitledMarkdownBody(title: string, body: string): string {
  if (/[\n\r]/.test(title)) {
    throw new MemoryEncodeError(`标题不允许包含换行: ${JSON.stringify(title)}`);
  }
  return body === "" ? `# ${title}\n` : `# ${title}\n\n${body}\n`;
}

/** decodeTitledMarkdownBody 的判别联合结果。 */
export type TitledMarkdownBody =
  | { readonly ok: true; readonly title: string; readonly body: string }
  | { readonly ok: false; readonly reason: string };

/** 拆解「一级标题 + 正文」。容忍手写文件省略标题后的空行。 */
export function decodeTitledMarkdownBody(text: string): TitledMarkdownBody {
  const content = text.endsWith("\n") ? text.slice(0, -1) : text;
  const newlineIndex = content.indexOf("\n");
  const firstLine = newlineIndex === -1 ? content : content.slice(0, newlineIndex);
  const match = TITLE_LINE_PATTERN.exec(firstLine);
  if (match === null) {
    return { ok: false, reason: "正文必须以一级标题行「# <标题>」开头（标题不入 frontmatter）" };
  }
  const title = match[1] ?? "";
  if (newlineIndex === -1) {
    return { ok: true, title, body: "" };
  }
  let body = content.slice(newlineIndex + 1);
  if (body.startsWith("\n")) {
    body = body.slice(1);
  }
  return { ok: true, title, body };
}

/** 编码一条 MemoryEntry 为条目文件全文。key 顺序固定，保证干净的 Git diff。 */
export function encodeMemoryEntryFile(entry: MemoryEntry): string {
  const frontmatter: Record<string, FrontmatterValue> = {
    id: entry.id,
    category: entry.category,
    status: entry.status,
    source: encodeMemorySource(entry.source),
    confidence: entry.confidence,
    created: encodeIsoTimestamp(entry.createdAt),
    updated: encodeIsoTimestamp(entry.updatedAt),
  };
  if (entry.supersedes !== undefined) {
    frontmatter["supersedes"] = entry.supersedes;
  }
  if (entry.tags !== undefined) {
    frontmatter["tags"] = entry.tags;
  }
  // 记忆按时机送达（2026-12-23）：适用时机与强度。扁平键，受控 frontmatter 不支持嵌套。
  if (entry.when?.types !== undefined && entry.when.types.length > 0) {
    frontmatter["when_types"] = entry.when.types;
  }
  if (entry.when?.moments !== undefined && entry.when.moments.length > 0) {
    frontmatter["when_moments"] = entry.when.moments;
  }
  if (entry.level !== undefined) {
    frontmatter["level"] = entry.level;
  }
  if (entry.playbook !== undefined) {
    frontmatter["playbook"] = entry.playbook;
  }
  return encodeFrontmatterDocument({
    frontmatter,
    body: encodeTitledMarkdownBody(entry.title, entry.body),
  });
}

/** 解码条目文件全文。filePath 只用于错误上下文，不参与解码。 */
export function decodeMemoryEntryFile(
  text: string,
  filePath: string,
): MemoryResult<MemoryEntry, MemoryEntryDecodeError> {
  const parsed = parseFrontmatterDocument(text);
  if (!parsed.ok) {
    return {
      ok: false,
      error: new MemoryFrontmatterError(filePath, parsed.issue.line, parsed.issue.reason),
    };
  }
  const fm = parsed.value.frontmatter;
  const invalid = (
    field: string,
    reason: string,
  ): MemoryResult<MemoryEntry, MemoryEntryDecodeError> => ({
    ok: false,
    error: new MemoryEntryFieldError(filePath, field, reason),
  });

  const rawId = fm["id"];
  if (rawId === undefined) {
    return invalid("id", "缺失必填字段");
  }
  if (typeof rawId !== "string" || rawId === "") {
    return invalid("id", "必须为非空字符串");
  }

  const rawCategory = fm["category"];
  if (rawCategory === undefined) {
    return invalid("category", "缺失必填字段");
  }
  if (!isMemoryCategory(rawCategory)) {
    return invalid(
      "category",
      `非法枚举值「${String(rawCategory)}」，合法值: ${MEMORY_CATEGORIES.join(" | ")}`,
    );
  }

  const rawStatus = fm["status"];
  if (rawStatus === undefined) {
    return invalid("status", "缺失必填字段");
  }
  if (!isMemoryStatus(rawStatus)) {
    return invalid(
      "status",
      `非法枚举值「${String(rawStatus)}」，合法值: ${MEMORY_STATUSES.join(" | ")}`,
    );
  }

  const rawSource = fm["source"];
  if (rawSource === undefined) {
    return invalid("source", "缺失必填字段");
  }
  if (typeof rawSource !== "string") {
    return invalid("source", "必须为字符串");
  }
  const source = decodeMemorySource(rawSource);
  if (source === undefined) {
    return invalid(
      "source",
      `非法来源编码「${rawSource}」，合法格式: ${MEMORY_SOURCE_ENCODING_HINT}`,
    );
  }

  const rawConfidence = fm["confidence"];
  if (rawConfidence === undefined) {
    return invalid("confidence", "缺失必填字段");
  }
  if (!isMemoryConfidence(rawConfidence)) {
    return invalid(
      "confidence",
      `非法枚举值「${String(rawConfidence)}」，合法值: ${MEMORY_CONFIDENCES.join(" | ")}`,
    );
  }

  const createdAt = decodeIsoTimestamp(fm["created"]);
  if (createdAt === undefined) {
    return invalid(
      "created",
      fm["created"] === undefined ? "缺失必填字段" : "必须为可解析的 ISO 8601 时间字符串",
    );
  }
  const updatedAt = decodeIsoTimestamp(fm["updated"]);
  if (updatedAt === undefined) {
    return invalid(
      "updated",
      fm["updated"] === undefined ? "缺失必填字段" : "必须为可解析的 ISO 8601 时间字符串",
    );
  }

  const rawSupersedes = fm["supersedes"];
  if (rawSupersedes !== undefined && (typeof rawSupersedes !== "string" || rawSupersedes === "")) {
    return invalid("supersedes", "必须为非空字符串");
  }

  const rawTags = fm["tags"];
  let tags: readonly string[] | undefined;
  if (rawTags !== undefined) {
    if (!Array.isArray(rawTags)) {
      return invalid("tags", "必须为数组（如 tags: [甲, 乙]）");
    }
    const collected: string[] = [];
    for (const tag of rawTags) {
      if (typeof tag !== "string") {
        return invalid("tags", `数组元素必须为字符串，遇到 ${JSON.stringify(tag)}`);
      }
      collected.push(tag);
    }
    tags = collected;
  }

  const stringList = (field: string): readonly string[] | undefined | false => {
    const raw = fm[field];
    if (raw === undefined) {
      return undefined;
    }
    if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
      return false;
    }
    return raw as readonly string[];
  };
  const whenTypes = stringList("when_types");
  if (whenTypes === false || whenTypes?.some((type) => !/^[A-Z]{2,8}$/.test(type)) === true) {
    return invalid("when_types", "必须为任务类型数组（如 when_types: [TEST, BUG]）");
  }
  const whenMoments = stringList("when_moments");
  if (whenMoments === false || whenMoments?.some((moment) => !isMemoryMoment(moment)) === true) {
    return invalid(
      "when_moments",
      "必须为时机数组：plan / assign / verdict / tool:<程序名>（如 when_moments: [assign, verdict]）",
    );
  }
  const rawLevel = fm["level"];
  if (rawLevel !== undefined && !isMemoryLevel(rawLevel)) {
    return invalid("level", `非法枚举值「${String(rawLevel)}」，合法值: remind | must`);
  }
  // 做法文档（做法固定下来计划 §2.3）：只收 .ffpane/playbooks/ 下的 .md，不许 ..。
  const rawPlaybook = fm["playbook"];
  if (
    rawPlaybook !== undefined &&
    (typeof rawPlaybook !== "string" ||
      !/^\.ffpane\/playbooks\/[^\\/]+\.md$/.test(rawPlaybook) ||
      rawPlaybook.includes(".."))
  ) {
    return invalid("playbook", "必须是 .ffpane/playbooks/<名字>.md");
  }
  const when: MemoryWhen | undefined =
    whenTypes === undefined && whenMoments === undefined
      ? undefined
      : {
          ...(whenTypes === undefined ? {} : { types: whenTypes }),
          ...(whenMoments === undefined ? {} : { moments: whenMoments as readonly MemoryMoment[] }),
        };

  const titled = decodeTitledMarkdownBody(parsed.value.body);
  if (!titled.ok) {
    return invalid("title", titled.reason);
  }

  const entry: MemoryEntry = {
    id: rawId as MemoryEntryId,
    category: rawCategory,
    title: titled.title,
    body: titled.body,
    status: rawStatus,
    source,
    confidence: rawConfidence,
    createdAt,
    updatedAt,
    ...(rawSupersedes === undefined ? {} : { supersedes: rawSupersedes as MemoryEntryId }),
    ...(tags === undefined ? {} : { tags }),
    ...(when === undefined ? {} : { when }),
    ...(rawLevel === undefined ? {} : { level: rawLevel }),
    ...(rawPlaybook === undefined ? {} : { playbook: rawPlaybook }),
  };
  return { ok: true, value: entry };
}
