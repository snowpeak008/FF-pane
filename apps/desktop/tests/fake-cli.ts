/**
 * 测试里放在 PATH 上的假 CLI。Windows 上各测试自己写 npm 那种 `.cmd` 垫片；
 * Mac、Linux 上找的是同名的可执行文件，这里补一个转给同一个 `.js` 的 sh 脚本。
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function writePosixCliShim(binDir: string, name: string): void {
  if (process.platform === "win32") {
    return;
  }
  const script = join(binDir, "node_modules", name, "bin", `${name}.js`);
  writeFileSync(join(binDir, name), `#!/bin/sh\nexec node '${script}' "$@"\n`, {
    encoding: "utf8",
    mode: 0o755,
  });
}
