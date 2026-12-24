/**
 * IPC 通道契约 —— 主进程与渲染进程之间通信的唯一事实来源。
 *
 * 三种通信模式：
 * 1. invoke（请求/响应）：renderer → main 异步一问一答，见 IpcInvokeContracts
 * 2. event（事件订阅）：main → renderer 单向推送，见 IpcEventContracts
 * 3. 冒烟自测通道（smoke:*）仅在 --smoke 模式下由主进程注册
 *
 * 通道命名规则：<域>:<动作>，全小写 kebab-case（CHANNEL_NAME_PATTERN）。
 * 本文件为纯类型与常量，禁止 import 任何 Electron / Node API。
 * 领域类型从 @ff-pane/shared 引入（非 Electron / Node），保持线上形状与领域一致。
 */

import type {
  ConnectionTestResult,
  FetchModelsResult,
  HabitConflict,
  ProbeProviderInput,
} from "@ff-pane/core";
import type {
  AgentProfile,
  ApiKeyRef,
  ConfigToolCallRecord,
  CustomRole,
  CustomRoleId,
  GlobalConfig,
  HabitCategory,
  HabitEntry,
  HabitEntryId,
  KnowledgeChunk,
  KnowledgeEntry,
  KnowledgeEntryId,
  KnowledgeFormat,
  KnowledgeQueryRecord,
  LocalSessionId,
  MemoryCategory,
  MemoryEntry,
  MemoryEntryId,
  MemoryLevel,
  MemoryStatus,
  MemoryWhen,
  ModelId,
  PlanStatus,
  PlanVersion,
  ProfileId,
  ProjectConfig,
  ProjectConfigDraft,
  ProjectConfigId,
  ProjectId,
  ProjectRegistryEntry,
  ProjectWorkbenchLayout,
  Provider,
  ProviderId,
  ReviewVerdict,
  RoleRef,
  RunEndReason,
  RunId,
  SessionResumeKind,
  WorkbenchPermissionLevel,
  WorkbenchRole,
  WorkbenchRoleManualId,
  WorkbenchWindow,
} from "@ff-pane/shared";
import type {
  TaskBoardDetail,
  TaskBoardItem,
  TaskBoardPriority,
} from "../shared/workbench/task-board";

/** 项目级请求基：一律携带项目根路径，主进程据此 resolveProjectLayout。 */
export interface ProjectScopedRequest {
  readonly projectRoot: string;
}

/**
 * Provider 创建 / 更新草稿：除 id（由 store 生成）外的全部字段。
 * 与 storage 层 ProviderDraft 同构，此处按 shared 的 Provider 就地派生，
 * 避免契约（renderer + main 共享）依赖 node-only 的 @ff-pane/storage。
 */
export type ProviderDraftWire = Omit<Provider, "id">;

/**
 * T9.1 —— Agent 起草的 Provider 草案（工作台自配置工具）：**类型层面就没有 apiKeyRef**。
 * 与 mcp/config-tool.ts 的 ConfigProviderDraft 同构（结构化类型互通）；契约再派生一份
 * 是因为渲染层（确认对话框）也要消费这个形状，而它不该 import sidecar 模块。
 */
export type ConfigProviderDraftWire = Omit<Provider, "id" | "apiKeyRef">;

/** T9.1 —— Agent 起草的 Profile 草案（Profile 本就无密钥字段）。 */
export type ConfigProfileDraftWire = Omit<AgentProfile, "id">;

/**
 * T9.1 —— 推给渲染层确认对话框的一份配置草案（已过领域校验；校验失败的草案
 * 根本不会到达这里，而是原样回给 Agent）。**物理不含任何密钥字段**（铁律 1）。
 */
export type ConfigDraftPayload =
  | {
      readonly kind: "provider";
      /** 更新目标（带 = 更新既有条目；缺省 = 新建）。 */
      readonly targetId?: ProviderId;
      readonly draft: ConfigProviderDraftWire;
      /** 更新时的脱敏现状。不含 apiKeyRef。 */
      readonly current?: {
        readonly id: string;
        readonly name: string;
        readonly templateId: string;
        readonly baseUrl?: string;
        readonly models: readonly {
          readonly id: string;
          readonly label?: string;
          readonly kind?: string;
        }[];
        readonly defaultModelId?: string;
        readonly embeddingModel?: string;
        readonly proxy?: string;
        readonly timeoutS?: number;
        readonly enabled: boolean;
        readonly apiKeyConfigured: boolean;
      };
    }
  | {
      readonly kind: "profile";
      readonly targetId?: ProfileId;
      readonly draft: ConfigProfileDraftWire;
    }
  | {
      readonly kind: "config";
      readonly targetId?: ProjectConfigId;
      readonly draft: ProjectConfigDraft;
      /** 更新时的现状。新建时缺省。 */
      readonly current?: ProjectConfig;
    };

/**
 * session:respond-config-draft 请求：用户对一份配置草案的裁决（T9.1 铁律 2 的回程）。
 *
 * apiKey 是**用户亲手在安全输入框里敲的明文**（铁律 1 的补填通道）：与 providers:create
 * 同款语义——只在此一瞬经 IPC 交主进程加密落库，模型从头到尾不知道它存在。
 * 仅 Provider 草案且类型需要密钥时对话框才展示该输入框。
 */
export interface RespondConfigDraftRequest {
  readonly turnId: string;
  /** 草案 ID（config-draft 事件带来的那个）。 */
  readonly draftId: string;
  readonly decision: "confirm" | "reject";
  /** 确认时随手补填的明文密钥（主进程 storeSecret 后把引用并进草稿）。 */
  readonly apiKey?: string;
  /** 拒绝原因（原样回给 Agent，供其调整草案）。 */
  readonly reason?: string;
}

/** 工作台确认框回执。windowId 对应草案中枢的 turnId。 */
export interface RespondWorkbenchConfigDraftRequest {
  readonly windowId: string;
  readonly draftId: string;
  readonly decision: "confirm" | "reject";
  readonly apiKey?: string;
  readonly reason?: string;
}

/** 推给工作台确认框的一份草案。 */
export interface WorkbenchConfigDraftEvent {
  readonly windowId: string;
  readonly draftId: string;
  readonly summary: string;
  readonly needsApiKey: boolean;
  readonly payload: ConfigDraftPayload;
}

/** 草案已了结（确认、取消、超时），确认框应关掉。 */
export interface WorkbenchConfigDraftResolvedEvent {
  readonly windowId: string;
  readonly draftId: string;
}

/** session:respond-config-draft 应答：ok=false 时给出人可读的失败原因（如落盘校验失败）。 */
export interface ConfigDraftAck {
  readonly ok: boolean;
  readonly message?: string;
}

/** 应用元信息（app:get-info 响应）。 */
export interface AppInfo {
  readonly name: string;
  readonly version: string;
  readonly runtime: {
    readonly electron: string;
    readonly chrome: string;
    readonly node: string;
  };
}

/** 点了右上角 X：界面弹框问最小化还是退出。running 是还在跑的终端数。 */
export interface AppCloseRequestEvent {
  readonly id: number;
  readonly running: number;
}

/** 弹框显示出来了，或者用户选了。 */
export type AppCloseRespondRequest =
  | { readonly id: number; readonly kind: "shown" }
  | {
      readonly id: number;
      readonly kind: "answer";
      readonly choice: "tray" | "quit" | "cancel";
      readonly remember: boolean;
    };

/** app:get-locale 响应：主进程 app.getLocale() 检测到的系统语言（BCP 47，如 zh-CN）。 */
export interface LocaleInfo {
  readonly locale: string;
}

/** 左上角应用菜单跟随界面语言。 */
export type AppMenuLanguage = "zh-CN" | "en-US";

/** app:ping 请求。 */
export interface PingRequest {
  readonly message: string;
  readonly sentAt: number;
}

/** app:ping 响应。 */
export interface PingResponse {
  readonly reply: "pong";
  readonly echoed: string;
  readonly repliedAt: number;
}

/** diagnostics:check-sqlite 响应（失败路径经由 IpcResult 错误信封传递）。 */
export interface SqliteCheckReport {
  readonly sqliteVersion: string;
  readonly checkedAt: number;
}

/** diagnostics:check-pty 响应（T10.1；失败路径经由 IpcResult 错误信封传递）。 */
export interface PtyCheckReport {
  readonly shell: string;
  readonly marker: string;
  readonly checkedAt: number;
}

/** terminal:create 请求（T10.1）。cwd 缺省时主进程回退用户主目录；shell 仅允许白名单裸名。
 * args / env **不在契约内**：renderer 不得传入；T10.4 起由主进程内部组装。 */
export interface CreateTerminalRequest {
  readonly id?: string;
  readonly cwd?: string;
  readonly shell?: string;
  readonly cols: number;
  readonly rows: number;
  /** 扩展点：角色 / CLI / 令牌等元数据，本单主进程原样保存不解释。 */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** 终端快照（create / list 响应）。 */
export interface TerminalInfo {
  readonly id: string;
  readonly pid: number;
  readonly cwd: string;
  readonly shell: string;
  readonly cols: number;
  readonly rows: number;
  readonly createdAt: number;
  readonly lastOutputAt: number;
  readonly lastInputAt: number;
  readonly exited: boolean;
  readonly exitCode: number | undefined;
  readonly metadata: Readonly<Record<string, unknown>> | undefined;
}

export interface TerminalIdRequest {
  readonly id: string;
}

export interface TerminalWriteRequest {
  readonly id: string;
  readonly data: string;
}

/** 用户在这个终端里开始或结束用输入法选词（T11.0：选词期间不投递）。 */
export interface TerminalComposingRequest {
  readonly id: string;
  readonly composing: boolean;
}

export interface TerminalResizeRequest {
  readonly id: string;
  readonly cols: number;
  readonly rows: number;
}

export interface TerminalReplayResponse {
  readonly id: string;
  readonly data: string;
}

/** workbench:save-layout 请求（T10.2）：单项目布局整表覆盖。 */
export interface SaveWorkbenchLayoutRequest {
  readonly layout: ProjectWorkbenchLayout;
}

/** workbench:flush-request 事件：主进程请渲染端立刻落盘防抖中的布局。 */
export interface WorkbenchFlushRequestEvent {
  readonly requestId: string;
}

/** workbench:flush-ack 请求：渲染端确认 flush 完成。 */
export interface WorkbenchFlushAckRequest {
  readonly requestId: string;
}

/**
 * workbench:launch-cli 请求（T10.4）。
 * 仅高层参数；禁止 args/env/shell/executable 等（主进程组装）。
 */
export interface LaunchCliWindowRequest {
  readonly windowId: string;
  readonly projectId: ProjectId;
  readonly projectRoot: string;
  /** claude、codex、grok 或 deepseek。主进程按项目配置选路，不读档案。 */
  readonly kind: "claude" | "codex" | "grok" | "deepseek" | "cursor" | "gemini";
  /** 已忽略。旧客户端若仍传入，主进程不使用。 */
  readonly profileId?: string;
  readonly cols: number;
  readonly rows: number;
  readonly cwd?: string;
  readonly initialPrompt?: string;
  /** true = 续接上次会话。 */
  readonly resume?: boolean;
  /** 续接用原生会话 id（Claude 必填才算精确续接；Codex 可缺省打开选择器）。 */
  readonly nativeSessionId?: string;
  /** T10.5：窗口权限等级。 */
  readonly permission?: WorkbenchPermissionLevel;
  /** T10.6：新建窗口时的角色。登记表已有角色时以登记表为准。 */
  readonly role?: WorkbenchRole;
}

/** workbench:launch-cli 响应（不含密钥）。 */
export interface LaunchCliWindowResponse {
  readonly terminal: TerminalInfo;
  readonly kind: "claude" | "codex" | "grok" | "deepseek" | "cursor" | "gemini";
  readonly nativeSessionId?: string;
  /** Codex 新开：后台认领 session id 中。 */
  readonly claimingSession?: boolean;
  /** Codex 续接且无 id：已打开 CLI resume 选择器。 */
  readonly resumePicker?: boolean;
  readonly configName: string;
  readonly connectionMode: "local_cli" | "relay";
  readonly providerName?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  /** T10.5'：实际生效权限（可能被祖先封顶）。 */
  readonly effectivePermission: WorkbenchPermissionLevel;
  /** T10.5'：请求权限被祖先上限压低时为 true。 */
  readonly permissionCapped: boolean;
  /** auto = 已装 node 直启的回合信号；manual = 没有 node.exe，投递一直要确认。 */
  readonly turnSignal: "auto" | "manual";
  /** T11.9：这次挂了哪些技能、跳过了哪些。项目没启用技能时为空。 */
  readonly skills?: WindowSkillsReport;
}

/** workbench:session-claimed 事件（Codex 认领到原生会话 id）。 */
export interface WorkbenchSessionClaimedEvent {
  readonly windowId: string;
  readonly nativeSessionId: string;
}

/**
 * 平台自己重启了这个窗口（改模型 / 思考强度，或管理者重启它名下的窗口）。
 * 旧终端已经结束，界面改接新终端；窗口不在当前标签页时，下次显示再接上。
 */
export interface WorkbenchTerminalReplacedEvent {
  readonly projectId: ProjectId;
  readonly windowId: string;
  readonly terminalId: string;
  readonly nativeSessionId?: string;
  readonly route: {
    readonly connectionMode: "local_cli" | "relay";
    readonly providerName?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
  };
  readonly effectivePermission: WorkbenchPermissionLevel;
  readonly permissionCapped: boolean;
  readonly turnSignal: "auto" | "manual";
  readonly skills?: WindowSkillsReport;
  /** false = 开了新对话，界面清掉旧的当前编号。 */
  readonly resumed: boolean;
}

/**
 * 团队停下了：管理者因限流停下（或不在），也没有在线的监管者。界面在管理者窗口上盖一层半透明提示，
 * 等用户叫醒管理者。paused 为 false 时撤掉。
 */
/**
 * 对话过长自动换新对话的结果（docs/对话过长自动换新对话计划.md §6）。界面在窗口标题栏上出一个角标，不弹窗。
 * rotated：换好了；not-written：请它写交接，20 分钟没写，没换；stuck：换完很快又超，停用了；failed：重启失败。
 */
export type WorkbenchRotateNotice =
  | { readonly kind: "rotated"; readonly tokens: number; readonly handoffPagePath: string }
  | { readonly kind: "not-written"; readonly tokens: number }
  | { readonly kind: "stuck"; readonly tokens: number; readonly threshold: number }
  | { readonly kind: "failed"; readonly tokens: number; readonly error: string };

/**
 * 关软件前在等管理者写交接（docs/对话过长自动换新对话计划.md §4.3）。界面盖一层提示，带「不等了」。
 * done：不等了（写完、超时或用户点了不等），提示撤掉。
 */
export type WorkbenchQuitHandoffEvent =
  | {
      readonly state: "waiting";
      readonly windows: readonly {
        readonly windowId: string;
        readonly title: string;
        readonly written: boolean;
      }[];
      readonly deadlineAt: number;
    }
  | { readonly state: "done" };

export interface WorkbenchConversationRotateEvent {
  readonly windowId: string;
  readonly notice: WorkbenchRotateNotice;
}

export interface WorkbenchTeamPausedEvent {
  readonly windowId: string;
  readonly paused: boolean;
  readonly reason?: string;
}

/** 平台开始（active）或放弃（!active）重启这个窗口。重启期间界面不给重启按钮。 */
export interface WorkbenchTerminalRelaunchingEvent {
  readonly windowId: string;
  readonly active: boolean;
}

/** 记号没对上。界面标编号未识别，续接走选择器。 */
export interface WorkbenchSessionUnidentifiedEvent {
  readonly windowId: string;
}

/** 本窗口当前对话有活动，刷新最后活动时间。 */
export interface WorkbenchConversationTouchEvent {
  readonly windowId: string;
  readonly at: number;
}

/** workbench:set-role 请求（T10.6）。调用方固定为界面用户。 */
export interface SetWorkbenchRoleRequest {
  readonly windowId: string;
  readonly role: WorkbenchRole;
}

/** 界面用户显式修改窗口权限。清洗锁只在这条路径上解开。 */
export interface SetWorkbenchPermissionRequest {
  readonly windowId: string;
  readonly permission: WorkbenchPermissionLevel;
}

export interface SetWorkbenchPermissionResponse {
  readonly ok: true;
  readonly permission: WorkbenchPermissionLevel;
  /** 窗口当前的终端已经跑过一轮：界面「应用并重启」续接原对话，没跑过就开新的（续接会找不到对话）。 */
  readonly hadTurn?: boolean;
}

/** workbench:set-role 响应。manual/held 的按钮走 workbench:deliver-pending。 */
export interface SetWorkbenchRoleResponse {
  readonly ok: true;
  readonly role: WorkbenchRole;
  /** restarting / restart-queued / restart-confirm：子 agent 限制变了，窗口重启生效（T11.1）。 */
  readonly delivery:
    | "skipped"
    | "queued"
    | "manual"
    | "held"
    | "delivered"
    | "dropped"
    | "restarting"
    | "restart-queued"
    | "restart-confirm";
}

export interface WorkbenchRoleManualView {
  readonly id: WorkbenchRoleManualId;
  readonly content: string;
  readonly defaultContent: string;
  readonly source: "override" | "default";
  readonly path: string;
}

/**
 * 每种窗口开场自带多少说明（开场瘦身 S5，估算）：说明书（共同说明加角色说明）和协作工具说明的字数，
 * 以及 Claude 窗口关掉了几个用不上的内置工具。没算模型自身的系统提示和内置工具。
 */
export interface WorkbenchRoleStartupSize {
  readonly id: WorkbenchRoleManualId;
  readonly manualChars: number;
  readonly toolChars: number;
  readonly toolCount: number;
  readonly claudeToolsOff: number;
}

export interface ListWorkbenchRoleManualsResponse {
  readonly manuals: readonly WorkbenchRoleManualView[];
  readonly startup?: readonly WorkbenchRoleStartupSize[];
}

export interface SaveWorkbenchRoleManualRequest {
  readonly id: WorkbenchRoleManualId;
  readonly content: string;
}

export interface ResetWorkbenchRoleManualRequest {
  readonly id: WorkbenchRoleManualId;
}

/** 角色说明因窗口退出没写进去（T10.6'）。取消待投递不走这条。 */
export interface WorkbenchRoleNoticeEvent {
  readonly windowId: string;
  readonly delivery: "dropped";
  readonly reason?: string;
}

export interface DeliverWorkbenchPendingRequest {
  readonly windowId: string;
}

export type DeliverWorkbenchPendingResponse =
  | { readonly ok: true; readonly count: number }
  | {
      readonly ok: false;
      readonly reason: "blocked" | "busy" | "empty" | "draft" | "unknown-window";
    };

/** 独立输入框发话（docs/独立输入框与文本插件计划.md §4）。queue = 等空闲再发。 */
export interface ComposerSendRequest {
  readonly windowId: string;
  readonly text: string;
  readonly mode: "now" | "queue";
}

/** 含义见 main/workbench/user-send.ts 的 UserSendOutcome。 */
export type ComposerSendOutcome =
  | "sent"
  | "queued"
  | "unconfirmed"
  | "not-submitted"
  | "menu"
  | "draft"
  | "platform-typing"
  | "stopped"
  | "multiline"
  | "too-long"
  | "empty";

export interface ComposerSendResponse {
  readonly outcome: ComposerSendOutcome;
}

/** 排着等空闲的一句话。held = 不自动发，等用户点。 */
export interface ComposerQueueItem {
  readonly id: string;
  readonly text: string;
  readonly held: boolean;
}

export interface ComposerQueueRequest {
  readonly windowId: string;
}

export interface ComposerQueueView {
  readonly windowId: string;
  readonly items: readonly ComposerQueueItem[];
}

export interface ComposerQueueActionRequest {
  readonly windowId: string;
  readonly id: string;
  readonly action: "remove" | "send";
}

export interface ComposerSaveImageRequest {
  readonly projectId: ProjectId;
  readonly mime: string;
  readonly data: Uint8Array;
}

/** 管理者开出的子窗口已经在主进程启动，渲染端把它放进当前布局。 */
export interface WorkbenchChildWindowEvent {
  readonly projectId: ProjectId;
  readonly window: WorkbenchWindow;
  readonly managerWindowId: string;
}

/** 未读数与最近汇报状态。只带发生变化的字段。 */
export interface WorkbenchInboxNoticeEvent {
  readonly windowId: string;
  readonly unread?: number;
  readonly lastReportStatus?: "done" | "blocked" | "failed" | "progress";
}

/** 平台看到的窗口运行状态（来自 hook、终端输出时间和命名锁），供标题栏显示。 */
export interface WorkbenchWindowRuntimeStatus {
  readonly phase: "idle" | "busy" | "blocked" | "unknown";
  readonly quietSeconds?: number;
  readonly holdingLocks: readonly string[];
  readonly waitingLocks: readonly string[];
  /** 上一轮因 API 错误中断的说明，例如「账号限流（429）」。 */
  readonly lastApiError?: string;
  /** 因 API 错误暂停、在等用户发话：平台不再往这个窗口打提醒，汇报记进它的待处理。 */
  readonly apiPaused?: boolean;
  /** 正在在线监管（循环调用 ffpane_wait_events）。 */
  readonly online: boolean;
  /** 窗口进程组里的进程数和合计内存（工作集），含它起的后台进程。 */
  readonly memory?: { readonly processCount: number; readonly workingSetBytes: number };
}

/** 窗口请用户拍板的一件事。用户选好后，结果作为消息发回给提问的窗口。 */
export interface WorkbenchDecision {
  readonly id: string;
  readonly projectId: ProjectId;
  readonly windowId: string;
  readonly windowTitle: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly briefPath?: string;
  readonly createdAt: number;
}

/**
 * Cursor CLI 的账号状态（T11.18）。不含任何令牌：界面只看得到邮箱、名字、档位。
 * authenticated 缺省 = 取不到（CLI 报错），detail 里是原文。
 */
export interface CursorAccountStatus {
  readonly installed: boolean;
  readonly version?: string;
  readonly authenticated?: boolean;
  readonly email?: string;
  readonly name?: string;
  /** 订阅档位，如 Free、Pro。 */
  readonly tier?: string;
  readonly latestVersion?: string;
  readonly updateAvailable?: boolean;
  readonly detail?: string;
}

/** 软件里登录 Cursor 的进度：认出登录链接、结束。 */
export type CursorLoginEvent =
  | { readonly phase: "url"; readonly url: string }
  | { readonly phase: "done"; readonly ok: true; readonly status: CursorAccountStatus }
  | {
      readonly phase: "done";
      readonly ok: false;
      readonly error: string;
      readonly cancelled?: boolean;
    };

/** 退出登录、更新、安装的结果：输出取末尾一段。 */
export interface CursorCommandResult {
  readonly ok: boolean;
  readonly output: string;
}

/**
 * Gemini 窗口（agy 本机登录）的账号状态（T11.23 §10）。
 * authenticated 缺省 = 判断不了（不是 Windows、读不了凭据管理器），detail 里是原因。
 * 「连接失败」不在这里：它来自读取模型或开窗时的报错，由界面自己标。
 */
export interface GeminiAccountStatus {
  readonly installed: boolean;
  readonly authenticated?: boolean;
  readonly detail?: string;
}

/**
 * agy 的 ffpane 工具插件状态（计划 docs/用户内容可插拔与agy工具插件计划.md）。
 * 没添加就没有 ffpane 工具；添加由用户在设置里点按钮，不会自动装。
 */
export type AgyPluginView =
  | { readonly state: "agy-missing" }
  | { readonly state: "not-installed" }
  /** agy 里有同名插件但不是 FF-pane 装的：不动它。 */
  | { readonly state: "foreign" }
  | {
      readonly state: "installed";
      /** 内容和现在的 FF-pane 一致；不一致时启动会自动更新。 */
      readonly current: boolean;
      /** 用户在 agy 里禁用了它。 */
      readonly enabled: boolean;
      readonly path: string;
      /** 最近一次自动更新失败的原因。 */
      readonly lastError?: string;
    };

export interface AgyPluginActionResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly status: AgyPluginView;
}

