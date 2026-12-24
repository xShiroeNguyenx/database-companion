import { useState } from "react";
import { explainSql, generateSql, optimizeSql } from "../../lib/ai";
import type { Engine, NamespacePath } from "../../types/db";
import { errorMessage } from "../../types/db";
import { Modal, Spinner, btn, btnPrimary, inputCls } from "../ui";
import { AiChat } from "./AiChat";

/**
 * AI SQL helper: one-shot natural-language → SQL, explain and optimize, plus an
 * iterative chat for refining a query over several turns. Every call carries the
 * schema of the current connection (and namespace, when the tab has one).
 */
export function AiAssistant({
  tabId,
  engine,
  profileId,
  namespace,
  sql,
  onSql,
  onRun,
}: {
  tabId: string;
  engine: Engine;
  profileId: string;
  namespace?: NamespacePath | null;
  sql: string;
  onSql: (v: string) => void;
  onRun: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [chat, setChat] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState<null | "gen" | "explain" | "optimize">(null);
  const [error, setError] = useState<string | null>(null);
  const [explanation, setExplanation] = useState<string | null>(null);

  const run = async (kind: "gen" | "explain" | "optimize") => {
    setBusy(kind);
    setError(null);
    try {
      if (kind === "gen") {
        if (!prompt.trim()) return;
        onSql(await generateSql(prompt, engine, profileId, namespace));
        setOpen(false);
      } else if (kind === "optimize") {
        if (!sql.trim()) return;
        onSql(await optimizeSql(sql, engine, profileId, namespace));
        setOpen(false);
      } else {
        if (!sql.trim()) return;
        setExplanation(await explainSql(sql, engine, profileId, namespace));
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="relative">
      <button className={btn} onClick={() => setOpen((v) => !v)} title="AI SQL assistant">
        ✨ AI
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onMouseDown={() => setOpen(false)} />
          <div className="absolute left-0 top-full z-50 mt-1 w-96 rounded border border-zinc-700 bg-zinc-900 p-2 shadow-2xl">
            <div className="mb-1 text-[11px] uppercase tracking-wide text-zinc-500">
              Describe the query
            </div>
            <textarea
              className={`${inputCls} h-16 resize-none`}
              autoFocus
              placeholder="e.g. top 10 customers by total order value last month"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void run("gen");
              }}
            />
            <div className="mt-2 flex flex-wrap gap-2">
              <button className={btnPrimary} disabled={!!busy || !prompt.trim()} onClick={() => void run("gen")}>
                {busy === "gen" ? "Generating…" : "Generate → editor"}
              </button>
              <button className={btn} disabled={!!busy || !sql.trim()} onClick={() => void run("explain")}>
                {busy === "explain" ? "…" : "Explain current"}
              </button>
              <button className={btn} disabled={!!busy || !sql.trim()} onClick={() => void run("optimize")}>
                {busy === "optimize" ? "…" : "Optimize current"}
              </button>
            </div>
            <div className="mt-2 border-t border-zinc-800 pt-2">
              <button
                className={btnPrimary}
                onClick={() => {
                  setOpen(false);
                  setChat(true);
                }}
              >
                💬 Chat — ask &amp; refine
              </button>
            </div>
            {error && (
              <div className="mt-2 whitespace-pre-wrap rounded bg-red-950/60 px-2 py-1 text-[11px] text-red-300">
                {error}
              </div>
            )}
            <div className="mt-1 text-[10px] text-zinc-600">
              Uses your AI provider + key from Settings. Schema names are sent to the model.
            </div>
          </div>
        </>
      )}
      {chat && (
        <AiChat
          tabId={tabId}
          engine={engine}
          profileId={profileId}
          namespace={namespace}
          sql={sql}
          onSql={onSql}
          onRun={onRun}
          onClose={() => setChat(false)}
        />
      )}
      {explanation !== null && (
        <Modal title="Explanation" onClose={() => setExplanation(null)} wide>
          {busy === "explain" ? (
            <Spinner />
          ) : (
            <div className="whitespace-pre-wrap text-xs leading-5 text-zinc-200">{explanation}</div>
          )}
        </Modal>
      )}
    </div>
  );
}
