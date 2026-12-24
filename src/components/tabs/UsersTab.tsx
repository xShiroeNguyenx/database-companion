import { useCallback, useEffect, useState } from "react";
import { ipc } from "../../lib/ipc";
import { useConnections } from "../../stores/connections";
import { confirmAction } from "../../stores/settings";
import type { Engine, QueryResult } from "../../types/db";
import { displayValue, errorMessage, NULL } from "../../types/db";
import type { Tab } from "../../stores/tabs";
import { btn, btnPrimary, ErrorBanner, inputCls, Spinner } from "../ui";
import { quoteIdent, stringLiteral } from "../../lib/sqlLiteral";

/** `'user'@'host'` with both parts escaped. */
const mysqlAccount = (user: string, host: string) =>
  `${stringLiteral("mysql", user)}@${stringLiteral("mysql", host || "%")}`;

const colIdx = (result: QueryResult, name: string) =>
  result.columns.findIndex((c) => c.name.toLowerCase() === name);

/** The identifier `user_grants` expects for the selected row. */
interface SelectedUser {
  key: string;
  label: string;
  user: string;
  host: string | null;
}

function grantsKeyOf(engine: Engine, result: QueryResult, row: number): SelectedUser {
  const cell = (i: number) => displayValue(result.rows[row]?.[i] ?? NULL);
  if (engine === "mysql" || engine === "mariadb") {
    const u = cell(colIdx(result, "user"));
    const h = cell(colIdx(result, "host")) || "%";
    return { key: mysqlAccount(u, h), label: `${u}@${h}`, user: u, host: h };
  }
  const r = cell(colIdx(result, "role"));
  return { key: r, label: r, user: r, host: null }; // postgres grantee is the plain role name
}

