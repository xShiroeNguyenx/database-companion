import { useEffect, useState, type ReactNode } from "react";
import { dropNamespaceSql, dropObjectSql, dropTargetsSql, tablesSql, type TablesOp } from "../../lib/dropObjects";
import { fetchText } from "../../lib/fetchRows";
import { ipc } from "../../lib/ipc";
import type { ConnectionProfile, NamespacePath } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnDanger, ErrorBanner, inputCls, Modal, Spinner } from "../ui";
import { TablePicker } from "./TablePicker";

const nsName = (ns: NamespacePath) => ns.schema ?? ns.database ?? "main";

/** Options, the statements they give, and the button that runs them. */
function DropFrame({
  title,
  profileId,
  statements,
  warning,
  typeToConfirm,
  children,
  onChanged,
  onClose,
}: {
  title: string;
  profileId: string;
  statements: string[];
  warning?: string;
  /** The button stays off until this name is typed. */
  typeToConfirm?: string;
  children?: ReactNode;
  onChanged: () => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const blocked = busy || statements.length === 0 || (typeToConfirm !== undefined && typed !== typeToConfirm);

  const run = async () => {
    if (blocked) return;
    setBusy(true);
    setError(null);
    try {
      await ipc.applyDdl(profileId, statements);
      onChanged();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      // MySQL keeps what ran before the failure.
      onChanged();
      setBusy(false);
    }
  };

  return (
    <Modal title={title} wide onClose={() => !busy && onClose()}>
      {children}
      {warning && <p className="mb-2 text-xs text-amber-400">{warning}</p>}
      <pre className="max-h-[30vh] overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
        {statements.length > 0 ? `${statements.join(";\n")};` : "-- nothing selected"}
      </pre>
      {typeToConfirm !== undefined && (
        <label className="mt-3 block text-xs text-zinc-300">
          Type <span className="font-mono text-zinc-100">{typeToConfirm}</span> to confirm
          <input
            className={`${inputCls} mt-1`}
            autoFocus
            spellCheck={false}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void run()}
          />
        </label>
      )}
      {error && <ErrorBanner message={error} />}
      <div className="mt-3 flex justify-end gap-2">
        <button className={btn} disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button className={btnDanger} disabled={blocked} onClick={() => void run()}>
          {busy ? "Running…" : "Execute"}
        </button>
      </div>
    </Modal>
  );
}

function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="mb-2 flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {children}
    </label>
  );
}

