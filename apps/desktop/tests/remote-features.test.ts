/**
 * 功能兼容（设计 §5.10、开发计划 R6，Tony 2026-12-11）：只看功能、不看版本。
 * 两边打招呼时各报会的功能，只用两边都会的；交集外的两边都不用；
 * 唯一的例外是必需功能：一边要求、另一边没有，就不做，并说缺哪项功能。
 */

import { describe, expect, it } from "vitest";
import {
  EMPTY_HOST_CONFIG,
  type HostConfig,
  parseHostConfig,
  sameFeatures,
  withPeer,
  withPeerFeatures,
  withShare,
} from "../src/main/remote/host-config";
import { createHostHandler, type HostExecutor } from "../src/main/remote/host-handler";
import {
  agreeFeatures,
  DEFAULT_LOCAL_FEATURES,
  encodeRemoteRequest,
  type LocalFeatures,
  missingRequiredMessage,
  opsForFeatures,
  parseFeatureList,
  parseRemoteRequest,
  REMOTE_BASELINE_FEATURES,
  type RemoteRequest,
} from "../src/main/remote/protocol";
import { e2eLocalFeatures } from "../src/main/remote/remote-main";
import {
  executeRemoteTool,
  REMOTE_TOOL_NAME,
  REMOTE_VIEW_TOOL_NAME,
  type RemoteToolDeps,
  type RemoteWorkspaceInfo,
} from "../src/main/remote/remote-tool";
import { generateEd25519KeyPair } from "../src/main/remote/ssh2-lib";

const local = (features: readonly string[], required: readonly string[] = []): LocalFeatures => ({
  features,
  required,
  report: true,
});

describe("商量功能", () => {
  it("只用两边都会的；对方没报清单就当 2.1.x", () => {
    const mine = local(["shell", "session.read", "fs", "relay", "fs.delete"]);
    expect(agreeFeatures(mine, ["shell", "fs", "relay", "session.read", "fs.delete"], [])).toEqual({
      shared: ["shell", "session.read", "fs", "relay", "fs.delete"],
      peerMissing: [],
      selfMissing: [],
    });
    expect(agreeFeatures(mine, undefined, undefined).shared).toEqual(REMOTE_BASELINE_FEATURES);
    // 对方多会的，本机不会，也不用
    expect(agreeFeatures(local(["shell"]), ["shell", "fs", "x-new"], []).shared).toEqual(["shell"]);
  });

  it("必需功能缺了：分清是对方缺还是本机缺，提示只说功能不说版本", () => {
    const peerShort = agreeFeatures(local(["shell", "auth2"], ["auth2"]), ["shell"], []);
    expect(peerShort.peerMissing).toEqual(["auth2"]);
    expect(missingRequiredMessage(peerShort)).toBe(
      "对方的 FF-pane 缺少必需的功能（auth2），需要在那台电脑上更新",
    );
    const selfShort = agreeFeatures(local(["shell"]), ["shell", "auth2"], ["auth2"]);
    expect(selfShort.selfMissing).toEqual(["auth2"]);
    expect(missingRequiredMessage(selfShort)).toBe(
      "本机的 FF-pane 缺少对方要求的功能（auth2），需要更新本机",
    );
    expect(missingRequiredMessage(agreeFeatures(local(["shell"]), ["shell"], []))).toBeUndefined();
    expect(
      missingRequiredMessage(agreeFeatures(DEFAULT_LOCAL_FEATURES, undefined, undefined)),
    ).toBe(undefined);
  });

  it("对方报的名单：不是数组当没报，怪名字丢掉，重复的去掉", () => {
    expect(parseFeatureList(undefined)).toBeUndefined();
    expect(parseFeatureList("shell")).toBeUndefined();
    expect(parseFeatureList(["shell", "shell", "Bad Name", 3, "fs.write2", ""])).toEqual([
      "shell",
      "fs.write2",
    ]);
  });

  it("每个操作属于一项功能", () => {
    expect(opsForFeatures(["fs"])).toEqual(["fs.read", "fs.write", "fs.list"]);
    expect(opsForFeatures(["shell", "session.read"])).toEqual([
      "shell.exec",
      "shell.poll",
      "shell.interrupt",
      "session.read",
    ]);
    expect(opsForFeatures([])).toEqual([]);
  });
});

