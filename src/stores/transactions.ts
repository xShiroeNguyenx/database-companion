import { create } from "zustand";
import { ipc } from "../lib/ipc";
import type { TxState } from "../types/db";
import { askYesNo } from "./confirm";
import { useConnections } from "./connections";

interface TabTx extends TxState {
  profileId: string;
}

export const NO_TX: TxState = { open: false, changes: 0, failed: false, note: null };

/** Manual transactions by query tab. The backend is the authority: this is its last answer. */
export const useTransactions = create<{ byTab: Record<string, TabTx> }>(() => ({ byTab: {} }));

function put(tabId: string, profileId: string, st: TxState) {
  useTransactions.setState((s) => ({ byTab: { ...s.byTab, [tabId]: { ...st, profileId } } }));
}

export async function refreshTx(tabId: string, profileId: string): Promise<void> {
  put(tabId, profileId, await ipc.transaction(profileId, tabId, "state").catch(() => NO_TX));
}

/** Commit or roll back. The state is read again after a failure too. */
export async function endTx(tabId: string, profileId: string, action: "commit" | "rollback"): Promise<void> {
  try {
    put(tabId, profileId, await ipc.transaction(profileId, tabId, action));
  } catch (e) {
    await refreshTx(tabId, profileId);
    throw e;
  }
}

/** Give up the tab's connection; whatever is not committed is rolled back. */
export function releaseTx(tabId: string) {
  const tx = useTransactions.getState().byTab[tabId];
  if (!tx) return;
  useTransactions.setState((s) => {
    const byTab = { ...s.byTab };
    delete byTab[tabId];
    return { byTab };
  });
  void ipc.transaction(tx.profileId, tabId, "release").catch(() => {});
}

const unsaved = (match: (tabId: string, tx: TabTx) => boolean) =>
  Object.entries(useTransactions.getState().byTab)
    .filter(([id, tx]) => tx.open && tx.changes > 0 && match(id, tx))
    .reduce((n, [, tx]) => n + tx.changes, 0);

export async function confirmLoss(count: number): Promise<boolean> {
  // Always asked: the "confirm dialogs" setting is about things done on purpose.
  return count === 0 || askYesNo(`${count} statement(s) are not committed yet and will be rolled back. Continue?`);
}

/** Uncommitted statements in these tabs. */
export const unsavedInTabs = (ids: ReadonlySet<string>) => unsaved((id) => ids.has(id));
export const confirmDisconnect = (profileId: string) => confirmLoss(unsaved((_, tx) => tx.profileId === profileId));
export const confirmQuit = () => confirmLoss(unsaved(() => true));

// A closed or replaced connection takes its transactions with it.
useConnections.subscribe((now, before) => {
  if (now.states === before.states) return;
  const { byTab } = useTransactions.getState();
  const next = { ...byTab };
  for (const [id, tx] of Object.entries(byTab)) {
    const [a, b] = [before.states[tx.profileId], now.states[tx.profileId]];
    if (!tx.open || (b?.connected && a?.since === b.since)) continue;
    const note = tx.changes > 0 ? `the connection was closed, so ${tx.changes} uncommitted statement(s) were rolled back` : null;
    next[id] = { ...NO_TX, note, profileId: tx.profileId };
  }
  if (Object.keys(next).some((id) => next[id] !== byTab[id])) useTransactions.setState({ byTab: next });
});
