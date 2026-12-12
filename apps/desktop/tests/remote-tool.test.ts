/**
 * 远程主机第三期：工作台工具 ffpane_remote / ffpane_remote_view。
 * 先用假的依赖测参数、档、工作区选择、结果文字；再用真的 B（内置 SSH 服务 + 真 PowerShell 会话）走一遍。
 */

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pairWithDevice, RemoteDevicePool } from "../src/main/remote/client";
import type { KnownDevice } from "../src/main/remote/client-config";
import {
  EMPTY_HOST_CONFIG,
  type HostConfig,
  withPeer,
  withPeerFeatures,
  withShare,
} from "../src/main/remote/host-config";
import { createHostHandler } from "../src/main/remote/host-handler";
import { startHostServer } from "../src/main/remote/host-server";
import { HostSessions } from "../src/main/remote/host-sessions";
import { PairingCodes } from "../src/main/remote/pairing";
import {
  DEFAULT_LOCAL_FEATURES,
  featureFields,
  type RemoteRequest,
  type RemoteResponse,
} from "../src/main/remote/protocol";
import {
  executeRemoteTool,
  REMOTE_TOOL_NAME,
  REMOTE_VIEW_TOOL_NAME,
  type RemoteToolDeps,
  type RemoteWorkspaceInfo,
  remoteRoleNote,
} from "../src/main/remote/remote-tool";
import { generateEd25519KeyPair } from "../src/main/remote/ssh2-lib";

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function tempDir(prefix = "ffpane-rtool-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const WS: RemoteWorkspaceInfo = {
  id: "w1",
  label: "后端",
  deviceId: "bbbbbbbb-2222",
  deviceName: "B 电脑",
  remoteProjectId: "p1",
  remoteProjectName: "服务器",
  maxPermission: "edit-exec",
  shell: "powershell",
  state: "online",
};

function fakeDeps(
  list: readonly RemoteWorkspaceInfo[],
  reply: (r: RemoteRequest) => RemoteResponse,
) {
  const sent: RemoteRequest[] = [];
  const deps: RemoteToolDeps = {
    workspaces: async () => list,
    request: async (_device, request) => {
      sent.push(request);
      return reply(request);
    },
    now: () => 1,
  };
  return { deps, sent };
}

const caller = (permission: "read-only" | "edit" | "edit-exec" | "yolo") => ({
  id: "win-1",
  title: "执行者 1",
  projectId: "a1",
  permission,
});