/**
 * 外链：FF-pane 和外部软件的连接（计划 docs/外链总设计与Antigravity接入计划.md §3.3）。
 * 第一期只管「认出软件装在哪、记用户配的路径」，不连接、不读写对方的数据。
 */
export type ExternalLinkId = "antigravity";

/** not-installed：没找到；path-invalid：用户配了路径但那里没有主程序；found：找到了。 */
export type ExternalLinkState = "not-installed" | "path-invalid" | "found";

export interface ExternalLinkView {
  readonly id: ExternalLinkId;
  readonly name: string;
  readonly state: ExternalLinkState;
  /** 是否允许它领任务和回报（设置里的写权限开关，默认关）。 */
  readonly allowTasks: boolean;
  /** 用户手动配的路径（没配就没有）。配了就以它为准。 */
  readonly configuredPath?: string;
  readonly exePath?: string;
  readonly installDir?: string;
  /** 路径是怎么找到的：用户配的、注册表、常见目录。 */
  readonly source?: "configured" | "registry" | "common";
}

/** 外链第四期：某个项目里派给某个外链的任务摘要（工作台角标用；没有待领取就不显示）。 */
export interface LinkTaskSummaryView {
  readonly linkId: ExternalLinkId;
  readonly linkName: string;
  /** 用户有没有允许它领任务；没允许而有任务在等，角标要提醒。 */
  readonly allowTasks: boolean;
  /** 派给它、还没被领走的（含返工）。 */
  readonly waiting: number;
  /** 它领走了、还没回报完的。 */
  readonly inProgress: number;
  /** 等得最久的那条从什么时候开始等。 */
  readonly oldestWaitingSince?: number;
  /** 等得太久（久未被领取）。 */
  readonly stale: boolean;
}

/** 外链出口日志的一条（不含内容，只有发了什么、多大）。 */
export interface LinkEgressEntryView {
  readonly at: number;
  readonly tool: string;
  readonly project?: string;
  readonly path?: string;
  readonly taskId?: string;
  readonly bytes: number;
  readonly error?: string;
}

export interface ExternalLinksActionResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly links: readonly ExternalLinkView[];
}

// ---------- 远程主机（docs/远程主机开发计划.md） ----------

export type RemoteShellKind = "powershell" | "cmd" | "zsh" | "bash";

/** B 端：一个开放项目。 */
export interface RemoteShareView {
  readonly projectId: string;
  readonly projectName: string;
  /** 项目已经从列表里删了。 */
  readonly missing: boolean;
  readonly maxPermission: WorkbenchPermissionLevel;
  readonly shell: RemoteShellKind;
  /** 这个项目给了哪台电脑（项目对项目一对一，最多一台）。 */
  readonly givenTo?: { readonly deviceId: string; readonly name: string };
  /** 登记了几个做法（§9.2）、几个碰了保护的目录等 B 的主人看。 */
  readonly recipeCount: number;
  readonly recipesNeedReview: number;
}

/** B 端：一台已配对的电脑。 */
export interface RemotePeerView {
  readonly deviceId: string;
  readonly name: string;
  readonly fingerprint: string;
  readonly pairedAt: number;
  readonly projectIds: readonly string[];
  readonly online: boolean;
  readonly paused: boolean;
  /** 本机的主人断开了这台（§4.4），等它那边的人点「重新连接」。 */
  readonly disconnected: boolean;
  /** 这台电脑缺本机要求的必需功能（设计 §5.10），连不上；没缺就没有。 */
  readonly missingRequired?: readonly string[];
  /** 本机的主人给这台电脑开的开关（§4.5）。 */
  readonly switches: RemoteSwitchesView;
  /** 这台电脑请本机的主人打开的开关（不弹窗，只在这里显示）。 */
  readonly switchRequests: readonly {
    readonly name: RemoteSwitchKind;
    readonly at: number;
    readonly by?: string;
  }[];
  /** 这台电脑会不会传文件（它的 FF-pane 太旧就不会，开关灰掉）。 */
  readonly canTransfer: boolean;
  /** 这台电脑会不会存代码（§6.3）。 */
  readonly canMirror: boolean;
  /** 这台电脑会不会远程桌面（十）。 */
  readonly canDesktop: boolean;
  /** 这台电脑正开着本机的远程桌面（十）。 */
  readonly desktopActive: boolean;
  /** 这台电脑的系统和芯片（八，连上打过招呼才有）。 */
  readonly system?: RemoteSystemView;
}

export type RemoteSwitchKind = "transfer" | "mirror" | "desktop";
export type RemoteSwitchesView = Readonly<Record<RemoteSwitchKind, boolean>>;

/** 传文件的状态（§8.3）：排队、传输中、断网暂停、校验中、已到收件区、已放入项目、失败、已取消。 */
export type RemoteTransferStatus =
  | "queued"
  | "sending"
  | "waiting"
  | "verifying"
  | "arrived"
  | "placed"
  | "failed"
  | "cancelled";

/** A 端：一次传输（本机发起的，两个方向都在这里）。 */
export interface RemoteTransferView {
  readonly id: string;
  /** push：本机 → 对方；pull：对方 → 本机。 */
  readonly direction: "push" | "pull";
  readonly deviceName: string;
  readonly workspaceLabel: string;
  readonly source: string;
  readonly fileCount: number;
  readonly total: number;
  readonly done: number;
  /** 每秒多少字节（在传的时候才有）。 */
  readonly rate?: number;
  readonly status: RemoteTransferStatus;
  readonly error?: string;
  readonly by: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly placedTo?: string;
}

/** B 端：做法里 AI 能填的一个参数（§9.2）。 */
export interface RemoteRecipeParamView {
  readonly name: string;
  readonly flag: string;
  readonly pattern: string;
  readonly required?: boolean;
  readonly description?: string;
}

/** B 端：B 的主人给一个开放项目登记的做法（§9.2）。 */
export interface RemoteRecipeView {
  readonly id: string;
  readonly name: string;
  readonly program: string;
  readonly args: readonly string[];
  readonly params: readonly RemoteRecipeParamView[];
  readonly lock?: string;
  readonly minFreeMemoryGb?: number;
  readonly maxMinutes: number;
  readonly protectedDirs: readonly string[];
  /** 结束标记：程序自己跑完时一定会写的一句话；退出了却没看到就认成被外部结束（§15.2）。 */
  readonly endMarker?: string;
  /** 带界面：有人在远程桌面上操作时先不开（十，§15.2）。 */
  readonly gui?: boolean;
  /** 截窗口：AI 能截的窗口，按标题里包含的字认（十二，§9.4）。 */
  readonly captureWindow?: string;
  /** 上次碰了保护的目录，等 B 的主人点「我看过了」。 */
  readonly needsReview?: {
    readonly at: number;
    readonly runId: string;
    readonly changed: readonly string[];
  };
}

export type RemoteRecipeRunStatus =
  | "running"
  | "exited"
  | "failed-to-start"
  | "timeout"
  | "stopped"
  | "touched-protected"
  | "external-ended";

/** B 端：按做法跑过的一次。 */
export interface RemoteRecipeRunView {
  readonly runId: string;
  readonly projectId: string;
  readonly recipeName: string;
  readonly deviceName: string;
  readonly by: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly status: RemoteRecipeRunStatus;
  readonly exitCode?: number;
  readonly error?: string;
  readonly taskDir: string;
  readonly changed?: readonly string[];
  /** B 的主人在 FF-pane 里点停的。 */
  readonly byOwner?: boolean;
}

/** B 端：本机收件区里的一次传输（别的电脑传过来的）。 */
export interface RemoteInboxView {
  readonly id: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly fromName: string;
  readonly fileCount: number;
  readonly total: number;
  readonly firstPath: string;
  readonly status: "receiving" | "arrived" | "placed" | "failed" | "cancelled";
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly placedTo?: string;
}

/** 必需功能缺了：哪边缺（peer = 对方要更新，self = 本机要更新）、缺哪些。 */
export interface RemoteMissingRequiredView {
  readonly side: "peer" | "self";
  readonly features: readonly string[];
}

export interface RemotePairingView {
  readonly code: string;
  /** 什么时候换下一个码（30 秒一换）。 */
  readonly rotatesAt: number;
  /** 什么时候自己关。 */
  readonly endsAt: number;
  readonly projectIds: readonly string[];
  /** 有人在反复试配对码，暂停到这个时候。 */
  readonly pausedUntil?: number;
}

/** B 端：远程桌面要的系统权限（十一）。 */
export interface RemoteDesktopPermissionsView {
  readonly platform: string;
  /** Mac：屏幕录制（granted、denied、not-determined……）。 */
  readonly screen?: string;
  /** Mac：辅助功能。 */
  readonly accessibility?: boolean;
  /** Linux：是不是 Wayland。 */
  readonly wayland?: boolean;
  /** 能不能注入键鼠（不能就只能看）。 */
  readonly canInject: boolean;
}

/** B 端：UPnP 端口映射（七-3 第 4 步）。 */
export type RemoteUpnpView =
  | { readonly state: "off" | "working" }
  | {
      readonly state: "on";
      readonly externalHost: string;
      readonly externalPort: number;
      readonly gateway: string;
    }
  | { readonly state: "no-public"; readonly externalHost: string; readonly gateway: string }
  | { readonly state: "error"; readonly error: string };

/** B 端：被封的来源地址（七-3，登录失败太多）。 */
export interface RemoteBlockedSourceView {
  readonly address: string;
  readonly until: number;
  readonly fails: number;
}

/** B 端（本机）：设置里「本机」一栏。 */
export interface RemoteHostView {
  /** 本机是哪个系统（win32、darwin、linux；八）：命令行能选哪些、防火墙说明怎么写。 */
  readonly platform: string;
  readonly deviceId: string;
  readonly name: string;
  readonly fingerprint: string;
  readonly enabled: boolean;
  readonly port: number;
  /** 从公网连过来（七-3）：开关、B 的主人填的公网地址和对外端口、要不要用 UPnP。 */
  readonly publicAccess: {
    readonly enabled: boolean;
    readonly host?: string;
    readonly port?: number;
    readonly upnp: boolean;
  };
  /** UPnP 端口映射的状态（七-3 第 4 步）。 */
  readonly upnp: RemoteUpnpView;
  /** 本机报给配对过的电脑的地址（七-3）。 */
  readonly addresses: readonly RemoteHostAddressView[];
  /** 现在被封着的来源地址。 */
  readonly blockedSources: readonly RemoteBlockedSourceView[];
  /** 为了能远控，屏幕不会自动熄灭、电脑不会自己睡眠（十，§14.6）。 */
  readonly screenAwake: boolean;
  readonly listening: boolean;
  readonly listeningPort?: number;
  readonly error?: string;
  readonly shares: readonly RemoteShareView[];
  readonly peers: readonly RemotePeerView[];
  readonly pairing?: RemotePairingView;
}

/** A 端：对方开放给我的一个项目。 */
export interface RemotePeerShareView {
  readonly projectId: string;
  readonly name: string;
  readonly maxPermission: WorkbenchPermissionLevel;
  readonly shell: RemoteShellKind;
}

export type RemoteDeviceState = "online" | "offline" | "connecting" | "key-mismatch" | "denied";

/** 一台电脑的系统和芯片（八）。 */
export interface RemoteSystemView {
  readonly platform: "win32" | "darwin" | "linux" | "other";
  readonly arch: string;
}

/** A 连 B 走的路（七-3）。 */
export type RemoteRouteKind = "lan" | "vpn" | "public" | "relay";

/** B 能被连到的一个地址（七-3）。 */
export interface RemoteHostAddressView {
  readonly host: string;
  readonly port: number;
  readonly kind: "lan" | "vpn" | "public";
  /** 网卡上的、B 的主人填的、UPnP 给的。 */
  readonly source: "nic" | "manual" | "upnp";
}

/** 选路时一个地址试的结果。 */
export interface RemoteRouteAttemptView {
  readonly kind: RemoteRouteKind;
  readonly host: string;
  readonly port: number;
  readonly ok: boolean;
  readonly ms: number;
  readonly error?: string;
}

