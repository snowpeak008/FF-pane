/**
 * 三层记忆体系的第 1、2 层（设计文档 §8.1 项目记忆、§8.2 共享记忆/用户习惯）。
 * 第 3 层知识库独立成文件（knowledge.ts）。
 * 注入策略与 Prompt 组装属 T4.1 / T5.2，冲突检测属 T5.1，不在本文件。
 */

import type {
  EpochMillis,
  HabitEntryId,
  MemoryEntryId,
  PlanVersion,
  ProjectId,
  TaskId,
} from "./common.js";
import { createLiteralGuard } from "./common.js";
import type { WorkbenchRole } from "./workbench-role.js";

/** 设计文档 §8.1 —— 项目记忆分类（4 类，够用）。 */
export const MEMORY_CATEGORIES = ["decision", "rule", "lesson", "state"] as const;

/** 设计文档 §8.1 —— 项目记忆分类。 */
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

/** MemoryCategory 运行时守卫。 */
export const isMemoryCategory = createLiteralGuard(MEMORY_CATEGORIES);

/**
 * 设计文档 §8.1 —— 记忆状态（3 态）。
 * 流转：candidate ─用户通过→ active ─被替代/过时→ archived；用户拒绝 = 直接删除。
 * Agent 只能产生 candidate，写入 active 的唯一途径是用户在界面上点通过；
 * 用户手写的条目直接 active。习惯条目（§8.2.4）复用同一状态集合。
 */
export const MEMORY_STATUSES = ["candidate", "active", "archived"] as const;

/** 设计文档 §8.1 —— 记忆状态。 */
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

/** MemoryStatus 运行时守卫。 */
export const isMemoryStatus = createLiteralGuard(MEMORY_STATUSES);

/**
 * 设计文档 §8.1 —— confidence：
 * high = 用户确认/测试证实；low = AI 提议未验证。
 */
export const MEMORY_CONFIDENCES = ["high", "low"] as const;

/** 设计文档 §8.1 —— 记忆置信度。 */
export type MemoryConfidence = (typeof MEMORY_CONFIDENCES)[number];

/** MemoryConfidence 运行时守卫。 */
export const isMemoryConfidence = createLiteralGuard(MEMORY_CONFIDENCES);

/** 设计文档 §8.1 —— source 来源类别（user_manual | task_<id> | plan_<version> | agent_proposed | workbench）。 */
export const MEMORY_SOURCE_KINDS = [
  "user_manual",
  "task",
  "plan",
  "agent_proposed",
  "workbench",
] as const;

/** 设计文档 §8.1 —— 记忆来源类别。 */
export type MemorySourceKind = (typeof MEMORY_SOURCE_KINDS)[number];

/** MemorySourceKind 运行时守卫。 */
export const isMemorySourceKind = createLiteralGuard(MEMORY_SOURCE_KINDS);

/**
 * 设计文档 §8.1 —— source 来源。
 * 原文的 `task_<id>` / `plan_<version>` 编码形式在类型层展开为判别联合，
 * 序列化格式由存储层（W1.2c）决定。
 */
export type MemorySource =
  | { readonly kind: "user_manual" }
  | { readonly kind: "task"; readonly taskId: TaskId }
  | { readonly kind: "plan"; readonly planVersion: PlanVersion }
  | { readonly kind: "agent_proposed" }
  | {
      /** 工作台窗口写入的候选。写入时间用条目的 createdAt，不另存一份。 */
      readonly kind: "workbench";
      readonly windowId: string;
      readonly windowTitle: string;
      readonly role: WorkbenchRole;
    };

/** 设计文档 §8.1 —— 注入上限缺省值：单次注入不超过 20 条，超出按类别优先级 + 更新时间截断。 */
export const MEMORY_INJECTION_DEFAULT_LIMIT = 20;

