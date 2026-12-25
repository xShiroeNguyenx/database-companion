import { useState } from "react";
import { useResults } from "../../stores/results";
import { endTx, NO_TX, useTransactions } from "../../stores/transactions";
import { errorMessage } from "../../types/db";
import { btn, btnPrimary } from "../ui";

/** Commit / Rollback of a query tab that commits manually. */
export function TransactionBar({ tabId, profileId, running }: { tabId: string; profileId: string; running: boolean }) {
  const tx = useTransactions((s) => s.byTab[tabId]) ?? NO_TX;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const end = async (action: "commit" | "rollback") => {
    setBusy(true);
    setError(null);
    try {
      await endTx(tabId, profileId, action);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      // The rest of a half-read result went with the transaction.
      if (useResults.getState().byTab[tabId]?.result?.has_more) useResults.getState().appendRows(tabId, [], false);
    }
  };

  const off = !tx.open || running || busy;
  return (
    <div
      className={`flex items-center gap-2 border-b border-zinc-800 px-2 py-1 text-[11px] ${
        tx.failed ? "text-red-400" : tx.open && tx.changes > 0 ? "text-amber-400" : "text-zinc-500"
      }`}
    >
      <button className={btnPrimary} disabled={off || tx.failed} onClick={() => void end("commit")}>
        Commit
      </button>
      <button className={btn} disabled={off} onClick={() => void end("rollback")}>
        Rollback
      </button>
      <span role="status">
        {tx.failed
          ? "An error ended the transaction: only a rollback is possible"
          : !tx.open
            ? "Manual commit: the next run starts a transaction"
            : tx.changes > 0
              ? `Not committed yet: ${tx.changes} statement(s)`
              : "Transaction open, nothing changed"}
      </span>
      {tx.note && <span className="text-amber-400">· {tx.note}</span>}
      {error && <span className="text-red-400">· {error}</span>}
    </div>
  );
}