/** A 端：我连的一台设备。 */
export interface RemoteDeviceView {
  readonly deviceId: string;
  readonly name: string;
  readonly fingerprint: string;
  readonly host: string;
  readonly port: number;
  readonly state: RemoteDeviceState;
  readonly error?: string;
  /** 最近一次打招呼时对方开放给我的项目（还没连上过就没有）。 */
  readonly shares?: readonly RemotePeerShareView[];
  readonly paused?: boolean;
  /** 这次走的哪条路：局域网、Tailscale 这类组网、公网、云服务器中转（七-3）。 */
  readonly route?: RemoteRouteKind;
  /** 走的哪个地址（中转时是 relay 和对方在服务器上的端口）、连上花了多久、打招呼来回多久。 */
  readonly routeHost?: string;
  readonly routePort?: number;
  readonly routeConnectMs?: number;
  readonly routeRttMs?: number;
  /** 对方报的地址列表（七-3）；对方太旧不报就没有。 */
  readonly addresses?: readonly RemoteHostAddressView[];
  /** 上次选路时每个地址试的结果。 */
  readonly routeAttempts?: {
    readonly at: number;
    readonly attempts: readonly RemoteRouteAttemptView[];
  };
  /** 对方经云服务器接受连接时在服务器上的端口。 */
  readonly relayPort?: number;
  /** 两边都会的功能（设计 §5.10）；界面只显示这些功能的按钮。还没打过招呼就没有。 */
  readonly features?: readonly string[];
  /** 缺必需功能，连不上（唯一会提示的情况）。 */
  readonly missingRequired?: RemoteMissingRequiredView;
  /** 对方的主人断开了（§4.4）：不自己连回去，要人点「重新连接」。 */
  readonly peerDisconnected?: boolean;
  /** 对方给本机开的开关（§4.5）；还没打过招呼、或者对方太旧没报就没有。 */
  readonly switches?: RemoteSwitchesView;
  /** 对方的系统和芯片（八）；对方太旧没报就没有。 */
  readonly system?: RemoteSystemView;
}

/** B 端「远程开发记录」：一台 A 同步过来的管理记录（七-1 §6.2），只读。 */
export interface RemoteRecordsFolderView {
  readonly folder: string;
  readonly deviceName: string;
  readonly deviceId?: string;
  /** 最后一次同步（B 的时间）；还没同步完过一轮就没有。 */
  readonly lastSyncAt?: number;
  readonly tasks: readonly TaskBoardItem[];
  /** B 的主人给这台 A 的管理者的留言（§6.4），新的在前；delivered 是 A 已经送到了。 */
  readonly notes: readonly {
    readonly id: string;
    readonly at: number;
    readonly text: string;
    readonly delivered: boolean;
  }[];
  /** 管理者和执行者的消息、汇报，新的在前。 */
  readonly threads: readonly {
    readonly id: string;
    readonly ts: string;
    readonly from: string;
    readonly to: string;
    readonly kind: string;
    readonly status?: string;
    readonly text: string;
  }[];
  /** 这台 A 在本机这个项目上跑过的命令、写过的文件，新的在前。 */
  readonly ops: readonly {
    readonly at: number;
    readonly op: string;
    readonly ok: boolean;
    readonly command?: string;
    readonly path?: string;
    readonly exitCode?: number;
    readonly error?: string;
    readonly by?: "remote" | "owner";
    readonly windowTitle?: string;
  }[];
}

export interface RemoteRecordsView {
  readonly folders: readonly RemoteRecordsFolderView[];
}

/** A 端：一个远程工作区（本机项目挂上对方的开放项目）。 */
export interface RemoteWorkspaceView {
  readonly id: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly remoteProjectId: string;
  readonly remoteProjectName?: string;
  readonly label: string;
  /** 本机的代码镜像（对方开了「存代码」才有，§6.3）。 */
  readonly mirror?: {
    readonly dir: string;
    readonly lastSyncAt?: number;
    readonly files: number;
    readonly skipped: number;
    readonly error?: string;
  };
}

export interface RemoteClientView {
  readonly devices: readonly RemoteDeviceView[];
  readonly workspaces: readonly RemoteWorkspaceView[];
}

/** 局域网里找到的设备。 */
export interface RemoteFoundView {
  readonly deviceId: string;
  readonly name: string;
  readonly host: string;
  readonly port: number;
  readonly fingerprint: string;
  readonly known: boolean;
}

export interface RemoteHostResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly host: RemoteHostView;
}

export interface RemoteClientResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly client: RemoteClientView;
}

/** 远程会话里的一条记录（敲的命令、输出、结束）。 */
export interface RemoteSessionEventView {
  readonly seq: number;
  readonly at: number;
  readonly kind: "cmd" | "out" | "err" | "done" | "info";
  readonly text: string;
  readonly by?: "remote" | "owner";
  readonly who?: string;
  readonly sessionId?: string;
}

/** B 端：一个正在用的远程会话。 */
export interface RemoteHostSessionView {
  readonly id: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly mode: "sandbox" | "full";
  readonly shell: RemoteShellKind;
  readonly busy: boolean;
  readonly manual: boolean;
  readonly cwd: string;
}

/** A 端：看某个远程工作区的会话。 */
export interface RemoteClientSessionView {
  readonly ok: boolean;
  readonly error?: string;
  readonly events: readonly RemoteSessionEventView[];
  readonly busy: boolean;
  readonly manual: boolean;
  readonly cwd?: string;
}

/** B 端：远程会话用的沙盒装没装。 */
export interface RemoteSandboxStatusView {
  readonly state: "installed" | "not-installed" | "outdated" | "unsupported" | "unknown";
  readonly detail?: string;
  /** 能不能在 FF-pane 里点一下装（只有 Windows 能）。 */
  readonly canInstall?: boolean;
  /** 要人自己在终端里跑的安装命令（Linux）。 */
  readonly installCommands?: readonly string[];
}

/** 云服务器中转（第四期）。 */
export interface RemoteRelayView {
  readonly host?: string;
  readonly port: number;
  readonly user: string;
  /** 核对过的服务器指纹；没有就是还没核对。 */
  readonly fingerprint?: string;
  /** 本机经服务器接受连接（要同时开着「允许别的电脑连接」）。 */
  readonly publish: boolean;
  readonly listenPort: number;
  readonly state: "off" | "connecting" | "online" | "error";
  readonly error?: string;
}

export interface RemoteRelayResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly relay: RemoteRelayView;
}

/** 审计日志一条（两端共用）。 */
export interface RemoteAuditEntryView {
  readonly at: number;
  readonly side: "host" | "client";
  readonly deviceId?: string;
  readonly deviceName?: string;
  readonly windowId?: string;
  readonly windowTitle?: string;
  readonly by?: "remote" | "owner";
  readonly projectId?: string;
  readonly op: string;
  readonly command?: string;
  readonly path?: string;
  readonly bytes?: number;
  readonly exitCode?: number;
  readonly ok: boolean;
  readonly error?: string;
}

/** 设置里「Claude 沙盒」一栏看的状态（T11.20）。 */
export interface ClaudeSandboxStatusView {
  /** 只有 Windows 要装（其他平台 Claude 自带的沙盒不用装）。 */
  readonly platformSupported: boolean;
  readonly claudeFound: boolean;
  readonly claudeVersion?: string;
  readonly minVersion: string;
  /** 版本够不够开「可改+跑命令」的 Claude 窗口。认不出版本时算够。 */
  readonly versionOk: boolean;
  readonly installed: boolean;
  /** Claude 说的不能用的原因（原文）。 */
  readonly reasons: readonly string[];
}

/** `claude sandbox install / uninstall` 的结果。 */
export interface ClaudeSandboxCommandResult {
  readonly ok: boolean;
  readonly message: string;
}

export interface WorkbenchRuntimeStatusResponse {
  readonly windows: Readonly<Record<string, WorkbenchWindowRuntimeStatus>>;
  readonly resources: {
    readonly freeMemoryBytes: number;
    readonly freeDiskBytes: Readonly<Record<string, number>>;
    /** 设置里的开窗门槛（字节），0 表示不检查。 */
    readonly minFreeMemoryBytes: number;
    readonly minFreeDiskBytes: number;
  };
}

/** 冷启动后从线程索引尾部重算的标题栏徽章。 */
export interface WorkbenchInboxBadgesResponse {
  readonly badges: Readonly<
    Record<
      string,
      {
        readonly unread: number;
        readonly lastReportStatus?: "done" | "blocked" | "failed" | "progress";
      }
    >
  >;
}

export type WorkbenchPanelId = "plan" | "tasks" | "runs";

/** ffpane_open_panel：打开工作台隐藏抽屉的对应页签并 toast。 */
export interface WorkbenchOpenPanelEvent {
  readonly panel: WorkbenchPanelId;
  readonly openerTitle: string;
  readonly projectId: ProjectId;
}

/** 画板 board.json 的渲染端视图（与 @ff-pane/shared CanvasBoard 对齐）。 */
export interface WorkbenchCanvasBoardView {
  readonly v: 1;
  readonly pages: readonly {
    readonly id: string;
    readonly title: string;
    readonly rows: readonly {
      readonly id: string;
      readonly versions: readonly {
        readonly path: string;
        readonly addedAt: string;
        readonly by?: { readonly windowId: string; readonly title: string } | "dir";
      }[];
      readonly hidden?: boolean;
    }[];
  }[];
  readonly annotations: Readonly<
    Record<
      string,
      readonly {
        readonly id: string;
        readonly kind: "rect" | "label" | "text";
        readonly x: number;
        readonly y: number;
        readonly w: number;
        readonly h: number;
        readonly color: string;
        readonly text?: string;
        readonly label?: string;
      }[]
    >
  >;
  readonly activePageId?: string;
  /** 图的附注：用户标了「不要」、AI 的删图申请、导出位置（T11.0）。 */
  readonly notes?: Readonly<
    Record<
      string,
      {
        readonly rejected?: boolean;
        readonly deleteRequest?: {
          readonly by: string;
          readonly reason: string;
          readonly at: string;
        };
        readonly exportedTo?: readonly string[];
        readonly review?: {
          readonly state: "pending" | "ai-pass" | "ai-fail" | "seen";
          readonly by?: string;
          readonly reason?: string;
          readonly at: string;
        };
      }
    >
  >;
  readonly placements?: Readonly<Record<string, { readonly x: number; readonly y: number }>>;
}

/** 画板回收站里的一张图（T11.0）。 */
export interface WorkbenchCanvasTrashEntryView {
  readonly id: string;
  readonly originalPath: string;
  readonly deletedBy: string;
  readonly deletedAt: string;
  readonly reason?: string;
}

export interface WorkbenchGetCanvasResponse {
  readonly board: WorkbenchCanvasBoardView;
  readonly trash: readonly WorkbenchCanvasTrashEntryView[];
}

/**
 * 界面对画板的一次改动（T11.0）。主进程在锁里读最新的画板、只改这一处再写回，
 * 不整份覆盖，免得盖掉同时在出图、收图的窗口写进去的行。
 */
export type WorkbenchCanvasEdit =
  | { readonly kind: "set-page"; readonly pageId: string }
  | {
      readonly kind: "set-annotations";
      readonly path: string;
      readonly annotations: WorkbenchCanvasBoardView["annotations"][string];
    }
  | { readonly kind: "mark-rejected"; readonly path: string; readonly rejected: boolean }
  | { readonly kind: "trash"; readonly path: string }
  | { readonly kind: "resolve-request"; readonly path: string; readonly approve: boolean }
  | { readonly kind: "restore"; readonly trashId: string }
  | { readonly kind: "purge"; readonly trashId?: string }
  /** Tony 点「已看」/打开大图看过（seen），或「我再看看」（pending）。T11.0c。 */
  | { readonly kind: "review"; readonly path: string; readonly state: "seen" | "pending" }
  /** 无限画布上拖了一行；placement 为 null 回到自动排。T11.0c。 */
  | {
      readonly kind: "place-row";
      readonly rowId: string;
      readonly placement: { readonly x: number; readonly y: number } | null;
    };

export interface WorkbenchBriefListItem {
  readonly name: string;
  readonly relativePath: string;
  readonly mtimeMs: number;
  readonly size: number;
}

export interface WorkbenchReadBriefResponse {
  readonly relativePath: string;
  readonly content: string;
  readonly truncated: boolean;
}

export interface WorkbenchThreadView {
  readonly id: string;
  readonly ts: string;
  readonly from: { readonly windowId: string; readonly title: string; readonly role: string };
  readonly to: { readonly windowId: string; readonly title: string; readonly role: string };
  readonly kind: "message" | "report" | "system";
  readonly status?: "done" | "blocked" | "failed" | "progress";
  readonly text: string;
  readonly briefPath?: string;
  readonly threadFile: string;
}

export interface WorkbenchReadThreadsResponse {
  readonly records: readonly WorkbenchThreadView[];
  readonly hasMore: boolean;
  readonly capped: boolean;
}

export interface WorkbenchPanelReport {
  readonly status: "done" | "blocked" | "failed" | "progress";
  readonly summary: string;
  readonly ts: string;
  readonly briefPath?: string;
}

export interface WorkbenchPanelActivityResponse {
  readonly runningWindowIds: readonly string[];
  readonly reports: Readonly<Record<string, WorkbenchPanelReport>>;
}

/** ffpane_close_window：渲染端从布局拿掉该窗口。 */
export interface WorkbenchWindowClosedEvent {
  readonly projectId: ProjectId;
  readonly windowId: string;
}

/** 管理权显示位。true 表示标题栏「管理权待恢复」，不授予开窗口能力。 */
export interface WorkbenchManagerGrantEvent {
  readonly projectId: ProjectId;
  readonly windowId: string;
  readonly managerGrantPending: boolean;
  /** T11.22：true 表示本窗口已被新现任接任，标题栏显示「待命」；false 表示复位。缺省不变。 */
  readonly managerStandby?: boolean;
}

/** 某窗口待投递条数。manual 才显示立即发送；blocked 绝不发送。 */
export interface WorkbenchDeliverPendingEvent {
  readonly windowId: string;
  readonly count: number;
  readonly mode: "manual" | "blocked" | "busy" | "draft" | "clear";
}

export interface ModelEffortSettledRequest {
  readonly windowId: string;
  readonly ok: boolean;
  readonly error?: string;
}

export interface WorkbenchModelEffortEvent {
  readonly windowId: string;
  readonly action: "resume" | "confirm" | "pending" | "clear";
  readonly reason: "busy" | "confirm" | "not-running" | "no-session" | "failed";
  readonly error?: string;
  readonly modelOverride?: string;
  readonly effortOverride?: string;
  /** 管理者经 ffpane_set_permission 改过的权限。续接前先写回界面状态。 */
  readonly permission?: WorkbenchPermissionLevel;
}

export interface TerminalOutputEvent {
  readonly id: string;
  readonly data: string;
  /** 界面太久没回执、攒的输出被扔掉了：先清屏，data 是整份回放（T11.0d）。 */
  readonly reset?: true;
}

/** 界面开始或停止显示这个终端（T11.0d）：只给挂着的终端推输出。 */
export interface TerminalAttachRequest {
  readonly id: string;
  readonly attached: boolean;
}

/** 界面已经写进 xterm 的输出长度（按字符串长度），用于流控。 */
export interface TerminalAckRequest {
  readonly id: string;
  readonly length: number;
}

export interface TerminalExitEvent {
  readonly id: string;
  readonly exitCode: number;
}

/** 冒烟自测中单个检查项的结果。 */
export interface SmokeCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

/** smoke:report 请求：renderer 汇总的全部检查结果。 */
export interface SmokeReport {
  readonly checks: readonly SmokeCheck[];
}

/** projects:create 请求：登记一个新项目（rootPath 已由 dialog:pick-directory 归一）。 */
export interface CreateProjectRequest {
  /** 项目根路径（绝对路径）。 */
  readonly rootPath: string;
  /** 项目显示名（默认取根目录名，可改）。 */
  readonly name: string;
  /** 可选。只接受对所有项目开放的配置；空 = 跟着默认配置。 */
  readonly configId?: string;
}

/** projects:remove 请求。 */
export interface RemoveProjectRequest {
  readonly id: ProjectId;
}

/** projects:set-outside-write-dirs 请求（T11.8）：整份替换项目外可写目录，空数组即清空。 */
export interface SetProjectOutsideWriteDirsRequest {
  readonly id: ProjectId;
  readonly dirs: readonly string[];
}

/** projects:set-sandbox-network-domains 请求（T11.20）：整份替换 Claude 沙盒多连的域名，空数组即只用默认名单。 */
export interface SetProjectSandboxNetworkDomainsRequest {
  readonly id: ProjectId;
  readonly domains: readonly string[];
}

/** projects:set-sandbox-outside-commands 请求：整份替换沙盒外能跑的程序，空数组即没有。 */
export interface SetProjectSandboxOutsideCommandsRequest {
  readonly id: ProjectId;
  readonly commands: readonly string[];
}

/** projects:set-skills 请求（T11.9）：整份替换这个项目启用的技能（原名），空数组即都不用。 */
export interface SetProjectSkillsRequest {
  readonly id: ProjectId;
  readonly skills: readonly string[];
}

/** 技能适用于哪家（T11.9）。 */
export type SkillAppliesToWire = "any" | "claude" | "codex";

/**
 * 技能库里一个技能的状态（技能计划 §3.4）。
 * ok 可用；invalid SKILL.md 坏了或目录没了；python-missing / node-missing 本机找不到要用的程序。
 */
export type SkillStatusWire = "ok" | "invalid" | "python-missing" | "node-missing";

/** 技能库里的一个技能（skills:list）。不含技能目录里任何文件的内容。 */
export interface SkillView {
  /** 原名（SKILL.md 里的 name），不能改，AI 看到的也是它。 */
  readonly name: string;
  /** 用户改的显示名；没改是空串。 */
  readonly displayName: string;
  readonly description: string;
  readonly appliesTo: SkillAppliesToWire;
  /** 从文件结构猜的作者，只当提示。 */
  readonly author: "codex" | "claude" | "unknown";
  readonly status: SkillStatusWire;
  readonly needsPython: boolean;
  readonly needsNode: boolean;
  /** 脚本用 curl.exe / PowerShell 访问 https://，Codex 窗口里会失败。 */
  readonly windowsHttps: boolean;
  /** 库里这份技能的目录。 */
  readonly dir: string;
  /** 从哪里导入的，只是记录。 */
  readonly source: string;
  readonly importedAt: number;
  /** 哪些项目启用了它（项目显示名）。 */
  readonly usedBy: readonly string[];
}

