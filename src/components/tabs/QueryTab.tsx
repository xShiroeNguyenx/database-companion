import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { open as openFile, save as saveFile } from "@tauri-apps/plugin-dialog";
import { ipc } from "../../lib/ipc";
import {
  addSnippet,
  deleteSnippet,
  loadSnippets,
  type Snippet,
} from "../../lib/snippets";
import { guardInput } from "../../stores/guard";
import { refreshTx, releaseTx, useTransactions } from "../../stores/transactions";
import { useConnections, useReadOnly } from "../../stores/connections";
import { pluginSnippets, usePlugins } from "../../stores/plugins";
import { findParams } from "../../lib/queryParams";
import { editCount, useResults } from "../../stores/results";
import { confirmAction, useKeyHint, useSettings } from "../../stores/settings";
import { useTabs, type Tab } from "../../stores/tabs";
import { errorMessage } from "../../types/db";
import { AiAssistant } from "../editor/AiAssistant";
import { SqlEditor, type SqlEditorHandle } from "../editor/SqlEditor";
import { StopButton } from "../StopButton";
import { ParamsDialog } from "./ParamsDialog";
import { TransactionBar } from "./TransactionBar";
import { QueryResults } from "./QueryResults";
import { useEditableResult } from "./useEditableResult";
import { btnPrimary, btn, Modal, inputCls } from "../ui";
import { ExportDialog } from "../transfer/ExportDialog";

