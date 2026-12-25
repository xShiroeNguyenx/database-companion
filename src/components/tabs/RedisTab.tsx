import { useCallback, useEffect, useState } from "react";
import { ipc } from "../../lib/ipc";
import { guardInput } from "../../stores/guard";
import { confirmAction } from "../../stores/settings";
import type { Tab } from "../../stores/tabs";
import type { KeyEntry, QueryResult } from "../../types/db";
import { displayValue, errorMessage } from "../../types/db";
import { btn, btnDanger, btnPrimary, inputCls } from "../ui";

const TYPE_COLORS: Record<string, string> = {
  string: "text-emerald-400",
  hash: "text-sky-400",
  list: "text-amber-400",
  set: "text-purple-400",
  zset: "text-pink-400",
  stream: "text-cyan-400",
};

/** Command that fetches a key's value, by RESP type. */
function valueCommand(key: string, kind: string): string[] {
  switch (kind) {
    case "string":
      return ["GET", key];
    case "hash":
      return ["HGETALL", key];
    case "list":
      return ["LRANGE", key, "0", "199"];
    case "set":
      return ["SMEMBERS", key];
    case "zset":
      return ["ZRANGE", key, "0", "199", "WITHSCORES"];
    case "stream":
      return ["XRANGE", key, "-", "+", "COUNT", "100"];
    default:
      return ["TYPE", key];
  }
}

