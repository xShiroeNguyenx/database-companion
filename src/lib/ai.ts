import { useSettings } from "../stores/settings";
import { nsKey, useTree } from "../stores/tree";
import type { Engine, NamespacePath, QueryResult } from "../types/db";
import { displayValue } from "../types/db";

const CLAUDE_URL = "https://api.anthropic.com/v1/messages";
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

interface Block {
  type: string;
  text?: string;
}

/** One turn of an AI conversation. */
export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

async function readError(res: Response, provider: string): Promise<never> {
  let detail = "";
  try {
    const j = await res.json();
    detail = j?.error?.message ?? JSON.stringify(j);
  } catch {
    detail = await res.text().catch(() => "");
  }
  throw new Error(`${provider} API ${res.status}: ${detail.slice(0, 300)}`);
}

/**
 * Call Claude's Messages API directly from the webview. The app runs in a Tauri
 * window with no CSP, so the browser fetch reaches api.anthropic.com with the
 * direct-browser-access header. Uses adaptive thinking (per Anthropic guidance).
 */
async function askClaude(system: string, turns: ChatTurn[]): Promise<string> {
  const { aiApiKey, aiModel } = useSettings.getState();
  if (!aiApiKey.trim()) {
    throw new Error("Set your Anthropic API key in Settings (⚙) to use AI features.");
  }
  const res = await fetch(CLAUDE_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": aiApiKey.trim(),
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model: aiModel || "claude-opus-4-8",
      max_tokens: 4096,
      thinking: { type: "adaptive" },
      system,
      messages: turns.map((t) => ({ role: t.role, content: t.content })),
    }),
  });
  if (!res.ok) await readError(res, "Claude");
  const data = (await res.json()) as { content?: Block[] };
  return (data.content ?? [])
    .filter((b) => b.type === "text" && b.text)
    .map((b) => b.text)
    .join("")
    .trim();
}

