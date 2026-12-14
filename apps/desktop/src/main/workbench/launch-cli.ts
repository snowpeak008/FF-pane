/**
 * 工作台 CLI 窗口启动器（T10.4）：在 PTY 中直接跑 Claude Code / Codex / Grok / Cursor。
 * 密钥只经 env；renderer 不得传入 args/env/可执行路径。
 * Windows：解析 npm shim 真实目标，参数数组直启，绕开 cmd.exe。
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  buildAgentEnv,
  buildCodexMcpOverrides,
  type McpStdioServerSpec,
  resolveDirectCliTarget,
  resolveHookNodeExecutable,
} from "@ff-pane/adapters";
import {
  cursorEnvPlaceholder,
  FF_PANE_WB_PIPE_ENV,
  FF_PANE_WINDOW_TOKEN_ENV,
  injectTokenIntoMcpServers,
  type WindowTokenRegistry,
} from "@ff-pane/core";
import {
  DEFAULT_CONFIG_TOOL_SERVER_NAME,
  DEFAULT_KNOWLEDGE_TOOL_SERVER_NAME,
  DEFAULT_WORKBENCH_ROLE,
  isWorkbenchRole,
  type ProjectId,
  resolveDispatchedReasoningEffort,
  type WorkbenchPermissionLevel,
  type WorkbenchRole,
  workbenchKindToInjectionCli,
  workbenchKindToRuntime,
} from "@ff-pane/shared";
import { ENV_CONFIG_CALLER_ROLE } from "../../mcp/config-tool";
import type { WindowSkillsReport } from "../../shared-ipc/contracts";
import {
  CONFIG_MCP_SCRIPT,
  ENV_CONFIG_AUDIT,
  ENV_CONFIG_CONFIGS,
  ENV_CONFIG_MAILBOX,
  ENV_CONFIG_PROVIDERS,
} from "../session/config-tool";
import { resolveRuntimeConfigOverrides, resolveRuntimeEnv } from "../session/env";
import { createKnowledgeAuditPath, resolveKnowledgeMcpServer } from "../session/knowledge-tool";
import type { PtyManager } from "../terminal/manager";
import type { TerminalRecord } from "../terminal/types";
import { AGY_COMMAND, agyProcessEnv, agyProxyEnv, resolveAgyTarget } from "./agy-cli";
import {
  AGY_CONTEXT_FILE_ENV,
  writeAgyContextFile,
  writeAgyProjectHooks,
  writeAgyProjectMcpConfig,
} from "./agy-hook-config";
import { agyPluginNote, withAgyPluginNote } from "./agy-plugin-note";
import type { WorkbenchAuthRegistry } from "./auth-registry";
import { CLAUDE_NO_ASK_SETTINGS, claudeNoAskAllowedTools } from "./claude-no-ask";
import {
  buildClaudeProviderSettings,
  CLAUDE_KEY_ENV,
  claudeKeyHelperCommand,
  readClaudeSettingsEnvNames,
} from "./claude-provider-settings";
import {
  CLAUDE_SANDBOX_COMMAND_TOOLS,
  CLAUDE_SANDBOX_GATE_ENV,
  type ClaudeSandboxCheck,
  claudeSandboxSettings,
  needsClaudeSandboxGate,
  usesClaudeSandbox,
} from "./claude-sandbox";
import {
  assertSecretAbsent,
  assertTokenAbsent,
  buildInteractiveAgyArgs,
  buildInteractiveClaudeArgs,
  buildInteractiveCodexArgs,
  buildInteractiveCursorArgs,
  buildInteractiveGrokArgs,
  CLAUDE_INTERACTIVE_COMMAND,
  CODEX_INTERACTIVE_COMMAND,
  GROK_INTERACTIVE_COMMAND,
} from "./cli-args";
import type { CodexSessionClaimer } from "./codex-claim";
import { CODEX_AUTO_COMPACT_TOKEN_KEY, resolveManagerCompact } from "./compact-launch";
import {
  CURSOR_AGENT_COMMAND,
  type CursorCliTarget,
  cursorProcessEnv,
  cursorProxyEnv,
  resolveCursorCliTarget,
} from "./cursor-cli";
import {
  CURSOR_CONTEXT_FILE_ENV,
  cursorProjectDir,
  writeCursorContextFile,
  writeCursorPlugin,
  writeCursorProjectHooks,
  writeCursorProjectMcpAllow,
} from "./cursor-hook-config";
import { electronNodeShim } from "./electron-node";
import {
  bundledGrokHookPath,
  resolveGrokHookCommand,
  writeGrokWorkbenchHookFile,
} from "./grok-hook-config";
import { writeGrokProjectMcpConfig } from "./grok-mcp-config";
import {
  codexMidTurnHookConfig,
  prepareWindowHooks,
  releaseWindowHooks,
  resolveWorkbenchHookScriptPath,
  windowHookDir,
} from "./hook-launch";
import { CLEAR_INPUT_KEYS, CODEX_SUBMIT_DELAY_MS, type IdleDeliverQueue } from "./idle-deliver";
import { createWindowLaunchGate } from "./launch-gate";
import {
  buildWorkbenchClaudeHttpEntry,
  buildWorkbenchCodexHttpOverrides,
  buildWorkbenchMcpSpec,
  WORKBENCH_MCP_SERVER_NAME,
} from "./mcp-server-spec";
import {
  type WorkbenchMcpTempFile,
  WorkbenchMcpTempRegistry,
  writeWorkbenchClaudeMcpFile,
} from "./mcp-temp";
import { workbenchMcpTransportFor } from "./mcp-transport";
import type { LaunchCliRoute } from "./resolve-config";
import { subagentPolicyFor } from "./role-tool-policy";
import {
  claudeWriteRoots,
  cleanOutsideDirs,
  codexWritableRootsOverride,
  PERMISSION_LEVEL_ENV,
  READ_ROOTS_ENV,
  WRITE_ROOTS_ENV,
} from "./write-roots";

/** initialPrompt IPC 上限（字节按 UTF-16 码元计；更长内容走 T10.7 briefs）。 */
export const MAX_INITIAL_PROMPT_CHARS = 32 * 1024;

export class WorkbenchCliLaunchError extends Error {
  readonly code:
    | "profile-not-found"
    | "route-missing"
    | "provider-not-found"
    | "unsupported-runtime"
    | "cli-missing"
    | "cli-unresolvable"
    | "ipc-rejected"
    | "limit"
    | "invalid"
    | "prompt-too-long"
    | "sandbox-unavailable";

  constructor(code: WorkbenchCliLaunchError["code"], message: string) {
    super(message);
    this.name = "WorkbenchCliLaunchError";
    this.code = code;
  }
}

export interface LaunchCliWindowInput {
  readonly windowId: string;
  readonly projectId: ProjectId;
  readonly projectRoot: string;
  readonly kind: "claude" | "codex" | "grok" | "deepseek" | "cursor" | "gemini";
  /** 已按项目配置解析好的这一路。本机登录不带 providerId。 */
  readonly route: LaunchCliRoute;
  readonly cols: number;
  readonly rows: number;
  readonly cwd?: string;
  readonly initialPrompt?: string;
  /** true = 续接（Claude 用 nativeSessionId；Codex 有 id 用 id，否则打开选择器）。 */
  readonly resume?: boolean;
  /** 渲染端已保存的原生会话 id（续接时传入）。 */
  readonly nativeSessionId?: string;
  /** T10.5：窗口权限等级（缺省 edit）。 */
  readonly permission?: WorkbenchPermissionLevel;
  /** T10.6：窗口角色。登记表已有角色时以登记表为准。 */
  readonly role?: WorkbenchRole;
  /**
   * 记在这个窗口上的压缩比例。只有角色是管理者且比例在 50–90 时才传给这一次进程。
   * 不写用户配置文件。
   */
  readonly compactPercent?: number;
}

