import { useCallback, useEffect, useState } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { MySQL, PostgreSQL, SQLite, StandardSQL, sql } from "@codemirror/lang-sql";
import { ipc } from "../../lib/ipc";
import { useConnections } from "../../stores/connections";
import { useSettings } from "../../stores/settings";
import type { Engine } from "../../types/db";
import { errorMessage } from "../../types/db";
import type { Tab } from "../../stores/tabs";
import { textPlan, type FormKind } from "../../lib/objectForm";
import { useTree } from "../../stores/tree";
import { btn, btnDanger, ErrorBanner, Modal, Spinner } from "../ui";
import { ObjectFormEditor } from "./ObjectFormEditor";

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

/** Definition of any object. MySQL/MariaDB programs and views open as a form. */
export function DefinitionTab({ tab }: { tab: Tab }) {
  const engine = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId)?.engine);
  const kind = tab.payload.objectKind ?? "table";
  if ((engine === "mysql" || engine === "mariadb") && kind !== "table" && tab.payload.entity) {
    return <ObjectFormEditor tab={tab} kind={kind as FormKind} />;
  }
  return <TextDefinition tab={tab} />;
}

/** The definition as text; everything but tables can be edited and applied. */
function TextDefinition({ tab }: { tab: Tab }) {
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
  const editable = profile != null && kind !== "table";
  // CREATE OR REPLACE VIEW can only add columns at the end.
  const [recreate, setRecreate] = useState(false);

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
    setPreview(textPlan(profile.engine, entity.namespace, kind, entity.name, ddl, recreate));
  };

  const runApply = async () => {
    if (!preview) return;
    try {
      await ipc.applyDdl(profile.id, preview);
      setPreview(null);
      await load();
      void useTree.getState().loadEntities(profile.id, entity.namespace).catch(() => {});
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
        {kind === "view" && profile.engine === "postgres" && (
          <label
            className="flex items-center gap-1.5 text-[11px] text-zinc-400"
            title="Needed to remove, reorder or retype columns. Rights granted on the view are lost."
          >
            <input type="checkbox" checked={recreate} onChange={(e) => setRecreate(e.target.checked)} />
            drop and create again (loses rights on the view)
          </label>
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
        <Modal title={`Apply changes to the ${kind}`} wide onClose={() => setPreview(null)}>
          <p className="mb-2 text-xs text-zinc-400">These statements run in one transaction, so a failure changes nothing:</p>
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
