import { useState } from "react";
import {
  databasePattern,
  groupPrivileges,
  scopeKey,
  scopeKinds,
  scopeLabel,
  type GrantDialect,
  type Scope,
  type ScopeGrant,
  type ScopeKind,
} from "../../lib/privileges";
import { btn, inputCls } from "../ui";

const KIND_LABEL: Record<ScopeKind, string> = {
  global: "Everything",
  database: "Database",
  schema: "Schema",
  table: "Table or view",
  sequence: "Sequence",
  function: "Function",
  procedure: "Procedure",
};

/** Tick-box editor: where on the left, what on the right. */
export function PrivilegesPanel({
  dialect,
  scopes,
  known,
  containers,
  onChange,
}: {
  dialect: GrantDialect;
  scopes: ScopeGrant[];
  known: (k: ScopeKind) => string[];
  /** Database or schema names to suggest. */
  containers: string[];
  onChange: (s: ScopeGrant[]) => void;
}) {
  const [active, setActive] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ kind: ScopeKind; db: string; name: string } | null>(null);
  const mysql = dialect !== "postgres";

  const current = scopes.find((s) => scopeKey(s.scope) === active) ?? scopes[0];
  const update = (patch: Partial<ScopeGrant>) =>
    current && onChange(scopes.map((s) => (s === current ? { ...s, ...patch } : s)));

  const needsName = (k: ScopeKind) => !["global", "database", "schema"].includes(k);
  const ready =
    !!adding && (adding.kind === "global" || (!!adding.db.trim() && (!needsName(adding.kind) || !!adding.name.trim())));

  const add = () => {
    if (!adding || !ready) return;
    const db = adding.db.trim();
    const scope: Scope =
      adding.kind === "global"
        ? { kind: "global", db: "", name: "" }
        : {
            kind: adding.kind,
            db: mysql && adding.kind === "database" ? databasePattern(db) : db,
            name: needsName(adding.kind) ? adding.name.trim() : "",
          };
    const key = scopeKey(scope);
    if (!scopes.some((s) => scopeKey(s.scope) === key)) {
      onChange([...scopes, { scope, privs: [], grantOption: false }]);
    }
    setActive(key);
    setAdding(null);
  };

  const all = current ? known(current.scope.kind) : [];
  // Whatever the account has is shown, even if this server version does not list it.
  const shown = current ? [...all, ...current.privs.filter((p) => !all.includes(p))] : [];

  return (
    <div className="flex h-full min-h-0">
      <div className="flex w-60 shrink-0 flex-col border-r border-zinc-800">
        <div className="min-h-0 flex-1 overflow-auto py-1">
          {scopes.map((s) => {
            const key = scopeKey(s.scope);
            return (
              <button
                key={key}
                className={`flex w-full items-center gap-2 px-3 py-1 text-left text-xs ${
                  s === current ? "bg-sky-700/40 text-zinc-100" : "text-zinc-300 hover:bg-zinc-800/60"
                }`}
                onClick={() => setActive(key)}
                title={KIND_LABEL[s.scope.kind]}
              >
                <span className="min-w-0 flex-1 truncate">{scopeLabel(s.scope)}</span>
                <span className="shrink-0 text-[10px] text-zinc-500">
                  {s.privs.length ? `${s.privs.length}/${Math.max(known(s.scope.kind).length, s.privs.length)}` : "none"}
                </span>
              </button>
            );
          })}
          {scopes.length === 0 && <div className="px-3 py-2 text-xs text-zinc-500">No privileges yet.</div>}
        </div>
        <div className="border-t border-zinc-800 p-2">
          {adding ? (
            <div className="space-y-1.5">
              <select
                className={inputCls}
                value={adding.kind}
                onChange={(e) => setAdding({ ...adding, kind: e.target.value as ScopeKind })}
              >
                {scopeKinds(dialect).map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </select>
              {adding.kind !== "global" && (
                <input
                  className={inputCls}
                  autoFocus
                  list="grant-containers"
                  placeholder={mysql || adding.kind === "database" ? "database" : "schema"}
                  value={adding.db}
                  onChange={(e) => setAdding({ ...adding, db: e.target.value })}
                />
              )}
              {needsName(adding.kind) && (
                <input
                  className={inputCls}
                  placeholder={!mysql && /function|procedure/.test(adding.kind) ? "name(integer, text)" : "name"}
                  value={adding.name}
                  onChange={(e) => setAdding({ ...adding, name: e.target.value })}
                  onKeyDown={(e) => e.key === "Enter" && add()}
                />
              )}
              <datalist id="grant-containers">
                {containers.map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
              <div className="flex gap-2">
                <button className={btn} disabled={!ready} onClick={add}>
                  Add
                </button>
                <button className={btn} onClick={() => setAdding(null)}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button className={btn} onClick={() => setAdding({ kind: mysql ? "database" : "schema", db: "", name: "" })}>
              + Add object
            </button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3 text-xs">
        {current ? (
          <>
            <div className="mb-3 flex items-center gap-2">
              <span className="font-medium text-zinc-200">{scopeLabel(current.scope)}</span>
              <button className={btn} onClick={() => update({ privs: [...new Set([...current.privs, ...all])] })}>
                All
              </button>
              <button className={btn} onClick={() => update({ privs: [], grantOption: false })}>
                None
              </button>
            </div>
            {groupPrivileges(shown).map((g) => (
              <fieldset key={g.label} className="mb-3">
                <legend className="mb-1 text-[11px] text-zinc-500">{g.label}</legend>
                <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-1">
                  {g.privs.map((p) => (
                    <label key={p} className="flex cursor-pointer items-center gap-1.5 text-zinc-300">
                      <input
                        type="checkbox"
                        checked={current.privs.includes(p)}
                        onChange={(e) =>
                          update({
                            privs: e.target.checked ? [...current.privs, p] : current.privs.filter((x) => x !== p),
                          })
                        }
                      />
                      <span className="truncate" title={p}>
                        {p}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            ))}
            <label className="mt-2 flex cursor-pointer items-center gap-1.5 border-t border-zinc-800 pt-2 text-zinc-300">
              <input
                type="checkbox"
                checked={current.grantOption}
                onChange={(e) => update({ grantOption: e.target.checked })}
              />
              May pass these privileges on to others (GRANT OPTION)
            </label>
          </>
        ) : (
          <div className="text-zinc-500">Add a database or object to grant privileges on it.</div>
        )}
      </div>
    </div>
  );
}
