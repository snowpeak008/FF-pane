/**
 * 权限信封计算（W1.4c，设计文档 §7 / §29）。
 *
 * 权限公式（v0.1 §29，v1.0 §7 精简为三层）：
 *   本次 Run 的最终权限 = 角色默认 ∩ 任务指定 ∩ 用户批准。
 * 交集只会变窄（v0.1 §23.6：委派只能缩小权限，不能自动扩大）；
 * 唯一的放宽通道是用户批准，且仅对当前 Run 有效（applyRunGrant）。
 *
 * 主要消费者：W2.7 权限执行层（Run 启动前算信封，运行期用裁决函数拦截）。
 */

import type { PermissionEnvelope, Role, ShellPolicy } from "@ff-pane/shared";
import { intersectScopeLists } from "./paths.js";

/** §7 "项目内"的作用域写法：项目根整个子树。 */
export const PROJECT_WIDE_SCOPE = "**";

/**
 * Run 级信封 = 基础信封 + 本 Run 内用户逐条批准的 shell 命令白名单。
 * 单条命令批准无法用 ShellPolicy 三字面量表达，故以扩展字段承载；
 * 白名单条目为命令比较键（normalizeCommandKey 产物），只对当前 Run 有效。
 */
export interface RunEnvelope extends PermissionEnvelope {
  readonly grantedCommands: readonly string[];
}

function freezeEnvelope<T extends PermissionEnvelope>(envelope: T): T {
  Object.freeze(envelope.readPaths);
  Object.freeze(envelope.writePaths);
  const granted = (envelope as Partial<RunEnvelope>).grantedCommands;
  if (granted !== undefined) {
    Object.freeze(granted);
  }
  return Object.freeze(envelope);
}

/**
 * §7 角色默认表 —— Planner：
 * 可读项目内 / 不可写 / shell 禁止 / 网络允许（查资料）。
 */
export const PLANNER_DEFAULT_ENVELOPE: PermissionEnvelope = freezeEnvelope({
  readPaths: [PROJECT_WIDE_SCOPE],
  writePaths: [],
  shell: "forbidden",
  network: true,
  dangerousOpsRequireApproval: true,
});

/**
 * §7 角色默认表 —— Worker：
 * 可读项目内 / shell 允许（危险命令除外，见 classifyCommand）/ 网络默认禁止。
 *
 * writePaths 为"项目内"上限：§7 规定 Worker 实际可写范围是任务合同的
 * write_scope，该收窄由 intersectEnvelopes(角色默认, 任务信封) 完成——
 * 若上限设为空，任何任务与之相交后都恒为空，公式即失效。
 * 因此本常量不得单独作为最终信封使用，必须与任务信封相交。
 *
 * network 忠实于表格默认"禁止"；"任务可开"不走交集（false AND x 恒为 false），
 * 而是走用户批准通道：计划批准是用户动作（§6.1），任务开网因此有用户授权
 * 背书，W2.7 以 applyRunGrant(envelope, { kind: "network" }) 放宽当前 Run。
 */
export const WORKER_DEFAULT_ENVELOPE: PermissionEnvelope = freezeEnvelope({
  readPaths: [PROJECT_WIDE_SCOPE],
  writePaths: [PROJECT_WIDE_SCOPE],
  shell: "allowed",
  network: false,
  dangerousOpsRequireApproval: true,
});

/**
 * §7 角色默认表 —— Reviewer：
 * 可读项目内 / 不可写 / shell 仅验证命令（任务合同 verify_cmd，
 * 由 classifyCommand 的 verifyCommands 选项供给）/ 网络禁止。
 */
export const REVIEWER_DEFAULT_ENVELOPE: PermissionEnvelope = freezeEnvelope({
  readPaths: [PROJECT_WIDE_SCOPE],
  writePaths: [],
  shell: "verify_only",
  network: false,
  dangerousOpsRequireApproval: true,
});

/** §7 角色默认表（角色 → 默认信封）。 */
export const ROLE_DEFAULT_ENVELOPES: Readonly<Record<Role, PermissionEnvelope>> = Object.freeze({
  planner: PLANNER_DEFAULT_ENVELOPE,
  worker: WORKER_DEFAULT_ENVELOPE,
  reviewer: REVIEWER_DEFAULT_ENVELOPE,
});

/** Shell 策略宽松度：forbidden(0) < verify_only(1) < allowed(2)。 */
const SHELL_POLICY_PERMISSIVENESS: Readonly<Record<ShellPolicy, 0 | 1 | 2>> = Object.freeze({
  forbidden: 0,
  verify_only: 1,
  allowed: 2,
});

/** Shell 策略交集：最严者胜（禁止 < 仅验证 < 允许）。 */
export function intersectShellPolicies(a: ShellPolicy, b: ShellPolicy): ShellPolicy {
  return SHELL_POLICY_PERMISSIVENESS[a] <= SHELL_POLICY_PERMISSIVENESS[b] ? a : b;
}

/**
 * 权限信封交集（§29 公式的实现）。逐维取更窄：
 * - 路径作用域：intersectScopeLists（子路径关系判定，无法证明包含则空）；
 * - shell：最严者胜；
 * - 网络：AND；
 * - dangerousOpsRequireApproval：恒为 true（类型已锁，任何信封不能关闭）。
 * 返回新信封（冻结），不改动任何输入。
 */
export function intersectEnvelopes(
  first: PermissionEnvelope,
  ...rest: readonly PermissionEnvelope[]
): PermissionEnvelope {
  let acc: PermissionEnvelope = {
    readPaths: [...first.readPaths],
    writePaths: [...first.writePaths],
    shell: first.shell,
    network: first.network,
    dangerousOpsRequireApproval: true,
  };
  for (const next of rest) {
    acc = {
      readPaths: intersectScopeLists(acc.readPaths, next.readPaths),
      writePaths: intersectScopeLists(acc.writePaths, next.writePaths),
      shell: intersectShellPolicies(acc.shell, next.shell),
      network: acc.network && next.network,
      dangerousOpsRequireApproval: true,
    };
  }
  return freezeEnvelope(acc);
}
