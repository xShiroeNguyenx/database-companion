// Dialogs behind the schema tree's "Run routine…" and "Create database…".

import { useEffect, useMemo, useState } from "react";
import {
  createDatabaseSql,
  parseRoutineParams,
  routineCallSql,
  routineParamsSql,
  type RoutineKind,
  type RoutineSignature,
} from "../../lib/dbObjects";
import { cellText, fetchRows } from "../../lib/fetchRows";
import type { Engine, NamespacePath } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnPrimary, Field, inputCls, Modal, Spinner } from "../ui";


/**
 * Ask for a routine's arguments and open the call in a query tab. Nothing
 * runs here: the user reviews the statement and runs it from the editor.
 */
export function RunRoutineDialog({
  profileId,
  engine,
  namespace,
  name,
  kind,
  onOpen,
  onClose,
}: {
  profileId: string;
  engine: Engine;
  namespace: NamespacePath;
  name: string;
  kind: RoutineKind;
  onOpen: (sql: string) => void;
  onClose: () => void;
}) {
  const [sigs, setSigs] = useState<RoutineSignature[] | null>(null);
  const [sigIdx, setSigIdx] = useState(0);
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchRows(profileId, routineParamsSql(engine, namespace, name), { namespace, batch_size: 1000 })
      .then((rows) => {
        if (cancelled) return;
        const parsed = parseRoutineParams(rows.map((row) => row.slice(0, 4).map(cellText)));
        setSigs(parsed);
        if (parsed.length === 0) setError(`No routine named "${name}" was found in information_schema.`);
      })
      .catch((e) => !cancelled && setError(errorMessage(e)));
    return () => {
      cancelled = true;
    };
  }, [profileId, engine, namespace, name]);

  const sig = sigs?.[sigIdx];
  const sql = useMemo(
    () => (sig ? routineCallSql(engine, namespace, name, kind, sig.params, values) : ""),
    [sig, engine, namespace, name, kind, values],
  );

  return (
    <Modal title={`Run ${kind} · ${name}`} onClose={onClose}>
      {error && <div className="mb-2 rounded bg-red-950/60 px-2 py-1 text-xs text-red-300">{error}</div>}
      {!sigs && !error && <Spinner />}
      {sigs && sigs.length > 1 && (
        <Field label="Signature">
          <select className={inputCls} value={sigIdx} onChange={(e) => setSigIdx(Number(e.target.value))}>
            {sigs.map((s, i) => (
              <option key={s.specificName} value={i}>
                {name}({s.params.map((p) => `${p.mode === "IN" ? "" : `${p.mode} `}${p.type}`).join(", ")})
              </option>
            ))}
          </select>
        </Field>
      )}
      {sig && sig.params.length === 0 && <p className="mb-3 text-xs text-zinc-500">No parameters.</p>}
      {sig?.params.map((p) =>
        p.mode === "OUT" ? (
          <div key={p.name} className="mb-2 text-xs text-zinc-500">
            <span className="font-mono text-zinc-300">{p.name}</span> {p.type} — OUT, returned after the call
          </div>
        ) : (
          <Field key={p.name} label={`${p.name} · ${p.type}${p.mode === "INOUT" ? " · INOUT" : ""}`}>
            <input
              className={`${inputCls} font-mono`}
              placeholder="value, or NULL"
              value={values[p.name] ?? ""}
              onChange={(e) => setValues((v) => ({ ...v, [p.name]: e.target.value }))}
            />
          </Field>
        ),
      )}
      {sig && (
        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">
          {sql}
        </pre>
      )}
      <div className="mt-3 flex items-center justify-end gap-2">
        <span className="mr-auto text-[11px] text-zinc-500">Opens in a query tab — run it from there.</span>
        <button className={btn} onClick={onClose}>
          Cancel
        </button>
        <button className={btnPrimary} disabled={!sig} onClick={() => onOpen(sql)}>
          Open in query tab
        </button>
      </div>
    </Modal>
  );
}

const PG_ENCODINGS = ["UTF8", "LATIN1", "SQL_ASCII", "WIN1252", "EUC_JP", "SJIS"];

