import { useEffect } from "react";
import { create } from "zustand";
import { isCheckDue, parseMemo, TICK_MS, type UpdateMemo } from "../lib/updateCheck";
import { checkForUpdate, UpdaterNotConfigured, type UpdateInfo } from "../lib/updater";
import { errorMessage } from "../types/db";
import { useSettings } from "./settings";

const STORAGE_KEY = "dbc.updates";

interface UpdatesStore extends UpdateMemo {
  /** The update found in this run, ready to install. */
  update: UpdateInfo | null;
  /** Why the last automatic check failed; shown in Settings → Updates only. */
  autoError: string | null;
  /** Ask the release endpoint now. Throws a readable error. */
  check: () => Promise<UpdateInfo | null>;
}

let running: Promise<UpdateInfo | null> | null = null;

export const useUpdates = create<UpdatesStore>((set) => ({
  ...parseMemo(localStorage.getItem(STORAGE_KEY)),
  update: null,
  autoError: null,

  check: () => {
    running ??= checkForUpdate()
      .then((update) => {
        const memo: UpdateMemo = { checkedAt: Date.now(), found: update?.version ?? null };
        set({ ...memo, update, autoError: null });
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(memo));
        } catch {
          // Storage is full or disabled: the check just runs again next time.
        }
        return update;
      })
      .finally(() => {
        running = null;
      });
    return running;
  },
}));

/** Look for a new version at start and while the app stays open. Never installs anything. */
export function useAutoUpdateCheck() {
  const enabled = useSettings((s) => s.autoUpdateCheck);
  useEffect(() => {
    // A development build has nothing to update.
    if (!enabled || import.meta.env.DEV) return;
    const tick = () => {
      if (!isCheckDue(useUpdates.getState().checkedAt, Date.now())) return;
      useUpdates
        .getState()
        .check()
        .catch((e) => {
          useUpdates.setState({ autoError: errorMessage(e) });
          if (e instanceof UpdaterNotConfigured) clearInterval(timer);
        });
    };
    const timer = setInterval(tick, TICK_MS);
    tick();
    return () => clearInterval(timer);
  }, [enabled]);
}
