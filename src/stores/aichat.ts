import { create } from "zustand";
import type { ChatTurn } from "../lib/ai";

interface AiChatStore {
  /** Conversation per query tab, so closing the panel doesn't lose context. */
  byTab: Record<string, ChatTurn[]>;
  append: (tabId: string, turn: ChatTurn) => void;
  replaceLast: (tabId: string, turn: ChatTurn) => void;
  clear: (tabId: string) => void;
}

export const useAiChat = create<AiChatStore>((set) => ({
  byTab: {},

  append: (tabId, turn) =>
    set((s) => ({ byTab: { ...s.byTab, [tabId]: [...(s.byTab[tabId] ?? []), turn] } })),

  replaceLast: (tabId, turn) =>
    set((s) => {
      const list = s.byTab[tabId] ?? [];
      return { byTab: { ...s.byTab, [tabId]: [...list.slice(0, -1), turn] } };
    }),

  clear: (tabId) =>
    set((s) => {
      const byTab = { ...s.byTab };
      delete byTab[tabId];
      return { byTab };
    }),
}));