export interface SkillsListResponse {
  readonly skills: readonly SkillView[];
  readonly libraryDir: string;
}

/** skills:import 请求：sourceDir 由 dialog:pick-directory 选出；replace 为 true 时替换同名技能。 */
export interface ImportSkillRequest {
  readonly sourceDir: string;
  readonly replace?: boolean;
}

/**
 * skills:import 响应。exists：库里已有同名技能，没动，界面问用户要不要替换；
 * 失败（没有 SKILL.md、名字不合规等）走 IPC 错误，message 说清原因。
 */
export interface ImportSkillResponse {
  readonly status: "imported" | "replaced" | "exists";
  readonly name: string;
  /** 已有同名技能时，哪些项目在用。 */
  readonly usedBy: readonly string[];
  /** 替换后内容和上次一样（不算配置文件）。 */
  readonly sameAsBefore?: boolean;
}

export interface SkillNameRequest {
  readonly name: string;
}

export interface SetSkillDisplayNameRequest {
  readonly name: string;
  /** 空串表示恢复用原名。 */
  readonly displayName: string;
}

export interface SetSkillAppliesToRequest {
  readonly name: string;
  readonly appliesTo: SkillAppliesToWire;
}

/** skills:remove 响应：从库里删掉，并从这些项目的启用名单里拿掉。 */
export interface RemoveSkillResponse {
  readonly removedFromProjects: readonly string[];
}

/** 这次开窗口挂了哪些技能、跳过了哪些（技能计划 §4.2）。 */
export interface WindowSkillsReport {
  readonly mounted: readonly string[];
  readonly skipped: readonly {
    readonly name: string;
    readonly reason:
      | "not-in-library"
      | "claude-only"
      | "codex-only"
      | "invalid"
      | "python-missing"
      | "node-missing"
      | "mount-failed";
  }[];
}

/** projects:restore 请求：撤销移除，把先前 projects:remove 返回的条目放回。 */
export interface RestoreProjectRequest {
  readonly entry: ProjectRegistryEntry;
}

/**
 * 项目级设置视图（T6.6）：project.json 中工作台当前负责读写的字段。
 * 与 storage 的 ProjectSettings 同构，此处独立声明——契约由渲染层与主进程共享，
 * 不能依赖 node-only 的 @ff-pane/storage（与 ProviderDraft 同一处置）。
 */
export interface ProjectSettingsView {
  /** 设计文档 §8.3.5 —— Agent 只读知识库检索工具开关（缺省关闭）。 */
  readonly knowledgeToolEnabled: boolean;
  /** T9.1 —— 工作台自配置工具开关（缺省关闭，照 T6.6 纪律）。 */
  readonly configToolEnabled: boolean;
  /** 设计文档 §3.1 —— Reviewer 角色开关（T7.2，缺省关闭）。 */
  readonly reviewerEnabled: boolean;
  /** 设计文档 §3.1 —— Reviewer 绑定的 Profile（T7.2；未绑定时缺省）。程序不读。 */
  readonly reviewerProfileId?: ProfileId;
  /** 绑定的项目配置。缺省 = 跟着默认配置。 */
  readonly configId?: string;
}

/** projects:update-settings 的补丁。configId 为 null 时清除绑定。 */
export type ProjectSettingsPatch = Partial<Omit<ProjectSettingsView, "configId">> & {
  readonly configId?: string | null;
};

/** projects:update-settings 请求：只带要改的字段。 */
export interface UpdateProjectSettingsRequest extends ProjectScopedRequest {
  readonly patch: ProjectSettingsPatch;
}

/**
 * 「最后活动时间」的出处（T7.4，§11.1）。
 *
 * 只有三个取值而不是四个：**任务记录不带时间戳**——`Task = TaskContract + status`，
 * 合同里没有创建/更新时刻（见 `shared/domain/task.ts`）。任务的时间信息全在它的 Run 上，
 * 故任务经由 `run` 这一路参与。这是领域事实，不是这里漏读了一处。
 */
export const PROJECT_ACTIVITY_SOURCES = ["plan", "run", "session"] as const;

export type ProjectActivitySource = (typeof PROJECT_ACTIVITY_SOURCES)[number];

/**
 * 项目摘要的四个数据源（读失败时按源逐个降级，见 `ProjectSummary.unavailable`）。
 * 这里保留 `task` —— 任务虽不贡献时间点，却贡献「进行中任务数」，它读不到时也要如实说。
 */
export const PROJECT_SUMMARY_PARTS = ["plan", "task", "run", "session"] as const;

export type ProjectSummaryPart = (typeof PROJECT_SUMMARY_PARTS)[number];

/**
 * 项目卡片的派生信息（T7.4，§11.1「当前计划版本与状态 / 进行中任务数 / 最后活动时间」）。
 *
 * **不持久化**：这三项由查询层从计划 · 任务 · Run · 会话登记当场汇总。持久化它们等于
 * 要求每一处写计划/任务/Run/会话的代码都记得回头更新一份摘要，漏一处就是一张长期撒谎的
 * 卡片。派生则永远与磁盘上的事实一致（同 T7.2 的任务审查结论派生）。
 *
 * 全是数字、版本号与枚举，**不含任何面向用户的文案**——措辞由渲染层按语言包取。
 */
export interface ProjectSummary {
  /**
   * `.workbench/` 是否存在。为假时后四项一律是零值，界面须如实标注「数据目录缺失」，
   * 而不是把它显示成一个干干净净的新项目——项目被移除目录或盘坏了，与刚建好，是两回事。
   */
  readonly workbenchPresent: boolean;
  /** 当前（版本号最大的）计划版本；缺省 = 尚无计划。 */
  readonly planVersion?: number;
  /** 当前计划的状态；与 planVersion 同进同出。 */
  readonly planStatus?: PlanStatus;
  /** 进行中（未收尾）的任务数：全部任务减去 accepted 与 cancelled 两个终态。 */
  readonly activeTaskCount: number;
  /** 任务总数（含终态），供界面表达「3 / 12」这类分母。 */
  readonly taskCount: number;
  /** 最后活动时刻（epoch 毫秒）；缺省 = 四个来源都没有可用时间点。 */
  readonly lastActivityAt?: number;
  /** 最后活动的出处；与 lastActivityAt 同进同出。 */
  readonly lastActivitySource?: ProjectActivitySource;
  /**
   * 本次汇总中读失败的数据源（如 sessions.json 损坏）。非空 = 卡片信息不完整，
   * 界面如实标注。单个源失败不影响其余源，更不影响别的项目（§单文件失败不中断批量）。
   */
  readonly unavailable: readonly ProjectSummaryPart[];
}

/**
 * 项目列表页的一行：注册表条目 + 派生摘要。
 *
 * 与 `KnowledgeEntryView` 同款分层——实体归实体、派生归派生，界面一眼看得出哪些是
 * 落盘事实、哪些是算出来的。
 */
export interface ProjectSummaryView {
  readonly entry: ProjectRegistryEntry;
  readonly summary: ProjectSummary;
}

/**
 * dialog:pick-directory 响应：用户选定目录返回其绝对路径；取消返回 cancelled。
 * 判别字段 cancelled，供渲染层穷尽分支（取消不是错误，不走错误信封）。
 */
export type PickDirectoryResult =
  | { readonly cancelled: true }
  | { readonly cancelled: false; readonly path: string };

/**
 * providers:create 请求：草稿 + 可选明文密钥。
 * 密钥红线（§4.3）：renderer 只在此一处、这一瞬把明文经 IPC 交给主进程加密落库，
 * 主进程存入系统密钥库后把 apiKeyRef 写进草稿；renderer 拿不到、也不持有引用之外的东西。
 */
export interface CreateProviderRequest {
  readonly draft: ProviderDraftWire;
  /** 明文密钥；主进程加密后置入 apiKeyRef。openai/anthropic 类型必填（否则校验失败）。 */
  readonly apiKey?: string;
}

/** providers:update 请求：整表单替换（id 不变）+ 密钥旋转控制。 */
export interface UpdateProviderRequest {
  readonly id: ProviderId;
  readonly draft: ProviderDraftWire;
  /** 提供则旋转密钥：主进程存新、删旧。 */
  readonly apiKey?: string;
  /** 置真则清除密钥（切到 cli_login 等）：主进程删旧、apiKeyRef 置空。 */
  readonly clearApiKey?: boolean;
}

/** providers:remove 请求。移除同时删除其密钥（若有）。 */
export interface RemoveProviderRequest {
  readonly id: ProviderId;
}

/**
 * providers:test-connection 请求：草稿态即可测（先测后存）。
 *
 * proxy 与 provider 分列两个字段而不是并进 ProbeProviderInput：core 的探测层不消费
 * 代理（它不认识 undici），代理是主进程侧的网络出口。若把 proxy 塞进 ProbeProviderInput，
 * 任何直接调用 core 的人都会以为传了就生效——那是一个静默失效的陷阱。
 */
export interface TestProviderConnectionRequest {
  readonly provider: ProbeProviderInput;
  /** 明文密钥（未保存的表单）。 */
  readonly apiKey?: string;
  /** 已保存 Provider 的密钥引用；主进程 revealSecret 取明文构造请求头，用完即弃。 */
  readonly apiKeyRef?: ApiKeyRef;
  /** 显式指定探测模型 ID。 */
  readonly model?: ModelId;
  /** Provider.proxy（§4.1）：探测请求的代理出口，主进程消费；缺省 / 空串即直连。 */
  readonly proxy?: string;
}

/** providers:fetch-models 请求。 */
export interface FetchProviderModelsRequest {
  readonly provider: ProbeProviderInput;
  readonly apiKey?: string;
  readonly apiKeyRef?: ApiKeyRef;
  /** 同 TestProviderConnectionRequest.proxy。 */
  readonly proxy?: string;
}

/**
 * cli_login 登录态探测（T9.2 ②）与本地模型枚举（T9.2 ③）的线上形状。
 *
 * 字面量镜像自 @ff-pane/adapters（CLI_LOGIN_RUNTIMES / CLI_LOGIN_STATUSES /
 * LOCAL_MODEL_ERRORS）：契约由 renderer 与 main 共享，而 adapters 包不是渲染层
 * 依赖（同 renderer 侧 RUNTIME_OPTIONS / CAPABILITY_LEVELS 的既有镜像惯例），
 * 一致性由 session-registry.test.ts 的对照断言钉住。
 */
export const CLI_LOGIN_RUNTIME_WIRES = [
  "codex",
  "claude-code",
  "gemini-cli",
  "opencode",
  "grok-build",
] as const;

/** 支持登录态探测的 Runtime（线上形状）。 */
export type CliLoginRuntimeWire = (typeof CLI_LOGIN_RUNTIME_WIRES)[number];

/** CliLoginRuntimeWire 运行时守卫（编辑器按 Runtime 决定是否展示登录态区）。 */
export function isCliLoginRuntimeWire(value: unknown): value is CliLoginRuntimeWire {
  return (
    typeof value === "string" && (CLI_LOGIN_RUNTIME_WIRES as readonly string[]).includes(value)
  );
}

/**
 * 支持本地模型枚举的 Runtime（T9.2 ③ 真机调研结论：codex `debug models` /
 * opencode `models` / grok `models`；claude-code 与 gemini-cli 无枚举途径）。
 * 镜像自 adapters LOCAL_MODEL_RUNTIMES，一致性由 session-registry.test.ts 钉住。
 * UI 据此决定「读取本地模型」按钮显隐——不支持的 Runtime 不给按钮（点了必失败
 * 的按钮不该存在），文案说明留空走 CLI 默认。
 */
export const LOCAL_MODEL_RUNTIME_WIRES = ["codex", "opencode", "grok-build"] as const;

/** 该 Runtime 是否支持本地模型枚举。 */
export function supportsLocalModelsWire(runtime: CliLoginRuntimeWire): boolean {
  return (LOCAL_MODEL_RUNTIME_WIRES as readonly string[]).includes(runtime);
}

/** providers:probe-cli-login 请求。 */
export interface ProbeCliLoginRequest {
  readonly runtime: CliLoginRuntimeWire;
}

/** providers:probe-cli-login 应答（同 adapters CliLoginProbeResult 的可序列化形状）。 */
export interface CliLoginProbeView {
  /** 探测结论（logged_in / logged_out / cli_missing / unknown）。 */
  readonly status: "logged_in" | "logged_out" | "cli_missing" | "unknown";
  /** 人类可读的判定依据（已脱敏截断，可直接展示）。 */
  readonly detail: string;
  /** 实际执行的探测命令行。 */
  readonly probedWith: string;
}

/** providers:list-local-models 请求。 */
export interface ListLocalModelsRequest {
  /**
   * "cursor"：工作台 Cursor 窗口（T11.10），跑 cursor-agent models。
   * "agy"：工作台 Gemini 窗口（T11.23），跑 agy models。
   */
  readonly runtime: CliLoginRuntimeWire | "cursor" | "agy";
}

/** 本地模型条目（同 adapters LocalModelEntry 的可序列化形状）。 */
export interface LocalModelEntryWire {
  /** 模型 ID（该 CLI 的 -m 类参数可直接消费的形态）。 */
  readonly id: string;
  readonly displayName: string;
  /** 该 CLI 的默认模型标记（仅 grok 清单携带）。 */
  readonly isDefault: boolean;
}

/** providers:list-local-models 应答（判别联合；失败分类供 UI 给可理解提示）。 */
export type ListLocalModelsResponse =
  | { readonly ok: true; readonly models: readonly LocalModelEntryWire[]; readonly detail: string }
  | {
      readonly ok: false;
      readonly error: "unsupported" | "cli_missing" | "timeout" | "parse_error" | "cli_error";
      readonly detail: string;
    };

/** T9.4b —— 按 Runtime + 模型解析可见的推理强度档。 */
export interface ReasoningEffortLevelsRequest {
  readonly runtime: string;
  readonly model?: string;
}

/** T9.4b —— `levels` 为空数组 = UI 隐藏下拉。 */
export interface ReasoningEffortLevelsResponse {
  readonly levels: readonly string[];
}

/** secrets:masked-tail 请求。 */
export interface MaskedTailRequest {
  readonly ref: ApiKeyRef;
}

/** config:update 请求：部分补丁（浅合并），返回合并后的完整设置。 */
export type UpdateConfigRequest = Partial<GlobalConfig>;

/** Profile 创建 / 更新草稿：除 id（store 生成）外的全部字段。 */
export type ProfileDraftWire = Omit<AgentProfile, "id">;

/** profiles:create 请求。 */
export interface CreateProfileRequest {
  readonly draft: ProfileDraftWire;
}

/** profiles:update 请求：整表单替换（id 不变）。 */
export interface UpdateProfileRequest {
  readonly id: ProfileId;
  readonly draft: ProfileDraftWire;
}

/** profiles:remove 请求。 */
export interface RemoveProfileRequest {
  readonly id: ProfileId;
}

/**
 * 自定义角色创建 / 更新草稿（T8.4）：名称 + 角色提示词 + 权限预设
 * （id 与时间戳由 store 维护）。与 storage 层 CustomRoleDraft 同构，
 * 此处按 shared 的 CustomRole 就地派生（契约不依赖 node-only 的 storage）。
 */
export type CustomRoleDraftWire = Omit<CustomRole, "id" | "createdAt" | "updatedAt">;

/** roles:create 请求。 */
export interface CreateRoleRequest {
  readonly draft: CustomRoleDraftWire;
}

/** roles:update 请求：整表单替换（id / createdAt 不变）。 */
export interface UpdateRoleRequest {
  readonly id: CustomRoleId;
  readonly draft: CustomRoleDraftWire;
}

/** roles:remove 请求。被 Profile 引用（defaultRole 指向它）时拒删（RoleInUseError）。 */
export interface RemoveRoleRequest {
  readonly id: CustomRoleId;
}

/** 记忆条目操作请求（通过 / 拒绝）：项目根 + 条目 ID。 */
export interface MemoryActionRequest extends ProjectScopedRequest {
  readonly id: MemoryEntryId;
}

/** 记忆条目整条写回请求（编辑后通过：内容 + 状态一并落盘）。 */
export interface UpdateMemoryRequest extends ProjectScopedRequest {
  readonly entry: MemoryEntry;
}

/**
 * memory:usage 的一条（记忆按时机送达）：验收里没过的次数、最近一次被平台递出去的时间。
 * 存在项目的 .workbench/memory/usage.json，不写进记忆文件。
 */
export interface MemoryUsageInfo {
  readonly violations?: number;
  readonly lastServed?: number;
  /** 验收时发现违反、平台自动补的时机（补了哪类任务或「派活时」、因为哪条任务）。 */
  readonly widened?: readonly {
    readonly at: number;
    readonly taskId: string;
    readonly added: readonly string[];
  }[];
}

/** 管理者给已有记忆提议的时机（docs/补挂衍生任务与提议记忆时机计划.md）。entry 是现在的样子。 */
export interface MemoryProposalView {
  readonly entry: MemoryEntry;
  readonly when?: MemoryWhen;
  readonly level?: MemoryLevel;
  readonly reason?: string;
  readonly by: string;
  readonly at: number;
}

/** 本机嵌入模型的状态：没开 / 正在起 / 运行中（模型在不在）/ 起不来。 */
export type LocalEmbeddingStatus =
  | { readonly state: "off" }
  | { readonly state: "starting" }
  | { readonly state: "running"; readonly modelReady: boolean; readonly models: readonly string[] }
  | {
      readonly state: "error";
      readonly reason: "missing-program" | "start-failed" | "exited";
      readonly detail?: string;
    };

/** memory:create 请求（做法固定下来，2026-12-24）：用户在记忆页新建，直接生效。 */
export interface CreateMemoryRequest extends ProjectScopedRequest {
  readonly category: Exclude<MemoryCategory, "state">;
  readonly title: string;
  readonly body: string;
  readonly when?: MemoryWhen;
  readonly level?: MemoryLevel;
  /** 可选的做法文档：名字和全文，存到 .ffpane/playbooks/。 */
  readonly playbook?: { readonly name: string; readonly content: string };
}

