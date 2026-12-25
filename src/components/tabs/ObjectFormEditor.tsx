import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { EditorView } from "@codemirror/view";
import { MySQL, sql } from "@codemirror/lang-sql";
import { fetchText } from "../../lib/fetchRows";
import { ipc } from "../../lib/ipc";
import {
  blankForm,
  DATA_ACCESS,
  formCreateSql,
  formProblems,
  formSql,
  INTERVAL_UNITS,
  parseForm,
  savePlan,
  type FormKind,
  type ObjectForm,
  type SavePlan,
} from "../../lib/objectForm";
import { confirmAction, useSettings } from "../../stores/settings";
import { useTabs, type Tab } from "../../stores/tabs";
import { useTree } from "../../stores/tree";
import type { NamespacePath } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnDanger, btnPrimary, ErrorBanner, inputCls, labelCls, Modal, Spinner } from "../ui";

function Labeled({ label, width, children }: { label: string; width?: string; children: ReactNode }) {
  return (
    <label className={width ?? "w-44"}>
      <span className={labelCls}>{label}</span>
      {children}
    </label>
  );
}

/** Views, routines, triggers and events of MySQL/MariaDB. An empty entity name creates a new one. */
export function ObjectFormEditor({ tab, kind }: { tab: Tab; kind: FormKind }) {
  const profileId = tab.profileId!;
  const entity = tab.payload.entity!;
  const ns: NamespacePath = entity.namespace;
  const fontSize = useSettings((s) => s.editorFontSize);
  const theme = useSettings((s) => s.theme);
  const wordWrap = useSettings((s) => s.wordWrap);
  const [form, setForm] = useState<ObjectForm | null>(null);
  const [original, setOriginal] = useState<ObjectForm | null>(null);
  const [server, setServer] = useState<{ mariadb: boolean; events: string }>({ mariadb: false, events: "ON" });
  const [tables, setTables] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [plan, setPlan] = useState<SavePlan | null>(null);
  const [showSql, setShowSql] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (name: string) => {
      setError(null);
      setForm(null);
      try {
        const [[version, events]] = await fetchText(profileId, "SELECT VERSION(), @@GLOBAL.event_scheduler");
        setServer({ mariadb: /mariadb/i.test(version ?? ""), events: events ?? "" });
        if (kind === "trigger") {
          const list = await ipc.listEntities(profileId, ns);
          setTables(list.filter((e) => e.kind === "table").map((e) => e.name));
        }
        if (!name) {
          setOriginal(null);
          setForm(blankForm(kind));
          return;
        }
        // Whole values: a body cut to a preview would be saved cut.
        const [row] = await fetchText(profileId, formSql(kind, ns, name), { full_values: true });
        if (!row) throw new Error(`There is no ${kind} "${name}" in this database.`);
        const ddl =
          kind === "trigger" || kind === "event"
            ? ""
            : await ipc.objectDefinition(profileId, { namespace: ns, name }, kind);
        const f = parseForm(kind, name, row, ddl);
        if (!f) throw new Error(`This account may not read the definition of "${name}", so it cannot be edited here.`);
        setOriginal(f);
        setForm(f);
      } catch (e) {
        setError(errorMessage(e));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [profileId, kind, ns.database],
  );

  useEffect(() => {
    void load(entity.name);
    // Loaded once per tab; saving reloads by itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  const extensions = useMemo(() => [sql({ dialect: MySQL, upperCaseKeywords: true })], []);

  if (!form) return error ? <ErrorBanner message={error} /> : <Spinner />;

  const set = (patch: Partial<ObjectForm>) => {
    setForm({ ...form, ...patch });
    setNotice(null);
  };
  const problems = formProblems(form);
  const dirty = JSON.stringify(form) !== JSON.stringify(original ?? blankForm(kind));
  const renamed = original !== null && form.name.trim() !== original.name;
  const losesGrants =
    original !== null && (kind === "procedure" || kind === "function") && (renamed || !server.mariadb);

  const save = async () => {
    if (!plan) return;
    setBusy(true);
    setError(null);
    const name = form.name.trim();
    try {
      await ipc.saveObject(
        profileId,
        ns,
        { sql_mode: form.sqlMode, time_zone: form.timeZone },
        plan.statements,
        plan.restore,
      );
      setPlan(null);
      useTabs.getState().update(tab.id, { entity: { namespace: ns, name } });
      if (name !== original?.name) useTabs.getState().rename(tab.id, `DDL · ${name}`);
      await load(name);
      setNotice("Saved.");
      void useTree.getState().loadEntities(profileId, ns).catch(() => {});
    } catch (e) {
      // The form keeps what was typed.
      setPlan(null);
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const select = (label: string, value: string, options: readonly string[], onChange: (v: string) => void, width?: string) => (
    <Labeled label={label} width={width}>
      <select className={inputCls} value={value} onChange={(e) => onChange(e.target.value)}>
        {!options.includes(value) && <option value={value}>{value || "—"}</option>}
        {options.map((o) => (
          <option key={o}>{o}</option>
        ))}
      </select>
    </Labeled>
  );
  const input = (label: string, key: "name" | "definer" | "comment" | "params" | "returns" | "at" | "every" | "starts" | "ends", width?: string, placeholder?: string) => (
    <Labeled label={label} width={width}>
      <input
        className={`${inputCls} ${key === "comment" ? "" : "font-mono"}`}
        value={form[key]}
        placeholder={placeholder}
        onChange={(e) => set({ [key]: e.target.value })}
      />
    </Labeled>
  );
  const check = (label: string, key: "deterministic" | "preserve") => (
    <label className="flex items-center gap-1.5 self-end pb-1.5 text-xs text-zinc-300">
      <input type="checkbox" checked={form[key]} onChange={(e) => set({ [key]: e.target.checked })} />
      {label}
    </label>
  );
  const security = select("Runs with the rights of", form.security, ["DEFINER", "INVOKER"], (v) =>
    set({ security: v as ObjectForm["security"] }),
  );
  const time = "2030-01-31 00:00:00";

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 px-2 py-1">
        <span className="text-[11px] uppercase tracking-wide text-zinc-500">{kind}</span>
        <span className="text-xs text-zinc-300">{original?.name ?? "(new)"}</span>
        <button className={btnPrimary} disabled={!dirty || problems.length > 0} onClick={() => setPlan(savePlan(ns, form, original, server.mariadb))}>
          Save…
        </button>
        {original && (
          <button
            className={btn}
            onClick={async () => {
              if (!dirty || (await confirmAction("Discard your changes and read the definition again?"))) {
                setNotice(null);
                void load(original.name);
              }
            }}
          >
            ⟳ Reload
          </button>
        )}
        <button className={showSql ? btnPrimary : btn} onClick={() => setShowSql((v) => !v)}>
          SQL
        </button>
        {dirty && problems.length > 0 && <span className="truncate text-[11px] text-amber-400">{problems.join(" ")}</span>}
        {notice && <span className="text-[11px] text-emerald-400">{notice}</span>}
        <span className="ml-auto text-[11px] text-zinc-600">{ns.database}</span>
      </div>

      {error && <ErrorBanner message={error} />}

      <div className="flex flex-wrap gap-3 border-b border-zinc-800 px-3 py-2">
        {input("Name", "name", "w-56")}
        {input("Definer", "definer", "w-44", "(you)")}
        {kind === "view" && (
          <>
            {select("Algorithm", form.algorithm, ["UNDEFINED", "MERGE", "TEMPTABLE"], (v) => set({ algorithm: v }), "w-32")}
            {select("Check option", form.checkOption, ["NONE", "LOCAL", "CASCADED"], (v) => set({ checkOption: v as ObjectForm["checkOption"] }), "w-32")}
            {security}
          </>
        )}
        {(kind === "procedure" || kind === "function") && (
          <>
            {input("Parameters", "params", "min-w-72 flex-1", kind === "procedure" ? "IN p_id INT, OUT p_total INT" : "p_id INT")}
            {kind === "function" && input("Returns", "returns", "w-44")}
            {select("Data access", form.dataAccess, DATA_ACCESS, (v) => set({ dataAccess: v }))}
            {security}
            {check("Deterministic", "deterministic")}
          </>
        )}
        {kind === "trigger" && (
          <>
            {select("Table", form.table, tables, (v) => set({ table: v }), "w-56")}
            {select("Timing", form.timing, ["BEFORE", "AFTER"], (v) => set({ timing: v as ObjectForm["timing"] }), "w-28")}
            {select("Event", form.event, ["INSERT", "UPDATE", "DELETE"], (v) => set({ event: v as ObjectForm["event"] }), "w-28")}
          </>
        )}
        {kind === "event" && (
          <>
            {select("Runs", form.recurring ? "repeatedly" : "once", ["repeatedly", "once"], (v) => set({ recurring: v === "repeatedly" }), "w-28")}
            {form.recurring ? (
              <>
                {input("Every", "every", "w-20")}
                {select("Unit", form.unit, INTERVAL_UNITS, (v) => set({ unit: v }), "w-36")}
                {input("Starts (optional)", "starts", "w-44", time)}
                {input("Ends (optional)", "ends", "w-44", time)}
              </>
            ) : (
              input("At", "at", "w-44", time)
            )}
            {select("Status", form.status, ["ENABLED", "DISABLED"], (v) => set({ status: v }), "w-32")}
            {check("Keep after the last run", "preserve")}
          </>
        )}
        {kind !== "view" && kind !== "trigger" && input("Comment", "comment", "min-w-56 flex-1")}
      </div>
      {kind === "event" && (
        <p className="border-b border-zinc-800 px-3 py-1 text-[11px] text-zinc-500">
          Times are in {form.timeZone ? `the event's time zone (${form.timeZone})` : "the server's time zone"}.
          {!/^(ON|1)$/i.test(server.events) && (
            <span className="text-amber-400">
              {" "}
              The event scheduler of this server is {server.events || "off"}: no event runs until event_scheduler is ON.
            </span>
          )}
        </p>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        <CodeMirror
          key={showSql ? "sql" : "body"}
          value={showSql ? formCreateSql(ns, form) : form.body}
          onChange={showSql ? undefined : (body) => set({ body })}
          editable={!showSql}
          extensions={wordWrap ? [...extensions, EditorView.lineWrapping] : extensions}
          theme={theme}
          height="100%"
          style={{ height: "100%", fontSize }}
          basicSetup={{ foldGutter: true, autocompletion: false }}
        />
      </div>

      {plan && (
        <Modal title={`Save ${kind}`} wide onClose={() => !busy && setPlan(null)}>
          {plan.restore && (
            <p className="mb-2 text-xs text-zinc-400">
              MySQL cannot change a {kind} in place, so it is dropped and created again. If creating fails, the old
              version is put back.
            </p>
          )}
          {losesGrants && (
            <p className="mb-2 text-xs text-amber-400">
              Rights granted on this {kind} itself (EXECUTE, ALTER ROUTINE) are lost and have to be granted again.
            </p>
          )}
          <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
            {plan.statements.join(";\n\n")};
          </pre>
          <div className="mt-3 flex justify-end gap-2">
            <button className={btn} disabled={busy} onClick={() => setPlan(null)}>
              Cancel
            </button>
            <button className={original ? btnDanger : btnPrimary} disabled={busy} onClick={() => void save()}>
              {busy ? "Saving…" : "Execute"}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
