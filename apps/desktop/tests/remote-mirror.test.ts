/**
 * 七-2 第 4 步：存代码（docs/远程多平台与联机方式计划.md §6.3、§4.5）。
 * - .gitignore 的规则（根目录和子目录、否定、只管目录、** 、锚定）；
 * - B 的清单：排除 .gitignore 的、.git、.ffpane、Unity 的 Library、Temp，大文件不要；
 * - 真的走一遍：B 没开「存代码」时 A 没有镜像；开了以后镜像跟着 B 变（改、加、删）、文件只读、
 *   工具里写着镜像在哪、最后同步的时间；B 关掉开关以后 A 上的镜像整个没了。
 */

import { createSocket } from "node:dgram";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type RemoteShell, remoteShellsFor } from "../src/main/remote/host-config";
import type { KeyVault } from "../src/main/remote/identity";
import { ignoredBy, mirrorManifest, parseGitignore } from "../src/main/remote/mirror";
import { RemoteService } from "../src/main/remote/remote-service";
import { executeRemoteTool, REMOTE_VIEW_TOOL_NAME } from "../src/main/remote/remote-tool";

/** 本机能开的命令行（Windows 上 PowerShell，Mac、Linux 上 zsh / bash）：B 只让选本机有的。 */
const TEST_SHELL = remoteShellsFor(process.platform)[0] as RemoteShell;

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-mirror-"));
  dirs.push(dir);
  return dir;
}
function put(root: string, path: string, content: string | Buffer): void {
  const full = join(root, ...path.split("/"));
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

describe(".gitignore", () => {
  it("没有斜杠的哪一层都算；有斜杠的从 .gitignore 所在目录算；只管目录的；否定；**", () => {
    const rules = parseGitignore(
      ["# 注释", "*.log", "/build", "out/", "docs/**/*.tmp", "!keep.log", "**/cache"].join("\n"),
      "",
    );
    expect(ignoredBy(rules, "a.log", false)).toBe(true);
    expect(ignoredBy(rules, "src/deep/b.log", false)).toBe(true);
    expect(ignoredBy(rules, "keep.log", false)).toBe(false);
    expect(ignoredBy(rules, "build", true)).toBe(true);
    expect(ignoredBy(rules, "src/build", true)).toBe(false);
    expect(ignoredBy(rules, "out", true)).toBe(true);
    expect(ignoredBy(rules, "out", false)).toBe(false);
    expect(ignoredBy(rules, "docs/a/b/c.tmp", false)).toBe(true);
    expect(ignoredBy(rules, "docs/c.tmp", false)).toBe(true);
    expect(ignoredBy(rules, "x/y/cache", true)).toBe(true);
    expect(ignoredBy(rules, "src/main.ts", false)).toBe(false);
    // 子目录的 .gitignore 只管它下面
    const sub = parseGitignore("*.gen.cs", "Assets");
    expect(ignoredBy(sub, "Assets/Foo.gen.cs", false)).toBe(true);
    expect(ignoredBy(sub, "Other/Foo.gen.cs", false)).toBe(false);
  });

  it("B 的清单：排除 .gitignore 的、.git、.ffpane、Unity 的 Library 和 Temp，太大的文件不要", async () => {
    const root = tempDir();
    put(root, ".gitignore", "*.log\n/Secret/\n");
    put(root, "Assets/Scripts/Sea.cs", "class Sea {}");
    put(root, "Assets/.gitignore", "*.gen.cs\n");
    put(root, "Assets/Scripts/Sea.gen.cs", "// generated");
    put(root, "build.log", "log");
    put(root, "Secret/key.txt", "s");
    put(root, "Library/cache.bin", "x");
    put(root, "Temp/t.txt", "x");
    put(root, ".git/HEAD", "ref");
    put(root, ".ffpane/tasks/active.json", "{}");
    put(root, "Assets/Big.bin", Buffer.alloc(6 * 1024 * 1024));
    const manifest = await mirrorManifest(root);
    expect(manifest.files.map((f) => f.path).sort()).toEqual([
      ".gitignore",
      "Assets/.gitignore",
      "Assets/Scripts/Sea.cs",
    ]);
    expect(manifest.skipped).toBe(1);
  });
});

function memoryVault(): KeyVault {
  const store = new Map<string, string>();
  let n = 0;
  return {
    storeSecret: async (plain) => {
      n += 1;
      store.set(`k${n}`, plain);
      return `k${n}`;
    },
    revealSecret: async (ref) => {
      const value = store.get(ref);
      if (value === undefined) {
        throw new Error("没有");
      }
      return value;
    },
    forgetSecret: async (ref) => {
      store.delete(ref);
    },
  };
}

async function freePort(kind: "tcp" | "udp" = "tcp"): Promise<number> {
  if (kind === "udp") {
    const socket = createSocket("udp4");
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
    const port = socket.address().port;
    await new Promise<void>((resolve) => socket.close(() => resolve()));
    return port;
  }
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("真的走一遍：B 的项目在 A 上留一份只读镜像", () => {
  it("没开不留；开了跟着 B 变、只读、工具里写着在哪和最后同步时间；关了整个删掉", async () => {
    const discoveryPort = await freePort("udp");
    const bRoot = tempDir();
    put(bRoot, ".gitignore", "*.log\n");
    put(bRoot, "Assets/Scripts/Sea.cs", "class Sea { }");
    put(bRoot, "Assets/Scripts/Old.cs", "class Old { }");
    put(bRoot, "debug.log", "noise");
    put(bRoot, "Library/x.bin", "cache");

    const b = new RemoteService({
      globalRoot: tempDir(),
      vault: memoryVault(),
      listProjects: async () => [{ id: "bp", name: "B 项目", rootPath: bRoot }],
      bindHost: "127.0.0.1",
      discoveryPort,
      log: () => {},
      retryDelays: [5, 10],
    });
    await b.start();
    closers.push(() => b.close());
    await b.setPort(await freePort());
    await b.setEnabled(true);
    await b.setShare({ projectId: "bp", maxPermission: "edit", shell: TEST_SHELL });
    await b.createPairing(["bp"]);
    const host = await b.hostView();
    const port = host.listeningPort as number;

    const aGlobal = tempDir();
    const a = new RemoteService({
      globalRoot: aGlobal,
      vault: memoryVault(),
      listProjects: async () => [{ id: "ap", name: "A 项目", rootPath: tempDir() }],
      bindHost: "127.0.0.1",
      discoveryPort,
      log: () => {},
      retryDelays: [5, 10],
      mirrorIntervalMs: 3_600_000,
    });
    await a.start();
    closers.push(() => a.close());
    const probed = await a.probe("127.0.0.1", port);
    const device = await a.pair({
      host: "127.0.0.1",
      port,
      code: host.pairing?.code as string,
      hostKey: probed.hostKey,
    });
    await a.addWorkspace({
      projectId: "ap",
      deviceId: device.deviceId,
      remoteProjectId: "bp",
      label: "b",
    });
    const aId = (await b.hostView()).peers[0]?.deviceId as string;
    expect((await b.hostView()).peers[0]?.canMirror).toBe(true);

    // 没开「存代码」：不留镜像；直接要清单也被拒
    await a.mirrorTick();
    expect((await a.clientView()).workspaces[0]?.mirror).toBeUndefined();
    const denied = await a.request(device.deviceId, {
      op: "mirror.list",
      projectId: "bp",
      caller: { permission: "read-only" },
    });
    expect(denied).toMatchObject({ ok: false, code: "denied" });

    // B 的主人打开：A 打招呼时知道了，同步一轮
    await b.setPeerSwitch(aId, "mirror", true);
    await a.refresh();
    await a.mirrorTick();
    const mirror = (await a.clientView()).workspaces[0]?.mirror;
    expect(mirror?.files).toBe(3);
    const dir = mirror?.dir as string;
    expect(dir.startsWith(aGlobal)).toBe(true);
    expect(readFileSync(join(dir, "Assets", "Scripts", "Sea.cs"), "utf8")).toBe("class Sea { }");
    expect(existsSync(join(dir, "debug.log"))).toBe(false);
    expect(existsSync(join(dir, "Library"))).toBe(false);
    // 只读：顺手改不了
    expect(statSync(join(dir, "Assets", "Scripts", "Sea.cs")).mode & 0o200).toBe(0);
    expect(() => writeFileSync(join(dir, "Assets", "Scripts", "Sea.cs"), "hacked")).toThrow();

    // 工具里写着镜像在哪、最后同步的时间；角色说明里让它先在镜像里读
    const deps = a.toolDeps();
    const listed = await executeRemoteTool(
      REMOTE_VIEW_TOOL_NAME,
      { id: "w1", title: "执行者", projectId: "ap", permission: "edit" },
      { action: "workspaces" },
      deps,
    );
    expect(listed.text).toContain("代码镜像（只读，3 个文件，最后同步于 0 分钟前）");
    expect(listed.text).toContain(dir);

    // 镜像跟着 B 变：改了的、新加的进来，删了的没了
    await new Promise((resolve) => setTimeout(resolve, 20));
    put(bRoot, "Assets/Scripts/Sea.cs", "class Sea { int waves; }");
    put(bRoot, "Assets/Scripts/New.cs", "class New { }");
    rmSync(join(bRoot, "Assets", "Scripts", "Old.cs"));
    await a.mirrorTick();
    expect(readFileSync(join(dir, "Assets", "Scripts", "Sea.cs"), "utf8")).toBe(
      "class Sea { int waves; }",
    );
    expect(readFileSync(join(dir, "Assets", "Scripts", "New.cs"), "utf8")).toBe("class New { }");
    expect(existsSync(join(dir, "Assets", "Scripts", "Old.cs"))).toBe(false);

    // B 的主人关掉：A 上的镜像整个删掉
    await b.setPeerSwitch(aId, "mirror", false);
    await a.mirrorTick();
    expect(existsSync(dir)).toBe(false);
    expect((await a.clientView()).workspaces[0]?.mirror).toBeUndefined();
  }, 60_000);
});
