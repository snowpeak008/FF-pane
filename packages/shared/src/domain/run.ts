/**
 * Run：某任务的一次实际尝试与其证据（设计文档 §6.4）。
 * Run 是可追溯的证据记录：文件修改、命令、验证结果全部落盘（§11.5 执行记录页）。
 */

import type { EpochMillis, KnowledgeChunkId, KnowledgeEntryId } from "./common.js";
import { createLiteralGuard } from "./common.js";

/**
 * 设计文档 §6.4 —— end_reason 结束原因。
 *
 * `interrupted`（T8.2b 增补）：工作台自身退出或崩溃导致轮次被中断——CLI 子进程是被
 * FF-pane 连带终止的（T8.2 Job 嵌套语义，关应用即清场），不是它自己异常退出。
 * 与 `crashed` 分开记是为了让执行记录页能如实说明「这次不是 Agent 出错，是你关了应用」；
 * 对任务的联动两者同款（→ failed，可重试，见 core `RUN_END_TASK_LINKAGE`）。
 */
export const RUN_END_REASONS = [
  "completed",
  "failed",
  "cancelled",
  "crashed",
  "interrupted",
] as const;

/** 设计文档 §6.4 —— Run 结束原因。 */
export type RunEndReason = (typeof RUN_END_REASONS)[number];

/**
 * 设计文档 §8.3.5 路径二 —— Agent 只读检索工具的一条命中（进 Run 审计）。
 *
 * 刻意只留「够在执行记录页说清命中了什么」的字段，不存整块正文：一次调用可命中
 * 十余块、一个 Run 可调用多次，全文入 run.json 会让记录体积随知识库规模漂移。
 * 正文取截断片段（snippet），要看全文经 chunkId 回知识库页查。
 */
export interface KnowledgeQueryHit {
  /** 命中块所属条目。 */
  readonly entryId: KnowledgeEntryId;
  /** 命中块。 */
  readonly chunkId: KnowledgeChunkId;
  /** 条目标题（避免执行记录页为显示一个名字去回查索引）。 */
  readonly title: string;
  /** 出处文件路径。 */
  readonly filePath: string;
  /** Markdown 标题层级路径（非 Markdown 缺省）。 */
  readonly headingPath?: readonly string[];
  /** PDF 页码（非 PDF 缺省）。 */
  readonly page?: number;
  /** RRF 融合分。 */
  readonly score: number;
  /** 块正文截断片段。 */
  readonly snippet: string;
}

/**
 * 设计文档 §8.3.5 路径二 —— Agent 一次只读检索工具调用的完整审计。
 *
 * 「Agent 每次调用了什么、命中了什么，在执行记录中全部可见」即本记录：
 * query/filters 是「调用了什么」，hits 是「命中了什么」。usedFts/usedVector
 * 如实记录本次实际走了哪几路——纯关键词检索是一等状态而非缺陷（§8.3.3），
 * 记下来才能解释「为什么这次没走语义」。
 */
export interface KnowledgeQueryRecord {
  /** 调用发生时间（epoch 毫秒）。 */
  readonly calledAt: EpochMillis;
  /** Agent 传入的查询串。 */
  readonly query: string;
  /** Agent 传入的过滤条件原样留档（无过滤时缺省）。 */
  readonly filters?: Readonly<Record<string, unknown>>;
  /** 本次请求的条数上限。 */
  readonly limit: number;
  /** 命中列表（按融合分降序）。 */
  readonly hits: readonly KnowledgeQueryHit[];
  /** 关键词路是否走了 FTS（false = 查询过短，回退 LIKE 子串扫描）。 */
  readonly usedFts: boolean;
  /** 向量路是否参与（未配嵌入模型 / 未建向量索引时为 false）。 */
  readonly usedVector: boolean;
  /** 调用耗时（毫秒）。 */
  readonly durationMs: number;
  /** 调用失败原因（成功时缺省）。失败的调用同样留档——排障要的正是它。 */
  readonly error?: string;
}

/**
 * T9.1（Phase 9）—— 工作台自配置工具一次调用的最终去向。
 * 判别的是「这次调用发生了什么」：只读工具只会 ok / error；
 * 草案工具经 invalid（校验失败回给 Agent）或用户裁决三态（confirmed / rejected / timeout）。
 */
export const CONFIG_TOOL_OUTCOMES = [
  "ok",
  "invalid",
  "confirmed",
  "rejected",
  "timeout",
  "error",
] as const;

/** T9.1 —— 自配置工具调用去向。 */
export type ConfigToolOutcome = (typeof CONFIG_TOOL_OUTCOMES)[number];

/** ConfigToolOutcome 运行时守卫。 */
export const isConfigToolOutcome = createLiteralGuard(CONFIG_TOOL_OUTCOMES);

/**
 * T9.1 —— 工作台自配置工具一次调用的审计（照 KnowledgeQueryRecord 款式）。
 *
 * 「Agent 想改什么配置、用户放没放行」必须在执行记录里可查——这是写类工具，
 * 审计的分量比只读检索更重。**本记录永不含密钥**：草案本身物理无 key 字段，
 * summary/detail 由工具层从草案的非密钥字段折算。
 */
export interface ConfigToolCallRecord {
  /** 调用发生时间（epoch 毫秒）。 */
  readonly calledAt: EpochMillis;
  /** 工具名（CONFIG_TOOL_NAMES 之一）。 */
  readonly tool: string;
  /** 人可读的调用摘要（如「新建 Provider "DeepSeek"」；列表工具为条数）。 */
  readonly summary: string;
  /** 调用去向。 */
  readonly outcome: ConfigToolOutcome;
  /** 补充说明（校验失败原文 / 拒绝原因 / 错误原文；成功时缺省）。 */
  readonly detail?: string;
  /** 调用耗时（毫秒，含等待用户裁决的时间）。 */
  readonly durationMs: number;
}

/** 设计文档 §3.1 —— Reviewer 的审查结论（T7.2）。 */
export const REVIEW_VERDICTS = ["pass", "fail", "inconclusive"] as const;

/**
 * 设计文档 §3.1 —— 审查结论。
 *
 * `inconclusive` 不是"Reviewer 弃权"这个罕见情形的专用值，而是**解析失败的归宿**：
 * Reviewer 没按合同给出结论块、或块里的 verdict 不是三者之一，一律落这里并保留原文。
 * 绝不从自由文本猜 pass/fail——两个方向的猜错代价不对称，把 fail 猜成 pass 会让一份
 * 没通过审查的改动看起来通过了。
 *
 * （审查轮本身没跑完——取消、崩溃、适配器报失败——则**不产生本记录**：那不是一次
 * 得不出结论的审查，而是一次没发生的审查，不该覆盖掉此前已有的结论。）
 */
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
