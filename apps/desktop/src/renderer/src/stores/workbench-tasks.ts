/**
 * 任务清单界面开没开（Tony 2026-12-17：任务和画板各有各的按钮、各进各的界面，不拼在一起）。
 * 两个都是全屏层，开一个就关另一个。
 */

import { create } from "zustand";
import { useWorkbenchCanvasStore } from "./workbench-canvas";

export interface WorkbenchTasksState {
  readonly open: boolean;
  readonly openTasks: () => void;
  readonly closeTasks: () => void;
}

export const useWorkbenchTasksStore = create<WorkbenchTasksState>((set) => ({
  open: false,
  openTasks: () => {
    useWorkbenchCanvasStore.getState().closeCanvas();
    set({ open: true });
  },
  closeTasks: () => {
    set({ open: false });
  },
}));

/** 打开画板：先关掉任务清单。 */
export function openCanvasOnly(focusPath?: string | null): void {
  useWorkbenchTasksStore.getState().closeTasks();
  useWorkbenchCanvasStore.getState().openCanvas(focusPath);
}