/** The MySQL server's own character sets and collations (when `enabled`). */
export function useMysqlCharsets(profileId: string, enabled: boolean) {
  const [charsets, setCharsets] = useState<string[]>([]);
  const [collations, setCollations] = useState<{ name: string; charset: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    Promise.all([
      fetchRows(profileId, "SHOW CHARACTER SET", { batch_size: 1000 }),
      fetchRows(profileId, "SHOW COLLATION", { batch_size: 5000 }),
    ])
      .then(([cs, co]) => {
        if (cancelled) return;
        setCharsets(cs.map((r) => cellText(r[0]) ?? "").filter(Boolean).sort());
        setCollations(
          co
            .map((r) => ({ name: cellText(r[0]) ?? "", charset: cellText(r[1]) ?? "" }))
            .filter((c) => c.name)
            .sort((a, b) => a.name.localeCompare(b.name)),
        );
      })
      .catch((e) => !cancelled && setError(`Could not list character sets: ${errorMessage(e)}`));
    return () => {
      cancelled = true;
    };
  }, [enabled, profileId]);
  return { charsets, collations, error };
}

/** CREATE DATABASE with charset/collation (MySQL) or encoding/template (PostgreSQL). */
export function CreateDatabaseDialog({
  profileId,
  engine,
  onCreated,
  onClose,
}: {
  profileId: string;
  engine: Engine;
  onCreated: () => void;
  onClose: () => void;
}) {
  const mysql = engine === "mysql" || engine === "mariadb";
  const [name, setName] = useState("");
  const [charset, setCharset] = useState(mysql ? "utf8mb4" : "UTF8");
  const [collation, setCollation] = useState("");
  const [template, setTemplate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { charsets, collations, error: listError } = useMysqlCharsets(profileId, mysql);

  const built = createDatabaseSql(engine, name, {
    charset: charset || undefined,
    collation: collation || undefined,
    template: template || undefined,
  });

  const create = async () => {
    if (!("sql" in built)) return;
    setBusy(true);
    setError(null);
    try {
      // Not apply_ddl: PostgreSQL refuses CREATE DATABASE inside a transaction.
      await fetchRows(profileId, built.sql);
      onCreated();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Create database" onClose={onClose}>
      <Field label="Name">
        <input
          autoFocus
          className={inputCls}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void create()}
        />
      </Field>
      {mysql ? (
        <>
          <Field label="Character set">
            <select
              className={inputCls}
              value={charset}
              onChange={(e) => {
                setCharset(e.target.value);
                setCollation("");
              }}
            >
              <option value="">(server default)</option>
              {(charsets.length ? charsets : [charset]).map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Collation">
            <select className={inputCls} value={collation} onChange={(e) => setCollation(e.target.value)}>
              <option value="">(default for the character set)</option>
              {collations
                .filter((c) => !charset || c.charset === charset)
                .map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name}
                  </option>
                ))}
            </select>
          </Field>
        </>
      ) : (
        <>
          <Field label="Encoding">
            <select className={inputCls} value={charset} onChange={(e) => setCharset(e.target.value)}>
              <option value="">(server default)</option>
              {PG_ENCODINGS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Template">
            <select className={inputCls} value={template} onChange={(e) => setTemplate(e.target.value)}>
              <option value="">(default: template1)</option>
              <option value="template0">template0 (needed for a different encoding)</option>
              <option value="template1">template1</option>
            </select>
          </Field>
          <Field label="Collation (LC_COLLATE, optional)">
            <input
              className={inputCls}
              placeholder="e.g. en_US.UTF-8"
              value={collation}
              onChange={(e) => setCollation(e.target.value)}
            />
          </Field>
        </>
      )}
      <pre className="mt-1 whitespace-pre-wrap rounded bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">
        {"sql" in built ? built.sql : built.error}
      </pre>
      {(error ?? listError) && (
        <div className="mt-2 rounded bg-red-950/60 px-2 py-1 text-xs text-red-300">{error ?? listError}</div>
      )}
      <div className="mt-3 flex justify-end gap-2">
        <button className={btn} onClick={onClose}>
          Cancel
        </button>
        <button className={btnPrimary} disabled={!("sql" in built) || busy} onClick={() => void create()}>
          {busy ? "Creating…" : "Create"}
        </button>
      </div>
    </Modal>
  );
}
