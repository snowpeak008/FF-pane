/**
 * 远程九（Linux，docs/远程多平台与联机方式计划.md §20）：
 * - 沙盒状态：装了 bubblewrap 也要真起一次，系统不让建用户命名空间时说清楚怎么放行；
 * - 打包后的 apply-seccomp 交给 sandbox-runtime；
 * - 没有钥匙环（basic_text）时不存密钥。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stablePosixHostScript } from "../src/main/remote/remote-main";
import { LINUX_USERNS_COMMANDS, linuxSandboxStatus } from "../src/main/remote/sandbox-admin";
import {
  type SandboxSessionSpec,
  sandboxConfigFor,
} from "../src/main/remote/sandbox-session-entry";
import { plainTextOnLinux } from "../src/main/secrets/safe-storage-backend";

describe("Linux 的沙盒状态", () => {
  it("都装了、真起得来：装好了", () => {
    expect(linuxSandboxStatus([], { ok: true, stderr: "" })).toEqual({ state: "installed" });
  });

  it("装了起不来、是用户命名空间被挡：说清楚，给只放行 bwrap 的办法", () => {
    const status = linuxSandboxStatus([], {
      ok: false,
      stderr: "bwrap: setting up uid map: Permission denied\n",
    });
    expect(status.state).toBe("not-installed");
    expect(status.detail).toContain("不让普通程序建用户命名空间");
    expect(status.installCommands).toEqual(LINUX_USERNS_COMMANDS);
    expect(LINUX_USERNS_COMMANDS.join("\n")).toContain("sudo tee /etc/apparmor.d/bwrap");
    expect(LINUX_USERNS_COMMANDS.join("\n")).toContain("userns,");
  });

  it("装了起不来、别的原因：把原话带上", () => {
    const status = linuxSandboxStatus([], { ok: false, stderr: "bwrap: Can't mount proc\n" });
    expect(status).toEqual({
      state: "not-installed",
      detail: "装了 bubblewrap 但起不来：bwrap: Can't mount proc",
    });
  });

  it("缺东西时先说缺什么（不用真起）", () => {
    expect(linuxSandboxStatus(["socat not installed"]).detail).toContain("socat");
  });
});

describe("打包后的 apply-seccomp", () => {
  const base: SandboxSessionSpec = {
    platform: "linux",
    srtWin: "",
    powershell: "",
    hostScript: "/opt/FF-pane/resources/remote/session-host.sh",
    shellPath: "/bin/bash",
    inbox: "/home/b/.aiworkbench/remote/sessions/x",
    projectRoot: "/home/b/game",
    startDir: "/home/b/game",
    shell: "bash",
    allowedDomains: [],
  };

  it("Linux 上给了就交给 sandbox-runtime；Mac、没给的不带", () => {
    const seccomp =
      "/opt/FF-pane/resources/app.asar.unpacked/node_modules/@anthropic-ai/sandbox-runtime/vendor/seccomp/x64/apply-seccomp";
    expect(sandboxConfigFor({ ...base, seccompApplyPath: seccomp })["seccomp"]).toEqual({
      applyPath: seccomp,
    });
    expect(sandboxConfigFor(base)["seccomp"]).toBeUndefined();
    expect(
      sandboxConfigFor({ ...base, platform: "darwin", seccompApplyPath: seccomp })["seccomp"],
    ).toBeUndefined();
  });
});

describe("密钥存储：Linux 上没有钥匙环时不存", () => {
  it("只有 Linux 的 basic_text 算不可用", () => {
    expect(plainTextOnLinux("linux", () => "basic_text")).toBe(true);
    expect(plainTextOnLinux("linux", () => "gnome_libsecret")).toBe(false);
    expect(plainTextOnLinux("linux", () => "kwallet5")).toBe(false);
    expect(plainTextOnLinux("darwin", () => "basic_text")).toBe(false);
    expect(
      plainTextOnLinux("linux", () => {
        throw new Error("app not ready");
      }),
    ).toBe(false);
  });
});

describe("会话脚本放在固定的位置（AppImage 的路径每次都变）", () => {
  it("复制到 <数据目录>/remote/session-host.sh，内容变了才重写；源文件没了就用原路径", () => {
    const root = mkdtempSync(join(tmpdir(), "ffpane-stable-"));
    try {
      const res = join(root, "res");
      mkdirSync(res);
      writeFileSync(join(res, "session-host.sh"), "echo v1\n");
      const data = join(root, "data");
      const target = stablePosixHostScript(join(res, "session-host.ps1"), data);
      expect(target).toBe(join(data, "remote", "session-host.sh"));
      expect(readFileSync(target, "utf8")).toBe("echo v1\n");
      writeFileSync(join(res, "session-host.sh"), "echo v2\n");
      stablePosixHostScript(join(res, "session-host.ps1"), data);
      expect(readFileSync(target, "utf8")).toBe("echo v2\n");
      const missing = join(root, "nowhere", "session-host.ps1");
      expect(stablePosixHostScript(missing, data)).toBe(join(root, "nowhere", "session-host.sh"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
