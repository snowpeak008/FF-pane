import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import { build, type Plugin } from "vite";

/**
 * 给普通 node / worker_threads 直接跑的脚本：每个单独打成一个 .mjs，不和主进程共用 chunk。
 * 放在主进程的多入口里时，和主进程共用的模块会被拆进 out/main/chunks/，而安装包只把
 * workbench-hook.mjs 拷到 resources/，chunks 留在 asar 里，普通 node 读不到（2.2.2 现场：
 * api-error-type 被拆出去，所有钩子和中转窗口的 apiKeyHelper 都报 ERR_MODULE_NOT_FOUND）。
 */
const STANDALONE_NODE_SCRIPTS: Record<string, string> = {
  // T10.6' 观察型 hook：安装包走 extraResources 放到 resources/，不进 asar。
  "workbench-hook": resolve(__dirname, "src/mcp/workbench-hook.ts"),
  // T11.12 主线程看门狗：主进程用 worker_threads 拉起，asarUnpack 解包。
  "watchdog-worker": resolve(__dirname, "src/main/diagnostics/watchdog-worker.ts"),
};

function standaloneNodeScripts(): Plugin {
  return {
    name: "ffpane-standalone-node-scripts",
    apply: "build",
    async closeBundle() {
      for (const [name, entry] of Object.entries(STANDALONE_NODE_SCRIPTS)) {
        const result = await build({
          configFile: false,
          root: __dirname,
          logLevel: "warn",
          build: {
            ssr: entry,
            outDir: "out/main",
            emptyOutDir: false,
            copyPublicDir: false,
            minify: false,
            rollupOptions: {
              output: { format: "es", entryFileNames: `${name}.mjs`, inlineDynamicImports: true },
            },
          },
        });
        // 只准有一个文件、只引 node: 内置模块；否则构建失败，不让坏包出去。
        const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) =>
          "output" in r ? r.output : [],
        );
        const chunks = outputs.filter((o) => o.type === "chunk");
        const bad = chunks.flatMap((c) =>
          [...c.imports, ...c.dynamicImports].filter((i) => !i.startsWith("node:")),
        );
        if (chunks.length !== 1 || bad.length > 0) {
          throw new Error(
            `${name}.mjs 必须是单个文件、只引 node: 内置模块：产出 ${chunks.length} 个 chunk，另引了 ${bad.join(", ") || "无"}`,
          );
        }
      }
    },
  };
}

export default defineConfig({
  main: {
    // dependencies（better-sqlite3 等原生/运行时依赖）不打进 bundle，保持外部 require
    plugins: [externalizeDepsPlugin(), standaloneNodeScripts()],
    build: {
      rollupOptions: {
        input: {
          // 主进程入口（electron-vite 的缺省入口，显式列出后不再自动推断）
          index: resolve(__dirname, "src/main/index.ts"),
          // T6.6 知识库检索 MCP sidecar：与主进程同为 Node 侧产物，故一并由 main 段构建，
          // 但它**不由主进程 require**，而是由 CLI Agent 作为独立进程拉起
          // （启动方式见 main/session/knowledge-tool.ts）。
          "knowledge-mcp": resolve(__dirname, "src/mcp/server.ts"),
          // T9.1 工作台自配置 MCP sidecar：同上进程模型（CLI 拉起、文件信箱与主进程通信）。
          "config-mcp": resolve(__dirname, "src/mcp/config-server.ts"),
          // workbench-hook.mjs / watchdog-worker.mjs 不在这里：见 STANDALONE_NODE_SCRIPTS。
          // T10.7a 工作台 MCP sidecar：与知识库 sidecar 相同，由 CLI 以 ELECTRON_RUN_AS_NODE 拉起。
          "workbench-mcp": resolve(__dirname, "src/mcp/workbench-server.ts"),
          // 外链 MCP sidecar：Antigravity / agy 通过外链插件拉起，经本机管道读 FF-pane 的计划和外链状态。
          "links-mcp": resolve(__dirname, "src/mcp/links-server.ts"),
          // 远程主机的沙盒小进程：主进程以 ELECTRON_RUN_AS_NODE 拉起，一个远程会话一个。
          "remote-sandbox-session": resolve(__dirname, "src/main/remote/sandbox-session-entry.ts"),
        },
        output: { entryFileNames: "[name].js" },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        // sandbox: true 要求 preload 为 CJS 单文件（Electron 的 ESM preload 必须关沙箱），
        // 输出 .cjs 以免被 package.json 的 "type": "module" 判定为 ESM
        // 十：远程桌面的两个小窗口（B 的截屏、A 的看画面）用的 preload 另外一份
        input: {
          index: resolve(__dirname, "src/preload/index.ts"),
          desktop: resolve(__dirname, "src/preload/desktop.ts"),
        },
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    // tailwindcss()：Tailwind v4 走 vite 插件，无 postcss/tailwind.config 文件；
    // 主题 token 与扫描范围均在 src/renderer/src/styles/theme.css 内声明（W3.1a）
    plugins: [react(), tailwindcss()],
    build: {
      rollupOptions: {
        // 十：远程桌面的小页面（不加载主界面）
        input: {
          index: resolve(__dirname, "src/renderer/index.html"),
          "desktop-capture": resolve(__dirname, "src/renderer/desktop-capture.html"),
          "desktop-view": resolve(__dirname, "src/renderer/desktop-view.html"),
        },
      },
    },
  },
});
