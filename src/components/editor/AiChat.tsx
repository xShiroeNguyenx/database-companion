import { useEffect, useRef, useState } from "react";
import { chatSql, type ChatTurn } from "../../lib/ai";
import { useAiChat } from "../../stores/aichat";
import { useResults } from "../../stores/results";
import type { Engine, NamespacePath } from "../../types/db";
import { errorMessage } from "../../types/db";
import { Modal, btn, btnPrimary, inputCls } from "../ui";

/** Stable identity — see NO_CARDS in DashboardView for why this matters. */
const NO_TURNS: ChatTurn[] = [];

/** Split a reply into prose and ```sql blocks so each block gets its own actions. */
function segments(text: string): { code: boolean; text: string }[] {
  const out: { code: boolean; text: string }[] = [];
  const re = /```(?:sql)?\s*([\s\S]*?)```/gi;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push({ code: false, text: text.slice(last, m.index) });
    out.push({ code: true, text: m[1].trim() });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ code: false, text: text.slice(last) });
  return out.filter((s) => s.text.trim().length > 0);
}

/**
 * Iterative natural-language querying. Each turn carries the schema, the
 * statement in the editor and the shape of the last result, so follow-ups like
 * "now break that down by month" build on what came before.
 */
export function AiChat({
  tabId,
  engine,
  profileId,
  namespace,
  sql,
  onSql,
  onRun,
  onClose,
}: {
  tabId: string;
  engine: Engine;
  profileId: string;
  namespace?: NamespacePath | null;
  sql: string;
  onSql: (v: string) => void;
  onRun: (v: string) => void;
  onClose: () => void;
}) {
  const turns = useAiChat((s) => s.byTab[tabId] ?? NO_TURNS);
  const { append, clear } = useAiChat();
  const lastResult = useResults((s) => s.byTab[tabId]?.result ?? null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [turns.length, busy]);

  const send = async () => {
    const question = draft.trim();
    if (!question || busy) return;
    const next: ChatTurn[] = [...turns, { role: "user", content: question }];
    append(tabId, { role: "user", content: question });
    setDraft("");
    setBusy(true);
    setError(null);
    try {
      const reply = await chatSql(next, engine, profileId, {
        namespace,
        currentSql: sql,
        lastResult,
      });
      append(tabId, { role: "assistant", content: reply });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="AI · ask about this database" onClose={onClose} wide>
      <div className="flex h-[62vh] flex-col">
        <div className="min-h-0 flex-1 space-y-3 overflow-auto pr-1">
          {turns.length === 0 && (
            <div className="rounded border border-zinc-800 bg-zinc-950/60 p-3 text-xs leading-5 text-zinc-500">
              Ask in plain language — “which customers ordered twice last month?”, then refine:
              “only the ones in Hanoi”, “show it as a monthly total”. The model sees your schema, the
              statement in the editor and the columns of your last result.
            </div>
          )}
          {turns.map((t, i) => (
            <div key={i} className={t.role === "user" ? "flex justify-end" : ""}>
              <div
                className={
                  t.role === "user"
                    ? "max-w-[80%] rounded-lg bg-sky-800/70 px-3 py-1.5 text-xs text-sky-50"
                    : "max-w-[92%] text-xs leading-5 text-zinc-200"
                }
              >
                {t.role === "user"
                  ? t.content
                  : segments(t.content).map((s, j) =>
                      s.code ? (
                        <div key={j} className="my-1.5 overflow-hidden rounded border border-zinc-700">
                          <pre className="max-h-56 overflow-auto bg-zinc-950 p-2 font-mono text-[11px] text-zinc-200">
                            {s.text}
                          </pre>
                          <div className="flex gap-2 border-t border-zinc-800 bg-zinc-900 px-2 py-1">
                            <button
                              className={btn}
                              onClick={() => {
                                onSql(s.text);
                                onClose();
                              }}
                            >
                              → Editor
                            </button>
                            <button
                              className={btnPrimary}
                              onClick={() => {
                                onSql(s.text);
                                onRun(s.text);
                                onClose();
                              }}
                            >
                              ▶ Run
                            </button>
                          </div>
                        </div>
                      ) : (
                        <p key={j} className="whitespace-pre-wrap">
                          {s.text.trim()}
                        </p>
                      ),
                    )}
              </div>
            </div>
          ))}
          {busy && <div className="text-xs text-zinc-500">Thinking…</div>}
          {error && (
            <div className="whitespace-pre-wrap rounded bg-red-950/60 px-2 py-1 text-[11px] text-red-300">
              {error}
            </div>
          )}
          <div ref={endRef} />
        </div>

        <div className="mt-2 shrink-0 border-t border-zinc-800 pt-2">
          <textarea
            className={`${inputCls} h-16 resize-none`}
            autoFocus
            placeholder="Ask a follow-up… (Ctrl+Enter to send)"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className="mt-2 flex items-center gap-2">
            <button className={btnPrimary} disabled={busy || !draft.trim()} onClick={() => void send()}>
              {busy ? "Sending…" : "Send"}
            </button>
            <button className={btn} disabled={turns.length === 0} onClick={() => clear(tabId)}>
              Clear conversation
            </button>
            <span className="ml-auto text-[10px] text-zinc-600">
              Schema names and sample values are sent to your AI provider.
            </span>
          </div>
        </div>
      </div>
    </Modal>
  );
}
