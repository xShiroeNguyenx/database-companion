import { useState } from "react";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { useConnections } from "../../stores/connections";
import { confirmDisconnect } from "../../stores/transactions";
import { ENVIRONMENTS } from "../../lib/safety";
import type { ConnectionProfile, Engine, Environment, SqliteAttach, SshAuth, SslMode } from "../../types/db";
import { errorMessage } from "../../types/db";
import { allFolderPaths, attachAliasError, supportsQueryTimeout } from "../../lib/connAdmin";
import { btn, btnPrimary, Field, inputCls, Modal } from "../ui";

const ENGINES: { value: Engine; label: string; port: number }[] = [
  { value: "sqlite", label: "SQLite", port: 0 },
  { value: "mysql", label: "MySQL", port: 3306 },
  { value: "mariadb", label: "MariaDB", port: 3306 },
  { value: "postgres", label: "PostgreSQL", port: 5432 },
  { value: "mongodb", label: "MongoDB", port: 27017 },
  { value: "redis", label: "Redis", port: 6379 },
];

const COLORS = ["#64748b", "#0ea5e9", "#22c55e", "#eab308", "#ef4444", "#a855f7"];

const SSL_MODES: { value: SslMode; label: string }[] = [
  { value: "disabled", label: "Disabled" },
  { value: "preferred", label: "Preferred (use if available)" },
  { value: "required", label: "Required (no cert check)" },
  { value: "verify_ca", label: "Verify CA" },
];

function newProfile(): ConnectionProfile {
  return {
    id: crypto.randomUUID(),
    name: "",
    engine: "sqlite",
    host: "localhost",
    port: 0,
    user: "",
    database: "",
    file_path: "",
    color: COLORS[0],
    save_password: true,
    created_at: new Date().toISOString(),
    ssh_enabled: false,
    ssh_host: "",
    ssh_port: 22,
    ssh_user: "",
    ssh_auth: "password",
    ssh_key_path: "",
    ssh_fingerprint: "",
    ssl_mode: "disabled",
    ssl_ca_path: "",
    ssl_cert_path: "",
    ssl_key_path: "",
    folder: "",
    startup_sql: "",
    query_timeout_secs: 0,
    ping_secs: 30,
    hidden_databases: "",
    sqlite_attach: [],
    read_only: false,
    environment: "",
  };
}

const SQL_ENGINES: Engine[] = ["sqlite", "mysql", "mariadb", "postgres"];

/** Problems that would make the backend refuse to connect; shown before saving. */
function profileProblems(p: ConnectionProfile): string[] {
  const out: string[] = [];
  if (p.engine === "sqlite") {
    p.sqlite_attach.forEach((a, i) => {
      const others = p.sqlite_attach.filter((_, j) => j !== i).map((o) => o.alias);
      const err = attachAliasError(a.alias, others);
      if (err) out.push(`Attached database ${i + 1} (${a.alias || "no alias"}): ${err}`);
      if (!a.path.trim()) out.push(`Attached database ${i + 1}: choose a file`);
    });
  }
  if (p.query_timeout_secs < 0 || p.ping_secs < 0) out.push("Timeouts cannot be negative");
  return out;
}

async function pickFile(filters: { name: string; extensions: string[] }[]): Promise<string | null> {
  const picked = await openFile({ filters: [...filters, { name: "All files", extensions: ["*"] }] });
  return typeof picked === "string" ? picked : null;
}

/** Old profiles.json predate the ssh/ssl fields — backfill any missing ones. */
function normalize(p: ConnectionProfile): ConnectionProfile {
  return {
    ...newProfile(),
    ...p,
    ssh_auth: (p.ssh_auth as SshAuth) || "password",
    ssl_mode: (p.ssl_mode as SslMode) || "disabled",
    ssh_port: p.ssh_port || 22,
  };
}

type Tab = "general" | "ssh" | "ssl" | "advanced";

