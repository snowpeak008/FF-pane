/**
 * 七-1 第 7 步：管理记录同步到 B（docs/远程多平台与联机方式计划.md §6）。
 * - B 的存放：路径只能在 tasks/threads/briefs 下；分块送、最后核对；追加要对得上大小；
 * - A 的同步：第一次全量、之后只送新增的部分、整个重写的整个送、每轮有上限；
 *   B 上丢了的重连后重送；对方离线就先不送。
 */

import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteRequest, RemoteResponse } from "../src/main/remote/protocol";
import {
  ackOwnerNotes,
  addOwnerNote,
  appendRecords,
  cleanRecordsPath,
  listOwnerNotes,
  listRecordsFolders,
  markRecordsSynced,
  putRecordsChunk,
  recordsFolderName,
  recordsSizes,
} from "../src/main/remote/records-store";
import { RecordsSyncer } from "../src/main/remote/records-sync";
import { readRemoteRecords } from "../src/main/remote/records-view";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-records-"));
  dirs.push(dir);
  return dir;
}
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

describe("B 存同步来的记录", () => {
  it("路径只能在 tasks、threads、briefs 下，不能出去", () => {
    expect(cleanRecordsPath("tasks/active.json")).toBe("tasks/active.json");
    expect(cleanRecordsPath("threads/2026-12-12-队.md")).toBe("threads/2026-12-12-队.md");
    for (const bad of [
      "../x",
      "tasks/../../x",
      "canvas/a.png",
      "tasks",
      "/tasks/a",
      "tasks\\a",
      "tasks//a",
      "tasks/a.ffpart",
      "C:/x",
    ]) {
      expect(cleanRecordsPath(bad)).toBeUndefined();
    }
    expect(recordsFolderName('A: 电脑/"1"', "aaaaaaaa-1111-4111")).toBe("A 电脑1-aaaaaaaa");
  });

  it("分块送：最后一块到了核对整个文件再换上；校验对不上不换", async () => {
    const root = tempDir();
    const content = Buffer.from("0123456789");
    const sum = sha(content);
    expect(
      await putRecordsChunk(root, {
        path: "briefs/a.md",
        offset: 0,
        data: content.subarray(0, 4),
        size: 10,
        sha256: sum,
      }),
    ).toEqual({ ok: true, size: 4 });
    // 中间这块的位置不对
    expect(
      await putRecordsChunk(root, {
        path: "briefs/a.md",
        offset: 6,
        data: content.subarray(6),
        size: 10,
        sha256: sum,
      }),
    ).toMatchObject({ ok: false, reason: "mismatch" });
    expect(
      await putRecordsChunk(root, {
        path: "briefs/a.md",
        offset: 4,
        data: content.subarray(4),
        size: 10,
        sha256: sum,
      }),
    ).toEqual({ ok: true, size: 10 });
    expect(readFileSync(join(root, "briefs", "a.md"), "utf8")).toBe("0123456789");
    expect(
      await putRecordsChunk(root, {
        path: "briefs/b.md",
        offset: 0,
        data: Buffer.from("x"),
        size: 1,
        sha256: sha("y"),
      }),
    ).toMatchObject({ ok: false, reason: "mismatch" });
    expect(await recordsSizes(root)).toEqual({ "briefs/a.md": 10 });
    expect(
      await putRecordsChunk(root, {
        path: "../evil",
        offset: 0,
        data: Buffer.from("x"),
        size: 1,
        sha256: sha("x"),
      }),
    ).toMatchObject({ ok: false, reason: "bad" });
  });

  it("路上有链接（junction）指到记录目录外面：不写", async () => {
    const root = tempDir();
    const outside = tempDir();
    mkdirSync(join(root, "tasks"), { recursive: true });
    symlinkSync(outside, join(root, "tasks", "x"), "junction");
    const data = Buffer.from("evil");
    expect(
      await putRecordsChunk(root, {
        path: "tasks/x/evil.bat",
        offset: 0,
        data,
        size: 4,
        sha256: sha(data),
      }),
    ).toMatchObject({ ok: false, reason: "bad" });
    expect(await appendRecords(root, { path: "tasks/x/evil.bat", offset: 0, data })).toMatchObject({
      ok: false,
      reason: "bad",
    });
    expect(existsSync(join(outside, "evil.bat"))).toBe(false);
  });

  it("追加：B 上的大小必须正好是 offset，重发同一块不会追加两遍", async () => {
    const root = tempDir();
    await putRecordsChunk(root, {
      path: "threads/index.jsonl",
      offset: 0,
      data: Buffer.from("a\n"),
      size: 2,
      sha256: sha("a\n"),
    });
    expect(
      await appendRecords(root, {
        path: "threads/index.jsonl",
        offset: 2,
        data: Buffer.from("b\n"),
      }),
    ).toEqual({ ok: true, size: 4 });
    expect(
      await appendRecords(root, {
        path: "threads/index.jsonl",
        offset: 2,
        data: Buffer.from("b\n"),
      }),
    ).toMatchObject({
      ok: false,
      reason: "mismatch",
    });
    expect(readFileSync(join(root, "threads", "index.jsonl"), "utf8")).toBe("a\nb\n");
  });
});

