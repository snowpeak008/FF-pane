/**
 * 知识库整理（docs/知识库整理计划.md）：AI 整理的条目怎么写、怎么查、谁能写。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KnowledgeChunkId, KnowledgeEntryId } from "@ff-pane/shared";
import { getKnowledgeEntry, openIndexDb } from "@ff-pane/storage";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createKnowledgeAgent, type KnowledgeAgentApi } from "../src/main/knowledge/agent";
import {
  findSecretShape,
  judgeSearchConfidence,
  queryTerms,
  visibleToProject,
} from "../src/main/knowledge/curate";
import { runNoteIngest } from "../src/main/knowledge/ingest";
import { executeKnowledgeTool, knowledgeWriteGrant } from "../src/main/workbench/knowledge-tool";
import type { ToolWindowView } from "../src/main/workbench/mcp-tools";
import { updateLedger } from "../src/main/workbench/task-ledger-store";

const temps: string[] = [];
const dbs: Database.Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) {
    db.close();
  }
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-curate-"));
  temps.push(dir);
  return dir;
}

function agentFor(): {
  readonly agent: KnowledgeAgentApi;
  readonly notesDir: string;
  readonly db: Database.Database;
} {
  const root = temp();
  const notesDir = join(root, "notes");
  mkdirSync(notesDir, { recursive: true });
  const db = openIndexDb({ filePath: join(root, "index.sqlite") });
  dbs.push(db);
  let seq = 0;
  let chunkSeq = 0;
  const agent = createKnowledgeAgent({
    db,
    notesDir,
    getVectorIndex: () => undefined,
    resolveEmbedding: async () => ({ status: { available: false, blocker: "no-provider" } }),
    newEntryId: () => {
      seq += 1;
      return `ke-${seq}` as KnowledgeEntryId;
    },
    now: () => Date.UTC(2026, 11, 21),
    indexNote: async (input) => {
      await runNoteIngest(
        {
          db,
          getVectorIndex: () => undefined,
          ensureVectorIndex: () => {
            throw new Error("no vectors in this test");
          },
          newEntryId: () => input.entryId,
          newChunkId: () => {
            chunkSeq += 1;
            return `kc-${chunkSeq}` as KnowledgeChunkId;
          },
          now: () => Date.UTC(2026, 11, 21),
          onProgress: () => undefined,
          signal: new AbortController().signal,
        },
        {
          importId: "t",
          entryId: input.entryId,
          filePath: input.filePath,
          bytes: new TextEncoder().encode(input.markdown),
          title: input.title,
          origin: { kind: "manual" },
          tags: input.tags,
          ...(input.existing !== undefined ? { existing: { ...input.existing, tags: [] } } : {}),
        },
      );
    },
  });
  return { agent, notesDir, db };
}

const BY = { windowTitle: "执行-知识库", taskId: "RES-3" };

function entry(overrides: Partial<Parameters<KnowledgeAgentApi["write"]>[0]> = {}) {
  return {
    title: "碰撞用分级标准，不用大方盒",
    category: "技术选型" as const,
    scope: "general" as const,
    sections: {
      conclusion: "按物体类别分级做碰撞：小件用简单凸包，建筑用多凸包，地形用网格。",
      why: "大方盒让玩家卡在空气墙上，试玩反馈集中在这里。",
      sources: "任务 t-b44333a6aa，2026-12-18",
    },
    projectName: "海上生存",
    projectRoot: "D:/game",
    by: BY,
    ...overrides,
  };
}

describe("整理条目：写、改、取代", () => {
  it("新建：写出模板正文、元数据和标签", async () => {
    const { agent, notesDir, db } = agentFor();
    const written = await agent.write(entry());
    expect(written).toEqual({ ok: true, entryId: "ke-1", created: true });
    const markdown = readFileSync(join(notesDir, "ke-1.md"), "utf8");
    expect(markdown).toContain("# 碰撞用分级标准，不用大方盒");
    expect(markdown).toContain("技术选型 · 通用 · 现行");
    expect(markdown).toContain("窗口「执行-知识库」，任务 RES-3");
    expect(markdown).toContain("## 结论");
    expect(markdown).toContain("## 出处");
    expect(existsSync(join(notesDir, "ke-1.curate.json"))).toBe(true);
    expect(getKnowledgeEntry(db, "ke-1" as KnowledgeEntryId)?.tags).toEqual(
      expect.arrayContaining([
        "AI整理",
        "项目:海上生存",
        "类别:技术选型",
        "范围:通用",
        "任务:RES-3",
      ]),
    );
  });

  it("新的取代旧的：旧的标成已被取代、互相链接，不删", async () => {
    const { agent, notesDir, db } = agentFor();
    await agent.write(entry({ title: "碰撞用一个大方盒" }));
    const next = await agent.write(entry({ supersedes: ["ke-1"] }));
    expect(next.ok).toBe(true);
    const old = readFileSync(join(notesDir, "ke-1.md"), "utf8");
    expect(old).toContain("已被取代");
    expect(old).toContain("(ke-2.md)");
    expect(readFileSync(join(notesDir, "ke-2.md"), "utf8")).toContain(
      "取代了 [碰撞用一个大方盒](ke-1.md)",
    );
    expect(getKnowledgeEntry(db, "ke-1" as KnowledgeEntryId)?.tags).toContain("已被取代");
    // 已被取代的排在后面
    const listed = await agent.list({ projectName: "海上生存" });
    expect(listed.map((item) => [item.entryId, item.superseded])).toEqual([
      ["ke-2", false],
      ["ke-1", true],
    ]);
  });

  it("改一条：同一个 id、标签按新的来；Tony 自己的笔记不能改", async () => {
    const { agent, db } = agentFor();
    await agent.write(entry());
    const updated = await agent.write(
      entry({ entryId: "ke-1", category: "开发踩坑", scope: "project" }),
    );
    expect(updated).toEqual({ ok: true, entryId: "ke-1", created: false });
    const tags = getKnowledgeEntry(db, "ke-1" as KnowledgeEntryId)?.tags ?? [];
    expect(tags).toContain("类别:开发踩坑");
    expect(tags).not.toContain("类别:技术选型");
    expect(tags).toContain("范围:本项目");
    const notMine = await agent.write(entry({ entryId: "ke-404" }));
    expect(notMine.ok).toBe(false);
  });

  it("挡掉密钥；结论和出处必填", async () => {
    const { agent } = agentFor();
    const secret = await agent.write(
      entry({ sections: { conclusion: "用这个 key：sk-abcdefghijklmnopqrstuv", sources: "x" } }),
    );
    expect(secret.ok).toBe(false);
    expect(secret.ok ? "" : secret.error).toContain("密钥");
    const empty = await agent.write(entry({ sections: { conclusion: " ", sources: "x" } }));
    expect(empty.ok).toBe(false);
  });

  it("retire：要原因；写上原因和谁标的", async () => {
    const { agent, notesDir } = agentFor();
    await agent.write(entry());
    expect((await agent.retire({ entryId: "ke-1", reason: " ", by: BY })).ok).toBe(false);
    const retired = await agent.retire({
      entryId: "ke-1",
      reason: "改用引擎自带的自动凸包",
      by: { windowTitle: "执行二" },
    });
    expect(retired.ok).toBe(true);
    const markdown = readFileSync(join(notesDir, "ke-1.md"), "utf8");
    expect(markdown).toContain("已被取代");
    expect(markdown).toContain("改用引擎自带的自动凸包（执行二 标记）");
  });
});

describe("查", () => {
  it("关键词能查到；别的项目的本项目条目不给；查不到明说", async () => {
    const { agent } = agentFor();
    await agent.write(entry());
    await agent.write(
      entry({
        title: "别的项目的碰撞做法",
        scope: "project",
        projectName: "别的项目",
      }),
    );
    const found = await agent.search({ query: "碰撞 凸包", projectName: "海上生存", limit: 5 });
    expect(found.tier).toBe("keyword");
    expect(found.hits.map((hit) => hit.entryId)).toEqual(["ke-1"]);
    expect(found.confidence).toBe("strong");
    const nothing = await agent.search({
      query: "音频混响参数",
      projectName: "海上生存",
      limit: 5,
    });
    expect(nothing.confidence).toBe("none");
  });
});

describe("判断和筛选（纯函数）", () => {
  it("查询词、可靠程度", () => {
    expect(queryTerms("碰撞 凸包，A")).toEqual(["碰撞", "凸包"]);
    expect(judgeSearchConfidence("碰撞", [])).toBe("none");
    expect(judgeSearchConfidence("碰撞 凸包", [{ title: "碰撞", text: "凸包" }])).toBe("strong");
    expect(judgeSearchConfidence("碰撞 凸包 地形 网格", [{ title: "x", text: "碰撞" }])).toBe(
      "weak",
    );
  });

  it("项目可见性：通用和用户自己导入的都可见", () => {
    expect(visibleToProject(undefined, "甲")).toBe(true);
    expect(visibleToProject(["AI整理", "范围:通用", "项目:乙"], "甲")).toBe(true);
    expect(visibleToProject(["AI整理", "范围:本项目", "项目:乙"], "甲")).toBe(false);
    expect(visibleToProject(["AI整理", "范围:本项目", "项目:甲"], "甲")).toBe(true);
  });

  it("密钥形状", () => {
    expect(findSecretShape("Bearer abcdefghijklmnopqrstu")).toBeDefined();
    expect(findSecretShape("https://user:pass@example.com/x")).toBeDefined();
    expect(findSecretShape("密码: hunter22")).toBeDefined();
    expect(findSecretShape("本地 Ollama 在 127.0.0.1:11434")).toBeUndefined();
  });
});

describe("谁能写（ffpane_knowledge）", () => {
  function caller(root: string, overrides: Partial<ToolWindowView> = {}): ToolWindowView {
    return {
      id: "win-w",
      title: "执行-知识库",
      projectId: "p",
      projectName: "海上生存",
      projectRoot: root,
      role: "worker",
      permission: "edit-exec",
      running: true,
      openedBy: "manager",
      sanitizeLocked: false,
      ...overrides,
    } as ToolWindowView;
  }

  async function ledgerWith(
    root: string,
    allow: Record<string, unknown> | undefined,
  ): Promise<void> {
    await updateLedger(root, () => ({
      tasks: [
        {
          id: "RES-3",
          title: "整理知识库",
          status: "doing",
          assignee: { windowId: "win-w", title: "执行-知识库", role: "worker" },
          ...(allow !== undefined ? { allow } : {}),
          events: [],
          createdAt: 1,
          updatedAt: 1,
        } as never,
      ],
    }));
  }

  it("任务里允许了才能写，记上任务编号；没允许就拒绝；用户自己开的普通窗口能写", async () => {
    const root = temp();
    await ledgerWith(root, undefined);
    expect(await knowledgeWriteGrant(caller(root))).toEqual({ allowed: false });
    await ledgerWith(root, { knowledge: true });
    expect(await knowledgeWriteGrant(caller(root))).toEqual({ allowed: true, taskId: "RES-3" });
    expect(await knowledgeWriteGrant(caller(root, { id: "win-other" }))).toEqual({
      allowed: false,
    });
    expect(await knowledgeWriteGrant(caller(temp(), { role: "none", openedBy: "user" }))).toEqual({
      allowed: true,
    });
  });

  it("没允许时 add 被拒，search 照样能用", async () => {
    const root = temp();
    await ledgerWith(root, undefined);
    const { agent } = agentFor();
    const denied = await executeKnowledgeTool(
      caller(root),
      {
        action: "add",
        title: "x",
        category: "流程",
        scope: "project",
        conclusion: "y",
        sources: "z",
      },
      agent,
    );
    expect(denied.ok).toBe(false);
    expect(denied.ok ? "" : denied.error).toContain("没有允许写知识库");
    const searched = await executeKnowledgeTool(
      caller(root),
      { action: "search", query: "碰撞" },
      agent,
    );
    expect(searched).toMatchObject({ ok: true, value: { confidence: "none", hits: [] } });
  });

  it("允许后 add 成功，条目记上任务编号", async () => {
    const root = temp();
    await ledgerWith(root, { knowledge: true });
    const { agent, notesDir } = agentFor();
    const added = await executeKnowledgeTool(
      caller(root),
      {
        action: "add",
        title: "测试改用轮次合测",
        category: "测试",
        scope: "project",
        conclusion: "小单只写草稿和过编译，攒一批统一跑。",
        sources: "Tony 12-11 定",
      },
      agent,
    );
    expect(added).toMatchObject({ ok: true, value: { entryId: "ke-1", created: true } });
    expect(readFileSync(join(notesDir, "ke-1.md"), "utf8")).toContain("任务 RES-3");
  });
});
