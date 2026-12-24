import { describe, expect, it } from "vitest";
import type {
  AgentProfile,
  ApiKeyRef,
  CustomRole,
  CustomRoleId,
  MemoryEntry,
  MemoryEntryId,
  MemorySource,
  PermissionEnvelope,
  ProfileId,
  Provider,
  ProviderId,
  TaskId,
} from "../src/index.js";
import {
  AI_OUTPUT_LANGUAGES,
  CUSTOM_ROLE_ID_PREFIX,
  createLiteralGuard,
  DANGEROUS_OPERATIONS,
  FALLBACK_UI_LANGUAGE,
  HABIT_CATEGORIES,
  HABIT_SOURCE_KINDS,
  isAiOutputLanguage,
  isCustomRoleId,
  isHabitCategory,
  isHabitSourceKind,
  isKnowledgeFormat,
  isMemoryCategory,
  isMemoryConfidence,
  isMemorySourceKind,
  isMemoryStatus,
  isModelKind,
  isProviderType,
  isRole,
  isRoleRef,
  isShellPolicy,
  isUiLanguage,
  isUiLanguageSetting,
  KNOWLEDGE_FORMATS,
  KNOWLEDGE_ORIGIN_KINDS,
  MEMORY_CATEGORIES,
  MEMORY_CONFIDENCES,
  MEMORY_SOURCE_KINDS,
  MEMORY_STATUSES,
  MODEL_KINDS,
  PLAN_STATUSES,
  PROVIDER_DEFAULT_TIMEOUT_S,
  PROVIDER_TYPES,
  ROLES,
  RUN_END_REASONS,
  SESSION_RESUME_KINDS,
  SHELL_POLICIES,
  UI_LANGUAGE_SETTINGS,
  UI_LANGUAGES,
} from "../src/index.js";

/** 全部字面量常量数组（用于共性检查：非空、无重复、守卫一致性）。 */
const ALL_LITERAL_ARRAYS: ReadonlyArray<readonly string[]> = [
  AI_OUTPUT_LANGUAGES,
  HABIT_CATEGORIES,
  HABIT_SOURCE_KINDS,
  KNOWLEDGE_FORMATS,
  MEMORY_CATEGORIES,
  MEMORY_CONFIDENCES,
  MEMORY_SOURCE_KINDS,
  MEMORY_STATUSES,
  MODEL_KINDS,
  PROVIDER_TYPES,
  ROLES,
  SHELL_POLICIES,
  UI_LANGUAGE_SETTINGS,
  UI_LANGUAGES,
];

describe("常量数组 ↔ 设计文档定值对照", () => {
  it("T10.3 Provider 内置模板", () => {
    expect(PROVIDER_TYPES).toEqual([
      "anthropic-official",
      "anthropic-compatible",
      "openai-official",
      "openai-compatible",
      "grok-compatible",
      "deepseek",
      "local-login",
    ]);
  });

  it("§4.1 模型条目 kind：chat | embedding", () => {
    expect(MODEL_KINDS).toEqual(["chat", "embedding"]);
  });

  it("§4.1 timeout_s 缺省 120 秒", () => {
    expect(PROVIDER_DEFAULT_TIMEOUT_S).toBe(120);
  });

  it("§3.1 角色三个，不再多", () => {
    expect(ROLES).toEqual(["planner", "worker", "reviewer"]);
  });

  it("§6.1 计划 5 状态", () => {
    expect(PLAN_STATUSES).toEqual(["draft", "approved", "superseded", "completed", "cancelled"]);
  });

  it("§6.4 Run 结束原因 4 种 + T8.2b 增补的 interrupted（工作台退出 / 崩溃导致的中断）", () => {
    expect(RUN_END_REASONS).toEqual(["completed", "failed", "cancelled", "crashed", "interrupted"]);
  });

  it("§7 Shell 命令三档策略", () => {
    expect(SHELL_POLICIES).toEqual(["forbidden", "allowed", "verify_only"]);
  });

  it("§7 危险操作固定清单恰好 6 项", () => {
    expect(DANGEROUS_OPERATIONS).toEqual([
      "delete_outside_write_scope",
      "git_push",
      "modify_git_dir",
      "read_credential_paths",
      "install_system_software",
      "publish_or_deploy",
    ]);
  });

  it("§8.1 项目记忆 4 类 / 3 状态 / 2 档置信度 / 5 种来源", () => {
    expect(MEMORY_CATEGORIES).toEqual(["decision", "rule", "lesson", "state"]);
    expect(MEMORY_STATUSES).toEqual(["candidate", "active", "archived"]);
    expect(MEMORY_CONFIDENCES).toEqual(["high", "low"]);
    expect(MEMORY_SOURCE_KINDS).toEqual([
      "user_manual",
      "task",
      "plan",
      "agent_proposed",
      "workbench",
    ]);
  });

  it("§8.2 习惯 4 类与三种来源", () => {
    expect(HABIT_CATEGORIES).toEqual(["workflow", "tech", "communication", "environment"]);
    expect(HABIT_SOURCE_KINDS).toEqual(["user_manual", "distilled", "observed"]);
  });

  it("§8.3.2 知识库支持 6 种格式与 3 种导入方式", () => {
    expect(KNOWLEDGE_FORMATS).toEqual(["markdown", "text", "source_code", "pdf", "docx", "html"]);
    expect(KNOWLEDGE_ORIGIN_KINDS).toEqual(["file_import", "session_capture", "manual"]);
  });

  it("§9.1 界面语言首发 zh-CN / en-US，回退 zh-CN，设置可跟随系统", () => {
    expect(UI_LANGUAGES).toEqual(["zh-CN", "en-US"]);
    expect(UI_LANGUAGES).toContain(FALLBACK_UI_LANGUAGE);
    // 2026-09-01 经用户确认：中文为默认语言，解析级联的最后一环落 zh-CN
    expect(FALLBACK_UI_LANGUAGE).toBe("zh-CN");
    expect(UI_LANGUAGE_SETTINGS).toEqual(["system", "zh-CN", "en-US"]);
  });

  it("§9.2 AI 输出语言首发集合", () => {
    expect(AI_OUTPUT_LANGUAGES).toEqual(["zh-CN", "en-US"]);
  });

  it("§10.3 会话恢复三分法", () => {
    expect(SESSION_RESUME_KINDS).toEqual(["native", "context_rebuild", "handoff"]);
  });

  it("全部常量数组非空且无重复", () => {
    for (const values of ALL_LITERAL_ARRAYS) {
      expect(values.length).toBeGreaterThan(0);
      expect(new Set(values).size).toBe(values.length);
    }
  });
});

