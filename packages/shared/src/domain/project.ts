/**
 * 项目（设计文档 §3、§10.2 project.json）。
 * Project 是路径、计划、任务、记忆、配置的边界；计划/任务/Run/记忆等记录
 * 存放于项目目录内（§10.2），因此这些记录类型不重复携带 projectId。
 */

import type { EpochMillis, ProjectId } from "./common.js";

/**
 * 工作台"已登记项目"的注册表条目（全局 §10.1 projects.json）。
 *
 * 与完整 {@link Project}（项目内 §10.2 project.json）区分：注册表只回答项目列表页
 * （§11.1「我有哪些项目」）需要的最小信息——身份、显示名、根路径、登记时间；
 * 角色绑定 / 权限策略 / 输出语言等完整配置随后写入项目自身的 project.json，
 * 依赖 Profile 存在，故不在登记时强求。ProjectRegistryEntry 是 Project 的严格子集。
 */
export interface ProjectRegistryEntry {
  /** 项目内部唯一 ID（与最终 project.json 的 id 一致）。 */
  readonly id: ProjectId;
  /** 项目显示名（默认取根目录名，可改）。 */
  readonly name: string;
  /** 项目根路径（`.workbench/` 的宿主目录，§10.2）。 */
  readonly rootPath: string;
  /** 项目登记进工作台的时间（epoch 毫秒）。 */
  readonly createdAt: EpochMillis;
  /**
   * T11.8 —— AI 窗口除项目目录外还能写的目录（绝对路径）。只有用户在项目卡片里能改；
   * 存在用户目录下的 projects.json，不放进项目，AI 改不了。缺省没有。
   */
  readonly outsideWriteDirs?: readonly string[];
  /**
   * T11.20 —— Claude 沙盒里命令能多连的域名（默认名单之外的）。和 outsideWriteDirs 一样只有用户能改、
   * 存在 projects.json。缺省只用默认名单（见 sandbox-network.ts）。
   */
  readonly sandboxNetworkDomains?: readonly string[];
  /**
   * Claude 沙盒外能跑的命令（Tony 2026-12-12 定，见 sandbox-commands.ts）。和 outsideWriteDirs 一样只有用户能改、
   * 存在 projects.json。缺省没有，命令全在沙盒里。
   */
  readonly sandboxOutsideCommands?: readonly string[];
  /**
   * T11.9 —— 这个项目启用的技能（技能库里的原名）。只有用户在项目卡片里能改，
   * 存在 projects.json，不放进项目。缺省一个都不启用。
   */
  readonly skills?: readonly string[];
}