/** memory:search 请求（T8.7 混合检索）：项目根 + 查询 + 可选过滤。 */
export interface MemorySearchRequest extends ProjectScopedRequest {
  /** 用户原始输入（首尾空白由主进程去除；空白查询返回空结果）。 */
  readonly query: string;
  /** 类别过滤（OR 语义）；省略或空数组不过滤。 */
  readonly categories?: readonly MemoryCategory[];
  /** 状态过滤：同上。 */
  readonly statuses?: readonly MemoryStatus[];
  /** 返回条数上限；缺省由存储层决定（DEFAULT_SEARCH_LIMIT）。 */
  readonly limit?: number;
}

/** memory:search 的一条命中（索引列；完整条目由渲染层凭 id 从 memory:list 数据取）。 */
export interface MemorySearchHitView {
  readonly id: MemoryEntryId;
  readonly category: MemoryCategory;
  readonly status: MemoryStatus;
  readonly title: string;
  /** RRF 融合分（越大越靠前）。 */
  readonly score: number;
  /** 命中它的召回路径（"fts" | "like-fallback" | "vector"）。两路都有通常最可信。 */
  readonly sources: readonly string[];
}

/**
 * memory:search 响应：命中 + 本次实际走了哪几路（同 knowledge:search 的口径，
 * 界面据此说明「当前为纯关键词检索」而不是静默少一路召回）。
 */
export interface MemorySearchResponse {
  readonly hits: readonly MemorySearchHitView[];
  /** 关键词路是否走了 FTS（false = 查询过短、回退 LIKE 子串扫描）。 */
  readonly usedFts: boolean;
  /** 向量路是否参与。 */
  readonly usedVector: boolean;
  /** 向量路缺席的原因码；usedVector 为真时缺席（复用知识库的原因码集合）。 */
  readonly embeddingBlocker?: KnowledgeEmbeddingBlocker;
}

/**
 * 习惯（共享记忆）草稿（§8.2）：除 id 与时间戳（主进程生成）外的全部字段。
 * 习惯是全局共享记忆（跨项目），故其请求不携带 projectRoot。
 */
export type HabitDraftWire = Omit<HabitEntry, "id" | "createdAt" | "updatedAt">;

/** habits:create 请求：提交一条习惯草稿（来源一手写默认 status=active）。 */
export interface CreateHabitRequest {
  readonly draft: HabitDraftWire;
}

/** habits:update 请求：整条写回（id 不变，时间戳由主进程刷新）。 */
export interface UpdateHabitRequest {
  readonly entry: HabitEntry;
}

/** 习惯条目操作请求（通过 / 拒绝）：条目 ID（全局，无项目根）。 */
export interface HabitActionRequest {
  readonly id: HabitEntryId;
}

/** habits:set-enabled 请求：单条启用 / 停用（§8.2.4「可单条停用」）。 */
export interface SetHabitEnabledRequest {
  readonly id: HabitEntryId;
  readonly enabled: boolean;
}

/** habits:check-conflicts 请求：入库前查相近条目（§8.2.5），编辑时排除自身。 */
export interface CheckHabitConflictsRequest {
  readonly category: HabitCategory;
  readonly content: string;
  readonly excludeId?: HabitEntryId;
}

// ── 知识库（§8.3，T6.5）：全局作用域，不带 projectRoot ──────────────────────

/**
 * 条目视图（§8.3.6 来源管理「文档数 / 块数 / 索引状态」）：
 * 条目 + 两个派生计数。计数由索引算出，不进领域实体——它们随索引重建而变，
 * 不是条目自身的属性。
 */
export interface KnowledgeEntryView {
  readonly entry: KnowledgeEntry;
  /** 该条目的块数。 */
  readonly chunkCount: number;
  /** 该条目已有向量的块数（未建向量索引时恒为 0）。 */
  readonly embeddedCount: number;
}

/** 向量索引现状；未建索引时整体缺席（纯 FTS 模式，§8.3.3）。 */
export interface KnowledgeVectorStatus {
  /** 'vec0' | 'fallback'。 */
  readonly backend: string;
  readonly dimensions: number;
  /** 建索引所用的嵌入模型。 */
  readonly model: string;
  /** 全库已存向量条数。 */
  readonly vectors: number;
}

/**
 * 嵌入不可用的原因码。**用码不用文案**：渲染层据码取语言包，
 * 主进程不产出面向用户的中文（renderer 禁硬编码 CJK，check-i18n 把关）。
 */
export const KNOWLEDGE_EMBEDDING_BLOCKERS = ["no-provider", "spec-mismatch"] as const;

/**
 * no-provider —— 没有「已启用 + openai_compatible + 配了 embeddingModel + 有 baseUrl」的 Provider；
 * spec-mismatch —— 已建索引的维度/模型/后端与当前嵌入器不符，须重建向量索引。
 */
export type KnowledgeEmbeddingBlocker = (typeof KNOWLEDGE_EMBEDDING_BLOCKERS)[number];

/**
 * 嵌入能力状态。不可用**不是错误**（§8.3.3「向量检索是增强，不是前提」），
 * 故做成判别联合让界面必须显式呈现「当前为纯全文检索」，而不是静默少一路召回。
 */
export type KnowledgeEmbeddingStatus =
  | {
      readonly available: true;
      /** 提供嵌入能力的 Provider 显示名。 */
      readonly providerName: string;
      readonly model: string;
    }
  | {
      readonly available: false;
      readonly blocker: KnowledgeEmbeddingBlocker;
      /** 补充说明（如维度不符的具体数字）；面向用户的措辞由渲染层按 blocker 取。 */
      readonly detail?: string;
    };

/** knowledge:list 响应：来源管理页一次取齐的全部事实。 */
export interface KnowledgeOverview {
  /** 全部条目（按导入时间倒序）。 */
  readonly entries: readonly KnowledgeEntryView[];
  /** 全库块数。 */
  readonly totalChunks: number;
  /** 向量索引现状；未建索引时缺席。 */
  readonly vector?: KnowledgeVectorStatus;
  /** 当前嵌入能力。 */
  readonly embedding: KnowledgeEmbeddingStatus;
}

/** 导入路径选择的类别：多选文件，或选一个目录（递归展开）。 */
export type KnowledgePickKind = "files" | "directory";

/** knowledge:pick-paths 请求。 */
export interface KnowledgePickPathsRequest {
  readonly kind: KnowledgePickKind;
}

/** knowledge:pick-paths 响应；取消不是错误，经判别字段区分（同 dialog:pick-directory）。 */
export type KnowledgePickPathsResult =
  | { readonly cancelled: true }
  | { readonly cancelled: false; readonly paths: readonly string[] };

/** knowledge:import 请求：导入文件或整个目录（§8.3.2）。 */
export interface KnowledgeImportRequest {
  /** 渲染层生成的关联 ID，贯穿本次导入的全部进度事件。 */
  readonly importId: string;
  /** 文件或目录路径；目录递归展开并按支持的扩展名筛选。 */
  readonly paths: readonly string[];
  /** 给本批条目打的标签（§8.3.4 过滤维度之一）。 */
  readonly tags?: readonly string[];
  /** 忽略内容哈希、强制重新解析与索引（§8.3.2 增量索引的显式旁路）。 */
  readonly force?: boolean;
}

/** knowledge:rebuild 请求：重建索引（重读原文件 → 重新解析分块嵌入）。 */
export interface KnowledgeRebuildRequest {
  readonly importId: string;
  /** 限定重建这些条目；省略 = 全部重建（§8.3.6「一键重建索引」）。 */
  readonly entryIds?: readonly KnowledgeEntryId[];
  /**
   * 连带重建向量索引（先 drop 再按当前嵌入模型重建）。
   * 换了嵌入模型时必须置真——维度/模型不同的向量混在一张表里检索结果毫无意义。
   */
  readonly resetVectors?: boolean;
}

/** 单个文件的失败记录（§单文件失败不中断批量）。 */
export interface KnowledgeImportFailure {
  readonly filePath: string;
  /** 失败原文（开发者可读；界面原样展示，不翻译）。 */
  readonly message: string;
}

/** 导入 / 重建的最终报告。 */
export interface KnowledgeImportReport {
  readonly importId: string;
  /** 扫描到的候选文件数。 */
  readonly scanned: number;
  /** 实际建立 / 更新索引的条目数。 */
  readonly indexed: number;
  /** 因内容哈希未变而跳过的条目数（增量索引的收益）。 */
  readonly skipped: number;
  /** 本次写入的块数。 */
  readonly chunks: number;
  /** 本次成功嵌入的块数。 */
  readonly embedded: number;
  /** 因已有向量而跳过的块数（断点续传的收益）。 */
  readonly embedSkipped: number;
  /** 嵌入失败的块数。 */
  readonly embedFailed: number;
  /** 嵌入致命错误原文（鉴权失败 / 维度不符 / 配置错）；出现即中止取新批次。 */
  readonly embedFatal?: string;
  /** 解析 / 索引阶段的单文件失败明细。 */
  readonly failures: readonly KnowledgeImportFailure[];
  /** 是否被用户取消。 */
  readonly cancelled: boolean;
}

/** 导入阶段（进度条的分段依据）。 */
export const KNOWLEDGE_IMPORT_PHASES = ["scanning", "indexing", "embedding", "done"] as const;

export type KnowledgeImportPhase = (typeof KNOWLEDGE_IMPORT_PHASES)[number];

/** knowledge:import-progress 事件载荷。 */
export interface KnowledgeImportProgressEvent {
  readonly importId: string;
  readonly phase: KnowledgeImportPhase;
  /** 已完成数；scanning 阶段为已扫描文件数。 */
  readonly done: number;
  /** 总数；scanning 阶段总数未知时为 0。 */
  readonly total: number;
  /** 当前处理的文件路径（indexing 阶段）。 */
  readonly currentPath?: string;
}

/** knowledge:cancel-import 请求。 */
export interface KnowledgeCancelImportRequest {
  readonly importId: string;
}

/** 检索过滤条件（§8.3.4 四个过滤维度）。与 storage 的 KnowledgeFilters 同构。 */
export interface KnowledgeSearchFilters {
  /** 格式（OR 语义）。 */
  readonly formats?: readonly KnowledgeFormat[];
  /** 标签（OR 语义）。 */
  readonly tags?: readonly string[];
  /** 来源目录前缀。 */
  readonly sourcePathPrefix?: string;
  /** 导入时间下界（含，epoch 毫秒）。 */
  readonly importedAfter?: number;
  /** 导入时间上界（含，epoch 毫秒）。 */
  readonly importedBefore?: number;
  /** 限定在若干条目内检索。 */
  readonly entryIds?: readonly KnowledgeEntryId[];
}

/** knowledge:search 请求。查询向量由主进程用当前嵌入模型编码，渲染层不碰嵌入。 */
export interface KnowledgeSearchRequest {
  readonly query: string;
  readonly filters?: KnowledgeSearchFilters;
  readonly limit?: number;
}

/** 一条命中（块 + 出处 + 上下文扩展 + 它所属条目的展示信息）。 */
export interface KnowledgeHitView {
  readonly chunk: KnowledgeChunk;
  /** RRF 融合分（越大越靠前）。 */
  readonly score: number;
  /** 命中它的召回路径（"fts" | "like-fallback" | "vector"）。 */
  readonly sources: readonly string[];
  /** 上下文扩展：前后相邻块。 */
  readonly before: readonly KnowledgeChunk[];
  readonly after: readonly KnowledgeChunk[];
  /** 所属条目标题（块本身不带，界面与引用文案都要用）。 */
  readonly entryTitle: string;
  /** 所属条目格式。 */
  readonly entryFormat: KnowledgeFormat;
}

/** knowledge:search 响应：命中 + 本次实际走了哪几路（界面据此说明降级情形）。 */
export interface KnowledgeSearchResponse {
  readonly hits: readonly KnowledgeHitView[];
  /** 关键词路是否走了 FTS（false = 查询过短、回退 LIKE 子串扫描）。 */
  readonly usedFts: boolean;
  /** 向量路是否参与。 */
  readonly usedVector: boolean;
  /** 向量路的过滤是否为精确前置（false = 候选集过大、结果为近似）。 */
  readonly vectorPrefilterExact: boolean;
  /** 向量路缺席的原因；usedVector 为真时缺席。 */
  readonly embeddingBlocker?: KnowledgeEmbeddingBlocker;
}

/**
 * knowledge:create-entry 请求：手动新建条目 / 从会话收录（§8.3.2 导入方式二与三）。
 *
 * 正文经主进程落到 `knowledge/notes/<entryId>.md` 后再建索引——**渲染层不选路径**：
 * 笔记的存储位置是 §10.1 定死的，让界面参与只会多出一处能填错的地方。
 */
export interface KnowledgeCreateEntryRequest {
  /** 渲染层生成的关联 ID，贯穿本次索引的进度事件（同 import）。 */
  readonly importId: string;
  /** 条目标题（来源管理页与检索结果里显示的那个）。 */
  readonly title: string;
  /** Markdown 正文。 */
  readonly content: string;
  /** 标签（§8.3.4 过滤维度之一）。 */
  readonly tags?: readonly string[];
  /** 来源：手动新建，或收录自某个会话的某条消息。 */
  readonly source:
    | { readonly kind: "manual" }
    | { readonly kind: "session_capture"; readonly sessionId: LocalSessionId };
}

/** knowledge:create-entry 响应：新条目 ID + 与导入同形的报告。 */
export interface KnowledgeCreateEntryResult {
  readonly entryId: KnowledgeEntryId;
  /** 落盘路径（§8.4：文件是真实数据源，用户可直接编辑这一份）。 */
  readonly path: string;
  readonly report: KnowledgeImportReport;
}

/** knowledge:remove-entry 请求：移除来源（连带删除其索引与向量，§8.3.6）。 */
export interface KnowledgeRemoveEntryRequest {
  readonly id: KnowledgeEntryId;
}

/** knowledge:export 请求：选中条目 → 单个 Markdown 文件（含出处元数据，§8.3.6）。 */
export interface KnowledgeExportRequest {
  /** 空数组 = 导出全部。 */
  readonly entryIds: readonly KnowledgeEntryId[];
}

/** knowledge:export 响应；取消不是错误。 */
export type KnowledgeExportResult =
  | { readonly cancelled: true }
  | {
      readonly cancelled: false;
      /** 落盘路径。 */
      readonly path: string;
      /** 实际导出的条目数。 */
      readonly entries: number;
    };

/**
 * 旧会话的流式事件形状。自配置工具草案中枢用其中的 config-draft 变体发布草案。
 */
export type SessionStreamEvent =
  | {
      readonly turnId: string;
      readonly kind: "started";
      /** 本轮角色（T8.4 起可为自定义角色 ID）。 */
      readonly role: RoleRef;
      readonly model?: ModelId;
      /**
       * 本轮所属会话（T4.3）。与 turnId 一起构成回放本条目的对齐键（T8.2b）：
       * `TranscriptEntry.turnId` 与这里的 turnId 同源，渲染层据此把实时流与落盘记录接上。
       */
      readonly sessionId: LocalSessionId;
      /**
       * 恢复方式（T4.3，§10.3）。缺省 = 全新会话首轮；否则为本次续接的方式
       *（native 原生恢复 / context_rebuild 上下文重建），供状态条标注会话类型。
       */
      readonly resumeKind?: SessionResumeKind;
    }
  | {
      readonly turnId: string;
      readonly kind: "text";
      readonly channel: "answer" | "reasoning";
      readonly delta: string;
      readonly final: boolean;
    }
  | {
      readonly turnId: string;
      readonly kind: "file-change";
      readonly path: string;
      readonly changeKind: "add" | "update" | "delete";
      readonly status: "started" | "completed" | "failed" | "denied";
    }
  | {
      readonly turnId: string;
      readonly kind: "command";
      readonly command: string;
      readonly status: "started" | "completed" | "failed" | "denied";
      readonly exitCode?: number;
    }
  | {
      readonly turnId: string;
      readonly kind: "permission-request";
      readonly requestId: string;
      readonly summary: string;
      readonly detail?: string;
      readonly diff?: string;
    }
  | {
      /**
       * Agent 提交了一份配置草案，等用户裁决（T9.1 铁律 2）。**实时推送**而非轮末：
       * sidecar 正拿着这份草案阻塞等待，用户不裁决 Agent 就停在那里——与权限请求
       * 同一交互时效。payload 已过领域校验（校验失败的草案不进用户视野）。
       */
      readonly turnId: string;
      readonly kind: "config-draft";
      /** 草案 ID（回执 session:respond-config-draft 时带回）。 */
      readonly draftId: string;
      /** 人可读摘要（对话框标题行，如 `create provider "DeepSeek"`）。 */
      readonly summary: string;
      readonly payload: ConfigDraftPayload;
      /**
       * 确认后是否需要引导补填密钥（Provider 草案且类型需要 key）。
       * 由主进程按类型判定——渲染层不该自带一份「哪些类型要 key」的知识。
       */
      readonly needsApiKey: boolean;
    }
  | {
      /**
       * 一份配置草案已了结（T9.1）：用户裁决之外的收场（超时 / 轮次结束自动拒绝）
       * 也要让对话框关掉，否则用户面对的是一个回执必然失败的僵尸对话框。
       * 用户自己点了确认/拒绝时渲染层已就地清除，本事件幂等无害。
       */
      readonly turnId: string;
      readonly kind: "config-draft-resolved";
      readonly draftId: string;
    }
  | {
      /**
       * Agent 对工作台自配置工具的全部调用（T9.1，轮次收尾时一次性推出，
       * 照 knowledge-query 款式）：Planner 轮没有 Run，本事件是其唯一可见途径。
       */
      readonly turnId: string;
      readonly kind: "config-tool-calls";
      readonly calls: readonly ConfigToolCallRecord[];
    }
  | {
      /**
       * Agent 调用了只读知识库检索工具（T6.6，§8.3.5 路径二）。
       *
       * **在轮次收尾时一次性推出全部调用，而不是逐次实时推**：调用记录由 sidecar
       * 进程逐行追加到审计文件，主进程与它之间没有连接（那正是 stdio 方案不占端口、
       * 不碰网络的代价），故只能在轮末回读。为此去实时监视文件（fs.watch 在 Windows
       * 上并不可靠、轮询要挂定时器）不值得——用户要的是"看得见 Agent 查了什么"，
       * 晚几秒与实时在这件事上没有区别。
       *
       * Worker 轮的同一批记录还会落进 Run（执行记录页）；Planner 轮没有 Run，
       * 本事件是它唯一的可见途径。
       */
      readonly turnId: string;
      readonly kind: "knowledge-query";
      readonly queries: readonly KnowledgeQueryRecord[];
    }
  | {
      /**
       * 本轮结束时的上下文用量（T9.8 ②，阈值提醒的分子/分母数据源）。
       * 只在适配器折算出 contextTokens 时推送（codex / qwen 的 result usage、
       * grok 的 end usage 与 ACP usage_update），紧挨在 end 事件之前——渲染层
       * 归并时该轮仍在飞、可查到所属会话。windowTokens 仅 grok ACP 自报
       * （usage_update 的 size），缺席时渲染层按模型注册表取窗口。
       */
      readonly turnId: string;
      readonly kind: "context-usage";
      readonly usedTokens: number;
      readonly windowTokens?: number;
    }
  | {
      readonly turnId: string;
      readonly kind: "end";
      readonly reason: RunEndReason;
      readonly message?: string;
      readonly runId?: RunId;
      /**
       * 本轮（planner-plan）生成的计划版本号（T4.6）。仅计划生成轮且成功落盘时出现，
       * 供渲染层 toast「已生成计划 vN」并刷新/跳转计划页。
       */
      readonly planVersion?: PlanVersion;
      /**
       * 本轮（reviewer-review）的审查结论（T7.2）。仅审查轮且结论已写回 Run 时出现。
       *
       * 只带结论字面量而不带整条 ReviewRecord：理由与逐条问题在执行记录页有完整呈现，
       * 事件流这里要回答的只是"刚才那次审查得出了什么"——一个 toast 的信息量。
       */
      readonly reviewVerdict?: ReviewVerdict;
    };