describe("类型守卫行为", () => {
  const NON_MEMBERS: readonly unknown[] = [
    "",
    "nope",
    "PENDING",
    "Pending",
    42,
    0,
    null,
    undefined,
    {},
    [],
    true,
    Symbol("pending"),
  ];

  const guardCases: ReadonlyArray<{
    name: string;
    guard: (value: unknown) => boolean;
    values: readonly string[];
  }> = [
    { name: "isProviderType", guard: isProviderType, values: PROVIDER_TYPES },
    { name: "isModelKind", guard: isModelKind, values: MODEL_KINDS },
    { name: "isRole", guard: isRole, values: ROLES },
    { name: "isShellPolicy", guard: isShellPolicy, values: SHELL_POLICIES },
    { name: "isMemoryCategory", guard: isMemoryCategory, values: MEMORY_CATEGORIES },
    { name: "isMemoryStatus", guard: isMemoryStatus, values: MEMORY_STATUSES },
    { name: "isMemoryConfidence", guard: isMemoryConfidence, values: MEMORY_CONFIDENCES },
    { name: "isMemorySourceKind", guard: isMemorySourceKind, values: MEMORY_SOURCE_KINDS },
    { name: "isHabitCategory", guard: isHabitCategory, values: HABIT_CATEGORIES },
    { name: "isHabitSourceKind", guard: isHabitSourceKind, values: HABIT_SOURCE_KINDS },
    { name: "isKnowledgeFormat", guard: isKnowledgeFormat, values: KNOWLEDGE_FORMATS },
    { name: "isUiLanguage", guard: isUiLanguage, values: UI_LANGUAGES },
    { name: "isUiLanguageSetting", guard: isUiLanguageSetting, values: UI_LANGUAGE_SETTINGS },
    { name: "isAiOutputLanguage", guard: isAiOutputLanguage, values: AI_OUTPUT_LANGUAGES },
  ];

  for (const { name, guard, values } of guardCases) {
    it(`${name} 接受全部合法字面量并拒绝其余输入`, () => {
      for (const value of values) {
        expect(guard(value), `${name}("${value}") 应为 true`).toBe(true);
      }
      for (const bad of NON_MEMBERS) {
        expect(guard(bad), `${name}(${String(bad)}) 应为 false`).toBe(false);
      }
    });
  }

  it("守卫用例覆盖了全部字面量常量数组", () => {
    // AI_OUTPUT_LANGUAGES 与 UI_LANGUAGES 内容相同但常量独立，逐一比对引用。
    const covered = new Set(guardCases.map((c) => c.values));
    for (const values of ALL_LITERAL_ARRAYS) {
      expect(covered.has(values), `常量数组 [${values.join(", ")}] 缺少守卫用例`).toBe(true);
    }
  });

  it("createLiteralGuard 生成的守卫在字符串子类型上工作", () => {
    const isAb = createLiteralGuard(["a", "b"] as const);
    expect(isAb("a")).toBe(true);
    expect(isAb("b")).toBe(true);
    expect(isAb("c")).toBe(false);
    expect(isAb(1)).toBe(false);
  });
});