export function ConnectionDialog() {
  const { editing, dialogOpen, closeDialog, save, profiles, states } = useConnections();
  const [profile, setProfile] = useState<ConnectionProfile>(() =>
    editing ? normalize(editing) : newProfile(),
  );
  const [password, setPassword] = useState("");
  const [sshSecret, setSshSecret] = useState("");
  const [tab, setTab] = useState<Tab>("general");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [saving, setSaving] = useState(false);

  if (!dialogOpen) return null;

  const set = (patch: Partial<ConnectionProfile>) => {
    setProfile((p) => ({ ...p, ...patch }));
    setTestResult(null);
  };

  const isFile = profile.engine === "sqlite";
  const noUser = profile.engine === "redis";
  const isSql = SQL_ENGINES.includes(profile.engine);
  const hasClientCert = profile.engine !== "sqlite" && profile.engine !== "mongodb" && profile.engine !== "redis";
  const problems = profileProblems(profile);
  const wasConnected = !!editing && !!states[editing.id]?.connected;

  const test = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const { ipc } = await import("../../lib/ipc");
      await ipc.testConnection(profile, password || undefined, sshSecret || undefined);
      setTestResult({ ok: true, message: "Connection OK" });
    } catch (e) {
      setTestResult({ ok: false, message: errorMessage(e) });
    } finally {
      setTesting(false);
    }
  };

  const submit = async () => {
    if (problems.length) {
      setTestResult({ ok: false, message: problems.join("; ") });
      return;
    }
    if (editing && wasConnected && !!editing.read_only !== profile.read_only && !(await confirmDisconnect(editing.id))) return;
    setSaving(true);
    try {
      await save(
        { ...profile, name: profile.name || defaultName(profile) },
        password || undefined,
        sshSecret || undefined,
      );
      closeDialog();
    } catch (e) {
      setTestResult({ ok: false, message: errorMessage(e) });
    } finally {
      setSaving(false);
    }
  };

  const tabBtn = (t: Tab, label: string) => (
    <button
      className={`border-b-2 px-3 py-1.5 text-xs ${
        tab === t
          ? "border-sky-500 text-sky-300"
          : "border-transparent text-zinc-400 hover:text-zinc-200"
      }`}
      onClick={() => setTab(t)}
    >
      {label}
    </button>
  );

  return (
    <Modal title={editing ? "Edit connection" : "New connection"} wide onClose={closeDialog}>
      <div className="mb-3 flex gap-1 border-b border-zinc-800">
        {tabBtn("general", "General")}
        {!isFile && tabBtn("ssh", profile.ssh_enabled ? "SSH ✓" : "SSH")}
        {!isFile && tabBtn("ssl", profile.ssl_mode !== "disabled" ? "SSL ✓" : "SSL")}
        {tabBtn("advanced", problems.length ? "Advanced ⚠" : "Advanced")}
      </div>

      {tab === "general" && (
        <>
          <Field label="Engine">
            <select
              className={inputCls}
              value={profile.engine}
              onChange={(e) => {
                const eng = ENGINES.find((x) => x.value === e.target.value)!;
                set({ engine: eng.value, port: eng.port });
              }}
            >
              {ENGINES.map((e) => (
                <option key={e.value} value={e.value}>
                  {e.label}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Name">
            <input
              className={inputCls}
              value={profile.name}
              placeholder={defaultName(profile)}
              onChange={(e) => set({ name: e.target.value })}
            />
          </Field>

          <Field label="Folder (optional, use / to nest: Production/EU)">
            <input
              className={inputCls}
              list="dc-conn-folders"
              value={profile.folder}
              onChange={(e) => set({ folder: e.target.value })}
            />
            <datalist id="dc-conn-folders">
              {allFolderPaths(profiles).map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
          </Field>

          {isFile ? (
            <Field label="Database file">
              <div className="flex gap-2">
                <input
                  className={inputCls}
                  value={profile.file_path}
                  placeholder="C:\path\to\database.db"
                  onChange={(e) => set({ file_path: e.target.value })}
                />
                <button
                  className={btn}
                  onClick={async () => {
                    const picked = await openFile({
                      filters: [
                        { name: "SQLite", extensions: ["db", "sqlite", "sqlite3", "db3"] },
                        { name: "All files", extensions: ["*"] },
                      ],
                    });
                    if (typeof picked === "string") set({ file_path: picked });
                  }}
                >
                  Browse…
                </button>
              </div>
            </Field>
          ) : (
            <>
              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-2">
                  <Field label="Host">
                    <input
                      className={inputCls}
                      value={profile.host}
                      onChange={(e) => set({ host: e.target.value })}
                    />
                  </Field>
                </div>
                <Field label="Port">
                  <input
                    className={inputCls}
                    type="number"
                    value={profile.port || ""}
                    onChange={(e) => set({ port: Number(e.target.value) || 0 })}
                  />
                </Field>
              </div>
              {!noUser && (
                <Field label="User">
                  <input
                    className={inputCls}
                    value={profile.user}
                    onChange={(e) => set({ user: e.target.value })}
                  />
                </Field>
              )}
              <Field label="Password">
                <input
                  className={inputCls}
                  type="password"
                  value={password}
                  placeholder={editing ? "(unchanged)" : ""}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setTestResult(null);
                  }}
                />
              </Field>
              {profile.engine !== "redis" && profile.engine !== "mongodb" && (
                <Field label="Default database (optional)">
                  <input
                    className={inputCls}
                    value={profile.database}
                    onChange={(e) => set({ database: e.target.value })}
                  />
                </Field>
              )}
              <label className="mb-3 flex items-center gap-2 text-xs text-zinc-400">
                <input
                  type="checkbox"
                  checked={profile.save_password}
                  onChange={(e) => set({ save_password: e.target.checked })}
                />
                Save password in Windows Credential Manager
              </label>
            </>
          )}

          <Field label="Environment">
            <select
              className={inputCls}
              value={profile.environment}
              onChange={(e) => set({ environment: e.target.value as Environment })}
            >
              {ENVIRONMENTS.map((e) => (
                <option key={e.value} value={e.value}>
                  {e.label}
                </option>
              ))}
            </select>
            {profile.environment === "production" && (
              <p className="mt-1 text-[11px] text-zinc-500">
                DROP, TRUNCATE and updates without WHERE ask for the database name before they run.
              </p>
            )}
          </Field>
          <label className="mb-3 flex items-start gap-2 text-xs text-zinc-300">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={profile.read_only}
              onChange={(e) => set({ read_only: e.target.checked })}
            />
            <span>
              Read-only connection
              <span className="block text-[11px] text-zinc-500">
                Guards against mistakes. For a real lock, use an account without write rights.
              </span>
            </span>
          </label>

          <Field label="Color">
            <div className="flex gap-2">
              {COLORS.map((c) => (
                <button
                  key={c}
                  className={`size-5 rounded-full border-2 ${profile.color === c ? "border-white" : "border-transparent"}`}
                  style={{ backgroundColor: c }}
                  onClick={() => set({ color: c })}
                />
              ))}
            </div>
          </Field>
        </>
      )}

      {tab === "ssh" && !isFile && (
        <>
          <label className="mb-3 flex items-center gap-2 text-xs text-zinc-300">
            <input
              type="checkbox"
              checked={profile.ssh_enabled}
              onChange={(e) => set({ ssh_enabled: e.target.checked })}
            />
            Connect through an SSH tunnel
          </label>
          {profile.ssh_enabled && (
            <>
              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-2">
                  <Field label="SSH host">
                    <input
                      className={inputCls}
                      value={profile.ssh_host}
                      placeholder="bastion.example.com"
                      onChange={(e) => set({ ssh_host: e.target.value })}
                    />
                  </Field>
                </div>
                <Field label="SSH port">
                  <input
                    className={inputCls}
                    type="number"
                    value={profile.ssh_port || ""}
                    onChange={(e) => set({ ssh_port: Number(e.target.value) || 22 })}
                  />
                </Field>
              </div>
              <Field label="SSH user">
                <input
                  className={inputCls}
                  value={profile.ssh_user}
                  onChange={(e) => set({ ssh_user: e.target.value })}
                />
              </Field>
              <Field label="Authentication">
                <div className="flex gap-4 text-xs text-zinc-300">
                  {(["password", "key"] as SshAuth[]).map((a) => (
                    <label key={a} className="flex items-center gap-1.5">
                      <input
                        type="radio"
                        name="ssh_auth"
                        checked={profile.ssh_auth === a}
                        onChange={() => set({ ssh_auth: a })}
                      />
                      {a === "password" ? "Password" : "Private key"}
                    </label>
                  ))}
                </div>
              </Field>
              {profile.ssh_auth === "key" && (
                <Field label="Private key file">
                  <div className="flex gap-2">
                    <input
                      className={inputCls}
                      value={profile.ssh_key_path}
                      placeholder="C:\Users\me\.ssh\id_ed25519"
                      onChange={(e) => set({ ssh_key_path: e.target.value })}
                    />
                    <button
                      className={btn}
                      onClick={async () => {
                        const picked = await openFile({
                          filters: [{ name: "All files", extensions: ["*"] }],
                        });
                        if (typeof picked === "string") set({ ssh_key_path: picked });
                      }}
                    >
                      Browse…
                    </button>
                  </div>
                </Field>
              )}
              <Field
                label={profile.ssh_auth === "key" ? "Key passphrase (if any)" : "SSH password"}
              >
                <input
                  className={inputCls}
                  type="password"
                  value={sshSecret}
                  placeholder={editing ? "(unchanged)" : ""}
                  onChange={(e) => {
                    setSshSecret(e.target.value);
                    setTestResult(null);
                  }}
                />
              </Field>
              {profile.ssh_fingerprint && (
                <div className="mb-3 rounded bg-zinc-800/60 px-2 py-1.5 text-[11px] text-zinc-400">
                  Pinned host key:{" "}
                  <span className="font-mono text-zinc-300">{profile.ssh_fingerprint}</span>
                  <button
                    className="ml-2 text-amber-400 hover:underline"
                    onClick={() => set({ ssh_fingerprint: "" })}
                  >
                    clear
                  </button>
                </div>
              )}
              <p className="mb-2 text-[11px] text-zinc-500">
                Host key is trusted on first connect (TOFU) and pinned. A later change is refused
                until you clear it.
              </p>
            </>
          )}
        </>
      )}

      {tab === "ssl" && !isFile && (
        <>
          <Field label="SSL/TLS mode">
            <select
              className={inputCls}
              value={profile.ssl_mode}
              onChange={(e) => set({ ssl_mode: e.target.value as SslMode })}
            >
              {SSL_MODES.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          </Field>
          {profile.ssl_mode === "verify_ca" && (
            <Field label="CA certificate file">
              <div className="flex gap-2">
                <input
                  className={inputCls}
                  value={profile.ssl_ca_path}
                  placeholder="C:\path\to\ca.pem"
                  onChange={(e) => set({ ssl_ca_path: e.target.value })}
                />
                <button
                  className={btn}
                  onClick={async () => {
                    const picked = await openFile({
                      filters: [
                        { name: "Certificates", extensions: ["pem", "crt", "cer", "ca"] },
                        { name: "All files", extensions: ["*"] },
                      ],
                    });
                    if (typeof picked === "string") set({ ssl_ca_path: picked });
                  }}
                >
                  Browse…
                </button>
              </div>
            </Field>
          )}
          {hasClientCert && profile.ssl_mode !== "disabled" && (
            <>
              <Field label="Client certificate (optional, for servers that require one)">
                <div className="flex gap-2">
                  <input
                    className={inputCls}
                    value={profile.ssl_cert_path}
                    placeholder="C:\path\to\client-cert.pem"
                    onChange={(e) => set({ ssl_cert_path: e.target.value })}
                  />
                  <button
                    className={btn}
                    onClick={async () => {
                      const p = await pickFile([{ name: "Certificates", extensions: ["pem", "crt", "cer"] }]);
                      if (p) set({ ssl_cert_path: p });
                    }}
                  >
                    Browse…
                  </button>
                </div>
              </Field>
              <Field label="Client key">
                <div className="flex gap-2">
                  <input
                    className={inputCls}
                    value={profile.ssl_key_path}
                    placeholder="C:\path\to\client-key.pem"
                    onChange={(e) => set({ ssl_key_path: e.target.value })}
                  />
                  <button
                    className={btn}
                    onClick={async () => {
                      const p = await pickFile([{ name: "Keys", extensions: ["pem", "key"] }]);
                      if (p) set({ ssl_key_path: p });
                    }}
                  >
                    Browse…
                  </button>
                </div>
              </Field>
              {!!profile.ssl_cert_path !== !!profile.ssl_key_path && (
                <p className="mb-2 text-[11px] text-amber-500/80">
                  A client certificate needs its key (and the other way round).
                </p>
              )}
            </>
          )}
          {profile.engine === "redis" && profile.ssl_mode === "verify_ca" && (
            <p className="mb-2 text-[11px] text-amber-500/80">
              Redis ignores a custom CA file (v1) — it verifies against system roots.
            </p>
          )}
          <p className="mb-2 text-[11px] text-zinc-500">
            “Required” encrypts without verifying the certificate (works through an SSH tunnel);
            “Verify CA” validates the chain but not the hostname.
          </p>
        </>
      )}

      {tab === "advanced" && (
        <AdvancedTab profile={profile} set={set} isSql={isSql} problems={problems} />
      )}

      {wasConnected && (
        <p className="mb-2 text-[11px] text-zinc-500">
          {!!editing?.read_only !== profile.read_only
            ? "This connection is open: saving disconnects it, because the read-only mode changes."
            : "This connection is open: changes take effect after you disconnect and connect again."}
        </p>
      )}

      {testResult && (
        <div
          className={`mb-3 rounded px-3 py-2 text-xs ${
            testResult.ok ? "bg-emerald-950/60 text-emerald-300" : "bg-red-950/60 text-red-300"
          }`}
        >
          {testResult.message}
        </div>
      )}

      <div className="flex justify-between">
        <button className={btn} onClick={test} disabled={testing}>
          {testing ? "Testing…" : "Test connection"}
        </button>
        <div className="flex gap-2">
          <button className={btn} onClick={closeDialog}>
            Cancel
          </button>
          <button className={btnPrimary} onClick={submit} disabled={saving}>
            Save
          </button>
        </div>
      </div>
    </Modal>
  );
}

function defaultName(p: ConnectionProfile): string {
  if (p.engine === "sqlite") {
    return p.file_path.split(/[\\/]/).pop() || "SQLite";
  }
  return `${p.engine}@${p.host}`;
}

function AdvancedTab({
  profile,
  set,
  isSql,
  problems,
}: {
  profile: ConnectionProfile;
  set: (patch: Partial<ConnectionProfile>) => void;
  isSql: boolean;
  problems: string[];
}) {
  const attach = profile.sqlite_attach;
  const setAttach = (i: number, patch: Partial<SqliteAttach>) =>
    set({ sqlite_attach: attach.map((a, j) => (j === i ? { ...a, ...patch } : a)) });
  return (
    <>
      {profile.engine === "sqlite" && (
        <Field label="Attached databases (ATTACH DATABASE … AS alias, on every connection)">
          <div className="space-y-1.5">
            {attach.map((a, i) => (
              <div key={i} className="flex gap-2">
                <input
                  className={`${inputCls} w-32 shrink-0`}
                  value={a.alias}
                  placeholder="alias"
                  onChange={(e) => setAttach(i, { alias: e.target.value })}
                />
                <input
                  className={inputCls}
                  value={a.path}
                  placeholder="C:\path\to\other.db"
                  onChange={(e) => setAttach(i, { path: e.target.value })}
                />
                <button
                  className={btn}
                  onClick={async () => {
                    const p = await pickFile([{ name: "SQLite", extensions: ["db", "sqlite", "sqlite3", "db3"] }]);
                    if (p) setAttach(i, { path: p });
                  }}
                >
                  …
                </button>
                <button
                  className={btn}
                  title="Remove"
                  onClick={() => set({ sqlite_attach: attach.filter((_, j) => j !== i) })}
                >
                  ✕
                </button>
              </div>
            ))}
            <button
              className={btn}
              onClick={() => set({ sqlite_attach: [...attach, { alias: "", path: "" }] })}
            >
              + Attach a database
            </button>
          </div>
        </Field>
      )}

      {isSql && (
        <Field label="Startup script (runs on every new connection, e.g. SET time_zone = '+00:00';)">
          <textarea
            className={`${inputCls} h-24 font-mono text-xs`}
            value={profile.startup_sql}
            spellCheck={false}
            onChange={(e) => set({ startup_sql: e.target.value })}
          />
        </Field>
      )}

      <div className="grid grid-cols-2 gap-2">
        {supportsQueryTimeout(profile.engine) && (
          <Field label="Query timeout (seconds, 0 = none)">
            <input
              className={inputCls}
              type="number"
              min={0}
              value={profile.query_timeout_secs}
              onChange={(e) => set({ query_timeout_secs: Math.max(0, Number(e.target.value) || 0) })}
            />
          </Field>
        )}
        <Field label="Keep-alive ping (seconds, 0 = off)">
          <input
            className={inputCls}
            type="number"
            min={0}
            value={profile.ping_secs}
            onChange={(e) => set({ ping_secs: Math.max(0, Number(e.target.value) || 0) })}
          />
        </Field>
      </div>

      {profile.engine !== "sqlite" && (
        <Field label="Hidden databases (patterns with * and ?, separated by commas or lines)">
          <textarea
            className={`${inputCls} h-16 font-mono text-xs`}
            value={profile.hidden_databases}
            placeholder="information_schema, performance_schema, tmp_*"
            spellCheck={false}
            onChange={(e) => set({ hidden_databases: e.target.value })}
          />
        </Field>
      )}

      {supportsQueryTimeout(profile.engine) && (
        <p className="mb-2 text-[11px] text-zinc-500">
          The query timeout is set per connection (MySQL max_execution_time, MariaDB
          max_statement_time, PostgreSQL statement_timeout). MySQL applies it to SELECT only.
        </p>
      )}
      {problems.length > 0 && (
        <div className="mb-2 rounded bg-red-950/60 px-2 py-1.5 text-[11px] text-red-300">
          {problems.map((p) => (
            <div key={p}>{p}</div>
          ))}
        </div>
      )}
    </>
  );
}