/** invoke（请求/响应）通道契约表。 */
export interface IpcInvokeContracts {
  "app:get-info": { request: undefined; response: AppInfo };
  /** 系统语言检测（Electron 下 navigator.language 不可靠，统一走主进程）。 */
  "app:get-locale": { request: undefined; response: LocaleInfo };
  /** 按当前界面语言重画左上角 File / Edit / View / Window。 */
  "app:set-menu-language": {
    request: { readonly language: AppMenuLanguage };
    response: { readonly ok: true };
  };
  "app:ping": { request: PingRequest; response: PingResponse };
  "diagnostics:check-sqlite": { request: undefined; response: SqliteCheckReport };
  /** PTY 自检（T10.1；启动期 / smoke 用，渲染层一般不调）。 */
  "diagnostics:check-pty": { request: undefined; response: PtyCheckReport };
  /** 打开系统目录选择器，返回选定目录的绝对路径（取消经判别字段区分，不走错误）。 */
  "dialog:pick-directory": { request: undefined; response: PickDirectoryResult };
  /** 选一个文件（本机嵌入模型选 ollama 程序用）。 */
  "dialog:pick-file": { request: undefined; response: PickDirectoryResult };
  /** 本机嵌入模型的状态（docs/收尾五项计划.md §6）。 */
  "local-embedding:status": { request: undefined; response: LocalEmbeddingStatus };
  /** 创建内嵌终端（T10.1）；shell 白名单 pwsh/powershell/cmd，cwd 必须是已存在目录。 */
  "terminal:create": { request: CreateTerminalRequest; response: TerminalInfo };
  "terminal:write": { request: TerminalWriteRequest; response: { readonly ok: true } };
  "terminal:composing": { request: TerminalComposingRequest; response: { readonly ok: true } };
  "terminal:resize": { request: TerminalResizeRequest; response: { readonly ok: true } };
  "terminal:kill": { request: TerminalIdRequest; response: { readonly ok: true } };
  "terminal:list": { request: undefined; response: readonly TerminalInfo[] };
  "terminal:get-replay": { request: TerminalIdRequest; response: TerminalReplayResponse };
  "terminal:attach": { request: TerminalAttachRequest; response: { readonly ok: true } };
  "terminal:ack": { request: TerminalAckRequest; response: { readonly ok: true } };
  /** 读取全部项目工作台布局（T10.2；损坏条目已跳过）。 */
  "workbench:get-layouts": {
    request: undefined;
    response: Readonly<Record<string, ProjectWorkbenchLayout>>;
  };
  /** 原子写入单项目布局（剥离 terminalId）。 */
  "workbench:save-layout": {
    request: SaveWorkbenchLayoutRequest;
    response: { readonly ok: true };
  };
  /** 渲染端确认布局 flush 完成（T10.2' 退出协调）。 */
  "workbench:flush-ack": {
    request: WorkbenchFlushAckRequest;
    response: { readonly ok: true };
  };
  /** 在工作台窗口内启动 Claude Code / Codex（T10.4）。 */
  "workbench:launch-cli": {
    request: LaunchCliWindowRequest;
    response: LaunchCliWindowResponse;
  };
  /** 界面把窗口设为某个角色（T10.6）。 */
  "workbench:set-role": {
    request: SetWorkbenchRoleRequest;
    response: SetWorkbenchRoleResponse;
  };
  /** 界面用户显式修改窗口权限（解开清洗锁）。 */
  "workbench:set-permission": {
    request: SetWorkbenchPermissionRequest;
    response: SetWorkbenchPermissionResponse;
  };
  /** 未知 hook 状态下，用户确认立即投递队列（T10.6'）。 */
  "workbench:deliver-now": {
    request: DeliverWorkbenchPendingRequest;
    response: DeliverWorkbenchPendingResponse;
  };
  /** 丢掉该窗口待投递队列（T10.6'）。 */
  "workbench:deliver-cancel": {
    request: DeliverWorkbenchPendingRequest;
    response: { readonly ok: true };
  };
  /** 关窗弹框的回话。 */
  "app:close-respond": { request: AppCloseRespondRequest; response: { readonly ok: true } };
  /** 独立输入框：把用户的话打进这个窗口的终端，或排上等空闲。 */
  "composer:send": { request: ComposerSendRequest; response: ComposerSendResponse };
  "composer:queue": { request: ComposerQueueRequest; response: ComposerQueueView };
  "composer:queue-action": {
    request: ComposerQueueActionRequest;
    response: ComposerSendResponse;
  };
  /** 粘贴的截图存进项目，返回绝对路径。 */
  "composer:save-image": {
    request: ComposerSaveImageRequest;
    response: { readonly path: string };
  };
  /** 模型 / 强度自动续接的结果。失败不自动重试。 */
  "workbench:model-effort-settled": {
    request: ModelEffortSettledRequest;
    response: { readonly ok: true };
  };
  /** 用户确认了重启（管理者或 yolo 窗口改模型 / 权限）。由主进程自己重启。 */
  "workbench:model-effort-confirm": {
    request: { readonly windowId: string; readonly accepted: boolean };
    response: { readonly ok: true };
  };
  /** 设置页：角色说明书（覆盖副本优先）。 */
  "workbench:list-role-manuals": {
    request: undefined;
    response: ListWorkbenchRoleManualsResponse;
  };
  "workbench:save-role-manual": {
    request: SaveWorkbenchRoleManualRequest;
    response: { readonly ok: true };
  };
  "workbench:reset-role-manual": {
    request: ResetWorkbenchRoleManualRequest;
    response: { readonly ok: true; readonly content: string };
  };
  /** 关软件前不等管理者写交接了，直接关。 */
  "workbench:quit-handoff-skip": {
    request: undefined;
    response: { readonly ok: true };
  };
  /** 冷启动后重算标题栏未读与最近汇报（T10.7b）。 */
  "workbench:inbox-badges": {
    request: undefined;
    response: WorkbenchInboxBadgesResponse;
  };
  /** 本项目运行中窗口的状态、持锁与等锁，以及本机可用内存和磁盘。 */
  "workbench:runtime-status": {
    request: { readonly projectId: ProjectId };
    response: WorkbenchRuntimeStatusResponse;
  };
  /** 切换在线监管：上线给它一句固定的开始提示；下线通过等待调用告诉它停止。 */
  "workbench:set-online": {
    request: { readonly windowId: string; readonly online: boolean };
    response: { readonly ok: true; readonly delivered: string };
  };
  /** 本项目还没拍板的事。 */
  "workbench:list-decisions": {
    request: { readonly projectId: ProjectId };
    response: { readonly decisions: readonly WorkbenchDecision[] };
  };
  /** 用户拍板：choice 是选中的选项，或用户自己写的回答。 */
  "workbench:answer-decision": {
    request: { readonly id: string; readonly choice: string };
    response: { readonly ok: true };
  };
  /** 列出当前项目 `.ffpane/briefs/*.md`（只读，按修改时间倒序）。 */
  "workbench:list-briefs": {
    request: { readonly projectId: ProjectId };
    response: { readonly briefs: readonly WorkbenchBriefListItem[] };
  };
  /** 读取 briefs 内的一份 Markdown。超过上限时截断。 */
  "workbench:read-brief": {
    request: { readonly projectId: ProjectId; readonly relativePath: string };
    response: WorkbenchReadBriefResponse;
  };
  /** 倒序分页读取 `.ffpane/threads/index.jsonl` 尾部。 */
  "workbench:read-threads": {
    request: { readonly projectId: ProjectId; readonly offset: number; readonly limit: number };
    response: WorkbenchReadThreadsResponse;
  };
  /** 用系统默认程序打开 `.ffpane` 内的文件。 */
  "workbench:open-ffpane": {
    request: { readonly projectId: ProjectId; readonly relativePath: string };
    response: { readonly ok: true };
  };
  /** 看板用：各窗口最近汇报与仍在运行的窗口。 */
  "workbench:panel-activity": {
    request: { readonly projectId: ProjectId };
    response: WorkbenchPanelActivityResponse;
  };
  /** 读取项目画板 board.json（并确保 canvas 目录监听已启动）。 */
  "workbench:get-canvas": {
    request: { readonly projectId: ProjectId };
    response: WorkbenchGetCanvasResponse;
  };
  /** 任务清单（只读）：未完成的加最近结束的，并开始监听账本，变了发 workbench:tasks-changed。 */
  "workbench:get-task-board": {
    request: { readonly projectId: ProjectId };
    response: {
      readonly items: readonly TaskBoardItem[];
      readonly recovered: boolean;
      readonly unreadable?: boolean;
    };
  };
  /** 任务清单里点开一条：任务说明、验收、结论和时间线（只读）。找不到 detail 为 null。 */
  "workbench:get-task-detail": {
    request: { readonly projectId: ProjectId; readonly taskId: string };
    response: { readonly detail: TaskBoardDetail | null };
  };
  /**
   * 用户在记忆页新建了一条（docs/收尾五项计划.md §8）：交给这个项目的现任管理者按来历核对时机。
   * 没有管理者 notified 为 false。
   */
  "workbench:memory-created": {
    request: { readonly projectId: ProjectId; readonly entryId: string };
    response: { readonly notified: boolean };
  };
  /**
   * 用户在任务清单里改优先级（2026-12-23）。记进时间线，记作「用户」。找不到或已结束的任务 ok 为 false。
   */
  "workbench:set-task-priority": {
    request: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly priority: TaskBoardPriority;
    };
    response: { readonly ok: boolean };
  };
  /** 画板待检查数（T11.0c）。画板按钮一出来就取一次，之后跟着 workbench:canvas-pending 变。 */
  "workbench:get-canvas-pending": {
    request: { readonly projectId: ProjectId };
    response: { readonly pending: number };
  };
  /** 改画板的一处（切页、标注、标「不要」、删进回收站、处理删图申请、恢复、彻底删除）。 */
  "workbench:canvas-edit": {
    request: { readonly projectId: ProjectId; readonly edit: WorkbenchCanvasEdit };
    response: WorkbenchGetCanvasResponse;
  };
  /** 把画了标记的预览 PNG 写进 `.ffpane/canvas/revisions/`。不改原图。 */
  "workbench:save-canvas-marked": {
    request: {
      readonly projectId: ProjectId;
      readonly relativePath: string;
      readonly pngBase64: string;
    };
    response: { readonly ok: true; readonly markedPath: string };
  };
  /** 从画板数据移除路径，不删磁盘文件。 */
  "workbench:remove-canvas-image": {
    request: { readonly projectId: ProjectId; readonly relativePath: string };
    response: WorkbenchGetCanvasResponse;
  };
  /** 用户确认或取消一份自配置草案。未确认不落盘。 */
  "workbench:respond-config-draft": {
    request: RespondWorkbenchConfigDraftRequest;
    response: ConfigDraftAck;
  };
  /** 列出工作台已登记的全部项目（注册表原样，只读 projects.json，不碰任何项目目录）。 */
  "projects:list": { request: undefined; response: readonly ProjectRegistryEntry[] };
  /**
   * 项目列表页数据源（§11.1，T7.4）：注册表条目 + 当场汇总的派生信息。
   *
   * 与 `projects:list` 分开而不是就地扩展返回值：这一路要为每个项目扫 plans/tasks/runs/
   * sessions 四处磁盘，而 `projects:list` 只要名字和路径。把磁盘扫描塞进它的必经之路，
   * 是让「切个项目」为一屏它根本不显示的信息买单。
   * `projects:create/remove/restore` 也仍返回 `ProjectRegistryEntry`，列表页不必在两种
   * 形状之间转译。
   *
   * 今日 `projects:list` 的消费者有两个：`useActiveProject`，以及命令面板的项目模式
   * （Ctrl+P）——面板自己不调 IPC，列表由挂载方 `App.tsx` 查好经 prop 注入（T8.1 挂载）。
   * 两者都只要名字和路径，故上面那条取舍在消费者变成两个之后照样成立：轻通道就该保持轻。
   */
  "projects:summary": { request: undefined; response: readonly ProjectSummaryView[] };
  /** 登记新项目：生成 .workbench/ 目录结构并写入注册表，返回登记后的条目。 */
  "projects:create": { request: CreateProjectRequest; response: ProjectRegistryEntry };
  /** 从工作台移除项目登记（不删除磁盘文件），返回被移除条目供撤销。 */
  "projects:remove": { request: RemoveProjectRequest; response: ProjectRegistryEntry };
  /** 撤销移除：把被移除的条目原样放回注册表。 */
  "projects:restore": { request: RestoreProjectRequest; response: ProjectRegistryEntry };
  "projects:set-outside-write-dirs": {
    request: SetProjectOutsideWriteDirsRequest;
    response: ProjectRegistryEntry;
  };
  /** T11.20：Claude 沙盒里命令能多连的域名。只有界面能改，存在 projects.json。有不合法的整份拒绝。 */
  "projects:set-sandbox-network-domains": {
    request: SetProjectSandboxNetworkDomainsRequest;
    response: ProjectRegistryEntry;
  };
  /** 沙盒外能跑的程序（2026-12-12）。只有界面能改，存在 projects.json。有不合法的整份拒绝。 */
  "projects:set-sandbox-outside-commands": {
    request: SetProjectSandboxOutsideCommandsRequest;
    response: ProjectRegistryEntry;
  };
  /** T11.9：这个项目启用哪些技能。只有界面能改，存在 projects.json。下次开窗口生效。 */
  "projects:set-skills": { request: SetProjectSkillsRequest; response: ProjectRegistryEntry };
  /** T11.9 技能库。 */
  "skills:list": { request: undefined; response: SkillsListResponse };
  "skills:import": { request: ImportSkillRequest; response: ImportSkillResponse };
  "skills:set-display-name": { request: SetSkillDisplayNameRequest; response: SkillView };
  "skills:set-applies-to": { request: SetSkillAppliesToRequest; response: SkillView };
  "skills:remove": { request: SkillNameRequest; response: RemoveSkillResponse };
  /** 用资源管理器打开这份技能的目录，让用户自己填配置。 */
  "skills:open-dir": { request: SkillNameRequest; response: { readonly ok: true } };
  /** 读取项目级设置（project.json 中工作台负责的字段，T6.6）。 */
  "projects:get-settings": { request: ProjectScopedRequest; response: ProjectSettingsView };
  /** 更新项目级设置（非破坏性合并，保留其他工单写入的字段）。 */
  "projects:update-settings": {
    request: UpdateProjectSettingsRequest;
    response: ProjectSettingsView;
  };
  /** 列出全部 Provider（设置页 §4）。 */
  "providers:list": { request: undefined; response: readonly Provider[] };
  /** 新建 Provider（明文密钥加密落库后返回落盘条目）。 */
  "providers:create": { request: CreateProviderRequest; response: Provider };
  /** 整表单更新 Provider（含密钥旋转 / 清除）。 */
  "providers:update": { request: UpdateProviderRequest; response: Provider };
  /** 删除 Provider（连带删除其密钥）。 */
  "providers:remove": { request: RemoveProviderRequest; response: { readonly removed: true } };
  /** 连接测试（§4.2：成功给耗时+方式，失败给阶段+原文）。 */
  "providers:test-connection": {
    request: TestProviderConnectionRequest;
    response: ConnectionTestResult;
  };
  /** 拉取模型列表（失败上层回退手动输入）。 */
  "providers:fetch-models": { request: FetchProviderModelsRequest; response: FetchModelsResult };
  /**
   * cli_login 登录态探测（T9.2 ②，接线既有 adapters probeCliLogin）。
   * 只跑非交互状态查询命令，绝不触发登录；超时/异常落 unknown 不挂界面。
   */
  "providers:probe-cli-login": { request: ProbeCliLoginRequest; response: CliLoginProbeView };
  /**
   * cli_login 本地模型枚举（T9.2 ③，接线 adapters listLocalModels）。
   * 支持面按真机调研：codex / opencode / grok-build；claude-code / gemini-cli
   * 如实回 unsupported（无枚举途径，试探未知子命令会起真轮次）。
   */
  "providers:list-local-models": {
    request: ListLocalModelsRequest;
    response: ListLocalModelsResponse;
  };
  /** Cursor CLI 装没装、登录的账号、档位、版本（T11.18）。 */
  "cursor:status": { request: undefined; response: CursorAccountStatus };
  /** 开始在软件里登录：认出登录链接后发 cursor:login 事件。 */
  "cursor:login-start": {
    request: undefined;
    response: { readonly ok: true } | { readonly ok: false; readonly error: string };
  };
  "cursor:login-cancel": { request: undefined; response: undefined };
  /** 用系统浏览器打开主进程认出来的登录链接（只放行 https://cursor.com）。 */
  "cursor:login-open": { request: undefined; response: { readonly ok: boolean } };
  "cursor:logout": { request: undefined; response: CursorCommandResult };
  "cursor:update": { request: undefined; response: CursorCommandResult };
  /** 跑官方安装命令（界面先确认）。 */
  "cursor:install": { request: undefined; response: CursorCommandResult };
  /** agy 装没装、有没有登录过（读 Windows 凭据管理器的条目名，不调用模型）。 */
  "gemini:status": { request: undefined; response: GeminiAccountStatus };
  /** 跑 agy 官方安装命令（界面先确认）。 */
  "gemini:install": { request: undefined; response: CursorCommandResult };
  /** agy 的 ffpane 工具插件：装没装、是不是最新。只读。 */
  "agy-plugin:status": { request: undefined; response: AgyPluginView };
  /** 用户点「添加」或「更新」。 */
  "agy-plugin:install": { request: undefined; response: AgyPluginActionResult };
  /** 用户点「卸载」。 */
  "agy-plugin:uninstall": { request: undefined; response: AgyPluginActionResult };
  /** 外链：列出外部软件和它们的安装状态（只读，每次现查）。 */
  "external-links:list": { request: undefined; response: readonly ExternalLinkView[] };
  /** 用户手动配某个软件的安装路径（填目录或主程序都行）；路径里没有主程序就拒绝。 */
  "external-links:set-path": {
    request: { readonly id: ExternalLinkId; readonly path: string };
    response: ExternalLinksActionResult;
  };
  /** 清掉用户配的路径，改回自动查找。 */
  "external-links:clear-path": {
    request: { readonly id: ExternalLinkId };
    response: ExternalLinksActionResult;
  };
  /** 外链第三期：允许或禁止它领任务和回报。 */
  "external-links:set-allow-tasks": {
    request: { readonly id: ExternalLinkId; readonly allow: boolean };
    response: ExternalLinksActionResult;
  };
  /** 外链第四期：本项目里派给各外链的任务摘要（工作台角标）。 */
  "external-links:task-summary": {
    request: { readonly projectId: ProjectId };
    response: readonly LinkTaskSummaryView[];
  };
  /** 出口日志最近的记录，新的在前。 */
  "external-links:egress-list": {
    request: undefined;
    response: { readonly entries: readonly LinkEgressEntryView[] };
  };
  /** 清空出口日志。 */
  "external-links:egress-clear": { request: undefined; response: { readonly ok: boolean } };
  /** 外链插件（ffpane-links，装进 agy 的全局插件目录，Antigravity 软件里也能用）：状态，只读。 */
  "external-links:plugin-status": { request: undefined; response: AgyPluginView };
  /** 用户点「添加」或「更新」。 */
  "external-links:plugin-install": { request: undefined; response: AgyPluginActionResult };
  /** 用户点「卸载」。 */
  "external-links:plugin-uninstall": { request: undefined; response: AgyPluginActionResult };
  /** 远程主机：本机（B 端）。 */
  "remote:host-view": { request: undefined; response: RemoteHostView };
  "remote:set-name": { request: { readonly name: string }; response: RemoteHostResult };
  "remote:set-enabled": { request: { readonly enabled: boolean }; response: RemoteHostResult };
  "remote:set-port": { request: { readonly port: number }; response: RemoteHostResult };
  /** 七-3：「允许从公网连接」、公网地址（空字符串清掉）、对外端口（null 清掉，用本机端口）。不给的不动。 */
  "remote:set-public": {
    request: {
      readonly enabled: boolean;
      readonly host?: string;
      readonly port?: number | null;
      readonly upnp?: boolean;
    };
    response: RemoteHostResult;
  };
  "remote:unblock-source": { request: { readonly address: string }; response: RemoteHostResult };
  "remote:share-set": {
    request: {
      readonly projectId: string;
      readonly maxPermission: WorkbenchPermissionLevel;
      readonly shell: RemoteShellKind;
    };
    response: RemoteHostResult;
  };
  "remote:share-remove": { request: { readonly projectId: string }; response: RemoteHostResult };
  "remote:pairing-create": {
    request: { readonly projectIds: readonly string[] };
    response: RemoteHostResult;
  };
  "remote:pairing-cancel": { request: undefined; response: RemoteHostResult };
  "remote:peer-remove": { request: { readonly deviceId: string }; response: RemoteHostResult };
  "remote:peer-set-projects": {
    request: { readonly deviceId: string; readonly projectIds: readonly string[] };
    response: RemoteHostResult;
  };
  "remote:peer-pause": {
    request: { readonly deviceId: string; readonly paused: boolean };
    response: RemoteHostResult;
  };
  "remote:peer-disconnect": { request: { readonly deviceId: string }; response: RemoteHostResult };
  /** 远程主机：我连的设备（A 端）。 */
  "remote:client-view": { request: undefined; response: RemoteClientView };
  "remote:refresh": { request: undefined; response: RemoteClientView };
  "remote:discover": {
    request: undefined;
    response: { readonly found: readonly RemoteFoundView[] };
  };
  "remote:probe": {
    request: { readonly host: string; readonly port: number; readonly viaRelayPort?: number };
    response: {
      readonly ok: boolean;
      readonly error?: string;
      readonly hostKey?: string;
      readonly fingerprint?: string;
    };
  };
  "remote:pair": {
    request: {
      readonly host: string;
      readonly port: number;
      readonly code: string;
      readonly hostKey: string;
      readonly viaRelayPort?: number;
    };
    response: RemoteClientResult;
  };
  "remote:device-remove": { request: { readonly deviceId: string }; response: RemoteClientResult };
  /** B 端：本机项目的远程开发记录（A 同步过来的管理记录，§6.2）。 */
  "remote:records-view": {
    request: { readonly projectId: string };
    response: RemoteRecordsView;
  };
  /** B 端：本机这个项目有没有别的电脑同步来的管理记录（工作台标题栏的按钮要不要显示；便宜）。 */
  "remote:records-has": {
    request: { readonly projectId: string };
    response: { readonly has: boolean };
  };
  /** B 端：B 的主人给那台 A 的管理者留言（§6.4）。 */
  "remote:records-note": {
    request: { readonly projectId: string; readonly folder: string; readonly text: string };
    response: { readonly ok: boolean; readonly error?: string };
  };
  /** 对方的主人断开后，这边的人点「重新连接」（§4.4，不用码）。 */
  "remote:device-reconnect": {
    request: { readonly deviceId: string };
    response: RemoteClientResult;
  };
  /** 十一：远程桌面在本机要的系统权限。 */
  "remote:desktop-permissions": {
    request: Record<string, never>;
    response: RemoteDesktopPermissionsView;
  };
  /** 十一：打开 Mac 系统设置里对应的权限页。 */
  "remote:desktop-permission-open": {
    request: { readonly kind: "screen" | "accessibility" };
    response: RemoteDesktopPermissionsView;
  };
  /** 十：只在 e2e 里有东西：远程桌面收到的键鼠（只记下来、没注入）。 */
  "remote:desktop-input-log": {
    request: Record<string, never>;
    response: { readonly entries: readonly string[] };
  };
  /** 十：开（或拿到前面）这台设备的远程桌面窗口。 */
  "remote:desktop-open": {
    request: { readonly deviceId: string };
    response: RemoteClientResult;
  };
  /** 七-3：断开现在的连接，按局域网 → Tailscale → 公网 → 中转重新选一次路。 */
  "remote:device-reroute": {
    request: { readonly deviceId: string };
    response: RemoteClientResult;
  };
  "remote:workspace-add": {
    request: {
      readonly projectId: string;
      readonly deviceId: string;
      readonly remoteProjectId: string;
      readonly label: string;
    };
    response: RemoteClientResult;
  };
  "remote:workspace-remove": { request: { readonly id: string }; response: RemoteClientResult };
  /** 远程主机：审计日志（两端）。 */
  "remote:audit-list": {
    request: undefined;
    response: { readonly entries: readonly RemoteAuditEntryView[] };
  };
  "remote:audit-clear": { request: undefined; response: { readonly ok: boolean } };
  /** 云服务器中转：配置、核对服务器指纹、生成服务器设置脚本。 */
  "remote:relay-view": { request: undefined; response: RemoteRelayView };
  "remote:relay-set": {
    request: {
      readonly host: string;
      readonly port: number;
      readonly user: string;
      readonly publish: boolean;
      readonly listenPort: number;
    };
    response: RemoteRelayResult;
  };
  "remote:relay-probe": {
    request: undefined;
    response: {
      readonly ok: boolean;
      readonly error?: string;
      readonly hostKey?: string;
      readonly fingerprint?: string;
    };
  };
  "remote:relay-trust": { request: { readonly hostKey: string }; response: RemoteRelayResult };
  "remote:relay-script": { request: undefined; response: { readonly script: string } };
  /** 远程会话的沙盒：状态、安装（弹一次 UAC）。 */
  "remote:sandbox-status": { request: undefined; response: RemoteSandboxStatusView };
  "remote:sandbox-install": {
    request: undefined;
    response: {
      readonly ok: boolean;
      readonly cancelled?: boolean;
      readonly error?: string;
      readonly status: RemoteSandboxStatusView;
    };
  };
  /** 远程会话（B 端看、接管、停止）。 */
  "remote:host-sessions": {
    request: { readonly after: number };
    response: {
      readonly sessions: readonly RemoteHostSessionView[];
      readonly events: readonly RemoteSessionEventView[];
    };
  };
  "remote:host-session-manual": {
    request: { readonly sessionId: string; readonly manual: boolean };
    response: { readonly ok: boolean; readonly error?: string };
  };
  "remote:host-session-run": {
    request: { readonly sessionId: string; readonly command: string };
    response: { readonly ok: boolean; readonly error?: string };
  };
  "remote:host-session-interrupt": {
    request: { readonly sessionId: string };
    response: { readonly ok: boolean; readonly error?: string };
  };
  /** 远程会话（A 端看某个远程工作区、自己敲命令、停止）。 */
  "remote:client-session": {
    request: { readonly workspaceId: string; readonly after: number };
    response: RemoteClientSessionView;
  };
  "remote:client-session-run": {
    request: { readonly workspaceId: string; readonly command: string };
    response: { readonly ok: boolean; readonly error?: string };
  };
  "remote:client-session-interrupt": {
    /** expectStartedAt：停之前看到的那条 AI 命令什么时候起的；现在跑的不是它就不停（§15.2）。 */
    request: { readonly workspaceId: string; readonly expectStartedAt?: number };
    response: { readonly ok: boolean; readonly error?: string };
  };
  /** 停之前先看停的是谁的（§15.2）：AI 起的写清楚哪个执行者、哪个任务、多久以前起的。 */
  "remote:client-interrupt-preview": {
    request: { readonly workspaceId: string };
    response: {
      readonly ai?: {
        readonly windowTitle: string;
        readonly command: string;
        readonly startedAt: number;
        readonly taskTitle?: string;
      };
      /** 查不出来（出错了）：界面当可能是 AI 的，先警告再停。 */
      readonly unknown?: true;
    };
  };
  /** 七-2 §4.5：B 的主人开、关给一台电脑的开关；点「不开」清掉它的请求。 */
  "remote:peer-switch": {
    request: { readonly deviceId: string; readonly name: RemoteSwitchKind; readonly on: boolean };
    response: RemoteHostResult;
  };
  "remote:peer-switch-dismiss": {
    request: { readonly deviceId: string; readonly name: RemoteSwitchKind };
    response: RemoteHostResult;
  };
  /** A 端：请对方的主人打开开关（进对方的远程面板，不弹窗）。 */
  "remote:switch-request": {
    request: { readonly deviceId: string; readonly name: RemoteSwitchKind };
    response: { readonly ok: boolean; readonly error?: string; readonly already?: boolean };
  };
  /** 七-2 §8.3：传输一栏。transfers 是本机发起的，inbox 是别的电脑传进本机收件区的。 */
  "remote:transfers": {
    request: undefined;
    response: {
      readonly transfers: readonly RemoteTransferView[];
      readonly inbox: readonly RemoteInboxView[];
    };
  };
  "remote:transfer-cancel": {
    request: { readonly id: string };
    response: { readonly ok: boolean; readonly error?: string };
  };
  "remote:transfer-retry": {
    request: { readonly id: string };
    response: { readonly ok: boolean; readonly error?: string };
  };
  /** 七-2 §15.2：关窗口之前，这个执行者在别的电脑上还有什么在跑。 */
  "remote:window-busy": {
    request: { readonly projectId: string; readonly windowId: string };
    response: {
      readonly items: readonly {
        readonly what: string;
        readonly deviceName: string;
        readonly startedAt: number;
        readonly taskTitle?: string;
      }[];
    };
  };
  /** 人确认关窗口：它在别的电脑上跑着的停掉、任务转给用户定。 */
  "remote:window-closing": {
    request: { readonly projectId: string; readonly windowId: string };
    response: { readonly ok: boolean; readonly error?: string };
  };
  /** 七-2 §9.2：B 的主人给开放项目登记做法。templates 是现成的模板。 */
  "remote:recipes": {
    request: { readonly projectId: string };
    response: {
      readonly recipes: readonly RemoteRecipeView[];
      readonly runs: readonly RemoteRecipeRunView[];
      readonly templates: readonly (Omit<RemoteRecipeView, "id"> & { readonly template: string })[];
    };
  };
  "remote:recipe-save": {
    request: { readonly projectId: string; readonly recipe: RemoteRecipeView };
    response: { readonly ok: boolean; readonly error?: string };
  };
  "remote:recipe-delete": {
    request: { readonly projectId: string; readonly id: string };
    response: { readonly ok: boolean; readonly error?: string };
  };
  /** 碰了保护的目录以后，B 的主人看过了：这个做法能再用。 */
  "remote:recipe-reviewed": {
    request: { readonly projectId: string; readonly id: string };
    response: { readonly ok: boolean; readonly error?: string };
  };
  "remote:recipe-stop": {
    request: { readonly runId: string };
    response: { readonly ok: boolean; readonly error?: string };
  };
  /** B 端：取消（清掉）收件区里的一次传输。 */
  "remote:inbox-cancel": {
    request: { readonly projectId: string; readonly id: string };
    response: { readonly ok: boolean; readonly error?: string };
  };
  /** T11.20：Claude 版本够不够、Windows 沙盒装没装。 */
  "claude-sandbox:status": { request: undefined; response: ClaudeSandboxStatusView };
  /** T11.20：`claude sandbox install`（界面先确认；会弹一次 UAC）。 */
  "claude-sandbox:install": { request: undefined; response: ClaudeSandboxCommandResult };
  /** T11.20：`claude sandbox uninstall --json`（界面先确认；会弹一次 UAC）。 */
  "claude-sandbox:uninstall": { request: undefined; response: ClaudeSandboxCommandResult };
  /**
   * T9.4b —— 推理强度可见档。非白名单返回空；opencode 读不到该模型 effort values 也返回空。
   */
  "runtimes:reasoning-effort-levels": {
    request: ReasoningEffortLevelsRequest;
    response: ReasoningEffortLevelsResponse;
  };
  /** 取密钥明文尾 4 位（§4.3 规则 3，UI 展示用；不足 4 位返回空串）。 */
  "secrets:masked-tail": { request: MaskedTailRequest; response: { readonly tail: string } };
  /** 读取全局设置（缺字段补出厂默认，§10.1）。 */
  "config:get": { request: undefined; response: GlobalConfig };
  /** 部分更新全局设置（浅合并），返回合并后的完整设置。 */
  "config:update": { request: UpdateConfigRequest; response: GlobalConfig };
  /** 列出全部 Agent Profile（§4.4）。工作台开窗口不再读取。 */
  "profiles:list": { request: undefined; response: readonly AgentProfile[] };
  /** 列出项目配置。文件为空时先写入默认配置。 */
  "configs:list": { request: undefined; response: readonly ProjectConfig[] };
  "configs:create": { request: { readonly draft: ProjectConfigDraft }; response: ProjectConfig };
  "configs:update": {
    request: { readonly id: ProjectConfigId; readonly draft: ProjectConfigDraft };
    response: ProjectConfig;
  };
  "configs:set-default": { request: { readonly id: ProjectConfigId }; response: ProjectConfig };
  "configs:delete": {
    request: { readonly id: ProjectConfigId; readonly newDefaultId?: ProjectConfigId };
    response: { readonly removed: true };
  };
  /** 新建 Profile（经 core 校验 provider/model/角色/权限）。 */
  "profiles:create": { request: CreateProfileRequest; response: AgentProfile };
  /** 整表单更新 Profile。 */
  "profiles:update": { request: UpdateProfileRequest; response: AgentProfile };
  /** 删除 Profile。 */
  "profiles:remove": { request: RemoveProfileRequest; response: { readonly removed: true } };
  /** 列出全部自定义角色（T8.4，§3.1 自定义角色）。 */
  "roles:list": { request: undefined; response: readonly CustomRole[] };
  /** 新建自定义角色（经 core 校验：名称/提示词非空、预设不出项目根、§7 清单不可关）。 */
  "roles:create": { request: CreateRoleRequest; response: CustomRole };
  /** 整表单更新自定义角色。 */
  "roles:update": { request: UpdateRoleRequest; response: CustomRole };
  /** 删除自定义角色（被 Profile 引用时拒删——先解绑再删）。 */
  "roles:remove": { request: RemoveRoleRequest; response: { readonly removed: true } };
  /** 列出当前项目的全部记忆条目（§11.6；含 active / candidate / archived）。 */
  "memory:list": { request: ProjectScopedRequest; response: readonly MemoryEntry[] };
  /** 通过候选（candidate → active，走 updateEntryStatus 迁移文件）。 */
  "memory:approve": { request: MemoryActionRequest; response: MemoryEntry };
  /** 拒绝候选（直接删除，§8.1）。 */
  "memory:reject": { request: MemoryActionRequest; response: { readonly removed: boolean } };
  /** 整条写回（编辑后通过：内容 + 状态一并保存）。 */
  "memory:update": { request: UpdateMemoryRequest; response: MemoryEntry };
  /**
   * 记忆混合检索（T8.7）：FTS/LIKE 关键词路 + 向量语义路 → RRF 融合。
   * 未配嵌入来源时向量路整条缺席、退化为纯关键词检索（§8.3.3 同款一等状态）。
   */
  "memory:search": { request: MemorySearchRequest; response: MemorySearchResponse };
  /** 做法固定下来：用户在记忆页新建一条，直接生效（可挂做法文档）。 */
  "memory:create": { request: CreateMemoryRequest; response: MemoryEntry };
  /** 管理者提议的时机修改（只列记忆还在的）。 */
  "memory:proposals": {
    request: ProjectScopedRequest;
    response: readonly MemoryProposalView[];
  };
  /** 采用或不用提议。entryIds 不给 = 全部。返回处理了几条。 */
  "memory:resolve-proposal": {
    request: ProjectScopedRequest & {
      readonly entryIds?: readonly string[];
      readonly accept: boolean;
    };
    response: { readonly resolved: number };
  };
  /** 读一份做法文档的全文（记忆页展开看）。读不到 text 为 null。 */
  "memory:playbook": {
    request: ProjectScopedRequest & { readonly path: string };
    response: { readonly text: string | null };
  };
  /** 记忆按时机送达：每条的违反次数和最近递出时间（记忆页的「重犯」「很久没用到」提示）。 */
  "memory:usage": {
    request: ProjectScopedRequest;
    response: Readonly<Record<string, MemoryUsageInfo>>;
  };
  /** 列出全部习惯条目（§8.2 共享记忆，全局；含 active / candidate / archived）。 */
  "habits:list": { request: undefined; response: readonly HabitEntry[] };
  /** 新建习惯（草稿校验后落盘；手写来源默认 active）。 */
  "habits:create": { request: CreateHabitRequest; response: HabitEntry };
  /** 整条更新习惯（编辑内容 / 重要度 / 分类）。 */
  "habits:update": { request: UpdateHabitRequest; response: HabitEntry };
  /** 通过习惯候选（candidate → active，来源二/三须经用户确认，§8.2.4）。 */
  "habits:approve": { request: HabitActionRequest; response: HabitEntry };
  /** 拒绝 / 删除习惯（直接删除）。 */
  "habits:reject": { request: HabitActionRequest; response: { readonly removed: boolean } };
  /** 单条启用 / 停用（保留条目但不参与 Prompt 组装，§8.2.4）。 */
  "habits:set-enabled": { request: SetHabitEnabledRequest; response: HabitEntry };
  /** 入库前查相近条目（§8.2.5 并排展示，用户选合并/替代/都保留）。 */
  "habits:check-conflicts": {
    request: CheckHabitConflictsRequest;
    response: readonly HabitConflict[];
  };
  /** 知识库总览（§8.3.6 来源管理：条目 + 文档数/块数 + 索引状态 + 嵌入能力）。 */
  "knowledge:list": { request: undefined; response: KnowledgeOverview };
  /** 打开文件 / 目录选择器（按支持的扩展名过滤），返回选定路径。 */
  "knowledge:pick-paths": {
    request: KnowledgePickPathsRequest;
    response: KnowledgePickPathsResult;
  };
  /** 导入文件 / 文件夹（解析 → 分块 → 索引 → 嵌入）；进度经 knowledge:import-progress 推送。 */
  "knowledge:import": { request: KnowledgeImportRequest; response: KnowledgeImportReport };
  /** 重建索引（重读原文件重跑整条管道）；进度与报告同导入。 */
  "knowledge:rebuild": { request: KnowledgeRebuildRequest; response: KnowledgeImportReport };
  /** 取消在飞的导入 / 重建；ok=false 表示没有该 importId 的在飞任务。 */
  "knowledge:cancel-import": {
    request: KnowledgeCancelImportRequest;
    response: { readonly ok: boolean };
  };
  /** 混合检索（§8.3.4 双路召回 RRF 融合 + 上下文扩展 + 四维过滤）。 */
  /** 手动新建条目 / 从会话收录：正文落 notes/ → 解析分块索引嵌入（§8.3.2）。 */
  "knowledge:create-entry": {
    request: KnowledgeCreateEntryRequest;
    response: KnowledgeCreateEntryResult;
  };
  "knowledge:search": { request: KnowledgeSearchRequest; response: KnowledgeSearchResponse };
  /** 移除来源（连带删除其块、FTS 与向量）。 */
  "knowledge:remove-entry": {
    request: KnowledgeRemoveEntryRequest;
    response: { readonly removed: boolean };
  };
  /** 导出选中条目为单个 Markdown 文件（含出处元数据）。 */
  "knowledge:export": { request: KnowledgeExportRequest; response: KnowledgeExportResult };
  /** 回执一份配置草案的用户裁决（T9.1 铁律 2：确认才落盘；可随手补填密钥）。 */
  "session:respond-config-draft": { request: RespondConfigDraftRequest; response: ConfigDraftAck };
  /** 仅冒烟模式注册：请求主进程向本窗口推送一条 smoke:event。 */
  "smoke:emit-event": { request: { readonly seq: number }; response: { readonly emitted: true } };
  /** 仅冒烟模式注册：上报渲染层检查结果，主进程据此决定退出码。 */
  "smoke:report": { request: SmokeReport; response: { readonly acknowledged: true } };
}