/** Call Google Gemini's generateContent endpoint from the webview. */
async function askGemini(system: string, turns: ChatTurn[]): Promise<string> {
  const { geminiApiKey, geminiModel } = useSettings.getState();
  if (!geminiApiKey.trim()) {
    throw new Error("Set your Gemini API key in Settings (⚙) to use AI features.");
  }
  const model = geminiModel || "gemini-2.5-flash";
  const res = await fetch(`${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": geminiApiKey.trim() },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: system }] },
      contents: turns.map((t) => ({
        // Gemini calls the assistant role "model".
        role: t.role === "assistant" ? "model" : "user",
        parts: [{ text: t.content }],
      })),
      generationConfig: { maxOutputTokens: 4096 },
    }),
  });
  if (!res.ok) await readError(res, "Gemini");
  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
  };
  return (data.candidates?.[0]?.content?.parts ?? [])
    .map((p) => p.text ?? "")
    .join("")
    .trim();
}

/** Ask the configured AI provider with a full conversation. */
export async function askAI(system: string, turns: ChatTurn[]): Promise<string> {
  return useSettings.getState().aiProvider === "gemini"
    ? askGemini(system, turns)
    : askClaude(system, turns);
}

const askOnce = (system: string, user: string) => askAI(system, [{ role: "user", content: user }]);

/** Strip a leading/trailing ```sql fenced block if the model added one. */
function unfence(text: string): string {
  const m = /```(?:sql)?\s*([\s\S]*?)```/i.exec(text);
  return (m ? m[1] : text).trim();
}

/** First fenced SQL block of a chat reply, if there is one. */
export function extractSql(text: string): string | null {
  const m = /```(?:sql)?\s*([\s\S]*?)```/i.exec(text);
  const sql = m?.[1]?.trim();
  return sql ? sql : null;
}

// --- Schema context -----------------------------------------------------------

const TABLE_LIMIT = 80;
const COLUMN_LIMIT = 50;

/**
 * Compact schema summary for a profile.
 *
 * Columns come from the autocomplete cache (populated as tables are described);
 * tables the user has not opened yet are still listed by name from the tree so
 * the model knows they exist. Optionally scoped to one namespace.
 */
export function schemaContext(profileId: string, ns?: NamespacePath | null): string {
  const tree = useTree.getState();
  const cache = tree.schemaCache[profileId] ?? {};
  const lines: string[] = [];

  for (const [table, cols] of Object.entries(cache).slice(0, TABLE_LIMIT)) {
    lines.push(`${table}(${cols.slice(0, COLUMN_LIMIT).join(", ")})`);
  }

  // Known-but-not-yet-described tables: name only.
  const described = new Set(Object.keys(cache));
  const keys = ns
    ? [nsKey(profileId, ns)]
    : Object.keys(tree.entities).filter((k) => k.startsWith(`${profileId}|`));
  const bare: string[] = [];
  for (const key of keys) {
    for (const e of tree.entities[key] ?? []) {
      if ((e.kind === "table" || e.kind === "view" || e.kind === "collection") && !described.has(e.name)) {
        bare.push(e.name);
      }
    }
  }
  if (bare.length > 0 && lines.length < TABLE_LIMIT) {
    lines.push(`-- other tables (columns not loaded): ${bare.slice(0, 120).join(", ")}`);
  }

  return lines.length ? lines.join("\n") : "(no schema loaded — infer table/column names)";
}

const dialectName = (engine: Engine) =>
  engine === "postgres"
    ? "PostgreSQL"
    : engine === "sqlite"
      ? "SQLite"
      : engine === "mongodb"
        ? "MongoDB"
        : engine === "redis"
          ? "Redis"
          : "MySQL";

/** Shared preamble: who the model is and what it may assume about the database. */
function baseSystem(engine: Engine, profileId: string, ns?: NamespacePath | null): string {
  const where = ns?.database ?? ns?.schema;
  return (
    `You are an expert ${dialectName(engine)} engineer helping inside a database client.\n` +
    `Target: ${dialectName(engine)}${where ? `, current namespace "${where}"` : ""}.\n` +
    `Only use tables and columns from the schema below; if something you need is missing, say so.\n\n` +
    `Schema:\n${schemaContext(profileId, ns)}`
  );
}

/** Natural language → SQL for the given engine + schema. Returns SQL only. */
export async function generateSql(
  prompt: string,
  engine: Engine,
  profileId: string,
  ns?: NamespacePath | null,
): Promise<string> {
  const system =
    `${baseSystem(engine, profileId, ns)}\n\n` +
    `Respond with a single valid ${dialectName(engine)} statement and nothing else — no prose, no markdown fences.`;
  return unfence(await askOnce(system, prompt));
}

/** Explain what a SQL statement does, in plain prose. */
export async function explainSql(
  sql: string,
  engine: Engine,
  profileId?: string,
  ns?: NamespacePath | null,
): Promise<string> {
  const system = profileId
    ? `${baseSystem(engine, profileId, ns)}\n\nExplain the given SQL clearly and concisely for a developer. Use short paragraphs or bullet points.`
    : `You are an expert ${dialectName(engine)} engineer. Explain the given SQL clearly and concisely for a developer.`;
  return askOnce(system, sql);
}

/** Suggest an optimized version of a SQL statement (returns SQL + brief note). */
export async function optimizeSql(
  sql: string,
  engine: Engine,
  profileId: string,
  ns?: NamespacePath | null,
): Promise<string> {
  const system =
    `${baseSystem(engine, profileId, ns)}\n\n` +
    `Return an optimized version of the statement. Start with the SQL (no fences), then a short "-- note:" comment explaining the change.`;
  return unfence(await askOnce(system, sql));
}

/**
 * Iterative natural-language querying: the model keeps the conversation, the
 * current statement and (optionally) the shape of the last result, so
 * follow-ups like "now group it by month" work.
 */
export async function chatSql(
  turns: ChatTurn[],
  engine: Engine,
  profileId: string,
  ctx: { namespace?: NamespacePath | null; currentSql?: string; lastResult?: QueryResult | null },
): Promise<string> {
  const parts = [baseSystem(engine, profileId, ctx.namespace)];
  if (ctx.currentSql?.trim()) {
    parts.push(`The statement currently in the editor:\n${ctx.currentSql.trim()}`);
  }
  if (ctx.lastResult) {
    parts.push(`Shape of the last result the user ran:\n${resultDigest(ctx.lastResult)}`);
  }
  parts.push(
    "Answer conversationally and briefly. Whenever you propose a query, put it in a ```sql fenced block " +
      "so the app can offer to run it. Never invent columns.",
  );
  return askAI(parts.join("\n\n"), turns);
}

/** Columns plus a couple of sample rows — enough for the model to reason, small enough to send. */
function resultDigest(r: QueryResult): string {
  const cols = r.columns.map((c) => `${c.name}:${c.type_name}`).join(", ");
  const sample = r.rows
    .slice(0, 3)
    .map((row) => row.map((v) => displayValue(v).slice(0, 40)).join(" | "))
    .join("\n");
  return `columns: ${cols}\nfirst rows:\n${sample || "(none)"}`;
}
