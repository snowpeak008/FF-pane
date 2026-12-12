/**
 * 功能兼容（设计 §5.10、开发计划 R6，Tony 2026-12-11）：两边打招呼时各报会的功能，只用两边都会的；
 * 唯一的例外是核心（必需）功能：一边要求、另一边没有，就不做，并说缺哪项功能。
 * 七-1 起每个功能带小版本（docs/远程多平台与联机方式计划.md §11）：重叠取最高，没重叠当没有。
 */

import { describe, expect, it } from "vitest";
import {
  EMPTY_HOST_CONFIG,
  type HostConfig,
  parseHostConfig,
  sameFeatures,
  sameFeatureVersions,
  withPeer,
  withPeerFeatures,
  withShare,
} from "../src/main/remote/host-config";
import { createHostHandler, type HostExecutor } from "../src/main/remote/host-handler";
import {
  agreeFeatures,
  DEFAULT_LOCAL_FEATURES,
  encodeRemoteRequest,
  featureFields,
  type LocalFeatures,
  missingRequiredMessage,
  opsForFeatures,
  parseFeatureList,
  parseFeatureVersions,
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
      versions: { shell: 1, "session.read": 1, fs: 1, relay: 1, "fs.delete": 1 },
      peerMissing: [],
      selfMissing: [],
      mismatched: [],
    });
    expect(agreeFeatures(mine, undefined, undefined).shared).toEqual(REMOTE_BASELINE_FEATURES);
    // 对方多会的，本机不会，也不用
    expect(agreeFeatures(local(["shell"]), ["shell", "fs", "x-new"], []).shared).toEqual(["shell"]);
  });

  it("核心功能缺了：分清是对方缺还是本机缺，提示写清楚要在哪台更新", () => {
    const peerShort = agreeFeatures(local(["shell", "auth2"], ["auth2"]), ["shell"], []);
    expect(peerShort.peerMissing).toEqual(["auth2"]);
    expect(missingRequiredMessage(peerShort)).toBe(
      "两台的远程功能差太多（缺 auth2），要在对方那台电脑上更新 FF-pane",
    );
    const selfShort = agreeFeatures(local(["shell"]), ["shell", "auth2"], ["auth2"]);
    expect(selfShort.selfMissing).toEqual(["auth2"]);
    expect(missingRequiredMessage(selfShort)).toBe(
      "两台的远程功能差太多（缺 auth2），要更新本机的 FF-pane",
    );
    expect(missingRequiredMessage(agreeFeatures(local(["shell"]), ["shell"], []))).toBeUndefined();
    // 2.1.x（不报功能）没有七-1 的核心功能 pair.rolling：要更新它
    expect(
      missingRequiredMessage(agreeFeatures(DEFAULT_LOCAL_FEATURES, undefined, undefined)),
    ).toBe("两台的远程功能差太多（缺 pair.rolling、msg.ack），要在对方那台电脑上更新 FF-pane");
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
      required: DEFAULT_LOCAL_FEATURES.required,
    });
    expect(b.peer().features).toEqual(["shell", "fs"]);
    await b.run({ op: "hello", name: "A", features: ["shell", "fs"], required: [] });
    expect(b.featureWrites()).toBe(1);
    // 换回 2.1.x（不报）：记的也去掉
    await b.run({ op: "hello", name: "A" });
    expect(b.peer().features).toBeUndefined();
  });

  it("这台电脑没报过功能（2.1.x）：缺核心功能 pair.rolling，除 hello 外都不做，告诉它要更新", async () => {
    const b = setup();
    expect(await b.run({ op: "fs.list", projectId: "p1", path: ".", caller })).toEqual({
      ok: false,
      code: "missing-required",
      error: "两台的远程功能差太多（缺 pair.rolling、msg.ack），要更新本机的 FF-pane",
    });
    expect(b.executed).toEqual([]);
  });

  it("报了这个版本的功能：操作照常做", async () => {
    const b = setup({ peerFeatures: [...DEFAULT_LOCAL_FEATURES.features] });
    expect(await b.run({ op: "fs.list", projectId: "p1", path: ".", caller })).toEqual({
      ok: true,
    });
    expect(b.executed).toEqual(["fs.list"]);
  });

  it("交集外的附加功能不做，回 unsupported，不提版本", async () => {
    const b = setup({ peerFeatures: ["shell", "fs", "pair.rolling", "msg.ack"] });
    const reply = await b.run({ op: "session.read", projectId: "p1", after: 0, caller });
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
      error: "两台的远程功能差太多（缺 auth2），要更新本机的 FF-pane",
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
    const { deps: d } = deps({ ...WS, ops: opsForFeatures(DEFAULT_LOCAL_FEATURES.features) });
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
    ).toMatchObject({ features: ["shell", "x-new"], required: ["x-new"], report: true });
  });
});