describe("聚合结构冒烟（品牌 ID 断言 + 字段形态）", () => {
  const providerId = "prov-1" as ProviderId;
  const profileId = "prof-1" as ProfileId;
  const taskId = "task-1" as TaskId;
  const memoryId = "mem-1" as MemoryEntryId;

  const envelope: PermissionEnvelope = {
    readPaths: ["**/*"],
    writePaths: [],
    shell: "forbidden",
    network: true,
    dangerousOpsRequireApproval: true,
  };

  const memoryEntry: MemoryEntry = {
    id: memoryId,
    category: "decision",
    title: "存储用 SQLite",
    body: "索引用 better-sqlite3 + FTS5，不引入外部服务。",
    status: "active",
    source: { kind: "user_manual" },
    confidence: "high",
    createdAt: 1_756_000_000_000,
    updatedAt: 1_756_000_000_000,
  };

  it("Provider 只携带密钥引用，不含密钥本体字段", () => {
    const provider: Provider = {
      id: providerId,
      name: "我的 OpenRouter",
      templateId: "openai-compatible",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKeyRef: "key-ref-1" as ApiKeyRef,
      models: [
        { id: "deepseek-chat", label: "DeepSeek Chat", kind: "chat" },
        { id: "text-embedding-3-small", label: "Embedding Small", kind: "embedding" },
      ],
      defaultModelId: "deepseek-chat",
      embeddingModel: "text-embedding-3-small",
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    };
    expect(Object.keys(provider)).not.toContain("apiKey");
    expect(provider.models.filter((m) => m.kind === "embedding")).toHaveLength(1);
  });

  it("AgentProfile 组装：Runtime + Provider + 模型 + 角色 + 权限 + 输出语言", () => {
    const profile: AgentProfile = {
      id: profileId,
      name: "DeepSeek 规划",
      runtime: "opencode",
      providerId,
      model: "deepseek-chat",
      defaultRole: "planner",
      permissionPreset: envelope,
      outputLanguage: "zh-CN",
    };
    expect(isRole(profile.defaultRole)).toBe(true);
    expect(profile.permissionPreset.dangerousOpsRequireApproval).toBe(true);
  });

  it("自定义角色（T8.4）：CUSTOM_ROLE_ID_PREFIX 判别、RoleRef 联合与旧数据向后兼容", () => {
    // isCustomRoleId：`role-` 前缀 + 非空随机段才是自定义角色 ID
    expect(isCustomRoleId("role-a1b2c3d4e5f6")).toBe(true);
    expect(isCustomRoleId(`${CUSTOM_ROLE_ID_PREFIX}x`)).toBe(true);
    expect(isCustomRoleId("role-")).toBe(false);
    expect(isCustomRoleId("planner")).toBe(false);
    expect(isCustomRoleId("profile-abc")).toBe(false);
    expect(isCustomRoleId(42)).toBe(false);
    // 内置三字面量与 `role-` 前缀无冲突：isRole 与 isCustomRoleId 无交集
    for (const role of ROLES) {
      expect(isCustomRoleId(role)).toBe(false);
    }
    // isRoleRef：旧序列化数据（内置字面量）原样放行——向后兼容无需迁移
    for (const role of ROLES) {
      expect(isRoleRef(role)).toBe(true);
    }
    expect(isRoleRef("role-a1b2c3d4e5f6")).toBe(true);
    expect(isRoleRef("architect")).toBe(false);
    // CustomRole 聚合形态（§3.1：名称 + 角色提示词 + 权限预设）
    const custom: CustomRole = {
      id: "role-a1b2c3d4e5f6" as CustomRoleId,
      name: "文档撰写者",
      systemPrompt: "你是文档撰写者。",
      permissionPreset: envelope,
      createdAt: 1_756_000_000_000,
      updatedAt: 1_756_000_000_000,
    };
    expect(custom.permissionPreset.dangerousOpsRequireApproval).toBe(true);
    // AgentProfile.defaultRole 可为 CustomRoleId（Profile 与自定义角色的绑定字段）
    const bound: AgentProfile = {
      id: profileId,
      name: "文档 Agent",
      runtime: "codex",
      providerId,
      defaultRole: custom.id,
      permissionPreset: envelope,
    };
    expect(isRoleRef(bound.defaultRole)).toBe(true);
    expect(isRole(bound.defaultRole)).toBe(false);
  });

  it("MemorySource 判别联合可窄化取出溯源字段", () => {
    const source: MemorySource = { kind: "task", taskId };
    expect(source.kind === "task" ? source.taskId : undefined).toBe(taskId);
    expect(memoryEntry.source.kind).toBe("user_manual");
  });
});
