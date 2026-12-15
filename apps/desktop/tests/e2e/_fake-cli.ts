/**
 * e2e 里放在 PATH 上的假 CLI。Windows 上各 spec 自己写 npm 那种 `.cmd` 垫片；
 * Mac、Linux 上找的是同名的可执行文件，这里补一个转给同一个 `.js` 的 sh 脚本。
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function writePosixCliShim(binDir: string, name: string, script?: string): void {
  if (process.platform === "win32") {
    return;
  }
  const target = script ?? join(binDir, "node_modules", name, "bin", `${name}.js`);
  writeFileSync(join(binDir, name), `#!/bin/sh\nexec node '${target}' "$@"\n`, {
    encoding: "utf8",
    mode: 0o755,
  });
}

/** Mac、Linux 上的一个 sh 脚本（Windows 上的 `.cmd` 写法对应过来）。 */
export function writePosixScript(binDir: string, name: string, body: string): void {
  if (process.platform === "win32") {
    return;
  }
  writeFileSync(join(binDir, name), `#!/bin/sh\n${body}\n`, { encoding: "utf8", mode: 0o755 });
}