describe("工具参数和档", () => {
  it("两个工具各管各的 action", async () => {
    const { deps } = fakeDeps([WS], () => ({ ok: true }));
    expect(
      (await executeRemoteTool(REMOTE_VIEW_TOOL_NAME, caller("yolo"), { action: "shell" }, deps))
        .isError,
    ).toBe(true);
    expect(
      (await executeRemoteTool(REMOTE_TOOL_NAME, caller("yolo"), { action: "read" }, deps)).text,
    ).toContain("ffpane_remote_view");
  });

  it("没挂工作区、挂了多个没指明、名字不对，都说清楚", async () => {
    const none = fakeDeps([], () => ({ ok: true }));
    expect(
      (
        await executeRemoteTool(
          REMOTE_VIEW_TOOL_NAME,
          caller("yolo"),
          { action: "list" },
          none.deps,
        )
      ).text,
    ).toContain("没有挂远程工作区");
    const two = fakeDeps([WS, { ...WS, id: "w2", label: "前端" }], () => ({
      ok: true,
      entries: [],
    }));
    expect(
      (await executeRemoteTool(REMOTE_VIEW_TOOL_NAME, caller("yolo"), { action: "list" }, two.deps))
        .text,
    ).toContain("后端、前端");
    expect(
      (
        await executeRemoteTool(
          REMOTE_VIEW_TOOL_NAME,
          caller("yolo"),
          { action: "list", workspace: "数据库" },
          two.deps,
        )
      ).isError,
    ).toBe(true);
    const ok = await executeRemoteTool(
      REMOTE_VIEW_TOOL_NAME,
      caller("yolo"),
      { action: "list", workspace: "前端" },
      two.deps,
    );
    expect(ok.isError).toBeUndefined();
  });

  it("A 这边先按窗口的档拦：只读不能写、可改文件不能跑命令；请求里带上窗口和档", async () => {
    const { deps, sent } = fakeDeps([WS], () => ({
      ok: true,
      status: "done",
      output: "hi",
      exitCode: 0,
      cwd: "C:\\p",
      mode: "sandbox",
    }));
    expect(
      (
        await executeRemoteTool(
          REMOTE_TOOL_NAME,
          caller("read-only"),
          { action: "write", path: "a", content: "x" },
          deps,
        )
      ).isError,
    ).toBe(true);
    expect(
      (
        await executeRemoteTool(
          REMOTE_TOOL_NAME,
          caller("edit"),
          { action: "shell", command: "dir" },
          deps,
        )
      ).isError,
    ).toBe(true);
    expect(sent).toHaveLength(0);
    const result = await executeRemoteTool(
      REMOTE_TOOL_NAME,
      caller("edit-exec"),
      { action: "shell", command: "dir", waitSec: 500 },
      deps,
    );
    expect(result.text).toContain("[后端｜沙盒里｜结束，退出码 0，当前目录 C:\\p]");
    expect(result.text).toContain("hi");
    expect(sent[0]).toMatchObject({
      op: "shell.exec",
      projectId: "p1",
      command: "dir",
      waitSec: 120,
      caller: { windowId: "win-1", windowTitle: "执行者 1", permission: "edit-exec" },
    });
  });

  it("还在跑、对方暂停、对方的提示都写进结果", async () => {
    const running = fakeDeps([WS], () => ({
      ok: true,
      status: "running",
      output: "line 1",
      cwd: "C:\\p",
      notes: ["B 的主人手动执行了：dir"],
    }));
    const text = (
      await executeRemoteTool(
        REMOTE_TOOL_NAME,
        caller("yolo"),
        { action: "shell", command: "build" },
        running.deps,
      )
    ).text;
    expect(text).toContain("还在跑");
    expect(text).toContain("action=poll");
    expect(text).toContain("【对方的提示】");
    const paused = fakeDeps([WS], () => ({ ok: false, code: "paused", error: "对方暂停了" }));
    const result = await executeRemoteTool(
      REMOTE_TOOL_NAME,
      caller("yolo"),
      { action: "shell", command: "x" },
      paused.deps,
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain("等对方恢复");
  });

  it("角色说明：有工作区才有，写明用哪个工具", () => {
    expect(remoteRoleNote([])).toBeUndefined();
    const note = remoteRoleNote([WS]) ?? "";
    expect(note).toContain("后端：B 电脑 上的「服务器」");
    expect(note).toContain(REMOTE_TOOL_NAME);
    expect(note).toContain(REMOTE_VIEW_TOOL_NAME);
  });
});

const HOST_SCRIPT = resolve(__dirname, "../resources/remote/session-host.ps1");
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const A_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const B_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

describe.skipIf(process.platform !== "win32")("真的走一遍：A 的工具 → SSH → B 的会话", () => {
  it("列目录、写文件、跑命令、读文件、越出项目被拒；B 的上限压住 A 的档", async () => {
    const project = tempDir("ffpane-rtool-proj-");
    writeFileSync(join(project, "readme.txt"), "B 的项目");
    const hostKeys = generateEd25519KeyPair();
    let config: HostConfig = withShare(EMPTY_HOST_CONFIG, {
      projectId: "p1",
      maxPermission: "edit-exec",
      shell: "powershell",
    });
    const pairing = new PairingCodes(() => 1);
    const sessions = new HostSessions({
      globalRoot: tempDir("ffpane-rtool-root-"),
      hostScript: HOST_SCRIPT,
      sandboxEntry: "",
      execPath: process.execPath,
      srtWinPath: () => "",
      allowedDomains: async () => [],
      audit: async () => {},
      addNote: () => {},
      now: () => Date.now(),
      // 测试里不用真沙盒（另有单测），沙盒档也用普通 PowerShell 起
      launcher: (_mode, spec) =>
        spawn(
          POWERSHELL,
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            HOST_SCRIPT,
            "-Inbox",
            spec.inbox,
            "-Shell",
            spec.shell,
            "-StartDir",
            spec.startDir,
          ],
          { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
        ),
    });
    cleanups.push(() => sessions.close());
    const server = await startHostServer(
      { port: 0, host: "127.0.0.1" },
      {
        hostKey: hostKeys.privateKey,
        readConfig: async () => config,
        pairing,
        onPaired: async (event) => {
          config = withPeer(config, { ...event, name: "A", pairedAt: 1 });
          return config.peers.find((p) => p.deviceId === event.deviceId);
        },
        handle: createHostHandler({
          readConfig: async () => config,
          updatePeerName: async () => {},
          updatePeerFeatures: async (deviceId, features, featureVersions) => {
            config = withPeerFeatures(config, deviceId, features, featureVersions);
          },
          listProjects: async () => [{ id: "p1", name: "服务器", rootPath: project }],
          self: () => ({ deviceId: B_ID, name: "B 电脑" }),
          isPaused: () => false,
          execute: sessions.execute,
          now: () => Date.now(),
        }),
      },
    );
    cleanups.push(() => server.close());
    const a = generateEd25519KeyPair();
    const { code } = pairing.create(["p1"]);
    await pairWithDevice(
      { host: "127.0.0.1", port: server.port },
      { deviceId: A_ID, privateKey: a.privateKey },
      {
        expectedHostKey: hostKeys.publicKey,
        code,
        myName: "A",
        features: featureFields(DEFAULT_LOCAL_FEATURES),
      },
    );
    const device: KnownDevice = {
      deviceId: B_ID,
      name: "B 电脑",
      hostKey: hostKeys.publicKey,
      fingerprint: "f",
      host: "127.0.0.1",
      port: server.port,
      addedAt: 1,
    };
    const pool = new RemoteDevicePool({
      identity: () => ({ deviceId: A_ID, privateKey: a.privateKey }),
      now: () => 1,
    });
    cleanups.push(() => pool.close());
    const deps: RemoteToolDeps = {
      workspaces: async () => [{ ...WS, deviceId: B_ID }],
      request: (_id, request, timeoutMs) => pool.request(device, request, timeoutMs),
      now: () => 1,
    };

    const listed = await executeRemoteTool(
      REMOTE_VIEW_TOOL_NAME,
      caller("yolo"),
      { action: "list" },
      deps,
    );
    expect(listed.text).toContain("readme.txt");
    const wrote = await executeRemoteTool(
      REMOTE_TOOL_NAME,
      caller("yolo"),
      { action: "write", path: "src/main.py", content: "print('来自 A')\n" },
      deps,
    );
    expect(wrote.isError).toBeUndefined();
    expect(readFileSync(join(project, "src", "main.py"), "utf8")).toBe("print('来自 A')\n");
    const ran = await executeRemoteTool(
      REMOTE_TOOL_NAME,
      caller("yolo"),
      { action: "shell", command: "Get-Content src/main.py; $env:FFX = 'kept'" },
      deps,
    );
    expect(ran.text).toContain("print('来自 A')");
    // 对方上限是可改+跑命令，A 报全放开也只在沙盒档
    expect(ran.text).toContain("沙盒里");
    const again = await executeRemoteTool(
      REMOTE_TOOL_NAME,
      caller("yolo"),
      { action: "shell", command: "$env:FFX" },
      deps,
    );
    expect(again.text).toContain("kept");
    const read = await executeRemoteTool(
      REMOTE_VIEW_TOOL_NAME,
      caller("read-only"),
      { action: "read", path: "readme.txt" },
      deps,
    );
    expect(read.text).toContain("B 的项目");
    const escaped = await executeRemoteTool(
      REMOTE_TOOL_NAME,
      caller("yolo"),
      { action: "write", path: "../evil.txt", content: "x" },
      deps,
    );
    expect(escaped.isError).toBe(true);
    expect(escaped.text).toContain("不在项目里");
    const log = await executeRemoteTool(
      REMOTE_VIEW_TOOL_NAME,
      caller("read-only"),
      { action: "log" },
      deps,
    );
    expect(log.text).toContain("Get-Content src/main.py");
  }, 90_000);
});