export interface LaunchCliWindowResult {
  readonly terminal: TerminalRecord;
  readonly kind: "claude" | "codex" | "grok" | "deepseek" | "cursor" | "gemini";
  readonly nativeSessionId?: string;
  /** Codex：已开始后台认领会话 id。 */
  readonly claimingSession?: boolean;
  /** Codex 续接且无 id：已打开 resume 选择器。 */
  readonly resumePicker?: boolean;
  readonly configName: string;
  readonly connectionMode: "local_cli" | "relay";
  readonly providerName?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly command: string;
  readonly args: readonly string[];
  /** T10.5'：实际生效权限（可能被祖先封顶）。 */
  readonly effectivePermission: WorkbenchPermissionLevel;
  /** T10.5'：请求权限高于祖先上限时为 true。 */
  readonly permissionCapped: boolean;
  /** 装上了 node 直启的回合信号时为 auto；否则投递一直要手动确认。 */
  readonly turnSignal: "auto" | "manual";
  /** T11.9：这次挂了哪些技能、跳过了哪些。没有接技能时缺省。 */
  readonly skills?: WindowSkillsReport;
}

export interface LaunchCliWindowDeps {
  readonly manager: PtyManager;
  /** agy 的 ffpane 工具插件是否已添加且可用；没接或查不出来就不写相关说明。 */
  readonly agyPluginInstalled?: () => Promise<boolean | undefined>;
  readonly getProvider: (id: string) => Promise<
    | {
        readonly id: string;
        readonly name: string;
        readonly templateId: string;
        readonly baseUrl?: string;
        readonly apiKeyRef?: string;
        readonly defaultModelId?: string;
        readonly extraEnv?: Readonly<Record<string, string>>;
        readonly options?: Readonly<Record<string, string>>;
      }
    | undefined
  >;
  readonly revealSecret: (ref: string) => Promise<string | undefined>;
  readonly getMaxWorkbenchWindows: () => number | Promise<number>;
  readonly isKnowledgeToolEnabled: (projectRoot: string) => Promise<boolean>;
  /** 项目自配置开关。缺省当关。文件是否写入自配置工具只看这个开关。 */
  readonly isConfigToolEnabled?: (projectRoot: string) => Promise<boolean>;
  /** Tony 在项目卡片里填的项目外可写目录（T11.8）。缺省没有。 */
  readonly outsideWriteDirs?: (projectRoot: string) => Promise<readonly string[]>;
  /** T11.20：项目卡片里给 Claude 沙盒多加的域名（默认名单之外）。缺省没有。 */
  readonly sandboxNetworkDomains?: (projectRoot: string) => Promise<readonly string[]>;
  /**
   * 窗口不弹确认（2026-12-12）：FF-pane 自己给窗口挂的、要能读的项目外目录（技能库、技能和手册的挂载目录）。
   * Claude 拼成 `Read(...)` 放行，agy 的钩子按它放行读。缺省没有。
   */
  readonly extraReadDirs?: () => readonly string[];
  /**
   * T11.20：开可改可跑命令的 Claude 窗口前查 Claude 版本和沙盒装没装。缺省不查
   * （单测、e2e 的假 CLI；真开窗由 handlers 接上 claude-sandbox-probe）。
   */
  readonly checkClaudeSandbox?: (target: {
    readonly file: string;
    readonly args: readonly string[];
  }) => Promise<ClaudeSandboxCheck>;
  /**
   * T11.9：按项目启用的技能给这个窗口准备挂载。Claude 返回插件目录，Codex / Grok 返回要追加到说明里的技能清单。
   * 缺省不挂技能。出错时由实现自己兜住，不让开窗失败。
   */
  /** T11.6：按需手册。Claude 走插件目录，其余把清单接在说明后面；没有就不挂。 */
  readonly resolveManualMounts?: (input: {
    readonly windowId: string;
    readonly role: WorkbenchRole;
    readonly runtime: "claude-code" | "codex" | "grok" | "cursor" | "agy";
  }) => Promise<{
    readonly claudePluginDir?: string;
    readonly index?: string;
  }>;
  readonly resolveSkillMounts?: (input: {
    readonly windowId: string;
    readonly projectRoot: string;
    readonly runtime: "claude-code" | "codex" | "grok" | "cursor" | "agy";
  }) => Promise<{
    readonly claudePluginDir?: string;
    readonly instructions?: string;
    readonly report: WindowSkillsReport;
  }>;
  /** 开窗失败时拆掉刚准备的技能挂载。 */
  readonly releaseSkillMounts?: (windowId: string) => Promise<void>;
  readonly getKnowledgeToolSettings: () => Promise<
    | {
        readonly command?: string;
        readonly args?: readonly string[];
        readonly env?: Readonly<Record<string, string>>;
        readonly serverName?: string;
      }
    | undefined
  >;
  readonly indexDbFile: string;
  readonly moduleDir: string;
  readonly mcpRegistry: WorkbenchMcpTempRegistry;
  readonly clampMax: (value: unknown) => number;
  readonly limitErrorPrefix: string;
  readonly codexClaimer?: CodexSessionClaimer;
  readonly onCodexSessionClaimed?: (windowId: string, nativeSessionId: string) => void;
  /** 记号没对上或等到超时。调用方标编号未识别，不静默接最近一条。 */
  readonly onCodexSessionUnidentified?: (windowId: string) => void;
  readonly now?: () => number;
  /** T10.5：窗口身份令牌注册表。 */
  readonly tokenRegistry: WindowTokenRegistry;
  /** T10.5'：权威权限树（封顶）；缺省则按请求权限启动。 */
  readonly authRegistry?: WorkbenchAuthRegistry;
  /**
   * T10.6：按角色合成系统提示。
   * Claude 返回临时文件路径；Codex 返回要追加的 developer_instructions 正文。
   */
  readonly loadRoleInjection?: (input: {
    readonly windowId: string;
    /** 窗口所在项目（远程工作区说明要用）。 */
    readonly projectId?: string;
    readonly role: WorkbenchRole;
    readonly runtime: "claude-code" | "codex" | "grok" | "cursor" | "agy";
    /** 可改可跑档要告诉它沙盒外能跑的程序。 */
    readonly permission?: WorkbenchPermissionLevel;
  }) => Promise<{
    readonly claudePromptFile?: string;
    readonly developerInstructions?: string;
    readonly grokRules?: string;
  }>;
  /**
   * 自配置 MCP。只在管理者且项目开关打开时返回服务器；否则返回空对象。
   * 缺省表示这次启动不挂。
   */
  readonly resolveConfigTool?: (input: {
    readonly windowId: string;
    readonly projectRoot: string;
    readonly role: WorkbenchRole;
  }) => Promise<Readonly<Record<string, McpStdioServerSpec>>>;
  /** 控制通道管道名。写入 CLI 环境 FF_PANE_WB_PIPE，不进 argv。 */
  readonly controlPipe?: string;
  /**
   * T11.19：主进程里共用的工作台 MCP HTTP 服务地址。缺省（服务没起来）时全部走 stdio 小进程；
   * 有地址时按 `mcp-transport.ts` 的表决定每种运行时用哪种。
   */
  readonly workbenchMcpUrl?: string;
  /** 启动成功后登记空闲投递会话（无 initialPrompt 仍保持未知，直到 hook）。 */
  readonly idleQueue?: IdleDeliverQueue;
  /** PTY 已起来、权威表已写回之后。用来恢复管理权，失败不得当成启动失败。 */
  readonly onWindowLaunched?: (windowId: string) => Promise<void> | void;
  /** 观察型 hook 脚本。缺省按打包态选 resources 或 moduleDir 下的 workbench-hook.mjs。 */
  readonly hookScriptPath?: string;
  readonly isPackaged?: boolean;
  readonly resourcesPath?: string;
  /** 开发态钩子 exe 放在 appPath/resources。打包后走 resourcesPath。 */
  readonly appPath?: string;
  /**
   * 测试注入的 Grok 钩子程序。路径有空格时不装钩子。
   * 缺省用随包的 ffpane-grok-hook.exe。
   */
  readonly grokHookExe?: string;
  /** 安装目录有空格时，把钩子程序复制到这里（不写 ~/.grok）。 */
  readonly localAppData?: string;
}

