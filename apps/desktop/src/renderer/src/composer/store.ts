/**
 * 输入框的草稿、收起状态和「默认显示」开关，按窗口记，存 localStorage["ffpane.composer"]。
 * 发过的话只在内存里，重开软件就没了（对话记录里有）。
 */

import { create } from "zustand";
import { persist } from "zustand/middleware";

export interface ComposerDraft {
  readonly text: string;
  readonly attachments: readonly string[];
}

export interface ComposerState {
  readonly drafts: Readonly<Record<string, ComposerDraft>>;
  /** 用户点过收起或展开的窗口；没点过的按 defaultOpen。 */
  readonly open: Readonly<Record<string, boolean>>;
  readonly defaultOpen: boolean;
  readonly history: Readonly<Record<string, readonly string[]>>;
}

export interface ComposerStore extends ComposerState {
  readonly setDraft: (id: string, patch: Partial<ComposerDraft>) => void;
  readonly setOpen: (id: string, open: boolean) => void;
  readonly setDefaultOpen: (open: boolean) => void;
  readonly remember: (id: string, text: string) => void;
}

export const COMPOSER_STORAGE_KEY = "ffpane.composer";
export const HISTORY_LIMIT = 50;
export const EMPTY_DRAFT: ComposerDraft = { text: "", attachments: [] };

export const useComposerStore = create<ComposerStore>()(
  persist(
    (set) => ({
      drafts: {},
      open: {},
      defaultOpen: true,
      history: {},
      setDraft: (id, patch) => {
        set((state) => {
          const next = { ...(state.drafts[id] ?? EMPTY_DRAFT), ...patch };
          const { [id]: _old, ...rest } = state.drafts;
          // 空草稿不留，免得关掉的窗口越攒越多。
          return {
            drafts:
              next.text === "" && next.attachments.length === 0 ? rest : { ...rest, [id]: next },
          };
        });
      },
      setOpen: (id, open) => {
        set((state) => {
          const { [id]: _old, ...rest } = state.open;
          return { open: open === state.defaultOpen ? rest : { ...rest, [id]: open } };
        });
      },
      setDefaultOpen: (open) => {
        // 改了默认就都按新的来。
        set({ defaultOpen: open, open: {} });
      },
      remember: (id, text) => {
        set((state) => {
          const old = state.history[id] ?? [];
          if (old.at(-1) === text) {
            return state;
          }
          return { history: { ...state.history, [id]: [...old, text].slice(-HISTORY_LIMIT) } };
        });
      },
    }),
    {
      name: COMPOSER_STORAGE_KEY,
      version: 1,
      partialize: (state) => ({
        drafts: state.drafts,
        open: state.open,
        defaultOpen: state.defaultOpen,
      }),
    },
  ),
);
