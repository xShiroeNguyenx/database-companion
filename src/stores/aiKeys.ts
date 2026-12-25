import { create } from "zustand";
import { ipc, type AiKeys } from "../lib/ipc";
import { errorMessage } from "../types/db";
import { SETTINGS_KEY, type AiProvider } from "./settings";

interface AiKeysStore {
  /** Which providers have a key in the credential store. The keys stay there. */
  saved: AiKeys;
  error: string | null;
  /** Save a key; an empty one removes it. */
  set: (provider: AiProvider, key: string) => Promise<boolean>;
  /** Move keys that older versions kept in the settings, then read what is there. */
  init: () => Promise<void>;
}

export const useAiKeys = create<AiKeysStore>((set) => ({
  saved: { claude: false, gemini: false },
  error: null,

  set: async (provider, key) => {
    try {
      set({ saved: await ipc.aiKeySet(provider, key), error: null });
      return true;
    } catch (e) {
      set({ error: errorMessage(e) });
      return false;
    }
  },

  init: async () => {
    try {
      const saved = await ipc.aiKeys();
      set({ saved: await moveOldKeys(localStorage, saved, ipc.aiKeySet), error: null });
    } catch (e) {
      set({ error: errorMessage(e) });
    }
  },
}));

/** Where versions before 1.6.0 kept the keys, in clear. */
export const OLD_KEYS = { claude: "aiApiKey", gemini: "geminiApiKey" } as const;

/**
 * Each old key is taken out of the settings only after the credential store
 * has it; a failure leaves it for the next start. A newer saved key wins.
 */
export async function moveOldKeys(
  storage: Pick<Storage, "getItem" | "setItem">,
  saved: AiKeys,
  save: (provider: AiProvider, key: string) => Promise<AiKeys>,
): Promise<AiKeys> {
  const read = (): Record<string, unknown> => {
    try {
      return (JSON.parse(storage.getItem(SETTINGS_KEY) ?? "{}") as Record<string, unknown> | null) ?? {};
    } catch {
      return {};
    }
  };
  for (const provider of ["claude", "gemini"] as const) {
    const field = OLD_KEYS[provider];
    const old = read()[field];
    if (old === undefined) continue;
    if (typeof old === "string" && old.trim() && !saved[provider]) saved = await save(provider, old.trim());
    // Read again: a setting may have been changed in the meantime.
    const now = read();
    delete now[field];
    storage.setItem(SETTINGS_KEY, JSON.stringify(now));
  }
  return saved;
}