/** 设计文档 §8.1 —— 项目记忆条目（MemoryEntry）。 */
export interface MemoryEntry {
  /** 设计文档 §8.1 —— id。 */
  readonly id: MemoryEntryId;
  /** 设计文档 §8.1 —— category。 */
  readonly category: MemoryCategory;
  /** 设计文档 §8.1 —— title 一句话标题。 */
  readonly title: string;
  /** 设计文档 §8.1 —— body 正文（Markdown，建议 200 字内）。 */
  readonly body: string;
  /** 设计文档 §8.1 —— status。 */
  readonly status: MemoryStatus;
  /** 设计文档 §8.1 —— source 来源。 */
  readonly source: MemorySource;
  /** 设计文档 §8.1 —— confidence。 */
  readonly confidence: MemoryConfidence;
  /** 设计文档 §8.1 —— created（epoch 毫秒）。 */
  readonly createdAt: EpochMillis;
  /** 设计文档 §8.1 —— updated（epoch 毫秒）。 */
  readonly updatedAt: EpochMillis;
  /** 设计文档 §8.1 —— supersedes 替代了哪条旧记忆（可空）。 */
  readonly supersedes?: MemoryEntryId;
  /** 设计文档 §8.1 —— tags 可选标签。 */
  readonly tags?: readonly string[];
  /** 记忆按时机送达计划 §3.1 —— 适用时机。不写 = 只能被检索到，不主动递。 */
  readonly when?: MemoryWhen;
  /** 记忆按时机送达计划 §3.1 —— remind 提醒 / must 必查（验收时逐条回答）。缺省 remind。 */
  readonly level?: MemoryLevel;
  /**
   * 做法固定下来计划 §2.3 —— 挂着的做法文档（项目内相对路径，`.ffpane/playbooks/<名字>.md`）。
   * 到了时机，平台把全文和这条记忆一起递出去。
   */
  readonly playbook?: string;
}

/** 做法文档放在项目的这个目录下（相对项目根）。 */
export const MEMORY_PLAYBOOK_DIR = ".ffpane/playbooks";
/** 单份做法文档最多这么多字节。 */
export const MEMORY_PLAYBOOK_MAX_BYTES = 32 * 1024;

/** 拟时机用的任务类型关键词（和任务编号的类型一致）。顺序就是写进 types 的顺序。 */
const TYPE_HINTS: readonly (readonly [string, RegExp])[] = [
  ["FEAT", /功能|玩法|系统设计|新系统/],
  ["BUG", /缺陷|bug|返修|修复|崩溃|报错|回退/i],
  ["ART", /美术|贴图|建模|模型|特效|材质|效果图|画面|配色|动画/],
  ["PERF", /性能|帧率|掉帧|卡顿|内存|\bGC\b|耗时|优化|ms\b/i],
  ["TEST", /测试|回归|冒烟|用例|跑测|单测/],
  ["RES", /调研|查资料|出方案|对比方案|选型/],
];

/** 讲「怎么验、查什么」的：验收时逐条检查。 */
const VERDICT_HINT = /验收|检查|核对|必须|不许|不准|禁止|严禁|不能|务必|一律/;
/** 讲「怎么拆、怎么排、怎么出方案」的：建任务时递给管理者。 */
const PLAN_HINT = /拆分|拆成|拆任务|排期|排序|优先级|先后|规划|出方案|派活|分工|并行/;

/** 按来历拟出来的时机（做法固定下来计划 §2.1）。 */
export interface DraftedMemoryWhen {
  readonly when: MemoryWhen;
  readonly level: MemoryLevel;
}

/**
 * 按来历给记忆拟一个适用时机，不要人选：
 * - 在哪条任务里学到的（originType）就适用那类任务；没给就看正文里的关键词，都没有就不限类型；
 * - 总在派活时递；讲检查、禁止、必须的，验收时也递并设为必查；讲拆分、排期、出方案的，建任务时也递；
 * - 正文里提到登记过的沙盒外程序（tools，规整过的名字），调用它时也递。
 */