/** A 和 B 两边的项目，中间用假的「发请求」直接调 B 的存放（不走 SSH，坏网另有测试）。 */
function setup() {
  const aRoot = tempDir();
  const bRoot = tempDir();
  const ffA = join(aRoot, ".ffpane");
  mkdirSync(join(ffA, "tasks", "archive"), { recursive: true });
  mkdirSync(join(ffA, "tasks", "backup"), { recursive: true });
  mkdirSync(join(ffA, "threads"), { recursive: true });
  mkdirSync(join(ffA, "briefs"), { recursive: true });
  const store = join(bRoot, ".ffpane", "remote", "A-aaaaaaaa");
  const requests: RemoteRequest[] = [];
  let online = true;
  let now = 1000;
  let managerOnline = true;
  let dropAck = false;
  const delivered: { projectId: string; text: string; deviceName: string }[] = [];
  const request = async (_deviceId: string, r: RemoteRequest): Promise<RemoteResponse> => {
    requests.push(r);
    if (!online) {
      return { ok: false, code: "offline", error: "连不上" };
    }
    switch (r.op) {
      case "records.state":
        return { ok: true, sizes: await recordsSizes(store) };
      case "records.done":
        await markRecordsSynced(store, { lastSyncAt: now, deviceName: "A", deviceId: "aaaaaaaa" });
        return { ok: true };
      case "records.put": {
        const result = await putRecordsChunk(store, {
          path: r.path,
          offset: r.offset,
          data: Buffer.from(r.dataBase64, "base64"),
          size: r.size,
          sha256: r.sha256,
        });
        return result.ok ? { ok: true } : { ok: false, code: "mismatch", error: result.error };
      }
      case "records.append": {
        const result = await appendRecords(store, {
          path: r.path,
          offset: r.offset,
          data: Buffer.from(r.dataBase64, "base64"),
        });
        return result.ok ? { ok: true } : { ok: false, code: "mismatch", error: result.error };
      }
      case "records.notes":
        return {
          ok: true,
          ownerNotes: (await listOwnerNotes(store)).filter((n) => !n.delivered),
        };
      case "records.notes-ack":
        if (dropAck) {
          // 假装 B 收到前断了：这一下没记上
          return { ok: false, code: "transport", error: "断了" };
        }
        await ackOwnerNotes(store, r.ids, now);
        return { ok: true };
      default:
        return { ok: false, code: "bad-request", error: "?" };
    }
  };
  const syncer = new RecordsSyncer({
    targets: async () => [
      {
        deviceId: "B",
        projectId: "a1",
        projectRoot: aRoot,
        remoteProjectId: "b1",
        deviceName: "B 电脑",
      },
    ],
    canSync: () => true,
    request,
    deliverNote: async (input) => {
      if (!managerOnline) {
        return false;
      }
      delivered.push(input);
      return true;
    },
    manifestDir: join(tempDir(), "manifests"),
    now: () => now,
  });
  return {
    ffA,
    store,
    bRoot,
    syncer,
    requests,
    setOnline: (value: boolean) => {
      online = value;
    },
    advance: (ms: number) => {
      now += ms;
    },
    delivered,
    setManagerOnline: (value: boolean) => {
      managerOnline = value;
    },
    setDropAck: (value: boolean) => {
      dropAck = value;
    },
  };
}

