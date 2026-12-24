/**
 * 全局设置（设计文档 §10.1 config.json 的领域形态）。
 * 界面语言 / 主题当前由渲染层 localStorage 承载（分阶段迁移，见 i18n/theme 注释）；
 * 本类型只收「主进程也要读」的设置：AI 输出语言全局默认（Prompt 组装 T4.1 消费）、
 * 默认权限预设（新建 Profile 的起点，§7）。
 */

import { DEFAULT_CONTEXT_WARN_PERCENT } from "./context-window.js";
import type { ImageGenSettings } from "./image-gen.js";
import type { AiOutputLanguage, AiOutputLanguageSetting } from "./language.js";
import type { PermissionEnvelope } from "./permission.js";
import { DEFAULT_MAX_WORKBENCH_WINDOWS } from "./workbench.js";
import {
  DEFAULT_WORKBENCH_WINDOW_PERMISSION,
  type WorkbenchPermissionLevel,
} from "./workbench-permission.js";

/**
 * 设计文档 §8.3.5 路径二 —— Agent 只读知识库检索工具的 MCP 接入设置。
 *
 * **传输恒为 stdio，没有监听地址、不占端口、不发一个字节网络流量**——这不是省事，
 * 而是本工具的安全前提：进程间管道天然不经过网络栈，因此与用户的 VPN、系统代理、
 * 防火墙规则完全无关，也不可能被其他机器连上。所谓"地址可配"在 stdio 语境下就是
 * 这里的 command/args/env（与被参考项目的 McpServerConfig 同形），缺省用应用内置的
 * sidecar，用户要换成自己的实现或换个解释器时覆盖即可。
 *
 * 全部字段可缺省：整个对象缺省 = 全用内置默认。
 */
export interface KnowledgeToolSettings {
  /**
   * MCP 服务端可执行文件；缺省 = 应用自身（Electron 以 ELECTRON_RUN_AS_NODE 跑内置 sidecar）。
   * 指定它即完全接管启动方式，args 也应一并给出。
   */
  readonly command?: string;
  /** 启动参数；缺省 = 内置 sidecar 的参数。仅在 command 指定时才有意义单独覆盖。 */
  readonly args?: readonly string[];
  /** 追加到 MCP 服务端进程的环境变量（与内置注入项合并，同名以本表为准）。 */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * 在 Agent 侧注册的 MCP 服务器名，缺省 {@link DEFAULT_KNOWLEDGE_TOOL_SERVER_NAME}。
   * 名字是隔离单位：注入与清理都只认这个名，故与用户已有的 MCP 服务器同名会互相覆盖，
   * 取一个不像通用词的默认值即为此。
   */
  readonly serverName?: string;
}

/**
 * 本机嵌入模型（docs/收尾五项计划.md §6）：FF-pane 在后台起一个只用 CPU 的 Ollama，
 * 给记忆和知识库「按意思查」。由用户自己填、自己开，不自动去找。
 */
export interface LocalEmbeddingSettings {
  readonly enabled: boolean;
  /** ollama.exe（或 ollama）的完整路径。 */
  readonly ollamaPath: string;
  /** 模型目录（OLLAMA_MODELS）；不填用 Ollama 自己的缺省目录。 */
  readonly modelsDir?: string;
  /** 嵌入模型名，缺省 bge-m3。 */
  readonly model: string;
}

export const DEFAULT_LOCAL_EMBEDDING_MODEL = "bge-m3";

/** 洗一遍：路径、模型名去空白；不像样就返回 undefined（当作没配）。 */
export function sanitizeLocalEmbeddingSettings(value: unknown): LocalEmbeddingSettings | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const ollamaPath = typeof record["ollamaPath"] === "string" ? record["ollamaPath"].trim() : "";
  const modelsDir = typeof record["modelsDir"] === "string" ? record["modelsDir"].trim() : "";
  const model =
    typeof record["model"] === "string" && /^[\w.:/-]{1,80}$/.test(record["model"].trim())
      ? record["model"].trim()
      : DEFAULT_LOCAL_EMBEDDING_MODEL;
  return {
    enabled: record["enabled"] === true && ollamaPath !== "",
    ollamaPath,
    ...(modelsDir !== "" ? { modelsDir } : {}),
    model,
  };
}