export function draftMemoryWhen(input: {
  readonly title: string;
  readonly body: string;
  readonly originType?: string;
  readonly tools?: readonly string[];
}): DraftedMemoryWhen {
  const text = `${input.title}\n${input.body}`;
  const types =
    input.originType !== undefined && input.originType !== ""
      ? [input.originType]
      : TYPE_HINTS.filter(([, pattern]) => pattern.test(text))
          .map(([type]) => type)
          .slice(0, 3);
  const verdict = VERDICT_HINT.test(text);
  const moments: MemoryMoment[] = [
    ...(PLAN_HINT.test(text) ? (["plan"] as const) : []),
    "assign",
    ...(verdict ? (["verdict"] as const) : []),
  ];
  const lower = text.toLowerCase();
  for (const tool of input.tools ?? []) {
    if (tool !== "" && lower.includes(tool.toLowerCase())) {
      moments.push(`tool:${tool}`);
    }
  }
  return {
    when: { ...(types.length > 0 ? { types } : {}), moments },
    level: verdict ? "must" : "remind",
  };
}

/**
 * 记忆什么时候主动递出去（记忆按时机送达计划 §3.2）：
 * plan 出方案（建任务、拆任务）/ assign 派活 / verdict 验收 / tool:<程序名> 调用沙盒外程序。
 */
export const MEMORY_FIXED_MOMENTS = ["plan", "assign", "verdict"] as const;

export type MemoryMoment = (typeof MEMORY_FIXED_MOMENTS)[number] | `tool:${string}`;

const TOOL_MOMENT = /^tool:[^\s:]{1,80}$/;

export function isMemoryMoment(value: unknown): value is MemoryMoment {
  return (
    typeof value === "string" &&
    ((MEMORY_FIXED_MOMENTS as readonly string[]).includes(value) || TOOL_MOMENT.test(value))
  );
}

export interface MemoryWhen {
  /** 哪类任务（任务编号的类型前缀，如 FEAT、TEST）。不写 = 所有类型。 */
  readonly types?: readonly string[];
  /** 哪个动作。不写 = 不主动递，只进开场目录。 */
  readonly moments?: readonly MemoryMoment[];
}

export const MEMORY_LEVELS = ["remind", "must"] as const;

export type MemoryLevel = (typeof MEMORY_LEVELS)[number];

export const isMemoryLevel = createLiteralGuard(MEMORY_LEVELS);

/** 违反到这么多次，记忆页提示升级（记忆按时机送达计划 §3.4）。 */
export const MEMORY_REPEAT_VIOLATIONS = 2;
/** 这么多天没递出过、也没违反过，记忆页提示「很久没用到」（§3.5）。 */
export const MEMORY_STALE_DAYS = 60;

/** 记忆页的提示：重犯、很久没用到。usage 记在 .workbench/memory/usage.json。 */
export function memoryUsageHints(
  entry: Pick<MemoryEntry, "status" | "updatedAt">,
  usage: { readonly violations?: number; readonly lastServed?: number } | undefined,
  now: number,
): { readonly repeated: boolean; readonly stale: boolean; readonly violations: number } {
  const violations = usage?.violations ?? 0;
  const lastUsed = usage?.lastServed ?? entry.updatedAt;
  return {
    repeated: violations >= MEMORY_REPEAT_VIOLATIONS,
    stale:
      entry.status === "active" &&
      violations === 0 &&
      now - lastUsed > MEMORY_STALE_DAYS * 24 * 60 * 60 * 1000,
    violations,
  };
}

/** 设计文档 §8.2.1 —— 习惯条目分类（4 类）。 */
export const HABIT_CATEGORIES = ["workflow", "tech", "communication", "environment"] as const;

/**
 * 设计文档 §8.2.1 —— 习惯分类：
 * workflow 做事顺序与流程习惯；tech 技术偏好；communication 沟通偏好；
 * environment 环境经验。不收架构决定（归项目记忆）、任务状态、资料（归知识库）。
 */
export type HabitCategory = (typeof HABIT_CATEGORIES)[number];

/** HabitCategory 运行时守卫。 */
export const isHabitCategory = createLiteralGuard(HABIT_CATEGORIES);

