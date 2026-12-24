/**
 * 编译 resources/ffpane-tools.exe（docs/agy工具小程序计划.md §2.1）。只在 Windows 上，用系统自带的 C# 编译器。
 * 源码的摘要写进 exe 的版本信息，单测拿它核对，防止改了源码忘了重新编译。
 *
 * 用法：node apps/desktop/scripts/build-ffpane-tools.mjs
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const resources = resolve(dirname(fileURLToPath(import.meta.url)), "..", "resources");
const source = join(resources, "ffpane-tools", "FfpaneTools.cs");
const target = join(resources, "ffpane-tools.exe");
const csc = join(
  process.env.SystemRoot ?? "C:\\Windows",
  "Microsoft.NET",
  "Framework64",
  "v4.0.30319",
  "csc.exe",
);

// 换行统一后再算，免得检出成 CRLF 时对不上
const digest = createHash("sha256")
  .update(readFileSync(source, "utf8").replaceAll("\r\n", "\n"))
  .digest("hex");
const temp = mkdtempSync(join(tmpdir(), "ffpane-tools-"));
try {
  const info = join(temp, "Info.cs");
  writeFileSync(
    info,
    `[assembly: System.Reflection.AssemblyTitle("FF-pane tools")]\n[assembly: System.Reflection.AssemblyInformationalVersion("source-${digest}")]\n`,
  );
  // winexe：Antigravity 这类没有控制台的程序拉起它时，不会闪一个黑窗口
  execFileSync(
    csc,
    [
      "/nologo",
      "/target:winexe",
      "/platform:anycpu",
      "/optimize+",
      "/warnaserror+",
      "/codepage:65001",
      "/utf8output",
      `/win32icon:${join(resources, "icon", "icon.ico")}`,
      `/out:${target}`,
      source,
      info,
    ],
    { stdio: "inherit" },
  );
  console.log(`已编译 ${target}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
