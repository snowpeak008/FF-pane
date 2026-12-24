/**
 * 领域逻辑：Plan / Task / Run / Memory 状态机（T1.4 落地）。
 * 硬性规则：本包不得 import 任何 Electron API（技术选型 §3）。
 */
export const PACKAGE_NAME = "@ff-pane/core";

/**
 * 穷举断言：用于状态机 switch 的 default 分支，
 * 编译期保证所有状态被处理，运行期兜底抛错。
 */
export function assertNever(value: never, context = "assertNever"): never {
  throw new Error(`${context}: unexpected value ${JSON.stringify(value)}`);
}

/** 习惯（共享记忆）领域逻辑（Phase 5）：相近条目检测、习惯档案编译。 */
export * from "./habit/index.js";

export * from "./permission/index.js";

/** Agent Profile 校验（W1.6）：草稿校验、预设 ⊆ 角色默认信封的合规检查。 */
export * from "./profile/index.js";
/** Prompt 组装层（T4.1）：四层系统提示 + 记忆注入 + 输出语言级联。 */
export * from "./prompt/index.js";
/** Provider → CLI 注入解析（T10.3）：表驱动 env / configOverrides。 */
export * from "./provider-injection/index.js";
/** Provider 连接探测（W1.5c）：连接测试 + /models 拉取，纯网络逻辑、零密钥存取。 */
export * from "./provider-probe/index.js";
/** 工作台权限等级映射 + 层级授权 + 窗口令牌（T10.5）。 */
export * from "./workbench-permission/index.js";
/** 工作台角色裁决与系统提示合成（T10.6）。 */
export * from "./workbench-role/index.js";
