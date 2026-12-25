import { useCallback, useEffect, useMemo, useState } from "react";
import { cellText, fetchText } from "../../lib/fetchRows";
import { ipc } from "../../lib/ipc";
import {
  dropAccountSql,
  grantStatements,
  mysqlAccount,
  mysqlLimitsSql,
  mysqlLimitStatements,
  mysqlPrivileges,
  parseMysqlGrants,
  parseMysqlLimits,
  parsePgAttributes,
  parsePgGrants,
  PG_FLAGS,
  pgAttributesSql,
  pgAttributeStatements,
  pgGrantsSql,
  pgMembershipSql,
  pgPrivileges,
  roleStatements,
  type AccountGrants,
  type GrantDialect,
  type MysqlLimits,
  type PgAttributes,
  type ScopeKind,
} from "../../lib/privileges";
import { quoteIdent } from "../../lib/sqlLiteral";
import { scriptStatements } from "../../lib/tableDef";
import { useConnections } from "../../stores/connections";
import { confirmAction } from "../../stores/settings";
import type { Tab } from "../../stores/tabs";
import { useTree } from "../../stores/tree";
import { errorMessage } from "../../types/db";
import { btn, btnPrimary, ErrorBanner, Field, inputCls, Modal, Spinner } from "../ui";
import { PrivilegesPanel } from "../users/PrivilegesPanel";
import { SqlReview } from "../users/SqlReview";

interface Account {
  /** SQL text naming the account. */
  ref: string;
  label: string;
  user: string;
  host: string | null;
  isRole: boolean;
}

/** What the server lets us say about privileges. */
interface ServerInfo {
  dialect: GrantDialect;
  known: (k: ScopeKind) => string[];
}

interface Details {
  grants: AccountGrants;
  limits: MysqlLimits | null;
  attributes: PgAttributes | null;
}

type Pane = "privileges" | "roles" | "limits" | "password";

async function loadServer(profileId: string, postgres: boolean): Promise<ServerInfo> {
  if (postgres) {
    const v = await fetchText(profileId, "SHOW server_version_num");
    return { dialect: "postgres", known: pgPrivileges(Number(v[0]?.[0] ?? 0)) };
  }
  const [v, privs] = await Promise.all([
    fetchText(profileId, "SELECT VERSION()"),
    fetchText(profileId, "SHOW PRIVILEGES", { batch_size: 1000 }),
  ]);
  return {
    dialect: /mariadb/i.test(v[0]?.[0] ?? "") ? "mariadb" : "mysql",
    known: mysqlPrivileges(privs.map((r) => r[0] ?? "").filter(Boolean)),
  };
}

async function loadAccounts(profileId: string, dialect: GrantDialect): Promise<Account[]> {
  if (dialect === "postgres") {
    const rows = await fetchText(
      profileId,
      "SELECT rolname::text, rolcanlogin::text FROM pg_roles ORDER BY 1",
      { batch_size: 5000 },
    );
    return rows.map(([name, login]) => ({
      ref: quoteIdent("postgres", name ?? ""),
      label: name ?? "",
      user: name ?? "",
      host: null,
      isRole: login !== "true",
    }));
  }
  const result = await ipc.listUsers(profileId);
  let roles = new Set<string>();
  if (dialect === "mariadb") {
    // is_role is missing on very old servers, which have no roles either.
    roles = new Set(
      await fetchText(profileId, "SELECT User FROM mysql.user WHERE is_role = 'Y'", { batch_size: 5000 })
        .then((rows) => rows.map((r) => r[0] ?? ""))
        .catch(() => []),
    );
  }
  return result.rows.map((r) => {
    const user = cellText(r[0]) ?? "";
    const host = cellText(r[1]) ?? "";
    const isRole = host === "" && roles.has(user);
    return {
      ref: mysqlAccount(user, host, isRole),
      label: isRole ? user : `${user || "(anonymous)"}@${host || "%"}`,
      user,
      host,
      isRole,
    };
  });
}

