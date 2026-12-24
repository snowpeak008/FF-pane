import type { PermissionEnvelope, ShellPolicy } from "@ff-pane/shared";
import { SHELL_POLICIES } from "@ff-pane/shared";
import { describe, expect, it } from "vitest";
import {
  intersectEnvelopes,
  intersectScopeLists,
  intersectShellPolicies,
  PLANNER_DEFAULT_ENVELOPE,
  REVIEWER_DEFAULT_ENVELOPE,
  ROLE_DEFAULT_ENVELOPES,
  WORKER_DEFAULT_ENVELOPE,
} from "../src/index.js";

/** 测试用信封工厂：默认全宽（read/write 项目内、shell allowed、网络关）。 */
function makeEnvelope(
  overrides: Partial<Omit<PermissionEnvelope, "dangerousOpsRequireApproval">> = {},
): PermissionEnvelope {
  return {
    readPaths: ["**"],
    writePaths: ["**"],
    shell: "allowed",
    network: false,
    dangerousOpsRequireApproval: true,
    ...overrides,
  };
}

const SHELL_RANK: Readonly<Record<ShellPolicy, number>> = {
  forbidden: 0,
  verify_only: 1,
  allowed: 2,
};

describe("角色默认信封（§7 表格）", () => {
  it("Planner：可读项目内 / 不可写 / shell 禁止 / 网络允许", () => {
    expect(PLANNER_DEFAULT_ENVELOPE).toEqual({
      readPaths: ["**"],
      writePaths: [],
      shell: "forbidden",
      network: true,
      dangerousOpsRequireApproval: true,
    });
  });

  it("Worker：可读项目内 / 可写上限项目内（由任务 write_scope 交集收窄）/ shell 允许 / 网络默认禁止", () => {
    expect(WORKER_DEFAULT_ENVELOPE).toEqual({
      readPaths: ["**"],
      writePaths: ["**"],
      shell: "allowed",
      network: false,
      dangerousOpsRequireApproval: true,
    });
  });

  it("Reviewer：可读项目内 / 不可写 / shell 仅验证命令 / 网络禁止", () => {
    expect(REVIEWER_DEFAULT_ENVELOPE).toEqual({
      readPaths: ["**"],
      writePaths: [],
      shell: "verify_only",
      network: false,
      dangerousOpsRequireApproval: true,
    });
  });

  it("角色表齐全且信封均被冻结，危险操作确认恒为 true", () => {
    expect(Object.keys(ROLE_DEFAULT_ENVELOPES).sort()).toEqual(["planner", "reviewer", "worker"]);
    for (const envelope of Object.values(ROLE_DEFAULT_ENVELOPES)) {
      expect(Object.isFrozen(envelope)).toBe(true);
      expect(Object.isFrozen(envelope.readPaths)).toBe(true);
      expect(envelope.dangerousOpsRequireApproval).toBe(true);
    }
  });
});

describe("路径作用域交集", () => {
  it("子路径关系判定：取更窄者，无交集则空", () => {
    expect(intersectScopeLists(["**"], ["src"])).toEqual(["src"]);
    expect(intersectScopeLists(["src"], ["docs"])).toEqual([]);
    expect(intersectScopeLists(["src/**"], ["src/auth"])).toEqual(["src/auth"]);
    expect(intersectScopeLists(["SRC\\AUTH"], ["src/auth"])).toEqual(["src/auth"]);
    expect(intersectScopeLists(["src", "docs"], ["docs", "tests"])).toEqual(["docs"]);
    // glob 的全部匹配都在其静态前缀之下 → glob ⊆ 子树可证明
    expect(intersectScopeLists(["src/*.ts"], ["src"])).toEqual(["src/*.ts"]);
    // 无法证明包含关系（**/*.md 可匹配 docs 之外）→ 保守取空，只窄不宽
    expect(intersectScopeLists(["**/*.md"], ["docs"])).toEqual([]);
    // 无效条目（绝对路径）不贡献权限
    expect(intersectScopeLists(["C:\\abs", "src"], ["src"])).toEqual(["src"]);
    // 空数组 = 无该项权限
    expect(intersectScopeLists([], ["**"])).toEqual([]);
  });
});

describe("shell 策略与网络交集", () => {
  it("shell：最严者胜（forbidden < verify_only < allowed），结果 ⊆ 两输入", () => {
    for (const a of SHELL_POLICIES) {
      for (const b of SHELL_POLICIES) {
        const merged = intersectShellPolicies(a, b);
        expect(SHELL_RANK[merged]).toBe(Math.min(SHELL_RANK[a], SHELL_RANK[b]));
        expect([a, b]).toContain(merged);
      }
    }
  });

  it("网络：AND", () => {
    for (const a of [true, false]) {
      for (const b of [true, false]) {
        const merged = intersectEnvelopes(
          makeEnvelope({ network: a }),
          makeEnvelope({ network: b }),
        );
        expect(merged.network).toBe(a && b);
      }
    }
  });
});

describe("信封交集（§29 公式）", () => {
  const taskEnvelope = makeEnvelope({ writePaths: ["src/auth"], network: true });
  const narrowEnvelope = makeEnvelope({
    readPaths: ["docs"],
    writePaths: [],
    shell: "verify_only",
  });
  const wideEnvelope = makeEnvelope({ network: true });
  it("委派只能缩小（v0.1 §23.6）：Worker 信封 ∩ 更宽信封 = Worker 信封", () => {
    expect(intersectEnvelopes(WORKER_DEFAULT_ENVELOPE, wideEnvelope)).toEqual(
      WORKER_DEFAULT_ENVELOPE,
    );
    expect(intersectEnvelopes(wideEnvelope, WORKER_DEFAULT_ENVELOPE)).toEqual(
      WORKER_DEFAULT_ENVELOPE,
    );
  });

  it("Worker 角色默认 ∩ 任务信封 = write_scope 收窄后的运行信封", () => {
    const merged = intersectEnvelopes(WORKER_DEFAULT_ENVELOPE, taskEnvelope);
    expect(merged.writePaths).toEqual(["src/auth"]);
    expect(merged.shell).toBe("allowed");
    // 角色默认网络禁止：任务开网不走交集，走用户批准通道（applyRunGrant）
    expect(merged.network).toBe(false);
  });

  it("Planner ∩ Worker：双向同构，逐维取最窄", () => {
    const expected = {
      readPaths: ["**"],
      writePaths: [],
      shell: "forbidden",
      network: false,
      dangerousOpsRequireApproval: true,
    };
    expect(intersectEnvelopes(PLANNER_DEFAULT_ENVELOPE, WORKER_DEFAULT_ENVELOPE)).toEqual(expected);
    expect(intersectEnvelopes(WORKER_DEFAULT_ENVELOPE, PLANNER_DEFAULT_ENVELOPE)).toEqual(expected);
  });

  it("多元交集与两两嵌套等价", () => {
    const chained = intersectEnvelopes(
      intersectEnvelopes(WORKER_DEFAULT_ENVELOPE, taskEnvelope),
      narrowEnvelope,
    );
    expect(intersectEnvelopes(WORKER_DEFAULT_ENVELOPE, taskEnvelope, narrowEnvelope)).toEqual(
      chained,
    );
  });
});