export function RedisTab({ tab }: { tab: Tab }) {
  const profileId = tab.profileId!;
  const db = tab.payload.redisDb ?? 0;
  const [pattern, setPattern] = useState("");
  const [keys, setKeys] = useState<KeyEntry[]>([]);
  const [cursor, setCursor] = useState("0");
  const [scanDone, setScanDone] = useState(false);
  const [selected, setSelected] = useState<KeyEntry | null>(null);
  const [value, setValue] = useState<QueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [console_, setConsole] = useState("");
  const [consoleOut, setConsoleOut] = useState<string | null>(null);
  const [editValue, setEditValue] = useState<string | null>(null);
  const [ttlInput, setTtlInput] = useState("");

  const ns = { database: String(db) };

  const scan = useCallback(
    async (reset: boolean) => {
      setError(null);
      try {
        const cur = reset ? "0" : cursor;
        const page = await ipc.scanKeys(profileId, db, pattern, cur, 500);
        setKeys((prev) => (reset ? page.keys : [...prev, ...page.keys]));
        setCursor(page.cursor);
        setScanDone(page.cursor === "0");
      } catch (e) {
        setError(errorMessage(e));
      }
    },
    [profileId, db, pattern, cursor],
  );

  useEffect(() => {
    void scan(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileId, db]);

  const openKey = async (k: KeyEntry) => {
    setSelected(k);
    setValue(null);
    setEditValue(null);
    setTtlInput(k.ttl > 0 ? String(k.ttl) : "");
    try {
      const r = await ipc.executeQuery(
        profileId,
        { kind: "RedisCmd", parts: valueCommand(k.key, k.kind) },
        { namespace: ns },
      );
      setValue(r);
      if (k.kind === "string") {
        const v = r.rows[0]?.[0];
        if (v?.t === "Json" && typeof v.v === "string") setEditValue(v.v);
        else if (v) setEditValue(displayValue(v));
      }
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const runCmd = async (parts: string[], reload = true) => {
    try {
      await ipc.executeQuery(profileId, { kind: "RedisCmd", parts }, { namespace: ns });
      if (reload && selected) await openKey(selected);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const runConsole = async () => {
    const parts = console_.trim().split(/\s+/);
    if (parts.length === 0 || !parts[0]) return;
    try {
      if (!(await guardInput(profileId, { kind: "RedisCmd", parts }, ns))) return;
      const r = await ipc.executeQuery(
        profileId,
        { kind: "RedisCmd", parts },
        { namespace: ns },
      );
      setConsoleOut(
        r.rows.map((row) => row.map((c) => displayValue(c)).join("  ")).join("\n") || "(nil)",
      );
      setConsole("");
    } catch (e) {
      setConsoleOut(`ERR: ${errorMessage(e)}`);
    }
  };

  return (
    <div className="flex h-full">
      {/* Key browser */}
      <div className="flex w-80 shrink-0 flex-col border-r border-zinc-800">
        <div className="flex gap-1 border-b border-zinc-800 p-2">
          <input
            className={inputCls}
            value={pattern}
            placeholder="pattern, e.g. user:*"
            onChange={(e) => setPattern(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void scan(true)}
          />
          <button className={btn} onClick={() => void scan(true)}>
            ⌕
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          {keys.map((k) => (
            <div
              key={k.key}
              className={`flex cursor-pointer items-center gap-2 px-2 py-1 text-xs hover:bg-zinc-800/70 ${
                selected?.key === k.key ? "bg-zinc-800" : ""
              }`}
              onClick={() => void openKey(k)}
            >
              <span className={`w-12 shrink-0 text-[10px] uppercase ${TYPE_COLORS[k.kind] ?? "text-zinc-500"}`}>
                {k.kind}
              </span>
              <span className="truncate text-zinc-300">{k.key}</span>
              {k.ttl > 0 && <span className="ml-auto text-[10px] text-zinc-600">{k.ttl}s</span>}
            </div>
          ))}
          {!scanDone && keys.length > 0 && (
            <button
              className="w-full py-2 text-center text-xs text-sky-500 hover:bg-zinc-800/50"
              onClick={() => void scan(false)}
            >
              Load more…
            </button>
          )}
          {keys.length === 0 && <div className="p-3 text-xs text-zinc-600">No keys.</div>}
        </div>
        <div className="border-t border-zinc-800 p-1 text-center text-[10px] text-zinc-600">
          db{db} · {keys.length} keys loaded
        </div>
      </div>

      {/* Value viewer + console */}
      <div className="flex min-w-0 flex-1 flex-col">
        {selected ? (
          <>
            <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 px-2 py-1.5">
              <span className={`text-[10px] uppercase ${TYPE_COLORS[selected.kind] ?? ""}`}>
                {selected.kind}
              </span>
              <span className="truncate font-mono text-xs text-zinc-200">{selected.key}</span>
              <div className="ml-auto flex items-center gap-1.5">
                <input
                  className={`${inputCls} w-24`}
                  placeholder="TTL (s)"
                  value={ttlInput}
                  onChange={(e) => setTtlInput(e.target.value)}
                />
                <button
                  className={btn}
                  onClick={() =>
                    void runCmd(
                      ttlInput && Number(ttlInput) > 0
                        ? ["EXPIRE", selected.key, ttlInput]
                        : ["PERSIST", selected.key],
                    )
                  }
                >
                  Set TTL
                </button>
                <button
                  className={btnDanger}
                  onClick={async () => {
                    if (await confirmAction(`DEL ${selected.key}?`)) {
                      void runCmd(["DEL", selected.key], false).then(() => {
                        setSelected(null);
                        setValue(null);
                        void scan(true);
                      });
                    }
                  }}
                >
                  DEL
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-auto p-2">
              {selected.kind === "string" && editValue !== null ? (
                <div className="flex h-full flex-col gap-2">
                  <textarea
                    className="min-h-0 flex-1 rounded border border-zinc-700 bg-zinc-950 p-2 font-mono text-xs text-zinc-200 outline-none focus:border-sky-600"
                    value={editValue}
                    onChange={(e) => setEditValue(e.target.value)}
                  />
                  <div>
                    <button
                      className={btnPrimary}
                      onClick={() => void runCmd(["SET", selected.key, editValue])}
                    >
                      SET value
                    </button>
                  </div>
                </div>
              ) : value ? (
                <table className="w-full font-mono text-xs">
                  <tbody>
                    {value.rows.map((row, i) => (
                      <tr key={i} className="border-b border-zinc-800/50">
                        {row.map((c, j) => (
                          <td key={j} className="max-w-md truncate px-2 py-1 text-zinc-300">
                            {displayValue(c)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="text-xs text-zinc-600">Loading…</div>
              )}
            </div>
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center text-sm text-zinc-600">
            Select a key
          </div>
        )}

        {error && (
          <div className="border-t border-red-900 bg-red-950/50 px-3 py-1.5 text-xs text-red-300">
            {error}
          </div>
        )}

        {/* Raw command console */}
        <div className="border-t border-zinc-800">
          {consoleOut && (
            <pre className="max-h-32 overflow-auto bg-zinc-950 px-3 py-2 font-mono text-[11px] text-zinc-400">
              {consoleOut}
            </pre>
          )}
          <div className="flex items-center gap-2 p-2">
            <span className="font-mono text-xs text-zinc-500">redis&gt;</span>
            <input
              className={inputCls}
              value={console_}
              placeholder="raw command — e.g. HSET user:1 name Alice"
              onChange={(e) => setConsole(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void runConsole()}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