async function loadDetails(profileId: string, server: ServerInfo, a: Account): Promise<Details> {
  if (server.dialect === "postgres") {
    const big = { batch_size: 50000 };
    const [grants, members, attrs] = await Promise.all([
      fetchText(profileId, pgGrantsSql(a.user), big),
      fetchText(profileId, pgMembershipSql(a.user), big),
      fetchText(profileId, pgAttributesSql(a.user)),
    ]);
    return { grants: parsePgGrants(grants, members), limits: null, attributes: parsePgAttributes(attrs[0]) };
  }
  const lines = await ipc.userGrants(profileId, a.ref);
  const mariadb = server.dialect === "mariadb";
  const limits = a.isRole
    ? null
    : await fetchText(profileId, mysqlLimitsSql(a.user, a.host ?? "", mariadb))
        .then((rows) => parseMysqlLimits(rows[0]))
        // Reading mysql.user needs its own privilege; grants still work without it.
        .catch(() => null);
  return { grants: parseMysqlGrants(lines, server.known), limits, attributes: null };
}

/** Accounts: privileges with tick boxes, roles, limits, passwords, create / copy / drop. */
export function UsersTab({ tab }: { tab: Tab }) {
  const profile = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId));
  const namespaces = useTree((s) => s.namespaces[tab.profileId ?? ""]);
  const profileId = tab.profileId!;
  const postgres = profile?.engine === "postgres";

  const [server, setServer] = useState<ServerInfo | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Account | null>(null);
  const [saved, setSaved] = useState<Details | null>(null);
  const [draft, setDraft] = useState<Details | null>(null);
  const [pane, setPane] = useState<Pane>("privileges");
  const [review, setReview] = useState<{ title: string; statements: string[]; warning?: string; done: () => void } | null>(null);
  const [create, setCreate] = useState<{ copyOf: Account | null } | null>(null);
  const [showSql, setShowSql] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const info = await loadServer(profileId, postgres);
      setServer(info);
      setAccounts(await loadAccounts(profileId, info.dialect));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [profileId, postgres]);

  useEffect(() => {
    void load();
  }, [load]);

  // Details of the selected account; `version` re-reads them after a change.
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!server || !selected) return;
    let stale = false;
    setSaved(null);
    setDraft(null);
    loadDetails(profileId, server, selected)
      .then((d) => {
        if (stale) return;
        setSaved(d);
        setDraft(d);
      })
      .catch((e) => !stale && setError(errorMessage(e)));
    return () => {
      stale = true;
    };
  }, [profileId, server, selected, version]);

  const pending = useMemo(() => {
    if (!server || !selected || !saved || !draft) return [];
    const d = server.dialect;
    return [
      ...grantStatements(d, selected.ref, saved.grants.scopes, draft.grants.scopes, server.known),
      ...roleStatements(d, selected.ref, saved.grants.roles, draft.grants.roles),
      ...(saved.limits && draft.limits ? mysqlLimitStatements(selected.ref, saved.limits, draft.limits) : []),
      ...(saved.attributes && draft.attributes
        ? pgAttributeStatements(selected.user, saved.attributes, draft.attributes)
        : []),
    ];
  }, [server, selected, saved, draft]);

  if (!profile) return <div className="p-4 text-sm text-zinc-500">Connection no longer exists.</div>;
  if (loading && !server) return <Spinner />;
  if (!server) return <ErrorBanner message={error ?? "Could not read the accounts."} />;

  const leave = async () => pending.length === 0 || confirmAction("Discard the unsaved changes to this account?");
  const select = async (a: Account) => {
    if (a.ref === selected?.ref || !(await leave())) return;
    setError(null);
    setMessage(null);
    setPane("privileges");
    setSelected(a);
  };
  const setGrants = (patch: Partial<AccountGrants>) =>
    setDraft((d) => (d ? { ...d, grants: { ...d.grants, ...patch } } : d));

  const f = filter.trim().toLowerCase();
  const visible = accounts.filter((a) => !f || a.label.toLowerCase().includes(f));
  const panes: { id: Pane; label: string }[] = [
    { id: "privileges", label: "Privileges" },
    { id: "roles", label: postgres ? "Member of" : "Roles" },
    ...(draft?.limits ? [{ id: "limits" as const, label: "Limits" }] : []),
    ...(draft?.attributes ? [{ id: "limits" as const, label: "Attributes" }] : []),
    ...(selected?.isRole && !postgres ? [] : [{ id: "password" as const, label: "Password" }]),
  ];

  return (
    <div className="flex h-full flex-col text-zinc-200">
      <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 px-3 py-1.5">
        <span className="text-sm font-medium">Users · {profile.name}</span>
        <button
          className={btn}
          onClick={async () => {
            if (!(await leave())) return;
            setSelected(null);
            void load();
          }}
        >
          ⟳ Refresh
        </button>
        <button className={btnPrimary} onClick={() => setCreate({ copyOf: null })}>
          + New account
        </button>
        <button className={btn} onClick={() => setShowSql(true)}>
          Run SQL…
        </button>
        {message && <span className="text-[11px] text-emerald-400">{message}</span>}
        <span className="ml-auto text-[11px] text-zinc-600">{accounts.length} account(s)</span>
      </div>

      {error && <ErrorBanner message={error} />}

      <div className="flex min-h-0 flex-1">
        <div className="flex w-64 shrink-0 flex-col border-r border-zinc-800">
          <div className="border-b border-zinc-800 p-2">
            <input
              className={inputCls}
              placeholder="Filter accounts"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          <div className="min-h-0 flex-1 overflow-auto py-1">
            {visible.map((a) => (
              <button
                key={a.ref}
                className={`flex w-full items-center gap-2 px-3 py-1 text-left text-xs ${
                  a.ref === selected?.ref ? "bg-sky-700/40" : "hover:bg-zinc-800/60"
                }`}
                onClick={() => select(a)}
              >
                <span className="min-w-0 flex-1 truncate">{a.label}</span>
                {a.isRole && <span className="shrink-0 text-[10px] text-zinc-500">role</span>}
              </button>
            ))}
          </div>
        </div>

        {!selected ? (
          <div className="flex flex-1 items-center justify-center text-sm text-zinc-500">
            Select an account to see and change what it may do.
          </div>
        ) : !draft ? (
          <div className="flex-1">{!error && <Spinner />}</div>
        ) : (
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 px-3 py-1.5">
              <span className="font-mono text-xs">{selected.label}</span>
              <div className="flex rounded border border-zinc-700 text-xs">
                {panes.map((p) => (
                  <button
                    key={p.id}
                    className={`px-3 py-1 ${pane === p.id ? "bg-sky-800 text-white" : "text-zinc-400 hover:bg-zinc-800"}`}
                    onClick={() => setPane(p.id)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <div className="ml-auto flex gap-2">
                <button className={btn} disabled={!pending.length} onClick={() => setDraft(saved)}>
                  Discard
                </button>
                <button
                  className={btnPrimary}
                  disabled={!pending.length}
                  onClick={() =>
                    setReview({
                      title: `Change ${selected.label}`,
                      statements: pending,
                      done: () => {
                        setMessage("Privileges saved.");
                        setVersion((v) => v + 1);
                      },
                    })
                  }
                >
                  Review SQL{pending.length ? ` (${pending.length})` : ""}…
                </button>
                <button
                  className={btn}
                  disabled={selected.isRole && !postgres}
                  title={pending.length ? "Copies the saved privileges, not the unsaved changes" : undefined}
                  onClick={() => setCreate({ copyOf: selected })}
                >
                  Copy account…
                </button>
                <button
                  className={`${btn} text-red-400`}
                  onClick={() =>
                    setReview({
                      title: `Drop ${selected.label}`,
                      statements: [dropAccountSql(server.dialect, selected.ref, selected.isRole)],
                      warning:
                        selected.user === profile.user
                          ? "This is the account this connection logs in with. Dropping it locks this connection out."
                          : "The account and its privileges are removed. Databases and tables are not touched.",
                      done: () => {
                        setMessage(`${selected.label} was dropped.`);
                        setSelected(null);
                        void load();
                      },
                    })
                  }
                >
                  Drop…
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-auto">
              {pane === "privileges" && (
                <div className="flex h-full flex-col">
                  <div className="min-h-0 flex-1">
                    <PrivilegesPanel
                      key={selected.ref}
                      dialect={server.dialect}
                      scopes={draft.grants.scopes}
                      known={server.known}
                      containers={(namespaces ?? []).map((n) => n.name)}
                      onChange={(scopes) => setGrants({ scopes })}
                    />
                  </div>
                  {(draft.grants.other.length > 0 || postgres) && (
                    <div className="max-h-28 overflow-auto border-t border-zinc-800 px-3 py-2 text-[11px] text-zinc-500">
                      {postgres && (
                        <div>
                          Only privileges granted to this role itself. It also has those of its owned objects, of PUBLIC,
                          and of the roles it belongs to.
                        </div>
                      )}
                      {draft.grants.other.length > 0 && (
                        <>
                          <div className="mt-1">Also granted, and changed only with SQL:</div>
                          {draft.grants.other.map((o, i) => (
                            <div key={i} className="font-mono text-zinc-400">
                              {o}
                            </div>
                          ))}
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}
              {pane === "roles" && (
                <RolesPane
                  dialect={server.dialect}
                  roles={draft.grants.roles}
                  candidates={accounts.filter(
                    (a) => a.ref !== selected.ref && (server.dialect !== "mariadb" || a.isRole),
                  )}
                  onChange={(roles) => setGrants({ roles })}
                />
              )}
              {pane === "limits" && draft.limits && (
                <LimitsPane
                  limits={draft.limits}
                  roles={draft.grants.roles.map((r) => r.label)}
                  onChange={(limits) => setDraft({ ...draft, limits })}
                />
              )}
              {pane === "limits" && draft.attributes && (
                <AttributesPane
                  attributes={draft.attributes}
                  onChange={(attributes) => setDraft({ ...draft, attributes })}
                />
              )}
              {pane === "password" && (
                <PasswordPane key={selected.ref} profileId={profileId} account={selected} onDone={setMessage} />
              )}
            </div>
          </div>
        )}
      </div>

      {review && (
        <SqlReview
          title={review.title}
          profileId={profileId}
          statements={review.statements}
          warning={review.warning}
          onDone={review.done}
          onClose={() => setReview(null)}
        />
      )}
      {create && (
        <CreateAccountDialog
          profileId={profileId}
          server={server}
          copyOf={create.copyOf}
          source={create.copyOf ? saved : null}
          onClose={() => setCreate(null)}
          onCreated={(note) => {
            setMessage(note);
            void load();
          }}
        />
      )}
      {showSql && (
        <SqlBox
          profileId={profileId}
          postgres={postgres}
          onClose={() => setShowSql(false)}
          onDone={() => {
            setMessage("Executed.");
            setVersion((v) => v + 1);
            void load();
          }}
        />
      )}
    </div>
  );
}

function RolesPane({
  dialect,
  roles,
  candidates,
  onChange,
}: {
  dialect: GrantDialect;
  roles: AccountGrants["roles"];
  candidates: Account[];
  onChange: (r: AccountGrants["roles"]) => void;
}) {
  const [pick, setPick] = useState("");
  const free = candidates.filter((c) => !roles.some((r) => r.label === c.label || r.label === c.user));
  return (
    <div className="max-w-xl p-3 text-xs">
      {roles.map((r, i) => (
        <div key={r.ref} className="mb-1 flex items-center gap-3 rounded border border-zinc-800 px-3 py-1.5">
          <span className="min-w-0 flex-1 truncate font-mono">{r.label}</span>
          <label className="flex items-center gap-1.5 text-zinc-400">
            <input
              type="checkbox"
              checked={r.admin}
              onChange={(e) => onChange(roles.map((x, j) => (j === i ? { ...x, admin: e.target.checked } : x)))}
            />
            may grant it to others
          </label>
          <button className="text-red-400 hover:underline" onClick={() => onChange(roles.filter((_, j) => j !== i))}>
            Remove
          </button>
        </div>
      ))}
      {roles.length === 0 && <p className="mb-2 text-zinc-500">No roles granted.</p>}
      <div className="mt-2 flex gap-2">
        <select className={inputCls} value={pick} onChange={(e) => setPick(e.target.value)}>
          <option value="">{free.length ? "Choose a role" : "No other roles on this server"}</option>
          {free.map((c) => (
            <option key={c.ref} value={c.ref}>
              {c.label}
            </option>
          ))}
        </select>
        <button
          className={btn}
          disabled={!pick}
          onClick={() => {
            const c = free.find((x) => x.ref === pick);
            if (c) onChange([...roles, { ref: c.ref, label: c.label, admin: false }]);
            setPick("");
          }}
        >
          Add
        </button>
      </div>
      {dialect === "mariadb" && (
        <p className="mt-2 text-[11px] text-zinc-500">
          MariaDB only switches on the default role at login. Choose it under Limits.
        </p>
      )}
    </div>
  );
}

function LimitsPane({
  limits,
  roles,
  onChange,
}: {
  limits: MysqlLimits;
  roles: string[];
  onChange: (l: MysqlLimits) => void;
}) {
  const number = (key: "queries" | "updates" | "connections" | "userConnections", label: string) => (
    <Field label={label}>
      <input
        className={inputCls}
        inputMode="numeric"
        value={limits[key]}
        onChange={(e) => onChange({ ...limits, [key]: Number(e.target.value.replace(/\D/g, "").slice(0, 9)) })}
      />
    </Field>
  );
  return (
    <div className="max-w-xl p-3">
      <p className="mb-3 text-[11px] text-zinc-500">0 means no limit of its own.</p>
      <div className="grid grid-cols-2 gap-x-4">
        {number("queries", "Queries per hour")}
        {number("updates", "Updates per hour")}
        {number("connections", "Connections per hour")}
        {number("userConnections", "Simultaneous connections")}
        <Field label="Encrypted connection">
          <select
            className={inputCls}
            value={limits.ssl}
            disabled={limits.ssl === "SPECIFIED"}
            onChange={(e) => onChange({ ...limits, ssl: e.target.value })}
          >
            <option value="">Not required</option>
            <option value="ANY">Required (SSL)</option>
            <option value="X509">Required, with a client certificate (X509)</option>
            {limits.ssl === "SPECIFIED" && <option value="SPECIFIED">A particular certificate (change with SQL)</option>}
          </select>
        </Field>
        {limits.defaultRole !== null && (
          <Field label="Default role">
            <select
              className={inputCls}
              value={limits.defaultRole}
              onChange={(e) => onChange({ ...limits, defaultRole: e.target.value })}
            >
              <option value="">None</option>
              {[...new Set([...roles, ...(limits.defaultRole ? [limits.defaultRole] : [])])].map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </Field>
        )}
      </div>
    </div>
  );
}

function AttributesPane({
  attributes,
  onChange,
}: {
  attributes: PgAttributes;
  onChange: (a: PgAttributes) => void;
}) {
  return (
    <div className="max-w-xl p-3 text-xs">
      {PG_FLAGS.map(([id, , label]) => (
        <label key={id} className="mb-1.5 flex cursor-pointer items-center gap-2 text-zinc-300">
          <input
            type="checkbox"
            checked={attributes.flags[id]}
            onChange={(e) => onChange({ ...attributes, flags: { ...attributes.flags, [id]: e.target.checked } })}
          />
          {label}
        </label>
      ))}
      <div className="mt-3 grid grid-cols-2 gap-4">
        <Field label="Simultaneous connections (-1 = no limit)">
          <input
            className={inputCls}
            type="number"
            min={-1}
            value={attributes.connectionLimit}
            onChange={(e) => onChange({ ...attributes, connectionLimit: Number(e.target.value) })}
          />
        </Field>
        <Field label="Password valid until">
          <input
            className={inputCls}
            placeholder="never expires (2030-12-31)"
            value={attributes.validUntil}
            onChange={(e) => onChange({ ...attributes, validUntil: e.target.value })}
          />
        </Field>
      </div>
    </div>
  );
}

function PasswordPane({
  profileId,
  account,
  onDone,
}: {
  profileId: string;
  account: Account;
  onDone: (message: string) => void;
}) {
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The backend builds the statement, so neither the log nor the history sees the password.
  const change = async () => {
    if (!(await confirmAction(`Change the password of ${account.label}?`))) return;
    setBusy(true);
    setError(null);
    try {
      await ipc.setUserPassword(profileId, account.user, account.host, a, false);
      setA("");
      setB("");
      onDone(`Password of ${account.label} changed.`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-sm p-3">
      <Field label="New password">
        <input className={inputCls} type="password" autoComplete="new-password" value={a} onChange={(e) => setA(e.target.value)} />
      </Field>
      <Field label="Repeat it">
        <input className={inputCls} type="password" autoComplete="new-password" value={b} onChange={(e) => setB(e.target.value)} />
      </Field>
      {b && a !== b && <p className="mb-2 text-xs text-amber-400">The two passwords differ.</p>}
      <button className={btnPrimary} disabled={busy || !a || a !== b} onClick={() => void change()}>
        Change password
      </button>
      {error && <ErrorBanner message={error} />}
    </div>
  );
}

/** New user or role, empty or with the privileges of another account. */
function CreateAccountDialog({
  profileId,
  server,
  copyOf,
  source,
  onCreated,
  onClose,
}: {
  profileId: string;
  server: ServerInfo;
  copyOf: Account | null;
  source: Details | null;
  onCreated: (message: string) => void;
  onClose: () => void;
}) {
  const mysql = server.dialect !== "postgres";
  const [role, setRole] = useState(false);
  const [name, setName] = useState(copyOf ? `${copyOf.user}_copy` : "");
  const [host, setHost] = useState(copyOf?.host || "%");
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const user = name.trim();
  const ref = mysql
    ? mysqlAccount(user, host.trim() || "%", role && server.dialect === "mariadb")
    : quoteIdent("postgres", user);

  const copied = source
    ? [
        ...grantStatements(server.dialect, ref, [], source.grants.scopes, server.known),
        ...roleStatements(server.dialect, ref, [], source.grants.roles),
        ...(source.limits
          ? mysqlLimitStatements(
              ref,
              { ssl: "", queries: 0, updates: 0, connections: 0, userConnections: 0, defaultRole: source.limits.defaultRole === null ? null : "" },
              source.limits,
            )
          : []),
        ...(source.attributes
          ? pgAttributeStatements(
              user,
              {
                flags: { login: true, superuser: false, createdb: false, createrole: false, replication: false, bypassrls: false },
                connectionLimit: -1,
                validUntil: "",
              },
              source.attributes,
            )
          : []),
      ]
    : [];
  const left = source
    ? [...source.grants.other, ...(source.limits?.ssl === "SPECIFIED" ? ["the required client certificate"] : [])]
    : [];

  const run = async () => {
    setBusy(true);
    setError(null);
    let made = false;
    try {
      if (role) await ipc.applyDdl(profileId, [`CREATE ROLE ${ref}`]);
      else await ipc.setUserPassword(profileId, user, mysql ? host.trim() || "%" : null, pw, true);
      made = true;
      if (copied.length) await ipc.applyDdl(profileId, copied);
      onCreated(`${user} was created.`);
      onClose();
    } catch (e) {
      setError(made ? `The account was created, but its privileges were not all copied: ${errorMessage(e)}` : errorMessage(e));
      if (made) onCreated(`${user} was created.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={copyOf ? `Copy ${copyOf.label}` : "New account"} wide={!!copyOf} onClose={() => !busy && onClose()}>
      {!copyOf && (
        <div className="mb-3 flex gap-4 text-xs text-zinc-300">
          <label className="flex items-center gap-1.5">
            <input type="radio" checked={!role} onChange={() => setRole(false)} /> User with a password
          </label>
          <label className="flex items-center gap-1.5">
            <input type="radio" checked={role} onChange={() => setRole(true)} /> Role (cannot log in)
          </label>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Field label="Name">
          <input className={inputCls} autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        {mysql && !role && (
          <Field label="May connect from (% = anywhere)">
            <input className={inputCls} value={host} onChange={(e) => setHost(e.target.value)} />
          </Field>
        )}
        {!role && (
          <Field label="Password">
            <input
              className={inputCls}
              type="password"
              autoComplete="new-password"
              value={pw}
              onChange={(e) => setPw(e.target.value)}
            />
          </Field>
        )}
      </div>
      {copied.length > 0 && (
        <>
          <p className="mb-1 text-xs text-zinc-400">Then these statements copy the privileges:</p>
          <pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
            {copied.join(";\n")};
          </pre>
        </>
      )}
      {left.length > 0 && (
        <p className="mt-2 text-xs text-amber-400">Not copied, grant it with SQL if needed: {left.join("; ")}</p>
      )}
      {error && <ErrorBanner message={error} />}
      <div className="mt-3 flex justify-end gap-2">
        <button className={btn} disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button className={btnPrimary} disabled={busy || !user || (!role && !pw)} onClick={() => void run()}>
          {busy ? "Creating…" : copyOf ? "Create copy" : role ? "Create role" : "Create user"}
        </button>
      </div>
    </Modal>
  );
}

/** For what the tick boxes do not cover, such as ALL TABLES IN SCHEMA. */
function SqlBox({
  profileId,
  postgres,
  onDone,
  onClose,
}: {
  profileId: string;
  postgres: boolean;
  onDone: () => void;
  onClose: () => void;
}) {
  const [sql, setSql] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const statements = scriptStatements(sql, postgres ? "postgres" : "mysql");
  const run = async () => {
    if (!(await confirmAction("Run these statements? They change accounts and privileges."))) return;
    setBusy(true);
    setError(null);
    try {
      await ipc.applyDdl(profileId, statements);
      onDone();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="Run SQL" wide onClose={() => !busy && onClose()}>
      <p className="mb-2 text-xs text-zinc-400">
        Set passwords in the Password pane instead: statements typed here are kept in the SQL log.
      </p>
      <textarea
        className={`${inputCls} h-48 font-mono`}
        autoFocus
        spellCheck={false}
        placeholder={
          postgres
            ? "GRANT SELECT ON ALL TABLES IN SCHEMA public TO reader;\nALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO reader;"
            : "RENAME USER 'deploy'@'%' TO 'deploy'@'10.20.30.%';"
        }
        value={sql}
        onChange={(e) => setSql(e.target.value)}
      />
      {error && <ErrorBanner message={error} />}
      <div className="mt-3 flex justify-end gap-2">
        <button className={btn} disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button className={btnPrimary} disabled={busy || !statements.length} onClick={() => void run()}>
          {busy ? "Running…" : "Execute"}
        </button>
      </div>
    </Modal>
  );
}