describe("A 把管理记录同步到 B", () => {
  it("第一次全量（不含 backup）；之后线程只送新增的部分，账本整个重写的整个送；没变的不送", async () => {
    const s = setup();
    writeFileSync(join(s.ffA, "tasks", "active.json"), JSON.stringify({ tasks: [] }));
    writeFileSync(join(s.ffA, "tasks", "backup", "active-1.json"), "备份不同步");
    writeFileSync(join(s.ffA, "threads", "index.jsonl"), `${"x".repeat(5000)}\n`);
    writeFileSync(join(s.ffA, "briefs", "计划.md"), "# 计划");
    await s.syncer.tick();
    expect(await recordsSizes(s.store)).toEqual({
      "briefs/计划.md": Buffer.byteLength("# 计划"),
      "tasks/active.json": Buffer.byteLength(JSON.stringify({ tasks: [] })),
      "threads/index.jsonl": 5001,
    });
    expect(readFileSync(join(s.store, "sync.json"), "utf8")).toContain('"deviceName": "A"');

    s.requests.length = 0;
    appendFileSync(join(s.ffA, "threads", "index.jsonl"), "新的一行\n");
    writeFileSync(join(s.ffA, "tasks", "active.json"), JSON.stringify({ tasks: [{ id: "t1" }] }));
    await s.syncer.tick();
    const appended = s.requests.filter((r) => r.op === "records.append");
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ path: "threads/index.jsonl", offset: 5001 });
    expect(
      s.requests.filter((r) => r.op === "records.put").map((r) => "path" in r && r.path),
    ).toEqual(["tasks/active.json"]);
    expect(
      readFileSync(join(s.store, "threads", "index.jsonl"), "utf8").endsWith("新的一行\n"),
    ).toBe(true);

    s.requests.length = 0;
    await s.syncer.tick();
    // 没变的不送（每轮只问一下 B 有没有主人的留言）
    expect(s.requests.map((r) => r.op)).toEqual(["records.notes"]);
  });

  it("每轮有上限：大文件分几轮送完", async () => {
    const s = setup();
    for (let i = 0; i < 5; i += 1) {
      writeFileSync(join(s.ffA, "briefs", `b${i}.md`), Buffer.alloc(1024 * 1024, 65 + i));
    }
    const first = await s.syncer.tick(2 * 1024 * 1024);
    expect(first).toBeGreaterThanOrEqual(2 * 1024 * 1024);
    expect(Object.keys(await recordsSizes(s.store)).length).toBeLessThan(5);
    while ((await s.syncer.tick(2 * 1024 * 1024)) > 0) {
      // 接着送
    }
    expect(Object.keys(await recordsSizes(s.store))).toHaveLength(5);
  });

  it("B 上的副本被删了：重连后先问 B 有什么，重送；对方离线时不送、过一会再试", async () => {
    const s = setup();
    writeFileSync(join(s.ffA, "briefs", "a.md"), "内容");
    await s.syncer.tick();
    rmSync(join(s.store, "briefs", "a.md"));
    s.syncer.invalidate("B");
    s.setOnline(false);
    await s.syncer.tick();
    s.setOnline(true);
    s.requests.length = 0;
    await s.syncer.tick();
    expect(s.requests).toEqual([]); // 还在离线的等待里
    s.advance(31_000);
    await s.syncer.tick();
    expect(readFileSync(join(s.store, "briefs", "a.md"), "utf8")).toBe("内容");
  });

  it("B 的面板读得到副本里的任务、消息和最后同步时间", async () => {
    const s = setup();
    writeFileSync(
      join(s.ffA, "tasks", "active.json"),
      JSON.stringify({
        tasks: [
          {
            id: "t1",
            title: "海面重做",
            detail: "",
            acceptance: "",
            status: "doing",
            createdAt: 1,
            updatedAt: 2,
            createdBy: { windowId: "m", title: "管理者", role: "manager" },
            events: [],
          },
        ],
      }),
    );
    writeFileSync(
      join(s.ffA, "threads", "index.jsonl"),
      `${JSON.stringify({
        v: 1,
        id: "m-1",
        ts: "2026-12-12T10:00:00.000Z",
        projectId: "a1",
        from: { windowId: "m", title: "管理者", role: "manager" },
        to: { windowId: "w", title: "执行者 1", role: "worker" },
        kind: "message",
        text: "先做海面",
        threadFile: "2026-12-12-队-m.md",
      })}\n`,
    );
    await s.syncer.tick();
    const view = await readRemoteRecords(s.bRoot, "b1", []);
    expect(view.folders).toHaveLength(1);
    expect(view.folders[0]).toMatchObject({
      deviceName: "A",
      lastSyncAt: 1000,
      tasks: [{ id: "t1", title: "海面重做", status: "doing" }],
      threads: [{ from: "管理者", to: "执行者 1", text: "先做海面" }],
    });
    expect((await listRecordsFolders(s.bRoot)).map((f) => f.folder)).toEqual(["A-aaaaaaaa"]);
  });
});

describe("B 的主人留言（§6.4）", () => {
  it("A 同步时取走、送到管理者那里、告诉 B 送到了；没有管理者时留着下次送；告诉 B 的那一下丢了也不送两遍", async () => {
    const s = setup();
    await addOwnerNote(s.store, "  先别动 Unity 的存档目录  ", 500);
    // A 这边没有管理者窗口：送不到，B 上还留着
    s.setManagerOnline(false);
    await s.syncer.tick();
    expect(s.delivered).toEqual([]);
    expect((await listOwnerNotes(s.store))[0]).toMatchObject({ delivered: false });
    // 有管理者了，但告诉 B 的那一下丢了
    s.setManagerOnline(true);
    s.setDropAck(true);
    await s.syncer.tick();
    expect(s.delivered).toEqual([
      { projectId: "a1", text: "先别动 Unity 的存档目录", deviceName: "B 电脑" },
    ]);
    // 网好了：B 还会给这条，A 记得送过，不再送，只告诉 B
    s.setDropAck(false);
    s.advance(31_000);
    await s.syncer.tick();
    expect(s.delivered).toHaveLength(1);
    expect((await listOwnerNotes(s.store))[0]).toMatchObject({ delivered: true });
    await expect(addOwnerNote(s.store, "   ", 1)).rejects.toThrow("留言不能空");
  });
});
