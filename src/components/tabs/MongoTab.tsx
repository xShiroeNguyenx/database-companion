import { useCallback, useEffect, useState } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { json } from "@codemirror/lang-json";
import { ipc } from "../../lib/ipc";
import { guardInput } from "../../stores/guard";
import { useResults } from "../../stores/results";
import { confirmAction, useSettings } from "../../stores/settings";
import type { Tab } from "../../stores/tabs";
import type { DbValue } from "../../types/db";
import { errorMessage } from "../../types/db";
import { ResultGrid } from "../grid/ResultGrid";
import { ResultMeta } from "../grid/ResultMeta";
import { btn, btnDanger, btnPrimary, inputCls, Modal } from "../ui";

/** Browse/query/edit one MongoDB collection. */
export function MongoTab({ tab }: { tab: Tab }) {
  const { setLoading, setResult, setError } = useResults();
  const resultState = useResults((s) => s.byTab[tab.id]);
  const theme = useSettings((s) => s.theme);
  const fontSize = useSettings((s) => s.editorFontSize);
  const [filter, setFilter] = useState("{}");
  const [projection, setProjection] = useState("");
  const [sort, setSort] = useState("");
  const [limit, setLimit] = useState(100);
  const [mode, setMode] = useState<"find" | "aggregate">("find");
  const [pipeline, setPipeline] = useState('[\n  { "$match": {} }\n]');
  const [editor, setEditor] = useState<{ original: unknown; text: string; isNew: boolean } | null>(
    null,
  );
  const [editorError, setEditorError] = useState<string | null>(null);

  const entity = tab.payload.entity!;
  const profileId = tab.profileId!;

  const run = useCallback(async () => {
    setLoading(tab.id);
    try {
      const input =
        mode === "find"
          ? {
              kind: "MongoFind" as const,
              collection: entity.name,
              filter,
              projection: projection.trim() ? projection : null,
              sort: sort.trim() ? sort : null,
              limit,
              skip: 0,
            }
          : { kind: "MongoAggregate" as const, collection: entity.name, pipeline };
      if (!(await guardInput(profileId, input, entity.namespace))) return;
      const result = await ipc.executeQuery(profileId, input, {
        namespace: entity.namespace,
        batch_size: 200,
      });
      setResult(tab.id, result);
    } catch (e) {
      setError(tab.id, errorMessage(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, profileId, entity.name, filter, projection, sort, limit, mode, pipeline]);

  useEffect(() => {
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Extract the EJSON document of a clicked row. */
  const docOfRow = (row: number): unknown | null => {
    const v: DbValue | undefined = resultState?.result?.rows[row]?.[0];
    return v?.t === "Json" ? v.v : null;
  };

  const openDoc = (row: number) => {
    const doc = docOfRow(row);
    if (doc) {
      setEditor({ original: doc, text: JSON.stringify(doc, null, 2), isNew: false });
      setEditorError(null);
    }
  };

  const saveDoc = async () => {
    if (!editor) return;
    setEditorError(null);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(editor.text);
    } catch (e) {
      setEditorError(`Invalid JSON: ${String(e)}`);
      return;
    }
    try {
      if (editor.isNew) {
        await ipc.applyRowChanges(profileId, entity, [
          { op: "insert", pk: {}, values: { $doc: { t: "Json", v: parsed } } },
        ]);
      } else {
        const id = (editor.original as Record<string, unknown>)?._id;
        if (id === undefined) {
          setEditorError("Document has no _id — cannot replace.");
          return;
        }
        await ipc.applyRowChanges(profileId, entity, [
          {
            op: "update",
            pk: { _id: { t: "Json", v: id } },
            values: { $doc: { t: "Json", v: parsed } },
          },
        ]);
      }
      setEditor(null);
      await run();
    } catch (e) {
      setEditorError(errorMessage(e));
    }
  };

  const deleteDoc = async () => {
    if (!editor || editor.isNew) return;
    const id = (editor.original as Record<string, unknown>)?._id;
    if (id === undefined) return;
    if (!(await confirmAction("Delete this document?"))) return;
    try {
      await ipc.applyRowChanges(profileId, entity, [
        { op: "delete", pk: { _id: { t: "Json", v: id } }, values: {} },
      ]);
      setEditor(null);
      await run();
    } catch (e) {
      setEditorError(errorMessage(e));
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 px-2 py-1.5">
        <select
          className="rounded border border-zinc-700 bg-zinc-950 px-1.5 py-1 text-xs text-zinc-200"
          value={mode}
          onChange={(e) => setMode(e.target.value as typeof mode)}
        >
          <option value="find">find</option>
          <option value="aggregate">aggregate</option>
        </select>
        {mode === "find" ? (
          <>
            <input
              className={`${inputCls} max-w-md flex-1`}
              value={filter}
              placeholder='filter — e.g. { "age": { "$gt": 21 } }'
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void run()}
            />
            <input
              className={`${inputCls} w-40`}
              value={projection}
              placeholder='projection — { "name": 1 }'
              onChange={(e) => setProjection(e.target.value)}
            />
            <input
              className={`${inputCls} w-40`}
              value={sort}
              placeholder='sort — { "name": 1 }'
              onChange={(e) => setSort(e.target.value)}
            />
            <input
              className={`${inputCls} w-20`}
              type="number"
              value={limit}
              title="limit"
              onChange={(e) => setLimit(Number(e.target.value) || 100)}
            />
          </>
        ) : (
          <span className="text-[11px] text-zinc-500">pipeline below</span>
        )}
        <button className={btnPrimary} onClick={() => void run()}>
          ▶ Run
        </button>
        <button
          className={btn}
          onClick={() => {
            setEditor({ original: null, text: "{\n  \n}", isNew: true });
            setEditorError(null);
          }}
        >
          + Document
        </button>
        <span className="ml-auto text-[11px] text-zinc-600">
          {entity.namespace.database} / {entity.name}
        </span>
      </div>

      {mode === "aggregate" && (
        <div className="h-32 border-b border-zinc-800">
          <CodeMirror
            value={pipeline}
            onChange={setPipeline}
            extensions={[json()]}
            theme={theme}
            height="128px"
            style={{ fontSize }}
          />
        </div>
      )}

      <div
        className="min-h-0 flex-1"
        onDoubleClickCapture={() => {
          /* grid handles cell activation; doc editor opens from inspector */
        }}
      >
        <DocGrid tabId={tab.id} onOpenDoc={openDoc} />
      </div>
      <ResultMeta tabId={tab.id} />

      {editor && (
        <Modal
          title={editor.isNew ? "New document" : "Edit document (replaceOne)"}
          wide
          onClose={() => setEditor(null)}
        >
          <div className="mb-2 rounded bg-sky-950/40 px-2 py-1 text-[11px] text-sky-300">
            Edited as relaxed Extended JSON — ObjectId/Date appear as {"{ \"$oid\": … }"} /{" "}
            {"{ \"$date\": … }"}.
          </div>
          <CodeMirror
            value={editor.text}
            onChange={(t) => setEditor((s) => (s ? { ...s, text: t } : s))}
            extensions={[json()]}
            theme={theme}
            height="380px"
            style={{ fontSize }}
          />
          {editorError && (
            <div className="mt-2 rounded bg-red-950/60 px-2 py-1 text-xs text-red-300">
              {editorError}
            </div>
          )}
          <div className="mt-3 flex justify-between">
            {!editor.isNew ? (
              <button className={btnDanger} onClick={() => void deleteDoc()}>
                Delete document
              </button>
            ) : (
              <span />
            )}
            <div className="flex gap-2">
              <button className={btn} onClick={() => setEditor(null)}>
                Cancel
              </button>
              <button className={btnPrimary} onClick={() => void saveDoc()}>
                Save
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** Document list: row click opens the editor. Reuses the result grid for
 * virtualization; double-click a row's cell opens the JSON editor. */
function DocGrid({ tabId, onOpenDoc }: { tabId: string; onOpenDoc: (row: number) => void }) {
  const resultState = useResults((s) => s.byTab[tabId]);
  const loadMore = useResults((s) => s.loadMore);
  const rows = resultState?.result?.rows ?? [];

  if (!resultState?.result) return <ResultGrid tabId={tabId} />;

  return (
    <div
      className="h-full overflow-auto font-mono text-xs"
      onScroll={(e) => {
        const el = e.currentTarget;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 400) {
          void loadMore(tabId);
        }
      }}
    >
      {rows.map((r, i) => {
        const v = r[0];
        const text = v?.t === "Json" ? JSON.stringify(v.v) : "";
        return (
          <div
            key={i}
            className="cursor-pointer truncate border-b border-zinc-800/60 px-3 py-1.5 text-zinc-300 hover:bg-zinc-800/60"
            onDoubleClick={() => onOpenDoc(i)}
            title="Double-click to edit"
          >
            <span className="mr-2 text-zinc-600">{i + 1}</span>
            {text.length > 500 ? `${text.slice(0, 500)}…` : text}
          </div>
        );
      })}
      {rows.length === 0 && <div className="p-4 text-zinc-600">No documents.</div>}
    </div>
  );
}
