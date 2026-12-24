/**
 * 和各家 CLI 打交道的公共部分。
 *
 * acp、adapter、events、generic-exec、process 的一部分现在没有功能在用，是接新 CLI 的底座，
 * 故意留着（Tony 2026-12-25 定，docs/接新CLI指南.md §3），清死代码时不要删。
 */

/** ACP 协议层（T8.5a）：stdio JSON-RPC 双工通道、会话语义类型、编解码（零 spawn）。 */
export * from "./acp/index.js";
/** AgentAdapter 统一接口、turn 模型与注册表（W2.1c）。 */
export * from "./adapter.js";
/** 各家 CLI 登录没登录。 */
export * from "./auth-probe/index.js";
/** Claude 窗口的 MCP 配置格式。 */
export * from "./claude-code/index.js";
/** Codex 窗口的 MCP 配置参数。 */
export * from "./codex/index.js";
/** 统一 AgentEvent 与 JSONL 流解析（W2.1b）。 */
export * from "./events/index.js";
/** L2 通用单次命令适配器（W2.2）：任意 CLI 一进一出的兜底接入。 */
export * from "./generic-exec/index.js";
/** cli_login 本地模型枚举（T9.2）。 */
export * from "./local-models/index.js";
/** Agent CLI 子进程管理层（W2.1a）：spawn 封装、环境变量清洗、进程树终止。 */
export * from "./process/index.js";

export const PACKAGE_NAME = "@ff-pane/adapters";
