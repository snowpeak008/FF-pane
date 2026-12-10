/**
 * 外链第四期（计划 docs/外链总设计与Antigravity接入计划.md §6、§3.3、第四期）：
 * - 给人看的待领取摘要（工作台角标用）：没有待领取就什么都不显示，不打扰。
 * - 常驻对话换新：对话自己用 handoff_save 写交接，新对话用 handoff_read 接上；
 *   一段对话领够一定数量的任务后，工具结果里建议它写交接、请用户开新对话（FF-pane 只回话，不往 Antigravity 里敲字）。
 * - 出口日志的读取和清空（设置里看发出过什么）。
 *
 * 交接内容是外链写的，当不可信输入：限长、只存在 FF-pane 自己的数据目录、只原样还给外链看，不注入给任何别的窗口。
 */

import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeTextAtomic } from "@ff-pane/storage";
import type {
  ExternalLinkId,
  LinkEgressEntryView,
  LinkTaskSummaryView,
} from "../../shared-ipc/contracts";
import { isLinkAssignee, type LedgerTask } from "../workbench/task-ledger";
import { readOpenLedger } from "../workbench/task-ledger-store";
import type { LinkIdentity, LinkTaskProject } from "./link-tasks";

/** 待领取超过这么久，角标变成提醒色（§10「任务久未被领取」要看得见）。 */
export const LINK_WAIT_STALE_MS = 10 * 60 * 1000;
/** 一段对话领了这么多个任务后，建议换新对话。 */
export const HANDOFF_SUGGEST_AFTER_CLAIMS = 8;
export const HANDOFF_NOTE_MAX = 4000;
/** 出口日志界面最多给多少条（新的在前）。 */
export const EGRESS_VIEW_MAX = 200;

// ---------- 待领取摘要 ----------

export interface KnownLink {
  readonly id: ExternalLinkId;
  readonly name: string;
}

/** 一个项目里某个外链的任务摘要（纯函数）。 */
export function summarizeLinkTasks(
  tasks: readonly LedgerTask[],
  link: KnownLink,
  allowTasks: boolean,
  now: number,
  staleMs = LINK_WAIT_STALE_MS,
): LinkTaskSummaryView {
  const mine = tasks.filter((task) => isLinkAssignee(task, link.id));
  const waiting = mine.filter((task) => task.status === "todo" || task.status === "rework");
  const oldest = waiting.reduce<number | undefined>(
    (min, task) => (min === undefined || task.updatedAt < min ? task.updatedAt : min),
    undefined,
  );
  return {
    linkId: link.id,
    linkName: link.name,
    allowTasks,
    waiting: waiting.length,
    inProgress: mine.filter((task) => task.status === "doing").length,
    ...(oldest !== undefined ? { oldestWaitingSince: oldest } : {}),
    stale: oldest !== undefined && now - oldest >= staleMs,
  };
}

export async function readLinkTaskSummary(
  projectRoot: string,
  link: KnownLink,
  allowTasks: boolean,
  now: number,
): Promise<LinkTaskSummaryView> {
  const { tasks } = await readOpenLedger(projectRoot);
  return summarizeLinkTasks(tasks, link, allowTasks, now);
}

// ---------- 交接 ----------

export interface HandoffState {
  readonly v: 1;
  /** 外链最近一次写的交接（不可信输入）。 */
  readonly note?: string;
  readonly savedAt?: number;
  /** 上次写交接以来领了几个任务。 */
  readonly claimsSinceHandoff: number;
}

const EMPTY_HANDOFF: HandoffState = { v: 1, claimsSinceHandoff: 0 };

export function handoffFile(globalRoot: string, linkId: string): string {
  return join(globalRoot, "external-links", `${linkId}-handoff.json`);
}

export async function readHandoff(file: string): Promise<HandoffState> {
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as Partial<HandoffState>;
    return {
      v: 1,
      ...(typeof raw.note === "string" ? { note: raw.note.slice(0, HANDOFF_NOTE_MAX) } : {}),
      ...(typeof raw.savedAt === "number" ? { savedAt: raw.savedAt } : {}),
      claimsSinceHandoff:
        typeof raw.claimsSinceHandoff === "number" && raw.claimsSinceHandoff >= 0
          ? Math.floor(raw.claimsSinceHandoff)
          : 0,
    };
  } catch {
    return EMPTY_HANDOFF;
  }
}

async function writeHandoff(file: string, state: HandoffState): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeTextAtomic(file, `${JSON.stringify(state, null, 2)}\n`);
}