/** Drop a view, routine, trigger or event. */
export function DropObjectDialog({
  profile,
  namespace,
  kind,
  name,
  onChanged,
  onClose,
}: {
  profile: ConnectionProfile;
  namespace: NamespacePath;
  kind: string;
  name: string;
  onChanged: () => void;
  onClose: () => void;
}) {
  const [lookup] = useState(() => dropTargetsSql(profile.engine, namespace, kind, name));
  const [targets, setTargets] = useState<string[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [cascade, setCascade] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!lookup) return;
    let live = true;
    fetchText(profile.id, lookup, { namespace })
      .then((rows) => {
        if (!live) return;
        const found = rows.map((r) => r[0] ?? "").filter(Boolean);
        setTargets(found);
        // Several objects share the name: the user says which.
        setPicked(new Set(found.length === 1 ? found : []));
        if (found.length === 0) setError(`${kind} ${name} was not found; it may be gone already.`);
      })
      .catch((e) => live && setError(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [lookup, profile.id, namespace, kind, name]);

  const title = `Drop ${kind} · ${name}`;
  if (lookup && (error || !targets)) {
    return (
      <Modal title={title} onClose={onClose}>
        {error ? <ErrorBanner message={error} /> : <Spinner />}
      </Modal>
    );
  }
  return (
    <DropFrame
      title={title}
      profileId={profile.id}
      statements={dropObjectSql(
        profile.engine,
        namespace,
        kind,
        name,
        targets && targets.filter((t) => picked.has(t)),
        cascade,
      )}
      warning={cascade ? "CASCADE also drops everything that uses it, such as views and triggers." : undefined}
      onChanged={onChanged}
      onClose={onClose}
    >
      {targets && targets.length > 1 && (
        <div className="mb-3">
          <p className="mb-1 text-xs text-zinc-400">Several share this name. Choose which to drop:</p>
          {targets.map((t) => (
            <Check
              key={t}
              checked={picked.has(t)}
              onChange={(on) => {
                const next = new Set(picked);
                if (on) next.add(t);
                else next.delete(t);
                setPicked(next);
              }}
            >
              <span className="font-mono">{t}</span>
            </Check>
          ))}
        </div>
      )}
      {profile.engine === "postgres" && (
        <Check checked={cascade} onChange={setCascade}>
          Also drop what depends on it (CASCADE)
        </Check>
      )}
    </DropFrame>
  );
}

/** Drop a whole database (MySQL) or schema (PostgreSQL). */
export function DropNamespaceDialog({
  profile,
  name,
  onChanged,
  onClose,
}: {
  profile: ConnectionProfile;
  name: string;
  onChanged: () => void;
  onClose: () => void;
}) {
  const [cascade, setCascade] = useState(false);
  const pg = profile.engine === "postgres";
  const warnings = [
    pg && !cascade
      ? "Without CASCADE the server refuses when the schema is not empty."
      : `Every table, view and routine in ${name} is deleted with its data. This cannot be undone.`,
    ...(!pg && profile.database === name
      ? ["This connection opens this database by default: change that in the connection settings, or it cannot connect any more."]
      : []),
  ];
  return (
    <DropFrame
      title={`Drop ${pg ? "schema" : "database"} · ${name}`}
      profileId={profile.id}
      statements={dropNamespaceSql(profile.engine, name, cascade)}
      warning={warnings.join(" ")}
      typeToConfirm={name}
      onChanged={onChanged}
      onClose={onClose}
    >
      {pg && (
        <Check checked={cascade} onChange={setCascade}>
          Also drop everything in it (CASCADE)
        </Check>
      )}
    </DropFrame>
  );
}

/** Drop or empty several tables at once. */
export function DropTablesDialog({
  profile,
  namespace,
  tables,
  onChanged,
  onClose,
}: {
  profile: ConnectionProfile;
  namespace: NamespacePath;
  tables: string[];
  onChanged: () => void;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [op, setOp] = useState<TablesOp["op"]>("empty");
  const [extra, setExtra] = useState(false);
  const pg = profile.engine === "postgres";
  const picked = tables.filter((t) => selected.has(t));
  const what = op === "drop" ? "deleted with their data" : "emptied";
  const extraWarning = !extra
    ? ""
    : pg
      ? op === "drop"
        ? " CASCADE also drops the views and foreign keys that use them."
        : " CASCADE also empties every table that refers to them, even if it is not selected."
      : " Rows in other tables may then refer to rows that no longer exist.";

  return (
    <DropFrame
      title={`Drop or empty tables · ${nsName(namespace)}`}
      profileId={profile.id}
      statements={tablesSql(profile.engine, namespace, picked, { op, ignoreKeys: extra, cascade: extra })}
      warning={picked.length > 0 ? `${picked.length} table(s) will be ${what}. This cannot be undone.${extraWarning}` : undefined}
      onChanged={onChanged}
      onClose={onClose}
    >
      <div className="mb-3 flex gap-4">
        <TablePicker tables={tables} selected={selected} onChange={setSelected} />
        <div className="text-xs text-zinc-300">
          {(
            [
              ["empty", "Empty the tables", "Delete all rows, keep the structure"],
              ["drop", "Drop the tables", "Delete the tables themselves"],
            ] as const
          ).map(([value, label, hint]) => (
            <label key={value} className="mb-2 flex cursor-pointer items-start gap-2">
              <input type="radio" name="tables-op" className="mt-0.5" checked={op === value} onChange={() => setOp(value)} />
              <span>
                {label}
                <span className="block text-[11px] text-zinc-500">{hint}</span>
              </span>
            </label>
          ))}
          <Check checked={extra} onChange={setExtra}>
            {pg ? "CASCADE" : "Ignore foreign keys"}
          </Check>
        </div>
      </div>
    </DropFrame>
  );
}