/** 设计文档 §8.2.4 —— 习惯的三种来源类别。 */
export const HABIT_SOURCE_KINDS = ["user_manual", "distilled", "observed"] as const;

/** 设计文档 §8.2.4 —— 习惯来源类别。 */
export type HabitSourceKind = (typeof HABIT_SOURCE_KINDS)[number];

/** HabitSourceKind 运行时守卫。 */
export const isHabitSourceKind = createLiteralGuard(HABIT_SOURCE_KINDS);

/**
 * 设计文档 §8.2.4 —— 习惯来源：
 * user_manual 用户手写（来源一）；distilled 从项目记忆提炼（来源二，
 * 保留溯源字段 source_project + source_entry_id）；observed 系统观察建议（来源三）。
 */
export type HabitSource =
  | { readonly kind: "user_manual" }
  | {
      readonly kind: "distilled";
      /** 设计文档 §8.2.4 —— source_project 溯源：提炼自哪个项目。 */
      readonly sourceProject: ProjectId;
      /** 设计文档 §8.2.4 —— source_entry_id 溯源：提炼自哪条项目记忆。 */
      readonly sourceEntryId: MemoryEntryId;
    }
  | { readonly kind: "observed" };

/** 设计文档 §8.2.5 —— 全量注入上限缺省值：80 条，接近上限时提示合并或归档，不自动淘汰。 */
export const HABIT_ENTRY_SOFT_LIMIT = 80;

/**
 * 设计文档 §8.2 —— 共享记忆（用户习惯）条目。跨项目生效，直接参与 Prompt 组装。
 * 任何来源的习惯条目都必须经用户确认才能 active（§8.2.4），状态复用 MemoryStatus。
 */
export interface HabitEntry {
  /** 内部唯一 ID。 */
  readonly id: HabitEntryId;
  /** 设计文档 §8.2.1 —— 分类。 */
  readonly category: HabitCategory;
  /** 习惯指令文本（编译进习惯档案的原文，§8.2.2）。 */
  readonly content: string;
  /** 设计文档 §8.1 / §8.2.4 —— 状态（candidate | active | archived）。 */
  readonly status: MemoryStatus;
  /**
   * 设计文档 §8.2.4 —— 单条停用开关（"全程可见、可编辑、可单条停用"）。
   * false = 暂不参与 Prompt 组装但保留条目；与 archived 的语义区分见 W1.1 报告。
   */
  readonly enabled: boolean;
  /** 设计文档 §8.2.4 —— 来源（三种，附提炼溯源）。 */
  readonly source: HabitSource;
  /**
   * 设计文档 §8.2.2 —— 重要度：习惯档案编译时的排序依据（值大者先渲染），
   * 用户可调整；同值按 updatedAt 排序（编译逻辑属 T5.2）。
   */
  readonly importance: number;
  /** 创建时间（epoch 毫秒）。 */
  readonly createdAt: EpochMillis;
  /** 更新时间（epoch 毫秒；变更触发习惯档案自动重编译，§8.2.2）。 */
  readonly updatedAt: EpochMillis;
}

/**
 * 设计文档 §8.2.4 来源三 —— 跨会话「纠正观察」记录（系统观察建议的累计依据）。
 * 用户在会话中反复用同类的话纠正 AI 时，把每次纠正归并到一条观察并累加 count；
 * 达到阈值即生成一条 observed 习惯候选（绝不自动 active）。全局持久（跨项目、跨会话）。
 */
export interface HabitObservation {
  /** 内部唯一 ID。 */
  readonly id: string;
  /** 代表性纠正文本（首次出现时记录，用于相似归并与候选正文）。 */
  readonly content: string;
  /** 累计出现次数（同类纠正相似归并后累加）。 */
  readonly count: number;
  /** 首次出现时间（epoch 毫秒）。 */
  readonly firstSeenAt: EpochMillis;
  /** 最近出现时间（epoch 毫秒）。 */
  readonly lastSeenAt: EpochMillis;
  /** 是否已据此生成过候选（生成后置真，避免每轮重复打扰）。 */
  readonly suggested: boolean;
}
