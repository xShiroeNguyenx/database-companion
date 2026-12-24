import { useCallback, useEffect, useState } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { MySQL, PostgreSQL, SQLite, StandardSQL, sql } from "@codemirror/lang-sql";
import { ipc } from "../../lib/ipc";
import { useConnections } from "../../stores/connections";
import { useSettings } from "../../stores/settings";
import type { Engine } from "../../types/db";
import { errorMessage } from "../../types/db";
import type { Tab } from "../../stores/tabs";
import { btn, btnDanger, ErrorBanner, Modal, Spinner } from "../ui";

function dialectOf(engine: Engine) {
  switch (engine) {
    case "mysql":
    case "mariadb":
      return MySQL;
    case "postgres":
      return PostgreSQL;
    case "sqlite":
      return SQLite;
    default:
      return StandardSQL;
  }
}

function quote(engine: Engine, ident: string): string {
  return engine === "mysql" || engine === "mariadb"
    ? `\`${ident.replace(/`/g, "``")}\``
    : `"${ident.replace(/"/g, '""')}"`;
}

/** db.name / schema.name / name depending on engine. */
function qualified(engine: Engine, tab: Tab): string {
  const entity = tab.payload.entity!;
  const q = (s: string) => quote(engine, s);
  if ((engine === "mysql" || engine === "mariadb") && entity.namespace.database) {
    return `${q(entity.namespace.database)}.${q(entity.name)}`;
  }
  if (engine === "postgres" && entity.namespace.schema) {
    return `${q(entity.namespace.schema)}.${q(entity.name)}`;
  }
  return q(entity.name);
}

/** Read-only DDL viewer; views can be edited and re-applied (DROP + CREATE). */
export function DefinitionTab({ tab }: { tab: Tab }) {
  const profile = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId));
  const fontSize = useSettings((s) => s.editorFontSize);
  const theme = useSettings((s) => s.theme);
  const [ddl, setDdl] = useState("");
  const [original, setOriginal] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string[] | null>(null);

  const entity = tab.payload.entity;
  const kind = tab.payload.objectKind ?? "table";
  const editable = profile != null && kind === "view";

  const load = useCallback(async () => {
    if (!profile || !entity) return;
    setLoading(true);
    setError(null);
    try {
      const text = await ipc.objectDefinition(profile.id, entity, kind);
      setDdl(text);
      setOriginal(text);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile?.id, entity?.name, kind]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!profile || !entity) {
    return <div className="p-4 text-sm text-zinc-500">Definition tab missing context.</div>;
  }

  const applyStatements = () => {
    // Re-create the view: drop then run the edited CREATE.
    setPreview([`DROP VIEW IF EXISTS ${qualified(profile.engine, tab)}`, ddl.trim()]);
  };

  const runApply = async () => {
    if (!preview) return;
    try {
      await ipc.applyDdl(profile.id, preview);
      setPreview(null);
      await load();
    } catch (e) {
      setError(errorMessage(e));
      setPreview(null);
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 px-2 py-1">
        <span className="text-[11px] uppercase tracking-wide text-zinc-500">{kind}</span>
        <span className="text-xs text-zinc-300">{entity.name}</span>
        <button className={btn} onClick={() => void load()}>
          ⟳ Reload
        </button>
        <button className={btn} onClick={() => void navigator.clipboard.writeText(ddl).catch(() => {})}>
          Copy
        </button>
        {editable && (
          <button
            className={btn}
            disabled={ddl.trim() === original.trim() || !ddl.trim()}
            onClick={applyStatements}
          >
            Apply changes…
          </button>
        )}
        {!editable && kind !== "table" && (
          <span className="text-[11px] text-zinc-600">read-only (edit DDL elsewhere)</span>
        )}
        <span className="ml-auto text-[11px] text-zinc-600">
          {entity.namespace.database ?? entity.namespace.schema ?? ""} · {profile.engine}
        </span>
      </div>

      {error && <ErrorBanner message={error} />}

      <div className="min-h-0 flex-1 overflow-auto">
        {loading ? (
          <Spinner />
        ) : (
          <CodeMirror
            value={ddl}
            onChange={editable ? setDdl : undefined}
            editable={editable}
            extensions={[sql({ dialect: dialectOf(profile.engine), upperCaseKeywords: true })]}
            theme={theme}
            height="100%"
            style={{ height: "100%", fontSize }}
            basicSetup={{ foldGutter: false, autocompletion: false }}
          />
        )}
      </div>

      {preview && (
        <Modal title="Apply view changes" wide onClose={() => setPreview(null)}>
          <p className="mb-2 text-xs text-zinc-400">These statements will run in order:</p>
          <pre className="max-h-[50vh] overflow-auto rounded bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
            {preview.join(";\n\n")}
          </pre>
          <div className="mt-3 flex justify-end gap-2">
            <button className={btn} onClick={() => setPreview(null)}>
              Cancel
            </button>
            <button className={btnDanger} onClick={() => void runApply()}>
              Execute
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