describe("功能小版本（§11）", () => {
  const ranged = (
    versions: Record<string, { version: number; min: number }>,
    required: readonly string[] = [],
  ): LocalFeatures => ({ features: Object.keys(versions), required, versions, report: true });

  it("两边范围重叠就用重叠里最高的；没重叠当没有、记成版本对不上", () => {
    const mine = ranged({ transfer: { version: 3, min: 2 }, mirror: { version: 1, min: 1 } });
    const agreed = agreeFeatures(mine, ["transfer", "mirror"], [], {
      transfer: { version: 5, min: 1 },
      mirror: { version: 4, min: 3 },
    });
    expect(agreed.shared).toEqual(["transfer"]);
    expect(agreed.versions).toEqual({ transfer: 3 });
    expect(agreed.mismatched).toEqual(["mirror"]);
    expect(agreed.peerMissing).toEqual([]);
  });

  it("只报名字不报版本（2.2.x）当版本 1：新版把最低版本升上去就配不上", () => {
    const mine = ranged({ shell: { version: 2, min: 1 }, fs: { version: 2, min: 2 } });
    const agreed = agreeFeatures(mine, ["shell", "fs"], []);
    expect(agreed.versions).toEqual({ shell: 1 });
    expect(agreed.mismatched).toEqual(["fs"]);
  });

  it("核心功能缺或版本对不上就不连，说明写清楚是哪样", () => {
    const mine = ranged(
      {
        "msg.ack": { version: 2, min: 2 },
        shell: { version: 1, min: 1 },
        fs: { version: 1, min: 1 },
      },
      ["msg.ack", "shell", "fs"],
    );
    const old = agreeFeatures(mine, ["shell"], [], { shell: { version: 1, min: 1 } });
    expect(old.peerMissing).toEqual(["msg.ack", "fs"]);
    expect(missingRequiredMessage(old)).toBe(
      "两台的远程功能差太多（缺 msg.ack、fs），要在对方那台电脑上更新 FF-pane",
    );
    const off = agreeFeatures(mine, ["msg.ack", "shell", "fs"], [], {
      "msg.ack": { version: 1, min: 1 },
    });
    expect(missingRequiredMessage(off)).toBe(
      "两台的远程功能差太多（msg.ack 版本对不上），要在对方那台电脑上更新 FF-pane",
    );
    // 对方的核心功能本机配不上：要更新本机
    const theirs = agreeFeatures(
      ranged({ shell: { version: 1, min: 1 }, fs: { version: 1, min: 1 } }),
      ["shell", "fs", "pair.rolling"],
      ["pair.rolling"],
    );
    expect(missingRequiredMessage(theirs)).toBe(
      "两台的远程功能差太多（缺 pair.rolling），要更新本机的 FF-pane",
    );
    // 版本对不上时落后的那边要更新，不管是谁当核心：本机 1，对方最低 2，本机要更新
    const behind = agreeFeatures(
      ranged({ shell: { version: 1, min: 1 }, fs: { version: 1, min: 1 } }, ["shell", "fs"]),
      ["shell", "fs"],
      undefined,
      { shell: { version: 2, min: 2 }, fs: { version: 1, min: 1 } },
    );
    expect(behind.peerMissing).toEqual([]);
    expect(missingRequiredMessage(behind)).toBe(
      "两台的远程功能差太多（shell 版本对不上），要更新本机的 FF-pane",
    );
  });

  it("附加功能对不上只是不用，照常连", () => {
    const mine = ranged(
      {
        shell: { version: 1, min: 1 },
        fs: { version: 1, min: 1 },
        transfer: { version: 2, min: 2 },
      },
      ["shell", "fs"],
    );
    const agreed = agreeFeatures(mine, ["shell", "fs", "transfer"], ["shell", "fs"], {
      transfer: { version: 1, min: 1 },
    });
    expect(missingRequiredMessage(agreed)).toBeUndefined();
    expect(agreed.shared).toEqual(["shell", "fs"]);
  });

  it("本机的功能表：shell、fs、pair.rolling、msg.ack 是核心；hello 带版本，编码再解析还是一样", () => {
    expect(DEFAULT_LOCAL_FEATURES.required).toEqual(["shell", "fs", "pair.rolling", "msg.ack"]);
    const fields = featureFields(DEFAULT_LOCAL_FEATURES);
    expect(fields.featureVersions).toMatchObject({ shell: [1, 1], fs: [1, 1] });
    const line = encodeRemoteRequest({ op: "hello", name: "A", ...fields });
    const parsed = parseRemoteRequest(line);
    expect(parsed.ok && parsed.request.op === "hello" && parsed.request.featureVersions).toEqual(
      fields.featureVersions,
    );
  });

  it("对方报的版本：不是对象当没报；怪名字、不是正整数、最低比现在高的丢掉", () => {
    expect(parseFeatureVersions(undefined)).toBeUndefined();
    expect(parseFeatureVersions([1, 2])).toBeUndefined();
    expect(
      parseFeatureVersions({
        ok: [3, 2],
        "Bad Name": [1, 1],
        frac: [1.5, 1],
        upside: [1, 2],
        zero: [0, 0],
        short: [1],
      }),
    ).toEqual({ ok: { version: 3, min: 2 } });
  });

  it("B 把每台电脑报的版本存进 host.json，重启后还在；没变不重写", async () => {
    const A_ID = "00000000-0000-4000-8000-00000000000a";
    const key = generateEd25519KeyPair();
    const base = withPeer(EMPTY_HOST_CONFIG, {
      deviceId: A_ID,
      name: "A",
      publicKey: key.publicKey,
      fingerprint: "x",
      pairedAt: 1,
      projectIds: [],
    });
    const saved = withPeerFeatures(base, A_ID, ["shell", "fs"], { shell: [2, 1], fs: [1, 1] });
    const reread = parseHostConfig(JSON.stringify(saved)).peers[0];
    expect(reread?.featureVersions).toEqual({ shell: [2, 1], fs: [1, 1] });
    expect(sameFeatureVersions(reread?.featureVersions, { shell: [2, 1], fs: [1, 1] })).toBe(true);
    expect(sameFeatureVersions(reread?.featureVersions, { shell: [2, 2], fs: [1, 1] })).toBe(false);
    expect(sameFeatureVersions(undefined, undefined)).toBe(true);
  });

  it("e2e：names-only 像 2.2.x 只报名字；名字@版本-最低 改版本", () => {
    expect(e2eLocalFeatures({ FF_PANE_E2E: "1", FF_PANE_REMOTE_FEATURES: "names-only" })).toEqual({
      features: DEFAULT_LOCAL_FEATURES.features,
      required: [],
      report: true,
    });
    const custom = e2eLocalFeatures({
      FF_PANE_E2E: "1",
      FF_PANE_REMOTE_FEATURES: "shell@2-2,fs,x-new@3",
    });
    expect(custom?.features).toEqual(["shell", "fs", "x-new"]);
    expect(custom?.versions).toMatchObject({
      shell: { version: 2, min: 2 },
      fs: { version: 1, min: 1 },
      "x-new": { version: 3, min: 3 },
    });
    expect(custom?.required).toEqual(DEFAULT_LOCAL_FEATURES.required);
  });
});
