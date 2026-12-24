/**
 * 会话登记与对话回放本（设计文档 §10.2 规则 3、§10.3、§11.2）。
 *
 * Agent 自己的会话文件仍归 Agent，工作台登记 Native Session ID 用于原生恢复；
 * 自 T8.2b（设计文档 2026-09-02 修订）起，工作台另维护一份 **text-only 的对话回放本**
 * （TranscriptEntry）：只记用户提示词、assistant 文本与轮次元数据，不记工具事件 / diff
 * （归 Run）、不记任何密钥。
 */

import type { NativeSessionId } from "./common.js";

/**
 * 设计文档 §10.3 —— 会话恢复三分法（§11.2 状态条的"会话类型"标注）：
 * native 原生恢复（同 Agent + 支持原生恢复）；
 * context_rebuild 上下文重建（同 Agent + 不支持原生恢复）;
 * handoff 跨 Agent 迁移（换 Agent，经 §10.4 交接包）。
 */
export const SESSION_RESUME_KINDS = ["native", "context_rebuild", "handoff"] as const;

/** 设计文档 §10.3 —— 会话恢复方式。 */
export type SessionResumeKind = (typeof SESSION_RESUME_KINDS)[number];

/**
 * 设计文档 §10.2 规则 3 —— 原生会话绑定：Native Session ID 与 cwd 成对登记。
 * T2.0 调研实证（docs/adapters/claude-code.md §4）：Claude Code 的 resume
 * 严格绑定 cwd，跨目录 resume 同一 ID 会失败——恢复时必须用登记的同一 cwd
 * 启动子进程。其他 Runtime 一律沿用成对登记，不做特例。
 */
export interface NativeSessionBinding {
  /** 设计文档 §10.2 规则 3 —— Runtime 原生会话 ID。 */
  readonly nativeSessionId: NativeSessionId;
  /** T2.0 —— 该原生会话绑定的工作目录（resume 的 key 之一）。 */
  readonly cwd: string;
}

// ── 对话回放本（T8.2b，设计文档 §10.2 规则 3 修订版）────────────────────────
