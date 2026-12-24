import { useState } from "react";
import { ipc } from "../lib/ipc";
import { useResults } from "../stores/results";
import { errorMessage } from "../types/db";
import { btnDanger } from "./ui";

/** Shown while a tab's query runs: asks the server to stop it. */
export function StopButton({ tabId, profileId }: { tabId: string; profileId: string }) {
  const queryId = useResults((s) => (s.byTab[tabId]?.loading ? s.byTab[tabId].queryId : null));
  const [asked, setAsked] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);
  if (!queryId) return null;

  const stop = async () => {
    setAsked(queryId);
    setFailed(null);
    try {
      // `false` means it ended by itself; its result is about to show up.
      await ipc.cancelQuery(profileId, queryId);
    } catch (e) {
      setAsked(null);
      setFailed({ id: queryId, message: errorMessage(e) });
    }
  };

  return (
    <>
      <button className={btnDanger} disabled={asked === queryId} onClick={() => void stop()} title="Stop the running query on the server">
        {asked === queryId ? "Stopping…" : "■ Stop"}
      </button>
      {failed?.id === queryId && (
        <span className="max-w-72 truncate text-[11px] text-red-400" title={failed.message}>
          Could not stop it: {failed.message}
        </span>
      )}
    </>
  );
}