export { WorkbenchMcpTempRegistry };

/** IPC：拒绝 renderer 传入 args/env/可执行路径/父级等危险字段；校验 initialPrompt 长度。 */
export function assertLaunchCliIpcSafe(request: object): void {
  const raw = request as Record<string, unknown>;
  for (const key of [
    "args",
    "env",
    "shell",
    "executable",
    "command",
    "file",
    "path",
    "parentWindowId",
    "openedBy",
  ] as const) {
    if (raw[key] !== undefined) {
      throw new WorkbenchCliLaunchError(
        "ipc-rejected",
        `workbench:launch-cli rejects field "${key}" from renderer`,
      );
    }
  }
  const prompt = raw["initialPrompt"];
  if (typeof prompt === "string" && prompt.length > MAX_INITIAL_PROMPT_CHARS) {
    throw new WorkbenchCliLaunchError(
      "prompt-too-long",
      `initialPrompt exceeds ${MAX_INITIAL_PROMPT_CHARS} characters`,
    );
  }
}

function resolveCliCommand(runtime: "claude-code" | "codex" | "grok" | "cursor" | "agy"): string {
  if (runtime === "claude-code") {
    return CLAUDE_INTERACTIVE_COMMAND;
  }
  if (runtime === "grok") {
    return GROK_INTERACTIVE_COMMAND;
  }
  if (runtime === "cursor") {
    return CURSOR_AGENT_COMMAND;
  }
  if (runtime === "agy") {
    return AGY_COMMAND;
  }
  return CODEX_INTERACTIVE_COMMAND;
}

/**
 * 自配置 MCP 写进 CLI 读的配置文件时（Grok、Cursor）：信箱等路径只写占位符，真实值放进 CLI 进程环境，
 * 由 CLI 启动工具时展开。项目开关没开就不挂。返回要写文件的服务器表和要补的进程环境。
 */
function configToolForFile(input: {
  readonly mcpServers: Readonly<Record<string, McpStdioServerSpec>>;
  readonly configEnabled: boolean;
  readonly role: WorkbenchRole;
  readonly moduleDir: string;
  readonly placeholder: (name: string) => string;
}): {
  readonly servers: Record<string, McpStdioServerSpec>;
  readonly env: Record<string, string>;
} {
  const attachedConfig = input.mcpServers[DEFAULT_CONFIG_TOOL_SERVER_NAME];
  const servers: Record<string, McpStdioServerSpec> = {};
  for (const [name, spec] of Object.entries(input.mcpServers)) {
    if (name !== DEFAULT_CONFIG_TOOL_SERVER_NAME) {
      servers[name] = spec;
    }
  }
  const env: Record<string, string> = {};
  if (!input.configEnabled) {
    return { servers, env };
  }
  servers[DEFAULT_CONFIG_TOOL_SERVER_NAME] = {
    command: attachedConfig?.command ?? process.execPath,
    args: attachedConfig?.args ?? [join(input.moduleDir, CONFIG_MCP_SCRIPT)],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      [ENV_CONFIG_MAILBOX]: input.placeholder(ENV_CONFIG_MAILBOX),
      [ENV_CONFIG_PROVIDERS]: input.placeholder(ENV_CONFIG_PROVIDERS),
      [ENV_CONFIG_CONFIGS]: input.placeholder(ENV_CONFIG_CONFIGS),
      [ENV_CONFIG_AUDIT]: input.placeholder(ENV_CONFIG_AUDIT),
      [ENV_CONFIG_CALLER_ROLE]: input.placeholder(ENV_CONFIG_CALLER_ROLE),
    },
  };
  env[ENV_CONFIG_CALLER_ROLE] = input.role;
  if (attachedConfig?.env !== undefined) {
    for (const key of [
      ENV_CONFIG_MAILBOX,
      ENV_CONFIG_PROVIDERS,
      ENV_CONFIG_CONFIGS,
      ENV_CONFIG_AUDIT,
    ]) {
      const value = attachedConfig.env[key];
      if (value !== undefined && value.trim() !== "") {
        env[key] = value;
      }
    }
  }
  return { servers, env };
}

async function resolveKnowledgeServers(
  deps: LaunchCliWindowDeps,
  projectRoot: string,
): Promise<Readonly<Record<string, McpStdioServerSpec>>> {
  if (!(await deps.isKnowledgeToolEnabled(projectRoot))) {
    return {};
  }
  try {
    const auditPath = await createKnowledgeAuditPath();
    const settings = await deps.getKnowledgeToolSettings();
    const { serverName, spec } = resolveKnowledgeMcpServer({
      moduleDir: deps.moduleDir,
      indexDbFile: deps.indexDbFile,
      auditPath,
      ...(settings !== undefined ? { settings } : {}),
    });
    return { [serverName]: spec };
  } catch {
    return {};
  }
}

const cliLaunchGate = createWindowLaunchGate();

/**
 * 组装并启动 CLI 窗口。返回的 args 可供单测快照；密钥不在其中。
 * 同一 windowId 已有启动在飞时，后来的调用复用那一次，不再开第二个 PTY。
 */

/**
 * Codex 在 Windows 上用自带的 PowerShell 5.1 跑命令，`Get-Content` 读没有 BOM 的 UTF-8 文件按 GBK 解，
 * 中文成乱码（2026-12-12 现场）。FF-pane 写的说明已加 BOM，别人写的（管理者用写文件工具写的）没有，所以再提醒一句。
 */
export const CODEX_WINDOWS_ENCODING_NOTE =
  "Windows 上用 PowerShell 读文本文件时一律加 `-Encoding UTF8`（例如 `Get-Content -Raw -Encoding UTF8 <文件>`）：不加的话中文按 GBK 解，会是乱码。读到乱码先换这个办法重读，别据此停工。";

export function withCodexEncodingNote(
  text: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") {
    return text;
  }
  return text === undefined || text.trim() === ""
    ? CODEX_WINDOWS_ENCODING_NOTE
    : `${text.trimEnd()}

${CODEX_WINDOWS_ENCODING_NOTE}`;
}

export function launchCliWindow(
  input: LaunchCliWindowInput,
  deps: LaunchCliWindowDeps,
): Promise<LaunchCliWindowResult> {
  return cliLaunchGate.run(input.windowId, () => launchCliWindowBody(input, deps));
}

