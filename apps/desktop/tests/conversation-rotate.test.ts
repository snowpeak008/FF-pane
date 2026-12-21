/**
 * 对话过长自动换新对话（docs/对话过长自动换新对话计划.md）。
 * 读上下文大小、状态机、交接文字。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  claudeProjectDirName,
  findClaudeTranscript,
  readClaudeContextSize,
  readCodexContextSize,
} from "../src/main/workbench/context-size";
import {
  createConversationRotator,
  ROTATE_ASK_TIMEOUT_MS,
  ROTATE_COOLDOWN_MS,
  ROTATE_MIN_GAP_MS,
  type RotateFacts,
  rotateApplies,
  rotateAskText,
  rotateThreshold,
} from "../src/main/workbench/conversation-rotate";
import {
  oversizeManagerStatusChars,
  resumeHandoffText,
  rotateHandoffPagePath,
  tokensInWan,
} from "../src/main/workbench/resume-handoff";
import {
  noteRotateOnLaunch,
  ROTATE_ON_LAUNCH_MAX_AGE_MS,
  readRotateOnLaunch,
  takeRotateOnLaunch,
} from "../src/main/workbench/rotate-on-launch";
import type { WorkbenchRotateNotice } from "../src/shared-ipc/contracts";

const roots: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-rotate-"));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function jsonl(records: readonly unknown[]): string {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function assistant(input: number, cacheRead: number, extra: Record<string, unknown> = {}) {
  return {
    type: "assistant",
    ...extra,
    message: {
      usage: {
        input_tokens: input,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: cacheRead,
        output_tokens: 50,
      },
    },
  };
}

describe("读上下文大小", () => {
  it("Claude：取最后一条主对话的 usage，跳过子 agent", () => {
    const file = join(tempDir(), "a.jsonl");
    writeFileSync(
      file,
      jsonl([
        assistant(10, 1_000),
        { type: "user", message: { content: "hi" } },
        assistant(4, 385_000),
        assistant(1, 9, { isSidechain: true }),
        { type: "system", subtype: "turn_duration" },
      ]),
    );
    expect(readClaudeContextSize(file)).toEqual({ tokens: 4 + 385_000 + 100 + 50 });
  });

  it("Claude：刚压缩完、还没有新回复，算读不出", () => {
    const file = join(tempDir(), "a.jsonl");
    writeFileSync(
      file,
      jsonl([assistant(4, 385_000), { type: "system", subtype: "compact_boundary" }]),
    );
    expect(readClaudeContextSize(file)).toBeUndefined();
  });

  it("Claude：最后一行特别大（截图），放大了再读", () => {
    const file = join(tempDir(), "a.jsonl");
    const big = { type: "user", message: { content: "x".repeat(600 * 1024) } };
    writeFileSync(file, jsonl([assistant(4, 200_000), big]));
    expect(readClaudeContextSize(file)?.tokens).toBe(4 + 200_000 + 100 + 50);
  });

  it("Codex：取最后一条 token_count，带模型窗口", () => {
    const file = join(tempDir(), "r.jsonl");
    const count = (input: number) => ({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: input, cached_input_tokens: 100, output_tokens: 20 },
          model_context_window: 258_400,
        },
      },
    });
    writeFileSync(file, jsonl([count(1_000), count(150_000), { type: "response_item" }]));
    expect(readCodexContextSize(file)).toEqual({ tokens: 150_020, windowTokens: 258_400 });
  });

  it("文件不在，读不出", () => {
    expect(readClaudeContextSize(join(tempDir(), "none.jsonl"))).toBeUndefined();
  });

  it("按工作目录找不到时，按编号在各子目录里找", () => {
    const root = tempDir();
    const id = "e860131e-41dc-4694-a39c-8fbbf8e181fd";
    const other = join(root, "projects", "D--real-path");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, `${id}.jsonl`), jsonl([assistant(1, 1)]));
    expect(findClaudeTranscript({ configRoot: root, cwd: "D:\\subst\\path", sessionId: id })).toBe(
      join(other, `${id}.jsonl`),
    );
    const direct = join(root, "projects", claudeProjectDirName("D:\\work\\proj"));
    mkdirSync(direct, { recursive: true });
    writeFileSync(join(direct, `${id}.jsonl`), "");
    expect(findClaudeTranscript({ configRoot: root, cwd: "D:\\work\\proj", sessionId: id })).toBe(
      join(direct, `${id}.jsonl`),
    );
    expect(
      findClaudeTranscript({ configRoot: root, cwd: "D:\\x", sessionId: "../../etc" }),
    ).toBeUndefined();
  });
});

describe("阈值与适用范围", () => {
  it("Codex 按模型窗口六成封顶；0 是关", () => {
    expect(rotateThreshold(200_000)).toBe(200_000);
    expect(rotateThreshold(200_000, 258_400)).toBe(155_040);
    expect(rotateThreshold(100_000, 258_400)).toBe(100_000);
    expect(rotateThreshold(0, 258_400)).toBe(0);
  });

  it("只管管理者、读得出上下文的窗口；执行者干活中途不被重开", () => {
    expect(rotateApplies({ role: "manager", kind: "claude", rotateAtTokens: 200_000 })).toBe(true);
    expect(rotateApplies({ role: "manager", kind: "codex", rotateAtTokens: 200_000 })).toBe(true);
    expect(rotateApplies({ role: "worker", kind: "codex", rotateAtTokens: 200_000 })).toBe(false);
    expect(rotateApplies({ role: "supervisor", kind: "claude", rotateAtTokens: 200_000 })).toBe(
      false,
    );
    expect(rotateApplies({ role: "none", kind: "claude", rotateAtTokens: 200_000 })).toBe(false);
    expect(rotateApplies({ role: "manager", kind: "grok", rotateAtTokens: 200_000 })).toBe(false);
    expect(rotateApplies({ role: "manager", kind: "claude", rotateAtTokens: 0 })).toBe(false);
  });
});

function rig(initial: { tokens: number; facts?: Partial<RotateFacts> }) {
  let now = 1_000_000;
  let tokens = initial.tokens;
  let facts: RotateFacts = {
    role: "manager",
    kind: "claude",
    rotateAtTokens: 200_000,
    ready: true,
    ...initial.facts,
  };
  const asked: string[] = [];
  const rotated: number[] = [];
  const notices: WorkbenchRotateNotice[] = [];
  let rotateResult: { ok: true } | { ok: false; error: string } = { ok: true };
  const rotator = createConversationRotator({
    now: () => now,
    facts: async () => facts,
    measure: async () => ({ tokens }),
    ask: (_id, text) => {
      asked.push(text);
    },
    rotate: async (_id, at) => {
      rotated.push(at);
      return rotateResult;
    },
    notify: (_id, notice) => {
      notices.push(notice);
    },
  });
  return {
    rotator,
    asked,
    rotated,
    notices,
    advance: (ms: number) => {
      now += ms;
    },
    setTokens: (value: number) => {
      tokens = value;
    },
    setFacts: (patch: Partial<RotateFacts>) => {
      facts = { ...facts, ...patch };
    },
    failRotate: (error: string) => {
      rotateResult = { ok: false, error };
    },
  };
}

describe("状态机", () => {
  it("没超不动", async () => {
    const r = rig({ tokens: 150_000 });
    await r.rotator.onTurnEnd("w");
    expect(r.asked).toEqual([]);
  });

  it("超了先请它写交接；写成后下一轮结束才换", async () => {
    const r = rig({ tokens: 390_000 });
    await r.rotator.onTurnEnd("w");
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toContain("交接-w");
    expect(r.asked[0]).toContain("约 39 万");
    // 还没写：一轮结束也不换。
    await r.rotator.onTurnEnd("w");
    expect(r.rotated).toEqual([]);
    r.rotator.onHandoffWritten("w");
    await r.rotator.onTurnEnd("w");
    expect(r.rotated).toEqual([390_000]);
    expect(r.notices).toEqual([
      { kind: "rotated", tokens: 390_000, handoffPagePath: ".ffpane/briefs/交接-w.md" },
    ]);
    expect(r.asked).toHaveLength(1);
  });

  it("有排队的消息、在等批准时不换，等下一次", async () => {
    const r = rig({ tokens: 390_000 });
    await r.rotator.onTurnEnd("w");
    r.rotator.onHandoffWritten("w");
    r.setFacts({ ready: false });
    await r.rotator.onTurnEnd("w");
    expect(r.rotated).toEqual([]);
    r.setFacts({ ready: true });
    await r.rotator.onTurnEnd("w");
    expect(r.rotated).toEqual([390_000]);
  });

  it("不空闲时不量也不请", async () => {
    const r = rig({ tokens: 390_000, facts: { ready: false } });
    await r.rotator.onTurnEnd("w");
    expect(r.asked).toEqual([]);
  });

  it("没写交接不算数：别的页不触发", async () => {
    const r = rig({ tokens: 390_000 });
    r.rotator.onHandoffWritten("w");
    await r.rotator.onTurnEnd("w");
    expect(r.rotated).toEqual([]);
    expect(r.asked).toHaveLength(1);
  });

  it("请了 20 分钟没写就放弃，冷却 1 小时", async () => {
    const r = rig({ tokens: 390_000 });
    await r.rotator.onTurnEnd("w");
    r.advance(ROTATE_ASK_TIMEOUT_MS + 1);
    await r.rotator.onTurnEnd("w");
    expect(r.notices).toEqual([{ kind: "not-written", tokens: 390_000 }]);
    await r.rotator.onTurnEnd("w");
    expect(r.asked).toHaveLength(1);
    r.advance(ROTATE_COOLDOWN_MS);
    await r.rotator.onTurnEnd("w");
    expect(r.asked).toHaveLength(2);
  });

  it("换完不到 20 分钟又超：停用，提示一次", async () => {
    const r = rig({ tokens: 390_000 });
    await r.rotator.onTurnEnd("w");
    r.rotator.onHandoffWritten("w");
    await r.rotator.onTurnEnd("w");
    r.advance(ROTATE_MIN_GAP_MS - 1);
    await r.rotator.onTurnEnd("w");
    expect(r.notices.at(-1)).toEqual({ kind: "stuck", tokens: 390_000, threshold: 200_000 });
    expect(r.asked).toHaveLength(1);
    r.advance(ROTATE_MIN_GAP_MS * 10);
    await r.rotator.onTurnEnd("w");
    expect(r.asked).toHaveLength(1);
    expect(r.notices.filter((n) => n.kind === "stuck")).toHaveLength(1);
    // 改了设置就重新开。
    r.setFacts({ rotateAtTokens: 300_000 });
    await r.rotator.onTurnEnd("w");
    expect(r.asked).toHaveLength(2);
  });

  it("换完过了 20 分钟再超，照常换", async () => {
    const r = rig({ tokens: 390_000 });
    await r.rotator.onTurnEnd("w");
    r.rotator.onHandoffWritten("w");
    await r.rotator.onTurnEnd("w");
    r.advance(ROTATE_MIN_GAP_MS + 1);
    await r.rotator.onTurnEnd("w");
    expect(r.asked).toHaveLength(2);
  });

  it("重启时因为太长开了新对话，也从那时算间隔", async () => {
    const r = rig({ tokens: 390_000 });
    r.rotator.noteRotated("w");
    await r.rotator.onTurnEnd("w");
    expect(r.notices.at(-1)?.kind).toBe("stuck");
  });

  it("重启失败：提示，冷却", async () => {
    const r = rig({ tokens: 390_000 });
    r.failRotate("找不到这个窗口。");
    await r.rotator.onTurnEnd("w");
    r.rotator.onHandoffWritten("w");
    await r.rotator.onTurnEnd("w");
    expect(r.notices).toEqual([{ kind: "failed", tokens: 390_000, error: "找不到这个窗口。" }]);
    await r.rotator.onTurnEnd("w");
    expect(r.asked).toHaveLength(1);
  });

  it("普通窗口、执行、Grok、关了的不管", async () => {
    for (const facts of [
      { role: "none" as const },
      { role: "worker" as const },
      { kind: "grok" },
      { rotateAtTokens: 0 },
    ]) {
      const r = rig({ tokens: 900_000, facts });
      await r.rotator.onTurnEnd("w");
      expect(r.asked).toEqual([]);
    }
  });

  it("请过之后角色改成普通窗口：作罢", async () => {
    const r = rig({ tokens: 390_000 });
    await r.rotator.onTurnEnd("w");
    r.setFacts({ role: "none" });
    r.rotator.onHandoffWritten("w");
    await r.rotator.onTurnEnd("w");
    expect(r.rotated).toEqual([]);
  });
});

describe("关软件前", () => {
  it("请它写交接；写成了查得到；关的时候一轮结束不再换", async () => {
    const r = rig({ tokens: 390_000 });
    r.rotator.setClosing(true);
    expect(r.rotator.askForQuit("w", 390_000)).toBe("asked");
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toContain("软件马上要关了");
    expect(r.asked[0]).toContain("交接-w");
    expect(r.rotator.handoffWritten("w")).toBe(false);
    r.rotator.onHandoffWritten("w");
    expect(r.rotator.handoffWritten("w")).toBe(true);
    await r.rotator.onTurnEnd("w");
    expect(r.rotated).toEqual([]);
  });

  it("运行中已经请过、写好了：不再请，直接算写好", async () => {
    const r = rig({ tokens: 390_000, facts: { ready: false } });
    r.setFacts({ ready: true });
    await r.rotator.onTurnEnd("w");
    r.rotator.onHandoffWritten("w");
    r.rotator.setClosing(true);
    expect(r.rotator.askForQuit("w", 390_000)).toBe("written");
    expect(r.asked).toHaveLength(1);
  });

  it("运行中请过、还没写：不再发一遍，等它写", async () => {
    const r = rig({ tokens: 390_000 });
    await r.rotator.onTurnEnd("w");
    expect(r.rotator.askForQuit("w", 390_000)).toBe("asked");
    expect(r.asked).toHaveLength(1);
  });
});

describe("下次打开时用的记录", () => {
  it("编号对得上才算，取了就删；对不上、过期的不算", async () => {
    const file = join(tempDir(), "rotate-on-launch.json");
    const now = 2_000_000_000_000;
    await noteRotateOnLaunch(file, "w1", { sessionId: "s1", tokens: 390_000, at: now });
    await noteRotateOnLaunch(file, "w2", { sessionId: "s2", tokens: 210_000, at: now });
    await noteRotateOnLaunch(file, "w3", { sessionId: "s3", tokens: 210_000, at: now });
    expect(await takeRotateOnLaunch(file, "w1", "s1", now + 1000)).toEqual({
      sessionId: "s1",
      tokens: 390_000,
      at: now,
    });
    expect(await takeRotateOnLaunch(file, "w1", "s1", now + 1000)).toBeUndefined();
    expect(await takeRotateOnLaunch(file, "w2", "other", now)).toBeUndefined();
    expect(Object.keys(await readRotateOnLaunch(file))).toEqual(["w3"]);
    expect(
      await takeRotateOnLaunch(file, "w3", "s3", now + ROTATE_ON_LAUNCH_MAX_AGE_MS + 1),
    ).toBeUndefined();
    expect(await takeRotateOnLaunch(join(tempDir(), "none.json"), "w", "s", now)).toBeUndefined();
  });
});

describe("交接文字", () => {
  it("约 N 万", () => {
    expect(tokensInWan(385_560)).toBe("39");
    expect(tokensInWan(85_000)).toBe("8.5");
  });

  it("请写交接：一行，写明页名和上限", () => {
    const text = rotateAskText("win-4f365e51-99f", 385_560);
    expect(text).not.toContain("\n");
    expect(text).toContain("ffpane_write_status");
    expect(text).toContain("交接-win-4f365e51-99f");
    expect(text).toContain("4000");
  });

  it("换好之后的交接：指向交接页，说明不记得之前的事", () => {
    const text = resumeHandoffText({
      reason: "rotate",
      title: "Claude 1",
      role: "manager",
      unread: 2,
      contextTokens: 385_560,
      handoffPagePath: rotateHandoffPagePath("win-1"),
      ledgerList: "未完成 1 条：t-1 [open] 修",
    });
    expect(text).not.toContain("\n");
    expect(text).toContain("约 39 万");
    expect(text).toContain(".ffpane/briefs/交接-win-1.md");
    expect(text).toContain("你不记得之前的事");
    expect(text).toContain("管理者-近况");
    expect(text).toContain("ffpane_read_inbox");
    expect(text).toContain("任务账本");
  });

  it("管理者近况超长：交接里提醒只读开头、接手后压回去；没超不提（开场瘦身 S4）", () => {
    const long = resumeHandoffText({
      reason: "rotate",
      title: "Claude 1",
      role: "manager",
      unread: 0,
      managerStatusChars: 18_000,
    });
    expect(long).not.toContain("\n");
    expect(long).toContain("约 18000 字，超长了");
    expect(long).toContain("只读开头 40 行");
    const takeover = resumeHandoffText({
      reason: "takeover",
      title: "Claude 2",
      role: "manager",
      unread: 0,
      managerStatusChars: 18_000,
    });
    expect(takeover).toContain(
      "管理者-近况.md（文件不在就是旧管理者没写过近况）（这页现在约 18000 字",
    );
    const short = resumeHandoffText({
      reason: "rotate",
      title: "Claude 1",
      role: "manager",
      unread: 0,
    });
    expect(short).not.toContain("超长了");
  });

  it("近况超过上限才给字数", async () => {
    const root = mkdtempSync(join(tmpdir(), "ffpane-status-size-"));
    try {
      expect(await oversizeManagerStatusChars(root)).toBeUndefined();
      mkdirSync(join(root, ".ffpane", "briefs"), { recursive: true });
      const page = join(root, ".ffpane", "briefs", "管理者-近况.md");
      writeFileSync(page, "近".repeat(2000));
      expect(await oversizeManagerStatusChars(root)).toBeUndefined();
      writeFileSync(page, "近".repeat(2001));
      expect(await oversizeManagerStatusChars(root)).toBe(2001);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("重启时太长：说明关之前写好了交接、开了新对话；没有交接页就看近况", () => {
    const text = resumeHandoffText({
      reason: "restart-rotate",
      title: "执行一",
      role: "worker",
      unread: 0,
      contextTokens: 250_000,
    });
    expect(text).toContain("软件重启过");
    expect(text).toContain("关之前你写好了交接");
    expect(text).toContain("约 25 万");
    expect(text).toContain("没留下交接页");
    expect(text).not.toContain("管理者-近况");
  });
});