/** 点主窗口右上角 X 时：每次问、最小化到托盘、退出。只在 Windows 上起作用。 */
export const WINDOW_CLOSE_ACTIONS = ["ask", "tray", "quit"] as const;
export type WindowCloseAction = (typeof WINDOW_CLOSE_ACTIONS)[number];

/** 没设过或不认识的值按每次问。 */
export function resolveWindowCloseAction(value: unknown): WindowCloseAction {
  return WINDOW_CLOSE_ACTIONS.find((action) => action === value) ?? "ask";
}

/** 全局设置（config.json 的领域形态）。 */
export interface GlobalConfig {
  /** 本机嵌入模型；没配 = 只按关键词查。 */
  readonly localEmbedding?: LocalEmbeddingSettings;
  /** 点右上角 X 时怎么办。缺省每次问。 */
  readonly windowCloseAction?: WindowCloseAction;
  /**
   * AI 输出语言。具体语言会在打开 Claude / Codex 窗口时写进该窗口的角色提示。
   * `follow` 或不识别的值不写。不改用户本机 CLI 的全局设置。
   */
  readonly aiOutputLanguage: AiOutputLanguageSetting;
  /** 设计文档 §7 / §4.4 —— 新建 Profile 时预填的默认权限信封。 */
  readonly defaultPermissionPreset: PermissionEnvelope;
  /** 设计文档 §8.3.5 —— 只读检索工具的 MCP 接入设置；缺省 = 全用内置默认。 */
  readonly knowledgeTool?: KnowledgeToolSettings;
  /**
   * T9.8 ② —— 上下文阈值提醒的触发百分比（用量达窗口的该比例时会话页横幅提示
   * 轻装重开）。出厂默认 DEFAULT_CONTEXT_WARN_PERCENT（70）。
   */
  readonly contextWarnPercent: number;
  /**
   * T10.2 —— 同时运行的工作台窗口上限（主进程强制校验）。
   * 出厂默认 DEFAULT_MAX_WORKBENCH_WINDOWS（12）。
   */
  readonly maxWorkbenchWindows: number;
  /** 开新窗口前要求的最少可用内存（MB），0 不检查。缺省 DEFAULT_MIN_FREE_MEMORY_MB。 */
  readonly workbenchMinFreeMemoryMb?: number;
  /** 开新窗口前要求的最少可用磁盘（MB），0 不检查。缺省 DEFAULT_MIN_FREE_DISK_MB。 */
  readonly workbenchMinFreeDiskMb?: number;
  /**
   * T10.5 —— 界面新建 AI 窗口的默认权限等级。
   * 出厂默认 DEFAULT_WORKBENCH_WINDOW_PERMISSION（edit）。
   */
  readonly defaultWorkbenchPermission: WorkbenchPermissionLevel;
  /**
   * 生图。所有项目、所有窗口共用。缺省 = 先不生图。
   * 只含方案和中转站的地址、模型名、密钥引用，不含密钥明文。
   */
  readonly imageGen?: ImageGenSettings;
  /**
   * T11.18 —— FF-pane 开 Cursor 窗口时的默认模型：项目配置里 Cursor 这一路没填模型时带上。
   * 缺省 DEFAULT_CURSOR_MODEL（auto，免费档也能用）。不改 Cursor 自己的 cli-config.json。
   */
  readonly cursorDefaultModel?: string;
}

/**
 * Cursor 窗口的出厂默认模型。不传 --model 时 Cursor 用它自己记的默认，
 * 那个可能是免费档用不了的模型（真机 2026-11-14：记的是 Opus，账号是免费档）。
 */
export const DEFAULT_CURSOR_MODEL = "auto";

/** 设置里记的 Cursor 默认模型，没记就是 auto。 */
export function effectiveCursorDefaultModel(value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? DEFAULT_CURSOR_MODEL : trimmed;
}

/** AI 输出语言的出厂默认（产品中文优先）。 */
export const DEFAULT_AI_OUTPUT_LANGUAGE: AiOutputLanguage = "zh-CN";