export function QueryTab({ tab }: { tab: Tab }) {
  const profile = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId));
  const update = useTabs((s) => s.update);
  const openTab = useTabs((s) => s.open);
  const { setLoading, setResult, setError, setFailure } = useResults();
  const editorRef = useRef<SqlEditorHandle>(null);
  const [running, setRunning] = useState(false);
  const [showExport, setShowExport] = useState(false);
  const [lastSql, setLastSql] = useState<string | null>(null);
  /** Waiting for the values of `:name` parameters. */
  const [asking, setAsking] = useState<{ text: string; names: string[]; go: (sql: string) => void } | null>(null);
  const [showOptions, setShowOptions] = useState(false);
  const { stopOnError, askParams, update: updateSettings } = useSettings();
  const { target: editTarget, resolve: resolveEditable } = useEditableResult(tab, profile?.engine);
  const [snippets, setSnippets] = useState<Snippet[]>([]);
  const [showSnippets, setShowSnippets] = useState(false);
  const [snippetDraft, setSnippetDraft] = useState<{ name: string; sql: string } | null>(null);

  const sqlText = tab.payload.sql ?? "";
  const manual = !!tab.payload.manualCommit;
  const readOnly = useReadOnly(tab.profileId);
  const tx = useTransactions((s) => s.byTab[tab.id]);
  const pending = tx?.open ? tx.changes : 0;

  // After a reload the backend may still hold this tab's transaction.
  useEffect(() => {
    if (manual && tab.profileId) void refreshTx(tab.id, tab.profileId);
  }, [manual, tab.id, tab.profileId]);
  const runKeys = useKeyHint("run");
  const runCurrentKeys = useKeyHint("runCurrent");
  const formatKeys = useKeyHint("format");
  const saveKeys = useKeyHint("saveFile");

  // Snippets contributed by installed plugins, refreshed when they change.
  const pluginItems = usePlugins((s) => s.items);
  const pluginsDisabled = usePlugins((s) => s.disabled);
  const fromPlugins = useMemo(
    () => pluginSnippets(profile?.engine),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [profile?.engine, pluginItems, pluginsDisabled],
  );

  useEffect(() => {
    setSnippets(loadSnippets());
  }, []);

  /** Ask for parameters first when the text has any. */
  const withParams = useCallback(
    (text: string, go: (sql: string) => void) => {
      const names = profile && useSettings.getState().askParams ? findParams(text, profile.engine) : [];
      if (names.length > 0) setAsking({ text, names, go });
      else go(text);
    },
    [profile],
  );

  const execute = useCallback(
    async (text: string) => {
      if (!tab.profileId || !text.trim() || running) return;
      setRunning(true);
      const query_id = crypto.randomUUID();
      setLoading(tab.id, query_id);
      try {
        const result = await ipc.executeQuery(
          tab.profileId,
          { kind: "Sql", text },
          { namespace: tab.payload.namespace ?? null, batch_size: useSettings.getState().batchSize, query_id, stop_on_error: useSettings.getState().stopOnError, tx_id: manual ? tab.id : undefined },
        );
        setResult(tab.id, result);
        // Row edits go through another connection, which would wait for this one.
        if (!manual) void resolveEditable(text, result);
        return true;
      } catch (e) {
        setFailure(tab.id, e);
      } finally {
        if (manual) await refreshTx(tab.id, tab.profileId);
        setRunning(false);
      }
    },
    [tab.id, tab.profileId, tab.payload.namespace, manual, running, setLoading, setResult, setFailure, resolveEditable],
  );

  const run = useCallback(
    async (text: string) => {
      if (running) return;
      const edits = useResults.getState().byTab[tab.id]?.edits;
      if (edits && editCount(edits) > 0 && !(await confirmAction("Changes to the rows below are not saved. Run anyway and lose them?"))) return;
      const go = async (sql: string) => {
        if (!tab.profileId || !sql.trim()) return;
        try {
          if (!(await guardInput(tab.profileId, { kind: "Sql", text: sql }, tab.payload.namespace))) return;
        } catch (e) {
          setFailure(tab.id, e);
          return;
        }
        if (await execute(sql)) setLastSql(sql);
      };
      withParams(text, (sql) => void go(sql));
    },
    [tab.id, tab.profileId, tab.payload.namespace, running, withParams, execute, setFailure],
  );

  const saveToFile = useCallback(async () => {
    try {
      const path = await saveFile({
        defaultPath: `${tab.title || "query"}.sql`,
        filters: [{ name: "SQL", extensions: ["sql"] }],
      });
      if (typeof path === "string") {
        await ipc.saveTextFile(path, tab.payload.sql ?? "");
      }
    } catch (e) {
      setError(tab.id, errorMessage(e));
    }
  }, [tab.id, tab.title, tab.payload.sql, setError]);

  const saveSnippet = () => {
    const sel = editorRef.current?.getSelection() ?? "";
    const sql = sel.trim() ? sel : sqlText;
    if (!sql.trim()) return;
    setShowSnippets(false);
    setSnippetDraft({ name: "", sql });
  };

  const confirmSaveSnippet = () => {
    if (!snippetDraft) return;
    const { name, sql } = snippetDraft;
    if (name.trim() && sql.trim()) setSnippets(addSnippet(name.trim(), sql));
    setSnippetDraft(null);
  };

  if (!profile) {
    return <div className="p-4 text-sm text-zinc-500">Connection no longer exists.</div>;
  }

  // Wrap ONE statement in EXPLAIN per dialect: the selection when it reads
  // like a statement, else the one under the cursor (EXPLAIN takes exactly one).
  const explain = () => {
    const stmt = editorRef.current?.getCurrentStatement() ?? "";
    if (!stmt) return;
    const sql =
      profile.engine === "postgres"
        ? `EXPLAIN (FORMAT TEXT) ${stmt}`
        : profile.engine === "sqlite"
          ? `EXPLAIN QUERY PLAN ${stmt}`
          : `EXPLAIN ${stmt}`;
    void run(sql);
  };

  // Open the visual plan viewer on the statement under the cursor.
  const profileQuery = () => {
    const stmt = editorRef.current?.getCurrentStatement() ?? "";
    if (!stmt || !tab.profileId) return;
    withParams(stmt, (sql) =>
      openTab({
        kind: "plan",
        title: `Plan · ${tab.title}`,
        profileId: tab.profileId,
        payload: { sql, namespace: tab.payload.namespace },
      }),
    );
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 px-2 py-1">
        <span
          className="size-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: profile.color || "#64748b" }}
          title={profile.name}
        />
        <button className={btnPrimary} onClick={() => void run(sqlText)} disabled={running}>
          {running ? "Running…" : `▶ Run${runKeys}`}
        </button>
        <StopButton tabId={tab.id} profileId={profile.id} />
        <button
          className={btn}
          onClick={() => {
            const stmt = editorRef.current?.getRunnableStatement() ?? "";
            if (stmt) void run(stmt);
          }}
          disabled={running}
          title={`Run only the statement under the cursor${runCurrentKeys}`}
        >
          Run current
        </button>
        <div className="relative">
          <button
            className={stopOnError ? btn : `${btn} text-amber-300`}
            aria-expanded={showOptions}
            title={stopOnError ? "How queries run" : "Scripts go on after an error"}
            onClick={() => setShowOptions((v) => !v)}
          >
            Options ▾
          </button>
          {showOptions && (
            <>
              <div className="fixed inset-0 z-40" onMouseDown={() => setShowOptions(false)} />
              <div className="absolute left-0 top-full z-50 mt-1 w-72 rounded border border-zinc-700 bg-zinc-900 p-2 text-xs text-zinc-200 shadow-2xl">
                <label className="flex cursor-pointer items-start gap-2 rounded p-1 hover:bg-zinc-800">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={manual}
                    disabled={running || pending > 0}
                    onChange={(e) => {
                      update(tab.id, { manualCommit: e.target.checked });
                      if (!e.target.checked) releaseTx(tab.id);
                    }}
                  />
                  <span>
                    Manual commit (this tab)
                    <span className="block text-[11px] text-zinc-500">
                      {pending > 0
                        ? "Commit or roll back before turning this off."
                        : "Nothing is saved until you press Commit. Scripts stop at the first error."}
                    </span>
                  </span>
                </label>
                <label className="flex cursor-pointer items-start gap-2 rounded p-1 hover:bg-zinc-800">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={!stopOnError}
                    onChange={(e) => updateSettings({ stopOnError: !e.target.checked })}
                  />
                  <span>
                    Go on after an error
                    <span className="block text-[11px] text-zinc-500">The remaining statements still run; failures are listed in Messages.</span>
                  </span>
                </label>
                <label className="flex cursor-pointer items-start gap-2 rounded p-1 hover:bg-zinc-800">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={askParams}
                    onChange={(e) => updateSettings({ askParams: e.target.checked })}
                  />
                  <span>
                    Ask for :parameters
                    <span className="block text-[11px] text-zinc-500">Write :name in a query and fill in its value when it runs.</span>
                  </span>
                </label>
              </div>
            </>
          )}
        </div>
        <button className={btn} onClick={explain} disabled={running} title="EXPLAIN current statement">
          Explain
        </button>
        <button
          className={btn}
          onClick={profileQuery}
          disabled={running}
          title="Visual query plan for the current statement"
        >
          Profile
        </button>
        <button
          className={btn}
          onClick={() => editorRef.current?.format()}
          title={`Format SQL${formatKeys}`}
        >
          Format
        </button>
        <AiAssistant
          tabId={tab.id}
          engine={profile.engine}
          profileId={profile.id}
          namespace={tab.payload.namespace ?? null}
          sql={sqlText}
          onSql={(v) => update(tab.id, { sql: v })}
          onRun={(v) => void run(v)}
        />
        <button className={btn} onClick={() => void saveToFile()} title={`Save .sql${saveKeys}`}>
          Save
        </button>
        <div className="relative">
          <button className={btn} onClick={() => setShowSnippets((v) => !v)}>
            Snippets ▾
          </button>
          {showSnippets && (
            <>
              <div className="fixed inset-0 z-40" onMouseDown={() => setShowSnippets(false)} />
              <div className="absolute left-0 top-full z-50 mt-1 max-h-80 w-64 overflow-auto rounded border border-zinc-700 bg-zinc-900 py-1 shadow-2xl">
                <button
                  className="block w-full px-3 py-1 text-left text-xs text-sky-300 hover:bg-sky-700 hover:text-white"
                  onClick={saveSnippet}
                >
                  + Save selection as snippet…
                </button>
                {fromPlugins.length > 0 && (
                  <>
                    <div className="my-1 border-t border-zinc-800" />
                    <div className="px-3 py-0.5 text-[10px] uppercase tracking-wide text-zinc-600">
                      From plugins
                    </div>
                    {fromPlugins.map((s) => (
                      <button
                        key={`plugin:${s.name}`}
                        className="block w-full truncate px-3 py-1 text-left text-xs text-zinc-300 hover:bg-sky-700 hover:text-white"
                        title={s.sql}
                        onClick={() => {
                          editorRef.current?.insertText(s.sql);
                          setShowSnippets(false);
                        }}
                      >
                        {s.name}
                      </button>
                    ))}
                  </>
                )}
                {snippets.length > 0 && <div className="my-1 border-t border-zinc-800" />}
                {snippets.map((s) => (
                  <div key={s.name} className="flex items-center hover:bg-sky-700">
                    <button
                      className="min-w-0 flex-1 truncate px-3 py-1 text-left text-xs text-zinc-200 hover:text-white"
                      title={s.sql}
                      onClick={() => {
                        editorRef.current?.insertText(s.sql);
                        setShowSnippets(false);
                      }}
                    >
                      {s.name}
                    </button>
                    <button
                      className="px-2 text-xs text-zinc-500 hover:text-red-400"
                      title="Delete snippet"
                      onClick={() => setSnippets(deleteSnippet(s.name))}
                    >
                      ✕
                    </button>
                  </div>
                ))}
                {snippets.length === 0 && (
                  <div className="px-3 py-1 text-xs text-zinc-600">No snippets yet</div>
                )}
              </div>
            </>
          )}
        </div>
        <button
          className={btn}
          onClick={async () => {
            const picked = await openFile({
              filters: [{ name: "SQL", extensions: ["sql", "txt"] }],
            });
            if (typeof picked === "string") {
              try {
                const text = await ipc.readTextFile(picked);
                update(tab.id, { sql: text });
              } catch (e) {
                setError(tab.id, errorMessage(e));
              }
            }
          }}
        >
          Open .sql…
        </button>
        <button className={btn} onClick={() => setShowExport(true)} disabled={!lastSql || manual} title={manual ? "An export runs outside this tab's transaction: turn Manual commit off first" : undefined}>
          Export…
        </button>
        <span className="ml-auto text-[11px] text-zinc-600">
          {profile.name} ({profile.engine}
          {tab.payload.namespace?.database ? ` · ${tab.payload.namespace.database}` : ""}
          {tab.payload.namespace?.schema ? ` · ${tab.payload.namespace.schema}` : ""})
        </span>
      </div>
      {manual && <TransactionBar tabId={tab.id} profileId={profile.id} running={running} />}
      <Group orientation="vertical" className="min-h-0 flex-1">
        <Panel id="editor" defaultSize="40%" minSize="80px">
          <SqlEditor
            ref={editorRef}
            value={sqlText}
            onChange={(v) => update(tab.id, { sql: v })}
            onRun={(text) => void run(text)}
            onSave={() => void saveToFile()}
            engine={profile.engine}
            profileId={profile.id}
          />
        </Panel>
        <Separator className="h-px bg-zinc-800 transition-colors data-[separator=hover]:bg-sky-600 data-[separator=active]:bg-sky-500" />
        <Panel id="result" minSize="15%">
          <QueryResults
            tabId={tab.id}
            editing={{
              profileId: profile.id,
              target: readOnly
                ? { reason: "the connection is read-only" }
                : manual
                  ? { reason: "this tab commits manually; change rows with SQL" }
                  : editTarget,
              reload: async (sql) => {
                await execute(sql);
              },
            }}
          />
        </Panel>
      </Group>
      {asking && (
        <ParamsDialog
          engine={profile.engine}
          profileId={profile.id}
          sql={asking.text}
          names={asking.names}
          onRun={(sql) => {
            const { go } = asking;
            setAsking(null);
            go(sql);
          }}
          onClose={() => setAsking(null)}
        />
      )}
      {showExport && lastSql && tab.profileId && (
        <ExportDialog
          profileId={tab.profileId}
          input={{ kind: "Sql", text: lastSql }}
          namespace={tab.payload.namespace ?? null}
          onClose={() => setShowExport(false)}
        />
      )}
      {snippetDraft && (
        <Modal title="Save snippet" onClose={() => setSnippetDraft(null)}>
          <input
            className={inputCls}
            autoFocus
            placeholder="Snippet name"
            value={snippetDraft.name}
            onChange={(e) => setSnippetDraft({ ...snippetDraft, name: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") confirmSaveSnippet();
              if (e.key === "Escape") setSnippetDraft(null);
            }}
          />
          <pre className="mt-2 max-h-32 overflow-auto rounded bg-zinc-950 p-2 font-mono text-[11px] text-zinc-400">
            {snippetDraft.sql}
          </pre>
          <div className="mt-3 flex justify-end gap-2">
            <button className={btn} onClick={() => setSnippetDraft(null)}>
              Cancel
            </button>
            <button className={btnPrimary} onClick={confirmSaveSnippet}>
              Save
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
