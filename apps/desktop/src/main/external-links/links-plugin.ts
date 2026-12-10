/**
 * 外链插件（ffpane-links）：装进 agy 的插件目录，Antigravity 软件和 agy 命令行共用这套全局目录，
 * 所以软件里也能看到它（2026-11-30 Tony 在 App 的全局技能库里确认过工作台插件，同一机制）。
 * 计划 docs/外链总设计与Antigravity接入计划.md §3.1、§4。
 *
 * 和 ffpane-workbench 的区别：
 * - 工作台插件的令牌和管道名靠「FF-pane 开的 agy 窗口」把环境变量传给它；Antigravity 软件是用户自己开的，
 *   没有这些环境变量，所以外链插件改成启动时读一个接入口令文件（FF-pane 每次启动重写，退出时删）。
 * - 插件文件里只有口令文件的路径，没有令牌；FF-pane 没在运行时，工具返回「FF-pane 没有在运行」。
 * - 只读工具：计划文档、外链状态。第三期加领任务和回报，要用户在设置里另开「允许领任务」才能用。
 */

import { join } from "node:path";
import {
  AGY_PLUGIN_OWNER_FILE,
  AGY_PLUGIN_SCHEMA,
  type AgyPluginDef,
  type AgyPluginFiles,
  type AgyPluginSpec,
} from "../user-mods/agy-plugin";

/** 固定名字。 */
export const AGY_LINKS_PLUGIN_NAME = "ffpane-links";
/** 插件里的 MCP 服务器名。agent 看到的服务器名是 `<插件名>_<服务器名>`。 */
export const AGY_LINKS_SERVER_NAME = "ffpane-links";

export function buildLinksPluginFiles(spec: AgyPluginSpec): AgyPluginFiles {
  if (spec.endpointFile === undefined) {
    throw new Error("links plugin needs endpointFile");
  }
  const plugin = {
    name: AGY_LINKS_PLUGIN_NAME,
    version: String(AGY_PLUGIN_SCHEMA),
    description:
      "FF-pane 外链工具（读开发计划、看外链状态；用户允许后可领 FF-pane 派的任务并回报）。由 FF-pane 设置 → 外链里添加，可在那里卸载。",
  };
  const mcp = {
    mcpServers: {
      [AGY_LINKS_SERVER_NAME]: {
        command: spec.execPath,
        args: [join(spec.moduleDir, "links-mcp.js"), spec.endpointFile],
        env: { ELECTRON_RUN_AS_NODE: "1" },
      },
    },
  };
  const owner = {
    owner: "ff-pane",
    schema: AGY_PLUGIN_SCHEMA,
    note: "This plugin was added by FF-pane. Remove it in FF-pane settings (External links), or `agy plugin uninstall ffpane-links`.",
  };
  return {
    "plugin.json": `${JSON.stringify(plugin, null, 2)}\n`,
    "mcp_config.json": `${JSON.stringify(mcp, null, 2)}\n`,
    [AGY_PLUGIN_OWNER_FILE]: `${JSON.stringify(owner, null, 2)}\n`,
  };
}

export const LINKS_PLUGIN_DEF: AgyPluginDef = {
  name: AGY_LINKS_PLUGIN_NAME,
  build: buildLinksPluginFiles,
};