async function launchCliWindowBody(
  input: LaunchCliWindowInput,
  deps: LaunchCliWindowDeps,
): Promise<LaunchCliWindowResult> {
  const kind = input.kind;
  const runtime = workbenchKindToRuntime(kind);
  const injectionCli = workbenchKindToInjectionCli(kind);
  const route = input.route;
  let provider: Awaited<ReturnType<LaunchCliWindowDeps["getProvider"]>>;
  if (route.connectionMode === "relay") {
    if (route.providerId === undefined || route.providerId.trim() === "") {
      throw new WorkbenchCliLaunchError("provider-not-found", "relay route is missing a provider");
    }
    provider = await deps.getProvider(route.providerId);
    if (provider === undefined) {
      throw new WorkbenchCliLaunchError(
        "provider-not-found",
        `provider not found: ${route.providerId}`,
      );
    }
  }

  const max = deps.clampMax(await deps.getMaxWorkbenchWindows());
  if (deps.manager.aliveCount() >= max) {
    throw new WorkbenchCliLaunchError("limit", `${deps.limitErrorPrefix} ${max}`);
  }

  if (input.initialPrompt !== undefined && input.initialPrompt.length > MAX_INITIAL_PROMPT_CHARS) {
    throw new WorkbenchCliLaunchError(
      "prompt-too-long",
      `initialPrompt exceeds ${MAX_INITIAL_PROMPT_CHARS} characters`,
    );
  }

  const command = resolveCliCommand(runtime);
  // Cursor 不在 PATH 上找：照它自己的启动脚本找版本目录里的 node.exe，找不到就别开。
  let cursorTarget: CursorCliTarget | undefined;
  if (runtime === "cursor") {
    cursorTarget = resolveCursorCliTarget(process.env);
    if (cursorTarget === undefined) {
      throw new WorkbenchCliLaunchError(
        "cli-missing",
        "没找到 Cursor CLI（cursor-agent）。先在 PowerShell 里运行 irm 'https://cursor.com/install?win32=true' | iex 安装，再运行 cursor-agent login 登录。",
      );
    }
  }
  // agy 是原生 exe：PATH 上找，再找默认的 %LOCALAPPDATA%\agy\bin。找不到就别开。
  let agyTarget: string | undefined;
  if (runtime === "agy") {
    agyTarget = resolveAgyTarget(process.env);
    if (agyTarget === undefined) {
      throw new WorkbenchCliLaunchError(
        "cli-missing",
        "没找到 Antigravity CLI（agy）。先在 PowerShell 里运行 irm https://antigravity.google/cli/install.ps1 | iex 安装，再运行 agy 选 Google 账号登录。",
      );
    }
  }
  const model = route.model?.trim() || undefined;
  const effort = resolveDispatchedReasoningEffort({
    runtime,
    reasoningEffort: route.reasoningEffort,
  });
  const connectionMode = route.connectionMode;

  let secret: string | undefined;
  let injectEnv: Record<string, string> = {};
  let configOverrides: Record<string, string> = {};
  if (connectionMode === "local_cli") {
    if (effort !== undefined && runtime === "codex") {
      configOverrides = { model_reasoning_effort: JSON.stringify(effort) };
    }
  } else if (provider !== undefined) {
    if (provider.apiKeyRef !== undefined && provider.apiKeyRef.length > 0) {
      secret = await deps.revealSecret(provider.apiKeyRef);
    }
    injectEnv = resolveRuntimeEnv({
      runtime: injectionCli,
      provider: provider as never,
      ...(secret !== undefined ? { apiKeyPlaintext: secret } : {}),
      connectionMode,
      ...(model !== undefined ? { model } : {}),
    });
    configOverrides = resolveRuntimeConfigOverrides({
      runtime: injectionCli,
      provider: provider as never,
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      connectionMode,
    });
  }
  if (kind === "deepseek" && (secret === undefined || secret.length === 0)) {
    throw new WorkbenchCliLaunchError("invalid", "DeepSeek 窗口需要已填写密钥的来源。");
  }

  const requestedPermission: WorkbenchPermissionLevel = input.permission ?? "edit";
  const launchAuth = deps.authRegistry?.resolveLaunch(input.windowId, requestedPermission) ?? {
    effective: requestedPermission,
    capped: false,
    cycle: false,
  };
  const permission = launchAuth.cycle ? "read-only" : launchAuth.effective;
  const permissionCapped =
    launchAuth.capped || launchAuth.cycle || permission !== requestedPermission;
  const registered = deps.authRegistry?.get(input.windowId);
  const role: WorkbenchRole =
    registered?.role ?? (isWorkbenchRole(input.role) ? input.role : DEFAULT_WORKBENCH_ROLE);
  // T11.1：除普通窗口外一律不能开子 agent，靠启动参数拦。
  const subagents = subagentPolicyFor(role);
  if (runtime === "codex" && subagents.restricted) {
    configOverrides = { ...configOverrides, ...subagents.codexConfigOverrides };
  }
  // T11.8：不能写项目外。Claude 交给 PreToolUse hook；Codex 靠 workspace-write 沙盒，这里补项目外可写目录。
  const outsideDirs =
    deps.outsideWriteDirs !== undefined ? await deps.outsideWriteDirs(input.projectRoot) : [];
  if (runtime === "codex") {
    configOverrides = { ...configOverrides, ...codexWritableRootsOverride(outsideDirs) };
  }
  // T11.20：可改可跑命令的 Claude 窗口在项目内沙盒里跑命令。开不了就不开，不退回一直问，也不变成全放开。
  const sandboxed = usesClaudeSandbox({ runtime, permission });
  let claudeSandbox: Record<string, unknown> | undefined;
  if (sandboxed) {
    if (deps.checkClaudeSandbox !== undefined) {
      const target = resolveDirectCliTarget(command, [], process.env);
      if (target !== undefined) {
        const check = await deps.checkClaudeSandbox({ file: target.file, args: target.args });
        if (!check.ok) {
          throw new WorkbenchCliLaunchError("sandbox-unavailable", check.message);
        }
      }
    }
    claudeSandbox = claudeSandboxSettings({
      platform: process.platform,
      outsideDirs: cleanOutsideDirs(outsideDirs),
      extraDomains:
        deps.sandboxNetworkDomains !== undefined
          ? await deps.sandboxNetworkDomains(input.projectRoot)
          : [],
    });
  }
  const compact = resolveManagerCompact({
    role,
    kind,
    percent: input.compactPercent,
    ...(model !== undefined ? { model } : {}),
  });
  if (compact.codexTokenLimit !== undefined) {
    configOverrides = {
      ...configOverrides,
      [CODEX_AUTO_COMPACT_TOKEN_KEY]: compact.codexTokenLimit,
    };
  }
  if (deps.authRegistry !== undefined && registered === undefined) {
    deps.authRegistry.upsert(
      {
        id: input.windowId,
        permission,
        openedBy: "user",
        role,
      },
      input.projectId,
    );
  }
  const roleInjection =
    deps.loadRoleInjection !== undefined
      ? await deps.loadRoleInjection({
          windowId: input.windowId,
          projectId: String(input.projectId),
          role,
          runtime,
          permission,
        })
      : {};
  // T11.9：项目启用的技能。Claude 走插件目录；Codex / Grok 把技能清单接在角色说明后面。
  const skillMount =
    deps.resolveSkillMounts !== undefined
      ? await deps.resolveSkillMounts({
          windowId: input.windowId,
          projectRoot: input.projectRoot,
          runtime,
        })
      : undefined;
  // T11.6：按需手册。清单并进角色说明，正文在挂载目录里按需读。
  const manualMount =
    deps.resolveManualMounts !== undefined
      ? await deps.resolveManualMounts({ windowId: input.windowId, role, runtime })
      : undefined;
  const withManuals = (text: string | undefined): string | undefined =>
    manualMount?.index === undefined
      ? text
      : text === undefined || text.trim() === ""
        ? manualMount.index
        : `${text.trimEnd()}

${manualMount.index}`;
  const withSkills = (text: string | undefined): string | undefined =>
    skillMount?.instructions === undefined
      ? text
      : text === undefined || text.trim() === ""
        ? skillMount.instructions
        : `${text.trimEnd()}\n\n${skillMount.instructions}`;
  const workbenchHttpUrl =
    deps.workbenchMcpUrl !== undefined && workbenchMcpTransportFor(runtime) === "http"
      ? deps.workbenchMcpUrl
      : undefined;
  const mcpServers: Record<string, McpStdioServerSpec> = {
    ...(await resolveKnowledgeServers(deps, input.projectRoot)),
    ...(deps.resolveConfigTool !== undefined
      ? await deps.resolveConfigTool({
          windowId: input.windowId,
          projectRoot: input.projectRoot,
          role,
        })
      : {}),
    // 走 HTTP 时不开小进程，条目另外写（Claude 并进 --mcp-config，Codex 另给 -c）
    ...(workbenchHttpUrl === undefined
      ? { [WORKBENCH_MCP_SERVER_NAME]: buildWorkbenchMcpSpec(deps.moduleDir) }
      : {}),
  };
  const windowToken = deps.tokenRegistry.issue(input.windowId);
  const probed =
    runtime === "cursor" || runtime === "agy"
      ? undefined
      : resolveDirectCliTarget(command, [], process.env);
  // Cursor / agy 的钩子写在项目文件里、跨次启动都在：用系统 node（路径稳定）。
  // agy 是原生 exe，没有自带 node，找不到系统 node 就不装钩子。
  // Mac、Linux 上没装 node（只装了 Claude 的原生版）时，用 FF-pane 自己（Electron 当 node 跑）执行钩子（八）
  const nodePath =
    runtime === "cursor"
      ? (resolveHookNodeExecutable(process.env) ?? cursorTarget?.nodeFile)
      : (resolveHookNodeExecutable(process.env, probed) ?? electronNodeShim());
  const scriptPath =
    deps.hookScriptPath ??
    resolveWorkbenchHookScriptPath({
      isPackaged: deps.isPackaged === true,
      resourcesPath: deps.resourcesPath ?? "",
      moduleDir: deps.moduleDir,
    });
  const cwd = (input.cwd?.trim() || input.projectRoot).trim();
  // 能写的目录（写入钩子、Claude 的写放行、agy 钩子共用）和只能读的额外目录。
  const writeRoots = claudeWriteRoots({
    projectRoot: input.projectRoot,
    cwd,
    home: homedir(),
    tmp: tmpdir(),
    outsideDirs,
  });
  const extraReadDirs = deps.extraReadDirs?.() ?? [];
  // Claude（含 DeepSeek）走中转来源：地址和模型进 `--settings`，盖过用户和项目 settings 里的 env；
  // 密钥只在进程环境，由 apiKeyHelper 读。本机登录不动，照旧用用户自己的 Claude 配置。
  const claudeProvider =
    runtime === "claude-code" &&
    connectionMode === "relay" &&
    provider !== undefined &&
    provider.templateId !== "local-login"
      ? buildClaudeProviderSettings({
          injectEnv,
          ...(model !== undefined ? { model } : {}),
          ...(secret !== undefined && secret.length > 0
            ? { apiKeyHelper: claudeKeyHelperCommand({ nodePath, scriptPath }) }
            : {}),
          existingEnvNames: readClaudeSettingsEnvNames({
            cwd,
            ...(process.env["CLAUDE_CONFIG_DIR"] !== undefined
              ? { configDir: process.env["CLAUDE_CONFIG_DIR"] }
              : {}),
          }),
        })
      : undefined;
  const hooks = prepareWindowHooks({
    windowId: input.windowId,
    nodePath,
    scriptPath,
    ...(claudeProvider !== undefined ? { claudeProvider } : {}),
    ...(claudeSandbox !== undefined ? { claudeSandbox } : {}),
    // T11.20：全放开不靠用户自己的设置跳过启动确认（默认选项是退出）。
    ...(runtime === "claude-code" && permission === "yolo" ? { skipBypassConfirm: true } : {}),
    ...(runtime === "claude-code" ? { extraSettings: CLAUDE_NO_ASK_SETTINGS } : {}),
  });
  const releaseFailedLaunch = async (): Promise<void> => {
    releaseWindowHooks(input.windowId);
    deps.tokenRegistry.revoke(input.windowId);
    await deps.releaseSkillMounts?.(input.windowId);
    if (mcpTemp !== undefined) {
      await deps.mcpRegistry.release(input.windowId);
    }
  };

  let mcpTemp: WorkbenchMcpTempFile | undefined;
  let grokConfigPath: string | undefined;
  let grokHookPath: string | undefined;
  let cursorPluginDir: string | undefined;
  let cursorContextFile: string | undefined;
  let cursorHooksPath: string | undefined;
  let cursorCliConfigPath: string | undefined;
  let agyHooksPath: string | undefined;
  let agyMcpPath: string | undefined;
  let agyContextFile: string | undefined;
  const extraProcessEnv: Record<string, string> = { ...compact.env };
  if (sandboxed && needsClaudeSandboxGate()) {
    extraProcessEnv[CLAUDE_SANDBOX_GATE_ENV] = "1";
  }
  if (claudeProvider?.apiKeyHelper !== undefined && secret !== undefined) {
    extraProcessEnv[CLAUDE_KEY_ENV] = secret;
  }
  // T11.8b：FF-pane 的 Claude 窗口不读写 Claude 自己的全局记忆，项目记忆走 ffpane_memory_*。
  if (runtime === "claude-code") {
    extraProcessEnv["CLAUDE_CODE_DISABLE_AUTO_MEMORY"] = "1";
  }

  let nativeSessionId: string | undefined = input.nativeSessionId?.trim() || undefined;
  let args: string[];
  let claimingSession = false;
  let resumePicker = false;

  if (runtime === "claude-code") {
    if (Object.keys(mcpServers).length > 0 || workbenchHttpUrl !== undefined) {
      // 文件只写 ${FF_PANE_WINDOW_TOKEN}；真实值仅在 CLI 进程 env，由 Claude 展开后交给 MCP
      const serversForMcp = injectTokenIntoMcpServers(mcpServers, windowToken, "claude-env-expand");
      mcpTemp = writeWorkbenchClaudeMcpFile(serversForMcp, {
        ...(workbenchHttpUrl !== undefined
          ? {
              httpServers: {
                [WORKBENCH_MCP_SERVER_NAME]: buildWorkbenchClaudeHttpEntry(workbenchHttpUrl),
              },
            }
          : {}),
      });
      deps.mcpRegistry.track(input.windowId, mcpTemp);
    }
    const wantResume = input.resume === true;
    const resuming = wantResume && nativeSessionId !== undefined;
    if (wantResume && nativeSessionId === undefined) {
      resumePicker = true;
    } else if (!resuming) {
      nativeSessionId = randomUUID();
    }
    args = buildInteractiveClaudeArgs({
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(resuming && nativeSessionId !== undefined
        ? { resumeSessionId: nativeSessionId }
        : resumePicker
          ? { resumePicker: true }
          : nativeSessionId !== undefined
            ? { sessionId: nativeSessionId }
            : {}),
      permission,
      ...(subagents.claudeDisallowedTools.length > 0
        ? { disallowedTools: subagents.claudeDisallowedTools }
        : {}),
      ...(mcpTemp !== undefined
        ? {
            mcpConfigPath: mcpTemp.path,
            strictMcp: true,
            // 只有 FF-pane 自己配的服务器（--strict-mcp-config），都放行：dontAsk 下没放行的会被拒
            allowedTools: [
              ...new Set([
                `mcp__${WORKBENCH_MCP_SERVER_NAME}`,
                ...Object.keys(mcpServers).map((name) => `mcp__${name}`),
              ]),
            ],
          }
        : {}),
      permissionAllowedTools: claudeNoAskAllowedTools({
        permission,
        writeDirs: writeRoots,
        readDirs: extraReadDirs,
      }),
      ...(role === "supervisor" ? { readOnlyShell: true } : {}),
      ...(sandboxed ? { sandboxCommandTools: CLAUDE_SANDBOX_COMMAND_TOOLS } : {}),
      ...(roleInjection.claudePromptFile !== undefined
        ? { appendSystemPromptFile: roleInjection.claudePromptFile }
        : {}),
      ...(hooks.settingsPath !== undefined ? { settingsFile: hooks.settingsPath } : {}),
      ...(() => {
        const dirs = [
          ...(skillMount?.claudePluginDir !== undefined ? [skillMount.claudePluginDir] : []),
          ...(manualMount?.claudePluginDir !== undefined ? [manualMount.claudePluginDir] : []),
        ];
        return dirs.length > 0 ? { pluginDirs: dirs } : {};
      })(),
      ...(input.initialPrompt !== undefined ? { initialPrompt: input.initialPrompt } : {}),
    });
  } else if (runtime === "codex") {
    let serversForMcp = mcpServers;
    if (Object.keys(mcpServers).length > 0) {
      serversForMcp = injectTokenIntoMcpServers(mcpServers, windowToken, "codex-forward");
    }
    const mcpOverrides = {
      ...(Object.keys(serversForMcp).length > 0 ? buildCodexMcpOverrides(serversForMcp) : {}),
      ...(workbenchHttpUrl !== undefined ? buildWorkbenchCodexHttpOverrides(workbenchHttpUrl) : {}),
    };
    const mergedOverrides = { ...configOverrides, ...mcpOverrides };
    const resuming = input.resume === true;
    if (!resuming) {
      nativeSessionId = undefined;
    }
    if (resuming && nativeSessionId === undefined) {
      resumePicker = true;
    }
    const developerInstructions = withCodexEncodingNote(
      withManuals(withSkills(roleInjection.developerInstructions)),
      process.platform,
    );
    args = buildInteractiveCodexArgs({
      cwd,
      ...(model !== undefined ? { model } : {}),
      permission,
      ...(Object.keys(mergedOverrides).length > 0 ? { configOverrides: mergedOverrides } : {}),
      ...(resuming ? { resume: true } : {}),
      ...(resuming && nativeSessionId !== undefined ? { resumeSessionId: nativeSessionId } : {}),
      ...(developerInstructions !== undefined ? { developerInstructions } : {}),
      ...(hooks.notifyArgv.length > 0 ? { notifyArgv: hooks.notifyArgv } : {}),
      ...(hooks.notifyArgv.length > 0
        ? {
            extraConfig: codexMidTurnHookConfig(
              hooks.notifyArgv[0] ?? "",
              hooks.notifyArgv[1] ?? "",
            ),
            // Tony 2026-11-28 定：11.7 补完。不带这个参数内联 hooks 根本不跑（实测）。
            // 代价：本次启动里用户自己在 ~/.codex、项目 .codex 里配的 hooks 也免审核运行。
            bypassHookTrust: true,
          }
        : {}),
      ...(input.initialPrompt !== undefined ? { initialPrompt: input.initialPrompt } : {}),
    });
  } else if (runtime === "grok") {
    const configEnabled =
      deps.isConfigToolEnabled !== undefined
        ? await deps.isConfigToolEnabled(input.projectRoot)
        : false;
    const forFile = configToolForFile({
      mcpServers,
      configEnabled,
      role,
      moduleDir: deps.moduleDir,
      placeholder: (name) => `\${${name}}`,
    });
    Object.assign(extraProcessEnv, forFile.env);
    const withToken = injectTokenIntoMcpServers(forFile.servers, windowToken, "grok-env-expand");
    const wantResume = input.resume === true;
    if (wantResume && nativeSessionId === undefined) {
      await releaseFailedLaunch();
      throw new WorkbenchCliLaunchError(
        "invalid",
        "Grok 没有不接最近一条的选择器。请从本窗口的历史对话里选一段再续接。",
      );
    }
    if (!wantResume) {
      nativeSessionId = randomUUID();
    }
    try {
      grokConfigPath = await writeGrokProjectMcpConfig({
        projectRoot: input.projectRoot,
        servers: withToken,
        managedNames: [
          WORKBENCH_MCP_SERVER_NAME,
          DEFAULT_KNOWLEDGE_TOOL_SERVER_NAME,
          DEFAULT_CONFIG_TOOL_SERVER_NAME,
          ...Object.keys(withToken),
        ],
      });
    } catch (error) {
      await releaseFailedLaunch();
      throw error;
    }
    const bundledHook =
      deps.grokHookExe?.trim() ||
      bundledGrokHookPath({
        isPackaged: deps.isPackaged === true,
        resourcesPath: deps.resourcesPath ?? "",
        appPath: deps.appPath ?? "",
      });
    const hookCommand = resolveGrokHookCommand({
      bundledPath: bundledHook,
      ...(deps.localAppData !== undefined ? { localAppData: deps.localAppData } : {}),
    });
    if (hookCommand !== undefined) {
      try {
        grokHookPath = await writeGrokWorkbenchHookFile({
          projectRoot: input.projectRoot,
          command: hookCommand,
        });
      } catch (error) {
        await releaseFailedLaunch();
        throw error;
      }
    }
    const grokRules = withManuals(withSkills(roleInjection.grokRules));
    args = buildInteractiveGrokArgs({
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(wantResume && nativeSessionId !== undefined
        ? { resumeSessionId: nativeSessionId }
        : nativeSessionId !== undefined
          ? { sessionId: nativeSessionId }
          : {}),
      permission,
      ...(grokRules !== undefined ? { rules: grokRules } : {}),
      ...(input.initialPrompt !== undefined ? { initialPrompt: input.initialPrompt } : {}),
    });
  } else if (runtime === "cursor") {
    const wantResume = input.resume === true;
    if (wantResume && nativeSessionId === undefined) {
      await releaseFailedLaunch();
      throw new WorkbenchCliLaunchError(
        "invalid",
        "Cursor 续接要有对话编号。请从本窗口的历史对话里选一段再续接。",
      );
    }
    // 新开不指定编号：sessionStart 钩子会把 Cursor 分的编号报回来（同时把说明交给模型、标成可投递）。
    if (!wantResume) {
      nativeSessionId = undefined;
    }
    const configEnabled =
      deps.isConfigToolEnabled !== undefined
        ? await deps.isConfigToolEnabled(input.projectRoot)
        : false;
    const forFile = configToolForFile({
      mcpServers,
      configEnabled,
      role,
      moduleDir: deps.moduleDir,
      placeholder: cursorEnvPlaceholder,
    });
    Object.assign(extraProcessEnv, forFile.env);
    const withToken = injectTokenIntoMcpServers(forFile.servers, windowToken, "cursor-env-expand");
    const hookDir = windowHookDir(input.windowId);
    try {
      if (hookDir !== undefined) {
        cursorPluginDir = await writeCursorPlugin({ dir: hookDir, servers: withToken });
        cursorContextFile = await writeCursorContextFile(
          hookDir,
          withManuals(withSkills(roleInjection.developerInstructions)),
        );
      }
      const projectDir = cursorProjectDir(cwd);
      if (nodePath !== undefined) {
        cursorHooksPath = await writeCursorProjectHooks({ projectDir, nodePath, scriptPath });
      }
      // 同 Claude 的 --allowedTools：只放行工作台工具，知识库和自配置照旧由 Cursor 询问。
      if (cursorPluginDir !== undefined) {
        cursorCliConfigPath = await writeCursorProjectMcpAllow({
          projectDir,
          serverNames: [WORKBENCH_MCP_SERVER_NAME],
        });
      }
    } catch (error) {
      await releaseFailedLaunch();
      throw error;
    }
    if (cursorContextFile !== undefined) {
      extraProcessEnv[CURSOR_CONTEXT_FILE_ENV] = cursorContextFile;
    }
    args = buildInteractiveCursorArgs({
      ...(wantResume && nativeSessionId !== undefined ? { resumeSessionId: nativeSessionId } : {}),
      ...(model !== undefined ? { model } : {}),
      permission,
      ...(cursorPluginDir !== undefined ? { pluginDir: cursorPluginDir } : {}),
      ...(input.initialPrompt !== undefined ? { initialPrompt: input.initialPrompt } : {}),
    });
  } else if (runtime === "agy") {
    const wantResume = input.resume === true;
    if (wantResume && nativeSessionId === undefined) {
      await releaseFailedLaunch();
      throw new WorkbenchCliLaunchError(
        "invalid",
        "Gemini 续接要有对话编号。请从本窗口的历史对话里选一段再续接。",
      );
    }
    // 新开不指定编号：SessionStart 钩子把 agy 分的 conversationId 报回来。
    if (!wantResume) {
      nativeSessionId = undefined;
    }
    const configEnabled =
      deps.isConfigToolEnabled !== undefined
        ? await deps.isConfigToolEnabled(input.projectRoot)
        : false;
    const forFile = configToolForFile({
      mcpServers,
      configEnabled,
      role,
      moduleDir: deps.moduleDir,
      placeholder: (name) => `\${${name}}`,
    });
    Object.assign(extraProcessEnv, forFile.env);
    const withToken = injectTokenIntoMcpServers(forFile.servers, windowToken, "agy-inherit");
    const hookDir = windowHookDir(input.windowId);
    try {
      if (hookDir !== undefined) {
        const pluginInstalled = await deps.agyPluginInstalled?.().catch(() => undefined);
        agyContextFile = await writeAgyContextFile(
          hookDir,
          withAgyPluginNote(
            withManuals(withSkills(roleInjection.developerInstructions)) ?? "",
            agyPluginNote(pluginInstalled),
          ),
        );
      }
      if (nodePath !== undefined) {
        agyHooksPath = await writeAgyProjectHooks({
          projectRoot: input.projectRoot,
          nodePath,
          scriptPath,
        });
      }
      if (Object.keys(withToken).length > 0) {
        agyMcpPath = await writeAgyProjectMcpConfig({
          projectRoot: input.projectRoot,
          servers: withToken,
          managedNames: [
            WORKBENCH_MCP_SERVER_NAME,
            DEFAULT_KNOWLEDGE_TOOL_SERVER_NAME,
            DEFAULT_CONFIG_TOOL_SERVER_NAME,
            ...Object.keys(withToken),
          ],
        });
      }
    } catch (error) {
      await releaseFailedLaunch();
      throw error;
    }
    if (agyContextFile !== undefined) {
      extraProcessEnv[AGY_CONTEXT_FILE_ENV] = agyContextFile;
    }
    args = buildInteractiveAgyArgs({
      ...(wantResume && nativeSessionId !== undefined ? { resumeSessionId: nativeSessionId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      permission,
      // 只信任窗口所在的项目目录，本次会话有效，不写用户的 agy 设置。
      trustedWorkspaces: [input.projectRoot, cwd],
      ...(input.initialPrompt !== undefined ? { initialPrompt: input.initialPrompt } : {}),
    });
  } else {
    throw new WorkbenchCliLaunchError("unsupported-runtime", `unsupported runtime: ${runtime}`);
  }

  try {
    assertSecretAbsent(secret, [
      ...args,
      roleInjection.developerInstructions ?? "",
      roleInjection.claudePromptFile ?? "",
      roleInjection.grokRules ?? "",
      skillMount?.instructions ?? "",
    ]);
    assertTokenAbsent(windowToken, args);
    if (mcpTemp !== undefined) {
      const mcpContents = readFileSync(mcpTemp.path, "utf8");
      assertSecretAbsent(secret, [mcpContents]);
      // Claude MCP 临时文件不得含令牌明文（仅 ${FF_PANE_WINDOW_TOKEN} 占位符）
      assertTokenAbsent(windowToken, [mcpContents]);
    }
    if (roleInjection.claudePromptFile !== undefined) {
      const promptBody = readFileSync(roleInjection.claudePromptFile, "utf8");
      assertSecretAbsent(secret, [promptBody]);
      assertTokenAbsent(windowToken, [promptBody]);
    }
    if (grokConfigPath !== undefined) {
      const grokBody = readFileSync(grokConfigPath, "utf8");
      assertSecretAbsent(secret, [grokBody]);
      assertTokenAbsent(windowToken, [grokBody]);
    }
    if (grokHookPath !== undefined) {
      const hookBody = readFileSync(grokHookPath, "utf8");
      assertSecretAbsent(secret, [hookBody]);
      assertTokenAbsent(windowToken, [hookBody]);
    }
    for (const cursorFile of [
      cursorPluginDir !== undefined ? join(cursorPluginDir, "mcp.json") : undefined,
      cursorContextFile,
      cursorHooksPath,
      cursorCliConfigPath,
      agyContextFile,
      agyHooksPath,
      agyMcpPath,
    ]) {
      if (cursorFile !== undefined) {
        const body = readFileSync(cursorFile, "utf8");
        assertSecretAbsent(secret, [body]);
        assertTokenAbsent(windowToken, [body]);
      }
    }
    for (const hookFile of hooks.files) {
      const hookBody = readFileSync(hookFile, "utf8");
      assertSecretAbsent(secret, [hookBody]);
      assertTokenAbsent(windowToken, [hookBody]);
    }
  } catch (error) {
    await releaseFailedLaunch();
    throw error;
  }

  const direct =
    cursorTarget !== undefined
      ? {
          file: cursorTarget.nodeFile,
          args: [cursorTarget.indexJs, ...args],
          resolvedCommand: CURSOR_AGENT_COMMAND,
        }
      : agyTarget !== undefined
        ? { file: agyTarget, args: [...args], resolvedCommand: AGY_COMMAND }
        : resolveDirectCliTarget(command, args, process.env);
  if (direct === undefined) {
    await releaseFailedLaunch();
    throw new WorkbenchCliLaunchError(
      process.platform === "win32" ? "cli-unresolvable" : "cli-missing",
      process.platform === "win32"
        ? `Cannot resolve ${command} to a native executable or node script (refusing cmd.exe fallback)`
        : `CLI not found on PATH: ${command}`,
    );
  }

  const { env } = buildAgentEnv({ inject: injectEnv, stripApiKeyEnv: true });
  // 值为 undefined 的键：叠到主进程环境上时删掉（Cursor 窗口要删几个，见 cursorProcessEnv）。
  let stringEnv: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      stringEnv[key] = value;
    }
  }
  if (runtime === "cursor") {
    stringEnv = { ...cursorProcessEnv(stringEnv), ...cursorProxyEnv(stringEnv) };
  }
  if (runtime === "agy") {
    stringEnv = { ...agyProcessEnv(stringEnv), ...agyProxyEnv(stringEnv) };
  }
  stringEnv[FF_PANE_WINDOW_TOKEN_ENV] = windowToken;
  // Cursor / agy 的项目外写入检查也在钩子里（PreToolUse），用同一份允许目录。
  if (runtime === "claude-code" || runtime === "cursor" || runtime === "agy") {
    stringEnv[WRITE_ROOTS_ENV] = JSON.stringify(writeRoots);
  }
  if (runtime === "agy") {
    // 窗口不弹确认：agy 的钩子按档裁决（拒还是放行），读项目外时按这份目录放行
    stringEnv[PERMISSION_LEVEL_ENV] = permission;
    stringEnv[READ_ROOTS_ENV] = JSON.stringify([...writeRoots, ...extraReadDirs]);
  }
  for (const [key, value] of Object.entries(extraProcessEnv)) {
    stringEnv[key] = value;
  }
  if (deps.controlPipe !== undefined && deps.controlPipe.trim() !== "") {
    stringEnv[FF_PANE_WB_PIPE_ENV] = deps.controlPipe;
  }

  let terminal: TerminalRecord;
  try {
    terminal = deps.manager.create({
      cwd,
      direct: {
        file: direct.file,
        args: direct.args,
        label: direct.resolvedCommand,
      },
      env: stringEnv,
      cols: input.cols,
      rows: input.rows,
      metadata: {
        windowId: input.windowId,
        projectId: input.projectId,
        kind,
        configId: route.configId,
        ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
        // 这次进程实际带上的模型和强度。没带就是 CLI 自己读用户配置。
        ...(model !== undefined ? { launchModel: model } : {}),
        ...(effort !== undefined ? { launchEffort: effort } : {}),
        // 续接来的或带着初始提示开的：算聊过天，改模型时不能冷重启。
        ...(input.resume === true ? { resumed: true } : {}),
        ...(input.initialPrompt !== undefined && input.initialPrompt.trim() !== ""
          ? { initialPrompt: true }
          : {}),
      },
    });
  } catch (error) {
    await releaseFailedLaunch();
    throw error;
  }

  // 把本窗生效权限写回权威表（保留已有父级；顶层无父）
  if (deps.authRegistry !== undefined) {
    const prior = deps.authRegistry.get(input.windowId);
    deps.authRegistry.upsert(
      {
        id: input.windowId,
        permission,
        openedBy: prior?.openedBy ?? "user",
        ...(prior?.parentWindowId !== undefined ? { parentWindowId: prior.parentWindowId } : {}),
        ...(prior?.parentClosed === true ? { parentClosed: true } : {}),
        ...(permissionCapped ? { permissionNeedsDowngrade: true } : {}),
        role,
      },
      input.projectId,
    );
  }

  deps.idleQueue?.attach(terminal.id, {
    windowId: input.windowId,
    initialPrompt: input.initialPrompt !== undefined && input.initialPrompt.trim() !== "",
    // 回车后都核对有没有真的提交：没有回合信号来源的就看终端有没有开工输出。
    verifySubmit: true,
    // Claude：长串中文会被当成粘贴，紧跟的回车变成换行（真机复现）。用括号粘贴标出起止。
    ...(runtime === "claude-code" ? { bracketedPaste: true, clearInput: CLEAR_INPUT_KEYS } : {}),
    ...(runtime === "codex"
      ? { submitDelayMs: CODEX_SUBMIT_DELAY_MS, clearInput: CLEAR_INPUT_KEYS }
      : {}),
    // Grok 没登录，没法真机核对回车时机，按 Codex 的间隔写回车，多等不到一秒没有坏处。
    // Cursor：真机打完字隔 0.6 秒回车能提交，同样按这个间隔。
    ...(runtime === "grok" || runtime === "cursor" ? { submitDelayMs: CODEX_SUBMIT_DELAY_MS } : {}),
    // 有 UserPromptSubmit hook 的窗口有可靠的「一轮开始」信号，提交与否只认它。
    ...((runtime === "claude-code" && nodePath !== undefined) ||
    (runtime === "grok" && grokHookPath !== undefined) ||
    (runtime === "cursor" && cursorHooksPath !== undefined) ||
    (runtime === "agy" && agyHooksPath !== undefined)
      ? { verifySubmit: true, turnStartSource: true }
      : {}),
  });

  // 编号还不知道（新开，或续接时走选择器）：等本窗口的 notify 报 thread-id。
  // 没装上 notify（找不到 node）就报不来，直接标未识别，续接走选择器。
  if (
    runtime === "codex" &&
    nativeSessionId === undefined &&
    deps.codexClaimer !== undefined &&
    hooks.notifyArgv.length > 0
  ) {
    claimingSession = true;
    const claimer = deps.codexClaimer;
    const windowId = input.windowId;
    void claimer
      .start({ windowId })
      .then((id) => {
        if (id === undefined) {
          deps.onCodexSessionUnidentified?.(windowId);
          return;
        }
        deps.onCodexSessionClaimed?.(windowId, id);
      })
      .catch(() => {
        deps.onCodexSessionUnidentified?.(windowId);
      });
  }

  await deps.onWindowLaunched?.(input.windowId);
  return {
    terminal,
    kind,
    ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
    ...(claimingSession ? { claimingSession: true } : {}),
    ...(resumePicker ? { resumePicker: true } : {}),
    configName: route.configName,
    connectionMode,
    ...(route.providerName !== undefined ? { providerName: route.providerName } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    command: direct.resolvedCommand,
    args: [...direct.args],
    effectivePermission: permission,
    permissionCapped,
    turnSignal:
      runtime === "grok"
        ? grokHookPath !== undefined
          ? "auto"
          : "manual"
        : runtime === "cursor"
          ? cursorHooksPath !== undefined
            ? "auto"
            : "manual"
          : runtime === "agy"
            ? agyHooksPath !== undefined
              ? "auto"
              : "manual"
            : nodePath === undefined
              ? "manual"
              : "auto",
    ...(skillMount !== undefined ? { skills: skillMount.report } : {}),
  };
}

/** 主进程模块目录（knowledge-mcp.js 与 main 同目录）。 */
export function resolveMainModuleDir(importMetaUrl = import.meta.url): string {
  return dirname(fileURLToPath(importMetaUrl));
}