/** 同一个文件的读改写串行，免得两次领取同时加计数丢一次。 */
const handoffQueues = new Map<string, Promise<unknown>>();
function serial<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const previous = handoffQueues.get(file) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  handoffQueues.set(
    file,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

/** 领到一个任务：计数加一，返回加完的数。 */
export function countClaim(file: string): Promise<number> {
  return serial(file, async () => {
    const state = await readHandoff(file);
    const next = { ...state, claimsSinceHandoff: state.claimsSinceHandoff + 1 };
    await writeHandoff(file, next);
    return next.claimsSinceHandoff;
  });
}

/** 写交接：去掉控制字符、限长，计数归零。 */
export function saveHandoff(file: string, note: string, now: number): Promise<HandoffState> {
  return serial(file, async () => {
    // 交接要保留换行，只去掉别的控制字符。
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 有意剔除控制字符
    const clean = note.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
    const state: HandoffState = {
      v: 1,
      note: clean.slice(0, HANDOFF_NOTE_MAX),
      savedAt: now,
      claimsSinceHandoff: 0,
    };
    await writeHandoff(file, state);
    return state;
  });
}

/** 到了该换新对话的时候，附在工具结果末尾的一句话；没到返回 undefined。 */
export function renewalHint(claims: number): string | undefined {
  if (claims < HANDOFF_SUGGEST_AFTER_CLAIMS) {
    return undefined;
  }
  return `\n（这段对话自上次交接以来已经领了 ${claims} 个任务，对话越长越占内存和配额。手上这个做完、回报后，请先用 handoff_save 写交接（做到哪、注意事项），再告诉用户开一个新对话；新对话先调 handoff_read 接上。）`;
}

function time(at: number): string {
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 新对话接上时看的内容：上次的交接、手上还没做完的、待领取几条。 */
export async function describeHandoff(
  state: HandoffState,
  projects: readonly LinkTaskProject[],
  link: LinkIdentity,
): Promise<string> {
  const lines: string[] = [];
  if (state.note !== undefined && state.note !== "") {
    lines.push(
      `上次交接（${state.savedAt !== undefined ? time(state.savedAt) : "时间不明"}）：`,
      state.note,
      "",
    );
  } else {
    lines.push("还没有写过交接。", "");
  }
  const doing: string[] = [];
  let waiting = 0;
  for (const project of projects) {
    try {
      const { tasks } = await readOpenLedger(project.rootPath);
      for (const task of tasks) {
        if (!isLinkAssignee(task, link.id)) {
          continue;
        }
        if (task.status === "doing") {
          const lease = task.lease !== undefined ? `，租期到 ${time(task.lease.expiresAt)}` : "";
          const progress =
            task.progress !== undefined && task.progress !== ""
              ? `，上次进度：${task.progress}`
              : "";
          doing.push(`- ${task.id}「${task.title}」（项目：${project.name}${lease}${progress}）`);
        } else if (task.status === "todo" || task.status === "rework") {
          waiting += 1;
        }
      }
    } catch {
      // 一个项目读不了不影响别的
    }
  }
  if (doing.length > 0) {
    lines.push(
      "你（Antigravity）手上还没回报的任务，接着做完后用 task_report 回报（报进度会续租期）：",
      ...doing,
      "",
    );
  } else {
    lines.push("手上没有没回报的任务。");
  }
  lines.push(
    waiting > 0 ? `还有 ${waiting} 个任务等你领，用 task_next。` : "现在没有等你领的任务。",
  );
  return lines.join("\n");
}

// ---------- 出口日志 ----------

/** 读出口日志最近的若干条，新的在前。坏行跳过。 */
export async function readEgressEntries(
  file: string,
  max = EGRESS_VIEW_MAX,
): Promise<readonly LinkEgressEntryView[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return [];
  }
  const out: LinkEgressEntryView[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0 && out.length < max; i -= 1) {
    const line = lines[i];
    if (line === undefined || line.trim() === "") {
      continue;
    }
    try {
      const raw = JSON.parse(line) as Record<string, unknown>;
      if (typeof raw["at"] !== "number" || typeof raw["tool"] !== "string") {
        continue;
      }
      const str = (key: string): string | undefined =>
        typeof raw[key] === "string" ? (raw[key] as string) : undefined;
      const project = str("project");
      const path = str("path");
      const taskId = str("taskId");
      const error = str("error");
      out.push({
        at: raw["at"],
        tool: raw["tool"],
        bytes: typeof raw["bytes"] === "number" ? raw["bytes"] : 0,
        ...(project !== undefined ? { project } : {}),
        ...(path !== undefined ? { path } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
        ...(error !== undefined ? { error } : {}),
      });
    } catch {
      // 坏行跳过
    }
  }
  return out;
}

/** 清空出口日志（连同换下来的旧文件）。 */
export async function clearEgressLog(file: string): Promise<void> {
  await rm(file, { force: true });
  await rm(`${file}.1`, { force: true });
}
