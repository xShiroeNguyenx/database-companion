import { forwardRef, useImperativeHandle, useMemo, useRef } from "react";
import CodeMirror, { type ReactCodeMirrorRef } from "@uiw/react-codemirror";
import { EditorView, keymap, type Command } from "@codemirror/view";
import { Prec } from "@codemirror/state";
import { search, searchKeymap } from "@codemirror/search";
import { MySQL, PostgreSQL, SQLite, StandardSQL, sql } from "@codemirror/lang-sql";
import { format as formatSql } from "sql-formatter";
import { editorKey, keysOf, type ShortcutId } from "../../lib/shortcuts";
import { useSettings } from "../../stores/settings";
import { useTree } from "../../stores/tree";
import { pickStatement, runnableStatementAt } from "../../lib/sqlStatements";
import type { Engine } from "../../types/db";

export interface SqlEditorHandle {
  /** Format the current selection, or the whole document if nothing selected. */
  format: () => void;
  /** Insert text at the cursor (replacing any selection). */
  insertText: (text: string) => void;
  /** The currently selected text (empty string if none). */
  getSelection: () => string;
  /**
   * The single statement a command like EXPLAIN should act on: the selection
   * when it reads like a statement, else the statement under the cursor.
   */
  getCurrentStatement: () => string;
  /** The statement under the cursor, ready to run as-is (DELIMITER-aware). */
  getRunnableStatement: () => string;
}

interface Props {
  value: string;
  onChange: (v: string) => void;
  /** Run the current selection if any, else the whole text. */
  onRun: (text: string) => void;
  /** The save shortcut in the editor. */
  onSave?: () => void;
  engine: Engine;
  profileId: string;
}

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

function formatterLang(engine: Engine): "mysql" | "postgresql" | "sqlite" | "sql" {
  switch (engine) {
    case "mysql":
    case "mariadb":
      return "mysql";
    case "postgres":
      return "postgresql";
    case "sqlite":
      return "sqlite";
    default:
      return "sql";
  }
}

export const SqlEditor = forwardRef<SqlEditorHandle, Props>(function SqlEditor(
  { value, onChange, onRun, onSave, engine, profileId },
  handleRef,
) {
  const ref = useRef<ReactCodeMirrorRef>(null);
  const schemaCache = useTree((s) => s.schemaCache[profileId]);
  const fontSize = useSettings((s) => s.editorFontSize);
  const theme = useSettings((s) => s.theme);
  const wordWrap = useSettings((s) => s.wordWrap);
  const shortcuts = useSettings((s) => s.shortcuts);

  const doFormat = () => {
    const view = ref.current?.view;
    if (!view) return;
    const lang = formatterLang(engine);
    const { from, to } = view.state.selection.main;
    try {
      if (from !== to) {
        const formatted = formatSql(view.state.sliceDoc(from, to), { language: lang });
        view.dispatch({ changes: { from, to, insert: formatted } });
      } else {
        const formatted = formatSql(view.state.doc.toString(), { language: lang });
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: formatted } });
      }
    } catch {
      // Leave unformatted on a parse error rather than clobbering the text.
    }
  };

  useImperativeHandle(handleRef, () => ({
    format: doFormat,
    insertText: (text: string) => {
      const view = ref.current?.view;
      if (!view) return;
      const { from, to } = view.state.selection.main;
      view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } });
      view.focus();
    },
    getSelection: () => {
      const view = ref.current?.view;
      if (!view) return "";
      const { from, to } = view.state.selection.main;
      return view.state.sliceDoc(from, to);
    },
    getCurrentStatement: () => {
      const view = ref.current?.view;
      if (!view) return "";
      const { from, to, head } = view.state.selection.main;
      return pickStatement(view.state.doc.toString(), head, view.state.sliceDoc(from, to), engine);
    },
    getRunnableStatement: () => {
      const view = ref.current?.view;
      if (!view) return "";
      return runnableStatementAt(view.state.doc.toString(), view.state.selection.main.head, engine);
    },
  }));

  const extensions = useMemo(() => {
    const schema: Record<string, string[]> = schemaCache ?? {};
    const bind = (id: ShortcutId, run: Command) => {
      const key = editorKey(keysOf(shortcuts, id));
      return key ? [{ key, run }] : [];
    };
    return [
      ...(wordWrap ? [EditorView.lineWrapping] : []),
      sql({ dialect: dialectOf(engine), schema, upperCaseKeywords: true }),
      search({ top: true }),
      keymap.of(searchKeymap),
      Prec.highest(
        keymap.of([
          ...bind("run", (view) => {
            const sel = view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to);
            onRun(sel.trim() ? sel : view.state.doc.toString());
            return true;
          }),
          ...bind("runCurrent", (view) => {
            const stmt = runnableStatementAt(
              view.state.doc.toString(),
              view.state.selection.main.head,
              engine,
            );
            if (stmt) onRun(stmt);
            return true;
          }),
          ...bind("saveFile", () => {
            onSave?.();
            return true;
          }),
          ...bind("format", () => {
            doFormat();
            return true;
          }),
        ]),
      ),
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, schemaCache, onRun, onSave, wordWrap, shortcuts]);

  return (
    <CodeMirror
      ref={ref}
      value={value}
      onChange={onChange}
      extensions={extensions}
      theme={theme}
      height="100%"
      style={{ height: "100%", fontSize }}
      basicSetup={{ foldGutter: true, autocompletion: true, searchKeymap: false }}
    />
  );
});