/**
 * 任务落定状态（T9.7 B 栏落定高亮）：done / failed / blocked 三态。
 * 事实源自 T9.10 起移到 @ff-pane/shared（storage 队列与 core 摘要拼装也要消费，
 * 而 packages 不依赖 apps 的契约层）。此处**只做类型再导出**：本文件在 preload 的
 * 依赖图上（preload → client.ts → contracts.ts），运行时再导出会给 sandbox preload
 * 产物引入 require("@ff-pane/shared")（externalizeDepsPlugin 外置后沙箱解析不了，
 * window.ffpane 桥整个失效）——运行时消费方（守卫 / 常量）直接 import @ff-pane/shared。
 */
export type { TaskSettledStatus } from "@ff-pane/shared";

/** 事件（main → renderer 推送）通道契约表。 */
export interface IpcEventContracts {
  /** 仅冒烟模式使用：验证订阅链路的回声事件。 */
  "smoke:event": { payload: { readonly seq: number; readonly emittedAt: number } };
  /** 主进程或界面进程内存超过警戒线（T11.0d），界面显示「建议重启」。 */
  "app:memory-warning": {
    payload: { readonly kind: "main" | "renderer"; readonly mb: number };
  };
  /** 软件里登录 Cursor 的进度（T11.18）。 */
  "cursor:login": { payload: CursorLoginEvent };
  /** 自配置工具草案事件（config-draft / config-draft-resolved 等）。 */
  "session:event": { payload: SessionStreamEvent };
  /** 知识库导入 / 重建进度（T6.5 / §8.3.2「导入进度」）。 */
  "knowledge:import-progress": { payload: KnowledgeImportProgressEvent };
  /** 终端批量输出（T10.1，约 8–16ms 合并一批）。 */
  "terminal:output": { payload: TerminalOutputEvent };
  /** 终端进程退出（T10.1）。 */
  "terminal:exit": { payload: TerminalExitEvent };
  /** 请渲染端立刻 flush 工作台布局防抖（T10.2' 退出前）。 */
  "workbench:flush-request": { payload: WorkbenchFlushRequestEvent };
  /** Codex 窗口认领到原生会话 id（T10.4'）。 */
  "workbench:session-claimed": { payload: WorkbenchSessionClaimedEvent };
  /** Codex 记号没对上（T10.15b）。 */
  "workbench:session-unidentified": { payload: WorkbenchSessionUnidentifiedEvent };
  /** 刷新本窗口当前对话的最后活动时间（T10.15b）。 */
  "workbench:conversation-touch": { payload: WorkbenchConversationTouchEvent };
  /** 待投递条数变化（T10.6'）。 */
  "workbench:role-notice": { payload: WorkbenchRoleNoticeEvent };
  "app:close-request": { payload: AppCloseRequestEvent };
  "workbench:deliver-pending": { payload: WorkbenchDeliverPendingEvent };
  /** 独立输入框排着的话变了。 */
  "composer:queue-changed": { payload: ComposerQueueView };
  "workbench:model-effort": { payload: WorkbenchModelEffortEvent };
  "workbench:child-window": { payload: WorkbenchChildWindowEvent };
  "workbench:terminal-replaced": { payload: WorkbenchTerminalReplacedEvent };
  "workbench:terminal-relaunching": { payload: WorkbenchTerminalRelaunchingEvent };
  "workbench:team-paused": { payload: WorkbenchTeamPausedEvent };
  "workbench:conversation-rotate": { payload: WorkbenchConversationRotateEvent };
  "workbench:quit-handoff": { payload: WorkbenchQuitHandoffEvent };
  "workbench:inbox-notice": { payload: WorkbenchInboxNoticeEvent };
  "workbench:open-panel": { payload: WorkbenchOpenPanelEvent };
  "workbench:canvas-changed": { payload: { readonly projectId: ProjectId } };
  /** 任务账本变了（画板左边的任务清单重新取）。 */
  "workbench:tasks-changed": { payload: { readonly projectId: ProjectId } };
  /** 画板待检查数（T11.0c）：画板一改就重算推过来。 */
  "workbench:canvas-pending": {
    payload: { readonly projectId: ProjectId; readonly pending: number };
  };
  "workbench:window-closed": { payload: WorkbenchWindowClosedEvent };
  "workbench:decision-requested": { payload: WorkbenchDecision };
  "workbench:online-changed": { payload: { readonly windowId: string; readonly online: boolean } };
  "workbench:decision-resolved": {
    payload: { readonly id: string; readonly projectId: ProjectId };
  };
  "workbench:manager-grant": { payload: WorkbenchManagerGrantEvent };
  "workbench:config-draft": { payload: WorkbenchConfigDraftEvent };
  "workbench:config-draft-resolved": { payload: WorkbenchConfigDraftResolvedEvent };
}