describe("请求格式里的功能", () => {
  it("hello 带上功能来回不变；不带就没有（2.1.x）", () => {
    const hello: RemoteRequest = { op: "hello", name: "A", features: ["shell"], required: [] };
    expect(parseRemoteRequest(encodeRemoteRequest(hello))).toEqual({ ok: true, request: hello });
    expect(parseRemoteRequest(JSON.stringify({ v: 1, op: "hello", name: "A" }))).toEqual({
      ok: true,
      request: { op: "hello", name: "A" },
    });
  });

  it("不认识的操作回 unsupported（不管带没带项目）", () => {
    expect(parseRemoteRequest(JSON.stringify({ v: 1, op: "fs.delete" }))).toMatchObject({
      ok: false,
      code: "unsupported",
    });
    expect(
      parseRemoteRequest(
        JSON.stringify({ v: 1, op: "toString", projectId: "p", caller: { permission: "edit" } }),
      ),
    ).toMatchObject({ ok: false, code: "unsupported" });
  });
});

describe("B 端记下每台电脑报的功能", () => {
  const key = generateEd25519KeyPair();
  const A_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";

  function setup(options: { features?: LocalFeatures; peerFeatures?: readonly string[] } = {}) {
    let config: HostConfig = withPeer(
      withShare(EMPTY_HOST_CONFIG, { projectId: "p1", maxPermission: "yolo", shell: "powershell" }),
      {
        deviceId: A_ID,
        name: "A",
        publicKey: key.publicKey,
        fingerprint: "x",
        pairedAt: 1,
        projectIds: ["p1"],
      },
    );
    if (options.peerFeatures !== undefined) {
      config = withPeerFeatures(config, A_ID, options.peerFeatures);
    }
    const executed: string[] = [];
    const execute: HostExecutor = async (_approved, request) => {
      executed.push(request.op);
      return { ok: true };
    };
    let featureWrites = 0;
    const handle = createHostHandler({
      readConfig: async () => config,
      updatePeerName: async () => {},
      updatePeerFeatures: async (deviceId, features) => {
        featureWrites += 1;
        config = withPeerFeatures(config, deviceId, features);
      },
      listProjects: async () => [{ id: "p1", name: "后端", rootPath: "C:/b/p1" }],
      self: () => ({ deviceId: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb", name: "B" }),
      isPaused: () => false,
      execute,
      now: () => 1,
      ...(options.features !== undefined
        ? { features: () => options.features as LocalFeatures }
        : {}),
    });
    const peer = () => config.peers[0] as HostConfig["peers"][number];
    return {
      run: (request: RemoteRequest) => handle(peer(), request, "lan"),
      executed,
      peer,
      featureWrites: () => featureWrites,
    };
  }
  const caller = { permission: "yolo" as const };

  it("hello 回本机的功能，记下对方报的；一样就不重写配置", async () => {
    const b = setup();
    const reply = await b.run({ op: "hello", name: "A", features: ["shell", "fs"], required: [] });
    expect(reply).toMatchObject({
      ok: true,
      features: DEFAULT_LOCAL_FEATURES.features,
      required: [],
    });
    expect(b.peer().features).toEqual(["shell", "fs"]);
    await b.run({ op: "hello", name: "A", features: ["shell", "fs"], required: [] });
    expect(b.featureWrites()).toBe(1);
    // 换回 2.1.x（不报）：记的也去掉
    await b.run({ op: "hello", name: "A" });
    expect(b.peer().features).toBeUndefined();
  });

  it("这台电脑没报过功能（2.1.x）：2.1 的操作照常做", async () => {
    const b = setup();
    expect(await b.run({ op: "fs.list", projectId: "p1", path: ".", caller })).toEqual({
      ok: true,
    });
    expect(await b.run({ op: "session.read", projectId: "p1", after: 0, caller })).toEqual({
      ok: true,
    });
    expect(b.executed).toEqual(["fs.list", "session.read"]);
  });

  it("交集外的操作不做，回 unsupported，不提版本", async () => {
    const b = setup({ peerFeatures: ["shell"] });
    const reply = await b.run({ op: "fs.read", projectId: "p1", path: "a.txt", caller });
    expect(reply).toEqual({ ok: false, code: "unsupported", error: "这个工作区没有这项操作" });
    expect(b.executed).toEqual([]);
    // 本机自己不会的也一样
    const narrow = setup({ features: local(["fs"]) });
    expect(
      await narrow.run({ op: "shell.exec", projectId: "p1", command: "dir", waitSec: 1, caller }),
    ).toMatchObject({ ok: false, code: "unsupported" });
  });

  it("缺本机要求的必需功能：除 hello 外都不做，告诉 A 要更新它自己", async () => {
    const b = setup({
      features: local([...REMOTE_BASELINE_FEATURES, "auth2"], ["auth2"]),
      peerFeatures: [...REMOTE_BASELINE_FEATURES],
    });
    expect(
      await b.run({ op: "hello", name: "A", features: [...REMOTE_BASELINE_FEATURES] }),
    ).toMatchObject({ ok: true, required: ["auth2"] });
    expect(await b.run({ op: "fs.list", projectId: "p1", path: ".", caller })).toEqual({
      ok: false,
      code: "missing-required",
      error: "本机的 FF-pane 缺少对方要求的功能（auth2），需要更新本机",
    });
    expect(b.executed).toEqual([]);
  });

  it("每台电脑报的功能存在 host.json 里，B 重启后还在；2.1.x 读到多的字段也不出错", () => {
    const base = withPeer(EMPTY_HOST_CONFIG, {
      deviceId: A_ID,
      name: "A",
      publicKey: key.publicKey,
      fingerprint: "x",
      pairedAt: 1,
      projectIds: [],
    });
    const withF = withPeerFeatures(base, A_ID, ["shell", "fs"]);
    expect(parseHostConfig(JSON.stringify(withF)).peers[0]?.features).toEqual(["shell", "fs"]);
    expect(parseHostConfig(JSON.stringify(base)).peers[0]?.features).toBeUndefined();
    expect(sameFeatures(["a"], ["a"])).toBe(true);
    expect(sameFeatures(undefined, [])).toBe(false);
    expect(sameFeatures(undefined, undefined)).toBe(true);
  });
});

describe("AI 的远程工具", () => {
  const WS: RemoteWorkspaceInfo = {
    id: "w1",
    label: "后端",
    deviceId: "bbbbbbbb-2222",
    deviceName: "B 电脑",
    remoteProjectId: "p1",
    remoteProjectName: "服务器",
    maxPermission: "yolo",
    shell: "powershell",
    state: "online",
  };
  const caller = { id: "w", title: "执行", projectId: "local", permission: "yolo" as const };
  const deps = (workspace: RemoteWorkspaceInfo): { sent: string[]; deps: RemoteToolDeps } => {
    const sent: string[] = [];
    return {
      sent,
      deps: {
        workspaces: async () => [workspace],
        request: async (_d: string, request: RemoteRequest) => {
          sent.push(request.op);
          return { ok: true as const, status: "done", output: "" };
        },
        now: () => 1,
      },
    };
  };

  it("两边都会全部功能时，工作区说明里不多写字", async () => {
    const { deps: d } = deps({ ...WS, ops: opsForFeatures(REMOTE_BASELINE_FEATURES) });
    const result = await executeRemoteTool(
      REMOTE_VIEW_TOOL_NAME,
      caller,
      { action: "workspaces" },
      d,
    );
    expect(result.text).not.toContain("能用的 action");
  });

  it("交集外的 action：说明里只列能用的；调了直接回「没有这项操作」，不发出去", async () => {
    const { deps: d, sent } = deps({ ...WS, ops: opsForFeatures(["shell"]) });
    const list = await executeRemoteTool(
      REMOTE_VIEW_TOOL_NAME,
      caller,
      { action: "workspaces" },
      d,
    );
    expect(list.text).toContain("能用的 action：shell、poll、interrupt");
    const read = await executeRemoteTool(
      REMOTE_VIEW_TOOL_NAME,
      caller,
      { action: "read", path: "a.txt" },
      d,
    );
    expect(read).toEqual({
      text: "「后端」没有这项操作（read）。能用的 action：shell、poll、interrupt",
      isError: true,
    });
    expect(read.text).not.toMatch(/版本|升级/);
    await executeRemoteTool(REMOTE_TOOL_NAME, caller, { action: "shell", command: "dir" }, d);
    expect(sent).toEqual(["shell.exec"]);
  });

  it("缺必需功能：工具直接说用不了、为什么", async () => {
    const blocked = "对方的 FF-pane 缺少必需的功能（auth2），需要在那台电脑上更新";
    const { deps: d, sent } = deps({ ...WS, blocked });
    const result = await executeRemoteTool(
      REMOTE_TOOL_NAME,
      caller,
      { action: "shell", command: "dir" },
      d,
    );
    expect(result).toEqual({ text: `「后端」（B 电脑）现在用不了：${blocked}`, isError: true });
    expect(sent).toEqual([]);
  });
});

describe("e2e 假装别的功能", () => {
  it("只在 e2e 里认；baseline 像 2.1.x 一样不报", () => {
    expect(e2eLocalFeatures({ FF_PANE_REMOTE_FEATURES: "shell" })).toBeUndefined();
    expect(e2eLocalFeatures({ FF_PANE_E2E: "1" })).toBeUndefined();
    expect(e2eLocalFeatures({ FF_PANE_E2E: "1", FF_PANE_REMOTE_FEATURES: "baseline" })).toEqual({
      features: REMOTE_BASELINE_FEATURES,
      required: [],
      report: false,
    });
    expect(
      e2eLocalFeatures({
        FF_PANE_E2E: "1",
        FF_PANE_REMOTE_FEATURES: "shell, x-new",
        FF_PANE_REMOTE_REQUIRED_FEATURES: "x-new",
      }),
    ).toEqual({ features: ["shell", "x-new"], required: ["x-new"], report: true });
  });
});