/** List users/roles, show grants, create users / change passwords, and generate GRANT templates. */
export function UsersTab({ tab }: { tab: Tab }) {
  const profile = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId));
  const profileId = tab.profileId!;

  const [users, setUsers] = useState<QueryResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<SelectedUser | null>(null);
  const [newPw, setNewPw] = useState({ a: "", b: "" });
  const [pwBusy, setPwBusy] = useState(false);
  const [grants, setGrants] = useState<string[] | null>(null);
  const [grantsBusy, setGrantsBusy] = useState(false);

  // New user / grant form
  const [form, setForm] = useState({ name: "", host: "%", password: "" });
  const [sql, setSql] = useState("");
  const [runMsg, setRunMsg] = useState<string | null>(null);

  const engine = profile?.engine;
  const isMysql = engine === "mysql" || engine === "mariadb";

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setUsers(await ipc.listUsers(profileId));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [profileId]);

  useEffect(() => {
    void load();
  }, [load]);

  const selectRow = async (row: number) => {
    if (!users || !engine) return;
    const sel = grantsKeyOf(engine, users, row);
    setSelected(sel);
    setNewPw({ a: "", b: "" });
    setGrants(null);
    setGrantsBusy(true);
    try {
      setGrants(await ipc.userGrants(profileId, sel.key));
    } catch (e) {
      setGrants([`-- ${errorMessage(e)}`]);
    } finally {
      setGrantsBusy(false);
    }
  };

  // The password never goes into the SQL box: the backend builds the
  // statement (PostgreSQL gets a SCRAM verifier) and the log sees it masked.
  const createUser = async () => {
    const { name, host, password } = form;
    if (!name.trim() || !password) return;
    const who = isMysql ? `${name}@${host || "%"}` : name;
    if (!confirmAction(`Create user ${who} on "${profile?.name}"?`)) return;
    setRunMsg(null);
    setError(null);
    try {
      const masked = await ipc.setUserPassword(profileId, name.trim(), isMysql ? host || "%" : null, password, true);
      setForm({ ...form, password: "" });
      setRunMsg(`Executed: ${masked}`);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const changePassword = async () => {
    if (!selected || !newPw.a) return;
    if (newPw.a !== newPw.b) {
      setError("The two passwords differ.");
      return;
    }
    if (!confirmAction(`Change the password of ${selected.label}?`)) return;
    setPwBusy(true);
    setError(null);
    setRunMsg(null);
    try {
      const masked = await ipc.setUserPassword(profileId, selected.user, selected.host, newPw.a, false);
      setNewPw({ a: "", b: "" });
      setRunMsg(`Executed: ${masked}`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPwBusy(false);
    }
  };

  const genGrant = () => {
    const { name, host } = form;
    if (!name.trim()) return;
    setRunMsg(null);
    if (isMysql) {
      const acct = mysqlAccount(name, host);
      setSql(`GRANT ALL PRIVILEGES ON \`dbname\`.* TO ${acct};\nFLUSH PRIVILEGES;`);
    } else {
      setSql(`GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO ${quoteIdent("postgres", name)};`);
    }
  };

  const runSql = async () => {
    if (!sql.trim()) return;
    if (!confirmAction(`Run this statement on "${profile?.name}"? It changes users/privileges.`)) return;
    setRunMsg(null);
    setError(null);
    try {
      // Strip comment-only lines, run the rest as one script.
      const text = sql
        .split("\n")
        .filter((l) => !l.trim().startsWith("--"))
        .join("\n")
        .trim();
      if (!text) return;
      await ipc.executeQuery(profileId, { kind: "Sql", text });
      setRunMsg("Executed. Refreshing users…");
      await load();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  if (!profile) {
    return <div className="p-4 text-sm text-zinc-500">Connection no longer exists.</div>;
  }
  if (loading) return <Spinner />;

  return (
    <div className="flex h-full flex-col text-zinc-200">
      <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 px-3 py-1.5">
        <span className="text-sm font-medium">Users · {profile.name}</span>
        <button className={btn} onClick={() => void load()}>
          ⟳ Refresh
        </button>
        <span className="ml-auto text-[11px] text-zinc-600">
          {users ? `${users.rows.length} user(s)` : ""}
        </span>
      </div>

      {error && <ErrorBanner message={error} />}

      <div className="grid min-h-0 flex-1 grid-cols-2">
        {/* Users + grants */}
        <div className="flex min-h-0 flex-col border-r border-zinc-800">
          <div className="min-h-0 flex-1 overflow-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-zinc-900 text-zinc-500">
                <tr>
                  {users?.columns.map((c) => (
                    <th key={c.name} className="border-b border-zinc-800 px-2 py-1 text-left font-medium">
                      {c.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {users?.rows.map((r, i) => {
                  const sel = engine ? grantsKeyOf(engine, users, i) : null;
                  const active = sel && selected?.key === sel.key;
                  return (
                    <tr
                      key={i}
                      className={`cursor-pointer ${active ? "bg-sky-700/40" : "hover:bg-zinc-800/60"}`}
                      onClick={() => void selectRow(i)}
                    >
                      {r.map((v, j) => (
                        <td key={j} className="truncate border-b border-zinc-800/60 px-2 py-1">
                          {displayValue(v)}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="max-h-[40%] min-h-0 overflow-auto border-t border-zinc-800 bg-zinc-950/40 p-2">
            <div className="mb-1 text-[11px] uppercase tracking-wide text-zinc-500">
              Grants {selected ? `· ${selected.label}` : ""}
            </div>
            {grantsBusy ? (
              <div className="text-xs text-zinc-600">Loading…</div>
            ) : grants ? (
              grants.length ? (
                <pre className="whitespace-pre-wrap font-mono text-[11px] text-zinc-300">
                  {grants.join("\n")}
                </pre>
              ) : (
                <div className="text-xs text-zinc-600">No table grants found.</div>
              )
            ) : (
              <div className="text-xs text-zinc-600">Select a user to view grants.</div>
            )}
            {selected && (
              <div className="mt-2 flex items-center gap-2 border-t border-zinc-800 pt-2">
                <input
                  className={inputCls}
                  type="password"
                  autoComplete="new-password"
                  placeholder={`new password for ${selected.label}`}
                  value={newPw.a}
                  onChange={(e) => setNewPw({ ...newPw, a: e.target.value })}
                />
                <input
                  className={inputCls}
                  type="password"
                  autoComplete="new-password"
                  placeholder="repeat"
                  value={newPw.b}
                  onChange={(e) => setNewPw({ ...newPw, b: e.target.value })}
                />
                <button
                  className={btn}
                  disabled={pwBusy || !newPw.a || newPw.a !== newPw.b}
                  onClick={() => void changePassword()}
                >
                  Change password
                </button>
              </div>
            )}
          </div>
        </div>

        {/* New user / grant */}
        <div className="flex min-h-0 flex-col p-3">
          <div className="mb-2 text-[11px] uppercase tracking-wide text-zinc-500">New user / grant</div>
          <div className="grid grid-cols-2 gap-2">
            <input
              className={inputCls}
              placeholder="username / role"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
            {isMysql && (
              <input
                className={inputCls}
                placeholder="host (e.g. %)"
                value={form.host}
                onChange={(e) => setForm({ ...form, host: e.target.value })}
              />
            )}
            <input
              className={inputCls}
              type="password"
              autoComplete="new-password"
              placeholder="password"
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
            />
          </div>
          <div className="mt-2 flex gap-2">
            <button
              className={btnPrimary}
              disabled={!form.name.trim() || !form.password}
              onClick={() => void createUser()}
            >
              Create user
            </button>
            <button className={btn} onClick={genGrant}>
              Template: Grant
            </button>
          </div>

          <div className="mt-3 text-[11px] uppercase tracking-wide text-zinc-500">SQL (editable)</div>
          <textarea
            className="mt-1 min-h-0 flex-1 resize-none rounded border border-zinc-800 bg-zinc-950 p-2 font-mono text-xs text-zinc-200 outline-none focus:border-sky-600"
            spellCheck={false}
            placeholder="Generate a grant template above, edit, then Run. Passwords are set with the buttons, never here."
            value={sql}
            onChange={(e) => setSql(e.target.value)}
          />
          <div className="mt-2 flex items-center gap-2">
            <button className={btnPrimary} disabled={!sql.trim()} onClick={() => void runSql()}>
              Run on server
            </button>
            {runMsg && <span className="text-[11px] text-emerald-400">{runMsg}</span>}
          </div>
        </div>
      </div>
    </div>
  );
}
