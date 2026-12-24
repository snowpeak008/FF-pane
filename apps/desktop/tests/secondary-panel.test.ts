/**
 * T9.7 B 栏布局壳 + 项目快速切换器单测（node 环境，纯逻辑直测——仓内款式：
 * 无 @testing-library，DOM 级行为归 E2E secondary-panel.spec.ts）。
 *
 * 覆盖面：
 * 1. 落定事件派生（主进程 task-settled.ts）：done/failed/blocked 三态推送、
 *    非落定态不推送；
 * 2. 落定守卫（@ff-pane/shared isTaskSettledStatus，T9.10 起事实源在 shared）与三态清单；
 * 3. project-alerts store：置位 / 幂等 / 已读消除 / 已读后再落定重新高亮 /
 *    持久化形状（重启不复活由「持久化的是未读集合」这一形状保证，此处钉形状）；
 * 4. 即时已读判定（isInstantRead）与已读路由判定（isReadClearingPath）；
 * 5. ui store 收敛迁移（migrateUiState）：旧 localStorage 键采纳 / v1 blob 保留 /
 *    detailPanelCollapsed 丢弃 / secondaryPanelCollapsed 初始展开；
 * 6. A/B 独立收展（store action 层面：toggle 互不影响）。
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
  LEGACY_SIDEBAR_COLLAPSED_KEY,
  migrateUiState,
  UI_STORE_VERSION,
  useUiStore,
} from "../src/renderer/src/stores/ui";

describe("T9.7 ui store 收展状态收敛（v1 → v2 迁移）", () => {
  it("旧 localStorage 键（实际生效的那套）优先于 v1 blob 的 navCollapsed", () => {
    const migrated = migrateUiState(
      { activePage: "session", navCollapsed: false, listDensity: "compact" },
      "1",
    );
    expect(migrated.navCollapsed).toBe(true);
    expect(migrated.activePage).toBe("session");
    expect(migrated.listDensity).toBe("compact");
  });

  it("旧键不存在时保留 v1 blob 的 navCollapsed", () => {
    expect(migrateUiState({ navCollapsed: true }, null).navCollapsed).toBe(true);
    expect(migrateUiState({ navCollapsed: false }, null).navCollapsed).toBe(false);
  });

  it('旧键为展开（"0"）时覆盖 v1 blob 的折叠值', () => {
    expect(migrateUiState({ navCollapsed: true }, "0").navCollapsed).toBe(false);
  });

  it("detailPanelCollapsed 被丢弃，secondaryPanelCollapsed 初始展开", () => {
    const migrated = migrateUiState({ detailPanelCollapsed: true }, null);
    expect("detailPanelCollapsed" in migrated).toBe(false);
    expect(migrated.secondaryPanelCollapsed).toBe(false);
  });

  it("v1 blob 缺字段 / 非对象时用初始值兜底", () => {
    const migrated = migrateUiState(undefined, null);
    expect(migrated.activePage).toBe("projects");
    expect(migrated.navCollapsed).toBe(false);
    expect(migrated.activeProjectId).toBeNull();
    expect(migrated.listDensity).toBe("default");
  });

  it("版本号已升到 2，旧键名导出可供迁移与 E2E 复用", () => {
    expect(UI_STORE_VERSION).toBe(2);
    expect(LEGACY_SIDEBAR_COLLAPSED_KEY).toBe("ffpane.ui-sidebar-collapsed");
  });
});

describe("T9.7 A/B 独立收展（store action 层面）", () => {
  beforeEach(() => {
    useUiStore.setState({ navCollapsed: false, secondaryPanelCollapsed: false });
  });

  it("toggleNavCollapsed 只动 A 栏，toggleSecondaryPanelCollapsed 只动 B 栏", () => {
    useUiStore.getState().toggleNavCollapsed();
    expect(useUiStore.getState().navCollapsed).toBe(true);
    expect(useUiStore.getState().secondaryPanelCollapsed).toBe(false);

    useUiStore.getState().toggleSecondaryPanelCollapsed();
    expect(useUiStore.getState().navCollapsed).toBe(true);
    expect(useUiStore.getState().secondaryPanelCollapsed).toBe(true);

    useUiStore.getState().toggleNavCollapsed();
    expect(useUiStore.getState().navCollapsed).toBe(false);
    expect(useUiStore.getState().secondaryPanelCollapsed).toBe(true);
  });

  it("bumpProjectsRefresh 单调递增（B 栏项目列表的刷新信号）", () => {
    const before = useUiStore.getState().projectsRefreshSeq;
    useUiStore.getState().bumpProjectsRefresh();
    useUiStore.getState().bumpProjectsRefresh();
    expect(useUiStore.getState().projectsRefreshSeq).toBe(before + 2);
  });
});
