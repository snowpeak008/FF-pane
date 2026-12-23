/**
 * 记忆按时机送达（docs/记忆按时机送达计划.md，2026-12-23）：挑条目、装箱、验收必查、开场目录、
 * 违反记数，以及接到 ffpane_tasks 上的效果。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { draftMemoryWhen, type MemoryEntry, type MemoryEntryId } from "@ff-pane/shared";
import { loadEntry, resolveProjectLayout } from "@ff-pane/storage";
import { afterEach, describe, expect, it } from "vitest";
import { programMomentName, readMemoryWhenArgs } from "../src/main/workbench/mcp-tools";
import {
  createMemoryServe,
  MEMORY_CATALOG_MAX_BYTES,
  MEMORY_REPEAT_VIOLATIONS,
  MEMORY_SERVE_MAX_ITEMS,
  MEMORY_STALE_DAYS,
  memoryMatches,
  memoryTimingReviewText,
  memoryUsageHints,
  mustChecksFor,
  PLAYBOOK_INLINE_MAX_BYTES,
  pickServedMemories,
  readCheckAnswers,
  readMemoryUsage,
  readPlaybook,
  renderMemoryCatalog,
  renderServedMemories,
  widenWhenFor,
  writePlaybook,
} from "../src/main/workbench/memory-serve";
import { bookReport, executeTasksTool, type TaskToolDeps } from "../src/main/workbench/task-tools";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-memserve-"));
  dirs.push(dir);
  return dir;
}

let seq = 0;
function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  seq += 1;
  return {
    id: `mem-${seq}` as MemoryEntryId,
    category: "rule",
    title: `规则 ${seq}`,
    body: "正文",
    status: "active",
    source: { kind: "user_manual" },
    confidence: "high",
    createdAt: 1000 + seq,
    updatedAt: 1000 + seq,
    ...overrides,
  };
}

describe("挑哪些条目", () => {
  it("只挑生效的、时机对得上的；限了类型的只给这类任务", () => {
    const testOnly = entry({ when: { types: ["TEST"], moments: ["assign"] } });
    const any = entry({ when: { moments: ["assign"] } });
    const verdictOnly = entry({ when: { moments: ["verdict"] } });
    const candidate = entry({ status: "candidate", when: { moments: ["assign"] } });
    const plain = entry();
    const all = [testOnly, any, verdictOnly, candidate, plain];
    const picked = (types: string[]) =>
      pickServedMemories(all, { moment: "assign", types }, {}).map((item) => item.id);
    expect(picked(["TEST"])).toEqual([any.id, testOnly.id]);
    expect(picked(["FEAT"])).toEqual([any.id]);
    expect(picked([])).toEqual([any.id]);
  });

  it("调用沙盒外程序时只看程序名，不看任务类型", () => {
    const blender = entry({ when: { types: ["ART"], moments: ["tool:blender"] } });
    expect(memoryMatches(blender, { moment: "tool:blender" })).toBe(true);
    expect(memoryMatches(blender, { moment: "tool:unity" })).toBe(false);
  });

  it("必查在前、违反多的在前；最多 MEMORY_SERVE_MAX_ITEMS 条，太长的跳过", () => {
    const many = Array.from({ length: MEMORY_SERVE_MAX_ITEMS + 3 }, () =>
      entry({ when: { moments: ["plan"] } }),
    );
    const must = entry({ when: { moments: ["plan", "verdict"] }, level: "must" });
    const huge = entry({ when: { moments: ["plan"] }, body: "长".repeat(3000) });
    const usage = { [many[0]?.id as string]: { violations: 3 } };
    const picked = pickServedMemories([...many, must, huge], { moment: "plan" }, usage);
    expect(picked.length).toBeLessThanOrEqual(MEMORY_SERVE_MAX_ITEMS);
    expect(picked[0]?.id).toBe(must.id);
    expect(picked[1]?.id).toBe(many[0]?.id);
    expect(picked.some((item) => item.id === huge.id)).toBe(false);
  });

  it("递出去的文字带编号、必查标记和正文", () => {
    const must = entry({ title: "返修修根因", body: "不许放宽断言", level: "must" });
    const text = renderServedMemories([must], { moment: "assign", types: ["BUG"] }) ?? "";
    expect(text).toContain("BUG 类任务派活时");
    expect(text).toContain(`［必查］返修修根因（${must.id}）`);
    expect(text).toContain("   不许放宽断言");
    expect(renderServedMemories([], { moment: "assign" })).toBeUndefined();
  });
});

describe("验收必查", () => {
  const a = entry({ when: { types: ["TEST"], moments: ["verdict"] }, level: "must" });
  const b = entry({ when: { moments: ["verdict"] }, level: "must" });
  const remind = entry({ when: { moments: ["verdict"] } });

  it("清单只收必查、时机含验收、类型对得上的", () => {
    expect(
      mustChecksFor([a, b, remind], ["TEST"], {})
        .map((item) => item.id)
        .sort(),
    ).toEqual([a.id, b.id].sort());
    expect(mustChecksFor([a, b, remind], ["FEAT"], {}).map((item) => item.id)).toEqual([b.id]);
  });

  it("每条都要回答；不在清单里的不收；有一条没过不能判通过", () => {
    const required = [a, b];
    expect(readCheckAnswers(required, undefined, "pass").ok).toBe(false);
    const missing = readCheckAnswers(required, [{ id: a.id, pass: true }], "pass");
    expect(missing.ok).toBe(false);
    expect(missing.ok ? "" : missing.error).toContain(b.id);
    expect(readCheckAnswers(required, [{ id: "mem-x", pass: true }], "pass").ok).toBe(false);
    const failed = [
      { id: a.id, pass: true },
      { id: b.id, pass: false, note: "又放宽了断言" },
    ];
    expect(readCheckAnswers(required, failed, "pass").ok).toBe(false);
    const rework = readCheckAnswers(required, failed, "rework");
    expect(rework.ok && rework.answers.filter((x) => !x.pass).map((x) => x.id)).toEqual([b.id]);
  });
});

describe("开场目录", () => {
  it("每条一行，必查和带时机的在前，装不下的只报个数，不超过上限", () => {
    const entries = [
      ...Array.from({ length: 80 }, (_, index) =>
        entry({ title: `一条很长的规则标题，用来撑满目录 ${index}` }),
      ),
      entry({ title: "必查那条", when: { types: ["TEST"], moments: ["verdict"] }, level: "must" }),
    ];
    const text = renderMemoryCatalog(entries, {}) ?? "";
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MEMORY_CATALOG_MAX_BYTES);
    const lines = text.split("\n");
    expect(lines[2]).toContain("必查那条｜TEST，验收，必查");
    expect(text).toMatch(/还有 \d+ 条没列出/);
    expect(renderMemoryCatalog([entry({ status: "candidate" })], {})).toBeUndefined();
  });
});

describe("记忆页提示", () => {
  it(`违反 ${MEMORY_REPEAT_VIOLATIONS} 次提示重犯；${MEMORY_STALE_DAYS} 天没用到提示过时`, () => {
    const item = entry({ updatedAt: 0 });
    const day = 24 * 60 * 60 * 1000;
    expect(memoryUsageHints(item, { violations: 2 }, 0).repeated).toBe(true);
    expect(memoryUsageHints(item, { violations: 1 }, 0).repeated).toBe(false);
    expect(memoryUsageHints(item, undefined, (MEMORY_STALE_DAYS + 1) * day).stale).toBe(true);
    expect(
      memoryUsageHints(item, { lastServed: MEMORY_STALE_DAYS * day }, (MEMORY_STALE_DAYS + 1) * day)
        .stale,
    ).toBe(false);
  });
});

describe("ffpane_memory_add 的时机参数", () => {
  it("类型、时机、强度都认；程序名规整成小写文件名；必查要带验收时机", () => {
    const parsed = readMemoryWhenArgs({
      types: ["test", "BUG"],
      moments: ["assign", "verdict", "tool:D:\\Tools\\Blender.exe"],
      level: "must",
    });
    expect(parsed).toEqual({
      ok: true,
      when: { types: ["TEST", "BUG"], moments: ["assign", "verdict", "tool:blender"] },
      level: "must",
    });
    expect(readMemoryWhenArgs({ types: ["ART2"] }).ok).toBe(false);
    expect(readMemoryWhenArgs({ moments: ["someday"] }).ok).toBe(false);
    expect(readMemoryWhenArgs({ level: "must", moments: ["assign"] }).ok).toBe(false);
    expect(readMemoryWhenArgs({})).toEqual({ ok: true });
    expect(programMomentName("C:/Program Files/Unity/Unity.exe")).toBe("unity");
  });
});

describe("接到 ffpane_tasks 上", () => {
  const manager = (root: string) => ({
    id: "m1",
    title: "管理者",
    role: "manager",
    projectRoot: root,
  });
  const reviewer = (root: string) => ({
    id: "r1",
    title: "检查",
    role: "reviewer",
    projectRoot: root,
  });

  function depsWith(entries: MemoryEntry[]): TaskToolDeps {
    let clock = 10_000;
    return {
      now: () => {
        clock += 1;
        return clock;
      },
      isManagerGranted: (id) => id === "m1",
      describe: async (id) => ({ id, title: `窗口 ${id}`, role: "worker" }),
      memoryServe: createMemoryServe({ load: async () => entries, now: () => 5000 }),
    };
  }

  it("建任务的返回里带这类活出方案时的已知坑，并记下递出时间", async () => {
    const root = project();
    const tip = entry({ title: "测帧用 5 对 ABAB", when: { types: ["PERF"], moments: ["plan"] } });
    const deps = depsWith([tip]);
    const result = await executeTasksTool(
      manager(root),
      { action: "add", type: "PERF", title: "海面掉帧", acceptance: "定位原因" },
      deps,
    );
    const json = JSON.parse(result.text) as { knownPitfalls?: string };
    expect(json.knownPitfalls).toContain("测帧用 5 对 ABAB");
    expect((await readMemoryUsage(root))[tip.id]?.lastServed).toBe(5000);
    const other = await executeTasksTool(
      manager(root),
      { action: "add", type: "ART", title: "画船", acceptance: "出图" },
      deps,
    );
    expect(JSON.parse(other.text)).not.toHaveProperty("knownPitfalls");
  });

  it("验收：有必查项时不答不收；答了没过的记一次违反", async () => {
    const root = project();
    const must = entry({
      title: "合入前须过非作者独立质检",
      when: { types: ["FEAT"], moments: ["verdict"] },
      level: "must",
    });
    const deps = depsWith([must]);
    const added = JSON.parse(
      (
        await executeTasksTool(
          manager(root),
          { action: "add", type: "FEAT", title: "营地告示板", acceptance: "能看到告示" },
          deps,
        )
      ).text,
    ) as { created: string };
    await executeTasksTool(
      manager(root),
      { action: "assign", taskId: added.created, windowId: "w1" },
      deps,
    );
    await bookReport({
      projectRoot: root,
      taskId: added.created,
      status: "done",
      reporter: { windowId: "w1", title: "窗口 w1", role: "worker" },
      summary: "做完了",
      now: () => 20_000,
    });
    const listed = JSON.parse(
      (await executeTasksTool(reviewer(root), { action: "list" }, deps)).text,
    ) as { tasks: { mustChecks?: string }[] };
    expect(listed.tasks[0]?.mustChecks).toContain(must.id);

    const bare = await executeTasksTool(
      reviewer(root),
      { action: "verdict", taskId: added.created, result: "pass", reason: "看过了" },
      deps,
    );
    expect(bare.isError).toBe(true);
    expect(bare.text).toContain(must.id);

    const done = await executeTasksTool(
      reviewer(root),
      {
        action: "verdict",
        taskId: added.created,
        result: "rework",
        reason: "没过质检",
        checks: [{ id: must.id, pass: false, note: "作者自己测的" }],
      },
      deps,
    );
    expect(done.isError).not.toBe(true);
    expect(JSON.parse(done.text)).toMatchObject({ checks: { answered: 1, failed: [must.id] } });
    expect((await readMemoryUsage(root))[must.id]?.violations).toBe(1);
  });
});

describe("做法固定下来（2026-12-24）", () => {
  it("按来历拟时机：taskId 的类型；讲做法派活时，讲必须、检查验收时并必查；讲拆分建任务时；提到程序调用时", () => {
    expect(
      draftMemoryWhen({ title: "测帧口径", body: "照 5 对 ABAB 做", originType: "TEST" }),
    ).toEqual({ when: { types: ["TEST"], moments: ["assign"] }, level: "remind" });
    expect(draftMemoryWhen({ title: "测试时严禁外放声音", body: "传 -nosound" })).toEqual({
      when: { types: ["TEST"], moments: ["assign", "verdict"] },
      level: "must",
    });
    expect(
      draftMemoryWhen({ title: "大活先拆分再派", body: "按区域拆成子任务", tools: [] }).when
        .moments,
    ).toEqual(["plan", "assign"]);
    expect(
      draftMemoryWhen({ title: "导模型", body: "Blender 导出前先应用缩放", tools: ["blender"] })
        .when,
    ).toEqual({ types: ["ART"], moments: ["assign", "tool:blender"] });
    expect(draftMemoryWhen({ title: "随手记", body: "没有线索" }).when).toEqual({
      moments: ["assign"],
    });
  });

  it("递出去时附做法全文；合计超过上限的只给路径", async () => {
    const root = project();
    const small = await writePlaybook(root, "导出", "1. 应用缩放\n2. 导出 FBX");
    const big = await writePlaybook(
      root,
      "长流程",
      "步".repeat(PLAYBOOK_INLINE_MAX_BYTES / 3 + 10),
    );
    expect(small.ok && big.ok).toBe(true);
    const a = entry({
      title: "导出前应用缩放",
      when: { moments: ["assign"] },
      ...(small.ok ? { playbook: small.path } : {}),
    });
    const b = entry({
      title: "长流程",
      when: { moments: ["assign"] },
      ...(big.ok ? { playbook: big.path } : {}),
    });
    const serve = createMemoryServe({ load: async () => [a, b], now: () => 1 });
    const text = (await serve.serve(root, { moment: "assign" })) ?? "";
    expect(text).toContain("2. 导出 FBX");
    expect(text).toContain("〔做法完〕");
    expect(text).toContain("先读这份再动手");
    expect(text.split("步".repeat(100)).length).toBe(1);
    expect(await readPlaybook(root, "../../etc/passwd")).toBeUndefined();
  });

  it("验收写进 violated：记违反；当时没递给这类任务的，补上这类、记下补了什么", async () => {
    const root = project();
    const testOnly = entry({
      title: "不许外放声音",
      when: { types: ["TEST"], moments: ["assign"] },
    });
    const loose = entry({ title: "没设时机的" });
    const deps: TaskToolDeps = {
      now: () => 50_000,
      isManagerGranted: (id) => id === "m1",
      describe: async (id) => ({ id, title: `窗口 ${id}`, role: "worker" }),
      memoryServe: createMemoryServe({ load: async () => [testOnly, loose], now: () => 50_000 }),
    };
    const manager = { id: "m1", title: "管理者", role: "manager", projectRoot: root };
    const created = JSON.parse(
      (
        await executeTasksTool(
          manager,
          { action: "add", type: "ART", title: "出效果图", acceptance: "出图" },
          deps,
        )
      ).text,
    ) as { created: string };
    await executeTasksTool(
      manager,
      { action: "assign", taskId: created.created, windowId: "w1" },
      deps,
    );
    await bookReport({
      projectRoot: root,
      taskId: created.created,
      status: "done",
      reporter: { windowId: "w1", title: "窗口 w1", role: "worker" },
      summary: "出好了",
      now: () => 60_000,
    });
    const verdict = await executeTasksTool(
      { id: "r1", title: "检查", role: "reviewer", projectRoot: root },
      {
        action: "verdict",
        taskId: created.created,
        result: "rework",
        reason: "拉起 Unity 时外放了声音",
        violated: [testOnly.id, loose.id],
      },
      deps,
    );
    expect(JSON.parse(verdict.text)).toMatchObject({ violated: [testOnly.id, loose.id] });
    const usage = await readMemoryUsage(root);
    expect(usage[testOnly.id]?.violations).toBe(1);
    expect(usage[testOnly.id]?.widened?.[0]).toMatchObject({ taskId: "ART-1", added: ["ART"] });
    expect(usage[loose.id]?.widened?.[0]?.added).toEqual(["assign"]);
    const saved = await loadEntry(resolveProjectLayout(root), testOnly.id);
    expect(saved.ok && saved.value.when).toEqual({ types: ["TEST", "ART"], moments: ["assign"] });
  });

  it("已经适用这类任务的不再补", () => {
    expect(widenWhenFor(entry({ when: { moments: ["assign"] } }), "ART")).toBeUndefined();
    expect(
      widenWhenFor(entry({ when: { types: ["ART"], moments: ["assign"] } }), "ART"),
    ).toBeUndefined();
  });
});

describe("新建记忆交管理者核对（docs/收尾五项计划.md §8）", () => {
  it("消息里有编号、标题、拟的时机，和怎么提议", () => {
    const text = memoryTimingReviewText(
      entry({
        id: "mem-new" as MemoryEntryId,
        title: "测帧口径",
        when: { types: ["PERF"], moments: ["assign", "verdict"] },
        level: "must",
      }),
    );
    expect(text).toContain("mem-new「测帧口径」");
    expect(text).toContain("适用 PERF 类任务，派活、验收时递出去，验收时必查");
    expect(text).toContain("ffpane_memory_propose");
    expect(memoryTimingReviewText(entry({}))).toContain("不限任务类型，不主动递出去");
  });
});
