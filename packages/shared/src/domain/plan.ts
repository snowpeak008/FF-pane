/**
 * 计划：版本化的工作合同（设计文档 §6.1）。
 * 版本递增与状态流转逻辑属 W1.4a，本文件只定稿结构与状态集合。
 */

/** 设计文档 §6.1 —— 计划状态（5 种）。 */
export const PLAN_STATUSES = ["draft", "approved", "superseded", "completed", "cancelled"] as const;

/**
 * 设计文档 §6.1 —— 计划状态。
 * 规则：只有 approved 的计划可派发任务；Planner 修改已批准计划自动产生新版本
 * 草案，旧版本转 superseded。
 */
export type PlanStatus = (typeof PLAN_STATUSES)[number];