export type InvokeChannel = keyof IpcInvokeContracts;
export type InvokeRequest<K extends InvokeChannel> = IpcInvokeContracts[K]["request"];
export type InvokeResponse<K extends InvokeChannel> = IpcInvokeContracts[K]["response"];

export type EventChannel = keyof IpcEventContracts;
export type EventPayload<K extends EventChannel> = IpcEventContracts[K]["payload"];

/** 通道命名规则：<域>:<动作>，全小写 kebab-case。 */
export const CHANNEL_NAME_PATTERN = /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/;

export function isValidChannelName(name: string): boolean {
  return CHANNEL_NAME_PATTERN.test(name);
}

/** invoke 通道运行时允许清单（preload 据此拦截契约之外的通道调用）。 */
export const INVOKE_CHANNELS = [
  "app:get-info",
  "app:get-locale",
  "app:set-menu-language",
  "app:close-respond",
  "app:ping",
  "diagnostics:check-sqlite",
  "diagnostics:check-pty",
  "dialog:pick-directory",
  "dialog:pick-file",
  "local-embedding:status",
  "projects:set-sandbox-network-domains",
  "projects:set-sandbox-outside-commands",
  "projects:set-skills",
  "skills:list",
  "skills:import",
  "skills:set-display-name",
  "skills:set-applies-to",
  "skills:remove",
  "skills:open-dir",
  "terminal:create",
  "terminal:write",
  "terminal:composing",
  "terminal:resize",
  "terminal:kill",
  "terminal:list",
  "terminal:get-replay",
  "terminal:attach",
  "terminal:ack",
  "workbench:get-layouts",
  "workbench:save-layout",
  "workbench:flush-ack",
  "workbench:launch-cli",
  "workbench:set-role",
  "workbench:set-permission",
  "workbench:deliver-now",
  "workbench:deliver-cancel",
  "composer:send",
  "composer:queue",
  "composer:queue-action",
  "composer:save-image",
  "workbench:model-effort-settled",
  "workbench:model-effort-confirm",
  "workbench:list-role-manuals",
  "workbench:save-role-manual",
  "workbench:reset-role-manual",
  "workbench:inbox-badges",
  "workbench:quit-handoff-skip",
  "workbench:runtime-status",
  "workbench:list-decisions",
  "workbench:set-online",
  "workbench:answer-decision",
  "workbench:list-briefs",
  "workbench:read-brief",
  "workbench:read-threads",
  "workbench:open-ffpane",
  "workbench:panel-activity",
  "workbench:get-canvas",
  "workbench:get-canvas-pending",
  "workbench:get-task-board",
  "workbench:get-task-detail",
  "workbench:set-task-priority",
  "workbench:memory-created",
  "workbench:canvas-edit",
  "workbench:save-canvas-marked",
  "workbench:remove-canvas-image",
  "workbench:respond-config-draft",
  "projects:list",
  "projects:summary",
  "projects:create",
  "projects:remove",
  "projects:restore",
  "projects:set-outside-write-dirs",
  "projects:get-settings",
  "projects:update-settings",
  "providers:list",
  "providers:create",
  "providers:update",
  "providers:remove",
  "providers:test-connection",
  "providers:fetch-models",
  "providers:probe-cli-login",
  "providers:list-local-models",
  "cursor:status",
  "claude-sandbox:status",
  "claude-sandbox:install",
  "claude-sandbox:uninstall",
  "cursor:login-start",
  "cursor:login-cancel",
  "cursor:login-open",
  "cursor:logout",
  "cursor:update",
  "cursor:install",
  "gemini:status",
  "gemini:install",
  "agy-plugin:status",
  "agy-plugin:install",
  "agy-plugin:uninstall",
  "external-links:list",
  "external-links:set-path",
  "external-links:clear-path",
  "external-links:set-allow-tasks",
  "external-links:task-summary",
  "external-links:egress-list",
  "external-links:egress-clear",
  "external-links:plugin-status",
  "external-links:plugin-install",
  "external-links:plugin-uninstall",
  "remote:host-view",
  "remote:set-name",
  "remote:set-enabled",
  "remote:set-port",
  "remote:set-public",
  "remote:unblock-source",
  "remote:share-set",
  "remote:share-remove",
  "remote:pairing-create",
  "remote:pairing-cancel",
  "remote:peer-remove",
  "remote:peer-set-projects",
  "remote:peer-pause",
  "remote:peer-disconnect",
  "remote:client-view",
  "remote:refresh",
  "remote:discover",
  "remote:probe",
  "remote:pair",
  "remote:device-remove",
  "remote:device-reconnect",
  "remote:device-reroute",
  "remote:desktop-open",
  "remote:desktop-input-log",
  "remote:desktop-permissions",
  "remote:desktop-permission-open",
  "remote:records-view",
  "remote:records-has",
  "remote:records-note",
  "remote:workspace-add",
  "remote:workspace-remove",
  "remote:audit-list",
  "remote:audit-clear",
  "remote:relay-view",
  "remote:relay-set",
  "remote:relay-probe",
  "remote:relay-trust",
  "remote:relay-script",
  "remote:sandbox-status",
  "remote:sandbox-install",
  "remote:host-sessions",
  "remote:host-session-manual",
  "remote:host-session-run",
  "remote:host-session-interrupt",
  "remote:client-session",
  "remote:client-session-run",
  "remote:client-session-interrupt",
  "remote:client-interrupt-preview",
  "remote:peer-switch",
  "remote:peer-switch-dismiss",
  "remote:switch-request",
  "remote:transfers",
  "remote:transfer-cancel",
  "remote:transfer-retry",
  "remote:inbox-cancel",
  "remote:recipes",
  "remote:window-busy",
  "remote:window-closing",
  "remote:recipe-save",
  "remote:recipe-delete",
  "remote:recipe-reviewed",
  "remote:recipe-stop",
  "runtimes:reasoning-effort-levels",
  "secrets:masked-tail",
  "config:get",
  "config:update",
  "profiles:list",
  "configs:list",
  "configs:create",
  "configs:update",
  "configs:set-default",
  "configs:delete",
  "profiles:create",
  "profiles:update",
  "profiles:remove",
  "roles:list",
  "roles:create",
  "roles:update",
  "roles:remove",
  "memory:list",
  "memory:approve",
  "memory:reject",
  "memory:update",
  "memory:search",
  "memory:usage",
  "memory:create",
  "memory:playbook",
  "memory:proposals",
  "memory:resolve-proposal",
  "habits:list",
  "habits:create",
  "habits:update",
  "habits:approve",
  "habits:reject",
  "habits:set-enabled",
  "habits:check-conflicts",
  "knowledge:list",
  "knowledge:pick-paths",
  "knowledge:import",
  "knowledge:rebuild",
  "knowledge:cancel-import",
  "knowledge:create-entry",
  "knowledge:search",
  "knowledge:remove-entry",
  "knowledge:export",
  "session:respond-config-draft",
  "smoke:emit-event",
  "smoke:report",
] as const satisfies readonly InvokeChannel[];

/** 事件通道运行时允许清单。 */
export const EVENT_CHANNELS = [
  "smoke:event",
  "app:memory-warning",
  "app:close-request",
  "cursor:login",
  "session:event",
  "knowledge:import-progress",
  "terminal:output",
  "terminal:exit",
  "workbench:flush-request",
  "workbench:session-claimed",
  "workbench:session-unidentified",
  "workbench:conversation-touch",
  "workbench:role-notice",
  "workbench:deliver-pending",
  "composer:queue-changed",
  "workbench:model-effort",
  "workbench:child-window",
  "workbench:terminal-replaced",
  "workbench:terminal-relaunching",
  "workbench:team-paused",
  "workbench:conversation-rotate",
  "workbench:quit-handoff",
  "workbench:inbox-notice",
  "workbench:open-panel",
  "workbench:canvas-changed",
  "workbench:tasks-changed",
  "workbench:canvas-pending",
  "workbench:window-closed",
  "workbench:decision-requested",
  "workbench:online-changed",
  "workbench:decision-resolved",
  "workbench:manager-grant",
  "workbench:config-draft",
  "workbench:config-draft-resolved",
] as const satisfies readonly EventChannel[];

type AssertNever<T extends never> = T;

/** 编译期完整性断言：契约表新增通道而未登记到运行时清单时，此处实例化失败报错。 */
export type _AssertInvokeChannelsComplete = AssertNever<
  Exclude<InvokeChannel, (typeof INVOKE_CHANNELS)[number]>
>;
/** 编译期完整性断言：事件契约与运行时清单保持一致。 */
export type _AssertEventChannelsComplete = AssertNever<
  Exclude<EventChannel, (typeof EVENT_CHANNELS)[number]>
>;
