import { useState } from "react";
import { fillParams, PARAM_MODES, paramLiteral, type ParamInput, type ParamMode } from "../../lib/queryParams";
import type { Engine } from "../../types/db";
import { btn, btnPrimary, inputCls, Modal } from "../ui";

/** Last values by connection and name, until the app closes: they are never written to disk. */
const lastValues = new Map<string, ParamInput>();

/** Asks for the `:name` parameters of a query before it runs. */
export function ParamsDialog({
  engine,
  profileId,
  sql,
  names,
  onRun,
  onClose,
}: {
  engine: Engine;
  profileId: string;
  sql: string;
  names: string[];
  onRun: (sql: string) => void;
  onClose: () => void;
}) {
  const key = (name: string) => `${profileId} ${name}`;
  const [values, setValues] = useState<Record<string, ParamInput>>(() =>
    Object.fromEntries(names.map((n) => [n, lastValues.get(key(n)) ?? { mode: "auto", text: "" }])),
  );
  const set = (name: string, patch: Partial<ParamInput>) =>
    setValues((v) => ({ ...v, [name]: { ...v[name], ...patch } }));

  const literals = names.map((name) => ({ name, lit: paramLiteral(engine, values[name]) }));
  const ready = literals.every(({ lit }) => "sql" in lit);

  const run = () => {
    if (!ready) return;
    for (const n of names) lastValues.set(key(n), values[n]);
    onRun(fillParams(sql, engine, Object.fromEntries(literals.map(({ name, lit }) => [name, "sql" in lit ? lit.sql : ""]))));
  };

  return (
    <Modal title="Query parameters" wide onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          run();
        }}
      >
        <div className="max-h-[50vh] space-y-2 overflow-auto">
          {literals.map(({ name, lit }, i) => (
            <div key={name} className="flex items-center gap-2 text-xs">
              <label htmlFor={`param-${name}`} className="w-40 shrink-0 truncate font-mono text-zinc-300" title={name}>
                :{name}
              </label>
              <div className="min-w-0 flex-1">
                <input
                id={`param-${name}`}
                className={inputCls}
                autoFocus={i === 0}
                disabled={values[name].mode === "null"}
                value={values[name].text}
                onChange={(e) => set(name, { text: e.target.value })}
                />
              </div>
              <div className="w-32 shrink-0">
                <select
                className={inputCls}
                aria-label={`Kind of ${name}`}
                value={values[name].mode}
                onChange={(e) => set(name, { mode: e.target.value as ParamMode })}
              >
                {(Object.keys(PARAM_MODES) as ParamMode[]).map((m) => (
                  <option key={m} value={m}>
                    {PARAM_MODES[m]}
                  </option>
                ))}
                </select>
              </div>
              <span
                className={`w-40 shrink-0 truncate font-mono text-[11px] ${"error" in lit ? "text-red-400" : "text-zinc-500"}`}
                title={"sql" in lit ? lit.sql : lit.error}
              >
                {"sql" in lit ? lit.sql : lit.error}
              </span>
            </div>
          ))}
        </div>
        <p className="mt-3 text-[11px] text-zinc-500">
          The last column shows what goes into the query. The query with these values also goes into the history.
        </p>
        <div className="mt-3 flex justify-end gap-2">
          <button type="button" className={btn} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className={btn} title="Leave :names in the text" onClick={() => onRun(sql)}>
            Run as written
          </button>
          <button type="submit" className={btnPrimary} disabled={!ready}>
            Run
          </button>
        </div>
      </form>
    </Modal>
  );
}
