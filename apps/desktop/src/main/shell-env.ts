/**
 * Mac、Linux：从登录 shell 拿 PATH 和语言环境（远程八，docs/远程多平台与联机方式计划.md §19 第 5 步）。
 *
 * 从程序坞、Finder 打开的程序只拿到系统给的 PATH（/usr/bin:/bin:/usr/sbin:/sbin），
 * 装在 Homebrew、~/.local/bin、nvm、volta 里的 claude、codex、node 都找不到，开 AI 窗口就失败、钩子也装不上。
 * 启动时跑一次用户的登录 shell（`$SHELL -ilc env`，最多等 5 秒），把它的 PATH 并到 FF-pane 自己的环境里
 * （原来有的目录不丢）；没有 LANG 时也拿它的。只读，不改用户的任何文件。Windows 不用。
 */

import { execFile } from "node:child_process";

const START = "__FFPANE_ENV_START__";
const END = "__FFPANE_ENV_END__";
const TIMEOUT_MS = 5000;

/** 从输出里取两个标记中间的环境（一行一个 KEY=VALUE，跨行的值不要）。 */
export function parseEnvBlock(output: string): Record<string, string> {
  const start = output.indexOf(START);
  const end = output.indexOf(END, start + START.length);
  if (start < 0 || end < 0) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const line of output.slice(start + START.length, end).split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match?.[1] !== undefined) {
      out[match[1]] = match[2] ?? "";
    }
  }
  return out;
}

/** 要改哪些变量：PATH 用登录 shell 的、再接上原来有它没有的目录；没有 LANG 时用它的。 */
export function mergeLoginEnv(
  current: NodeJS.ProcessEnv,
  login: Readonly<Record<string, string>>,
): Record<string, string> {
  const changes: Record<string, string> = {};
  const loginPath = login["PATH"];
  if (loginPath !== undefined && loginPath !== "") {
    const dirs = loginPath.split(":").filter((dir) => dir !== "");
    for (const dir of (current["PATH"] ?? "").split(":")) {
      if (dir !== "" && !dirs.includes(dir)) {
        dirs.push(dir);
      }
    }
    const merged = dirs.join(":");
    if (merged !== current["PATH"]) {
      changes["PATH"] = merged;
    }
  }
  for (const key of ["LANG", "LC_ALL", "LC_CTYPE"]) {
    const value = login[key];
    if (
      (current[key] === undefined || current[key] === "") &&
      value !== undefined &&
      value !== ""
    ) {
      changes[key] = value;
    }
  }
  return changes;
}

/** 用哪个 shell：$SHELL，没有就按系统给默认的。 */
export function loginShell(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const shell = env["SHELL"];
  if (shell?.startsWith("/") === true && shell !== undefined) {
    return shell;
  }
  return platform === "darwin" ? "/bin/zsh" : "/bin/bash";
}

/** 启动时调一次。出错、超时都不影响启动（照原来的环境）。 */
export async function importLoginShellEnv(
  platform: NodeJS.Platform = process.platform,
  log: (message: string) => void = () => {},
): Promise<void> {
  if (platform === "win32") {
    return;
  }
  const shell = loginShell(process.env, platform);
  const output = await new Promise<string>((resolve) => {
    execFile(
      shell,
      ["-ilc", `printf '%s\\n' '${START}'; env; printf '%s\\n' '${END}'`],
      {
        timeout: TIMEOUT_MS,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        // 别让 oh-my-zsh 之类在这时候问要不要更新
        env: { ...process.env, DISABLE_AUTO_UPDATE: "true", ZSH_DISABLE_COMPFIX: "true" },
      },
      (error, stdout) => {
        if (error !== null && stdout === "") {
          log(`没从登录 shell 拿到环境：${error.message}`);
        }
        resolve(stdout ?? "");
      },
    );
  });
  const changes = mergeLoginEnv(process.env, parseEnvBlock(output));
  for (const [key, value] of Object.entries(changes)) {
    process.env[key] = value;
  }
}
