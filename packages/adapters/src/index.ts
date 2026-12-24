/** Agent Runtime 适配器（codex / claude / gemini / opencode / generic-exec，T2.x 落地）。 */

/** ACP 协议层（T8.5a）：stdio JSON-RPC 双工通道、会话语义类型、编解码（零 spawn）。 */
export * from "./acp/index.js";
/** AgentAdapter 统一接口、turn 模型与注册表（W2.1c）。 */
export * from "./adapter.js";
export * from "./auth-probe/index.js";
/** Claude Code 适配器（W2.4）：stream-json 双向协议、stdio 权限转发、interrupt 优雅取消。 */
export * from "./claude-code/index.js";
/** Codex CLI 适配器（W2.3）：exec/resume 命令行、事件映射、git 快照 diff 自补。 */
export * from "./codex/index.js";
/** 统一 AgentEvent 与 JSONL 流解析（W2.1b）。splitLines 自 T0.1 起从此处导出，语义不变。 */
export * from "./events/index.js";
/** L2 通用单次命令适配器（W2.2）：任意 CLI 一进一出的兜底接入。 */
export * from "./generic-exec/index.js";
/** cli_login 本地模型枚举（T9.2）：codex/opencode/grok 命令解析，claude/gemini 如实 no。 */
export * from "./local-models/index.js";
/** Agent CLI 子进程管理层（W2.1a）：spawn 封装、环境变量清洗、进程树终止。 */
export * from "./process/index.js";

export const PACKAGE_NAME = "@ff-pane/adapters";
