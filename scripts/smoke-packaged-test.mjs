#!/usr/bin/env node
/**
 * 打包后的冒烟：启动一份「测试用」的安装版 FF-pane，看它能起来、主要模块没报错，然后只关它自己。
 *
 * 规矩（2026-12-11，按程序名结束进程误关过 Tony 正在用的 FF-pane）：
 * - 把 release/win-unpacked 复制到 test-results/packaged-test，程序改名成 FF-pane-test.exe，
 *   任务管理器里一眼能分出来，也不会被「按名字结束 FF-pane.exe」连带；
 * - 数据目录、Electron 的 userData、CODEX_HOME 等都用临时目录；设 FF_PANE_E2E=1，不去动用户的 agy 插件；
 * - 只按进程号结束（连同子进程），绝不按程序名。
 *
 * 用法：node scripts/smoke-packaged-test.mjs [等待秒数，默认 15]
 */

import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "apps", "desktop", "release", "win-unpacked");
const base = join(root, "test-results", "packaged-test");
const appDir = join(base, "app");
const exe = join(appDir, "FF-pane-test.exe");
const waitSec = Number(process.argv[2] ?? 15);

if (!existsSync(join(source, "FF-pane.exe"))) {
  console.error(`没找到打好的程序：${source}（先 pnpm package）`);
  process.exit(2);
}

rmSync(base, { recursive: true, force: true });
mkdirSync(base, { recursive: true });
cpSync(source, appDir, { recursive: true });
renameSync(join(appDir, "FF-pane.exe"), exe);
const dirs = Object.fromEntries(
  ["data", "userdata", "codex", "claude", "grok"].map((name) => {
    const dir = join(base, name);
    mkdirSync(dir, { recursive: true });
    return [name, dir];
  }),
);

const child = spawn(exe, [`--user-data-dir=${dirs.userdata}`], {
  env: {
    ...process.env,
    FF_PANE_DATA_ROOT: dirs.data,
    FF_PANE_E2E: "1",
    CODEX_HOME: dirs.codex,
    CLAUDE_CONFIG_DIR: dirs.claude,
    GROK_HOME: dirs.grok,
  },
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: false,
});
let output = "";
child.stdout.on("data", (d) => {
  output += d;
});
child.stderr.on("data", (d) => {
  output += d;
});
console.log(`已启动 FF-pane-test.exe（进程 ${child.pid}），等 ${waitSec} 秒……`);

setTimeout(() => {
  // 只按进程号结束（/T 连同它起的子进程）
  spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  const logDir = join(dirs.data, "logs");
  const logs = existsSync(logDir)
    ? readdirSync(logDir)
        .map((name) => readFileSync(join(logDir, name), "utf8"))
        .join("\n")
    : "";
  const text = `${output}\n${logs}`;
  const problems = text
    .split(/\r?\n/)
    .filter((line) => /Uncaught|SyntaxError|没启动|没起来|failed init|init failed/i.test(line));
  const remoteReady = existsSync(join(dirs.data, "remote", "identity.json"));
  console.log(`远程主机身份：${remoteReady ? "已生成" : "没有"}`);
  if (problems.length > 0) {
    console.log("可疑的行：");
    for (const line of problems.slice(0, 20)) {
      console.log(`  ${line}`);
    }
    process.exit(1);
  }
  console.log("没看到启动错误。");
  process.exit(remoteReady ? 0 : 1);
}, waitSec * 1000);