/**
 * 内置 MCP 服务器的默认注册名。带产品前缀而非叫 "knowledge"：注入以名字为键，
 * 通用词极可能与用户已配的同名服务器相撞，撞上就是静默互相覆盖。
 */
export const DEFAULT_KNOWLEDGE_TOOL_SERVER_NAME = "ffpane-knowledge";

/**
 * 只读检索工具暴露的唯一工具名。**工具面只有这一个，且只读**——
 * 写入/修改/删除知识库的工具在服务端物理不存在（§8.3.5「Agent 永远不能写入」），
 * 因此不需要、也不存在任何"要不要放行写操作"的判断分支。
 */
export const KNOWLEDGE_TOOL_NAME = "knowledge_search";

/**
 * 工作台自配置工具（T9.1，Phase 9）的 MCP 服务器默认注册名。
 * 带产品前缀的理由同 DEFAULT_KNOWLEDGE_TOOL_SERVER_NAME：注册名是隔离单位，
 * 通用词会与用户已配的服务器静默互相覆盖。
 */
export const DEFAULT_CONFIG_TOOL_SERVER_NAME = "ffpane-config";

/** T9.1 —— 只读：列出 Provider 的脱敏视图（绝不含 key，apiKeyRef 折算为布尔）。 */
export const CONFIG_TOOL_LIST_PROVIDERS = "config_list_providers";

/** 只读：列出项目配置（名称、两路、权限、范围）。不含密钥。 */
export const CONFIG_TOOL_LIST_CONFIGS = "config_list_configs";

/** 写草案：Provider 创建 / 更新（带 id 即更新）。落盘必经用户确认。 */
export const CONFIG_TOOL_DRAFT_PROVIDER = "config_draft_provider";

/** 写草案：项目配置创建 / 更新（带 id 即更新）。落盘必经用户确认。 */
export const CONFIG_TOOL_DRAFT_CONFIG = "config_draft_config";

/**
 * 旧档案工具名。工作台不再注册；保留常量避免历史审计行无法对上名字。
 */
export const CONFIG_TOOL_LIST_PROFILES = "config_list_profiles";

/** 旧档案草案工具名。工作台不再注册。 */
export const CONFIG_TOOL_DRAFT_PROFILE = "config_draft_profile";

/**
 * 工作台自配置工具的全部工具名。**没有 delete、没有直接写**：
 * 写路径只有「草案 → 用户确认」一条；密钥字段在任何工具的输入 schema 里不存在。
 */
export const CONFIG_TOOL_NAMES = [
  CONFIG_TOOL_LIST_PROVIDERS,
  CONFIG_TOOL_LIST_CONFIGS,
  CONFIG_TOOL_DRAFT_PROVIDER,
  CONFIG_TOOL_DRAFT_CONFIG,
] as const;

/**
 * 默认权限预设（出厂）：保守起点——项目内可读、不可写、禁 Shell、禁网络、
 * 危险操作恒需逐次确认。用户在设置页 / Profile 里按需放宽。
 */
export const DEFAULT_PERMISSION_PRESET: PermissionEnvelope = {
  readPaths: ["**"],
  writePaths: [],
  shell: "forbidden",
  network: false,
  // 类型固定为 true：任何信封都不能关闭危险操作确认（§7 第 5 项）
  dangerousOpsRequireApproval: true,
};

/**
 * 出厂默认全局设置（config.json 不存在时的回退值）。
 * 不含 imageGen：缺这个字段就是先不生图。中转站只在用户保存后出现。
 */
export const DEFAULT_GLOBAL_CONFIG: GlobalConfig = {
  aiOutputLanguage: DEFAULT_AI_OUTPUT_LANGUAGE,
  defaultPermissionPreset: DEFAULT_PERMISSION_PRESET,
  contextWarnPercent: DEFAULT_CONTEXT_WARN_PERCENT,
  maxWorkbenchWindows: DEFAULT_MAX_WORKBENCH_WINDOWS,
  defaultWorkbenchPermission: DEFAULT_WORKBENCH_WINDOW_PERMISSION,
};
