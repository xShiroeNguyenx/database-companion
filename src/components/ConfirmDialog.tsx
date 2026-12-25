import { useEffect } from "react";
import { useConfirm } from "../stores/confirm";
import { btn, btnPrimary, Modal } from "./ui";

/** Shows the questions of `askYesNo` one at a time, above every other dialog. */
export function ConfirmDialog() {
  const ask = useConfirm((s) => s.asks[0]);

  useEffect(() => {
    if (!ask) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && ask.answer(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ask]);

  if (!ask) return null;
  return (
    <Modal key={ask.id} title="Please confirm" onClose={() => ask.answer(false)}>
      <p className="whitespace-pre-wrap break-words text-xs leading-5 text-zinc-200">{ask.message}</p>
      <div className="mt-4 flex justify-end gap-2">
        <button className={btn} autoFocus onClick={() => ask.answer(false)}>
          Cancel
        </button>
        <button className={btnPrimary} onClick={() => ask.answer(true)}>
          OK
        </button>
      </div>
    </Modal>
  );
}
