import { useState } from "react";
import { typedRight } from "../lib/safety";
import { useGuard, type Ask } from "../stores/guard";
import { EnvBadge } from "./EnvBadge";
import { btn, btnDanger, inputCls, Modal } from "./ui";

const SHOWN = 8;

function Question({ ask }: { ask: Ask }) {
  const [typed, setTyped] = useState("");
  const { profile, risks, name, answer } = ask;
  const ready = name === null || typedRight(typed, name);
  const everyRow = risks.some((r) => r.kind === "no_where");
  return (
    <Modal title={name === null ? "No WHERE: every row is affected" : "This is a production connection"} onClose={() => answer(false)}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) answer(true);
        }}
      >
        <p className="mb-2 flex items-center gap-2 text-xs text-zinc-300">
          <span className="truncate font-medium">{profile.name}</span>
          <EnvBadge profile={profile} />
        </p>
        <ul className="mb-3 space-y-1">
          {risks.slice(0, SHOWN).map((r, i) => (
            <li key={i} className="rounded bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-300">
              <span className="break-words">{r.statement}</span>
              {r.kind === "no_where" && <span className="block font-sans text-amber-400">no WHERE: changes every row</span>}
            </li>
          ))}
          {risks.length > SHOWN && <li className="text-[11px] text-zinc-500">and {risks.length - SHOWN} more</li>}
        </ul>
        {name !== null && (
          <label className="mb-3 block text-xs text-zinc-400">
            Type <span className="select-all font-mono text-zinc-100">{name}</span> to continue
            <input className={`${inputCls} mt-1`} autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} spellCheck={false} />
          </label>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className={btn} autoFocus={name === null} onClick={() => answer(false)}>
            Cancel
          </button>
          <button type="submit" className={btnDanger} disabled={!ready}>
            {everyRow && name === null ? "Run on every row" : "Run"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Shows the questions of `stores/guard` one at a time, above every other dialog. */
export function GuardDialog() {
  const ask = useGuard((s) => s.asks[0]);
  return ask ? <Question key={ask.id} ask={ask} /> : null;
}
