# Database Companion

**English** · [Tiếng Việt](README.vi.md) · [日本語](README.ja.md)

> A fast, native desktop client for managing relational, document, and key‑value databases — built with **Tauri 2** (Rust) and **React 19**.

![Platform](https://img.shields.io/badge/platform-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-blue)
![Engines](https://img.shields.io/badge/engines-MySQL%20%C2%B7%20PostgreSQL%20%C2%B7%20SQLite%20%C2%B7%20MongoDB%20%C2%B7%20Redis-informational)
![Version](https://img.shields.io/badge/version-1.6.0-success)
![Stack](https://img.shields.io/badge/Tauri%202%20%C2%B7%20Rust%20%C2%B7%20React%2019-orange)

---

## Overview

**Database Companion** is a Navicat‑class database management tool for developers and DBAs. It provides a single, consistent workspace to browse schemas, write and run queries, edit data safely, design tables, and move data — across five engines and three data paradigms (relational, document, and key‑value).

Built on **Tauri 2**, it ships as a small native desktop application for Windows, macOS and Linux: it uses the system WebView instead of bundling a browser, so it starts fast and stays light on memory compared with Electron‑based tools, while the Rust core handles connections, streaming, and heavy data work off the UI thread.

**Supported engines:** MySQL / MariaDB · PostgreSQL · SQLite · MongoDB · Redis.

> **Safety first.** Every data mutation — inline cell edits, DDL, structure sync, table operations — is shown as a **preview of the exact statement** before it runs, and SQL edits execute inside a transaction. Credentials never touch a config file; they live in the OS credential store (Windows Credential Manager, macOS Keychain, or the Linux Secret Service).

---

## Feature highlights

### Connections & security
- **Connection manager** — create, edit, duplicate, delete, and test connection profiles, each with an optional color/tag.
- **Secure credentials** — passwords are stored in the **OS credential store** (via `keyring`: Windows Credential Manager, macOS Keychain, Linux Secret Service), never written to disk in plaintext. A per‑profile *"don't save password / ask each time"* option is available.
- **SSH tunneling** — connect through a bastion host using a pure‑Rust SSH implementation (`russh`), with password or private‑key authentication and trust‑on‑first‑use host‑key pinning (SHA‑256).
- **Read‑only connections** — refuse everything that writes, in the app and on the server.
- **Environment labels** — Production, Staging or Development on the tree, tabs and status bar; on production, dangerous statements ask for the database name.
- **SSL/TLS** per engine — `disabled` / `preferred` / `required` / `verify‑ca` modes with an optional CA certificate, and a client certificate for MySQL/MariaDB and PostgreSQL.
- **Connection settings** — folders in the connection tree, a startup script run on every new connection, query timeout, keep‑alive ping interval, databases hidden by pattern, and SQLite databases attached with `ATTACH`.
- **Server admin** — edit server variables (`SET GLOBAL` / `PERSIST`, `ALTER SYSTEM`), `FLUSH`, create users and change passwords without the password reaching the log, connection info and statistics.
- **Health monitoring** — connections are pinged automatically (~30 s); a dropped server is reflected immediately in the status indicator with the underlying error.

### Schema browsing
- **Object tree** — databases/schemas → tables, views, procedures, functions, triggers, events (grouped into folders), with lazy loading and a search box.
- **Introspection per engine** — `information_schema`/`pg_catalog`, SQLite `pragma`, MongoDB `listCollections` (with sampled/inferred fields), and Redis `SCAN` (never `KEYS *`), with Redis keys grouped by the `:` separator.
- **Drop from the tree** — views, routines, triggers, events, databases, schemas, or several tables at once, with the SQL shown first.
- **Table info** — row count, size, engine, collation, and other metadata at a glance.

### SQL editor
- **CodeMirror 6** — dialect‑aware syntax highlighting, schema‑driven autocomplete, and multiple tabs per connection.
- **Run selection or full script** (`Ctrl+Enter`), or just the **statement under the cursor** (`Ctrl+Shift+Enter`), with a statement splitter that respects each dialect — including MySQL's `DELIMITER` command for procedure and trigger bodies.
- **SQL log** — a panel listing every statement the app sends (time, duration, rows, errors); filter it, save it as a `.sql` script, or reopen an entry in a query tab.
- **Multiple result sets** — a script's statements each return a result; browse them across `Result 1…N · Messages` sub‑tabs.
- **Stop** — ends a running query on the server.
- **EXPLAIN** — one click wraps the current statement in the engine‑appropriate plan command.
- **Query profiling** — **Profile** opens a visual plan tree: a heat bar per step showing its own share of the plan's cost, measured timings via `ANALYZE` on PostgreSQL and MySQL/MariaDB, and a flag when the planner's row estimate is off by more than 10×. Keep a plan and compare it with a later one, side by side, to see what an index changed.
- **Query parameters** — write `:name` and fill in the value when the query runs.
- **Manual commit** — a query tab can keep its changes in one transaction until *Commit* or *Rollback*.
- **Warning before UPDATE or DELETE without WHERE.**
- **Go on after an error** — optionally run the rest of a script and list what failed.
- **Productivity** — find & replace, **Format SQL** (`sql-formatter`), save to `.sql` (`Ctrl+S`), and reusable snippets.

### Result grid
- **Canvas‑rendered grid** (`glide-data-grid`) that stays smooth across hundreds of thousands of rows.
- **Backend cursor pagination** — the first page returns immediately; scrolling near the end streams the next batch. Cursors live in the Rust core, so large result sets never overwhelm the UI.
- **Sort & filter** — click a header to sort, **Shift+click** to add more sort keys; per‑column filters, a total‑row `COUNT(*)`, and **quick filters** from any cell (`=`, `≠`, `>`, `<`, contains, starts/ends with, `IS [NOT] NULL`, `IN` from a pasted list).
- **Remembered views** — each table keeps its filter, sort order and hidden columns.
- **Hide columns** from the header menu, and **follow a foreign key** from a cell to the referenced row.
- **Copy** any selection as CSV / TSV / JSON / SQL `INSERT`, with cell/row context menus (Set NULL, duplicate, delete).
- **Cell inspector** for long text, JSON, and binary values — including a hex view, image detection, a *"load full value"* action for truncated cells, and **save to file**.
- **Inline charts** — visualize a result set as a bar, horizontal bar, stacked bar, line, area, scatter, pie, or donut chart, with **multi‑series** selection, without leaving the results view.
- **Dashboards** — arrange several charts over the same result set; saved per tab and restored with the workspace.

### Safe data editing
- **Editable query results** — the result of a `SELECT` from one table with its primary key can be edited too.
- **Paste from a spreadsheet** — a block of cells fills the grid from the selected cell, adding rows as needed.
- **Inline editing** of cells, plus insert/delete rows — every change is buffered and shown as a **SQL preview** before running inside a transaction.
- **Primary‑key aware** — the driver generates parameterized `UPDATE … WHERE pk = ?` statements; tables without a key are read‑only (SQLite falls back to `rowid`).
- **Typed editors** — dropdowns for ENUM, checklists for SET, date/time pickers, and a searchable **foreign‑key lookup**; **load a file** into a BLOB/text cell; **duplicate a row** with or without its keys.

### MongoDB & Redis
- **MongoDB** — browse collections, run `find`/`aggregate` with Extended JSON, edit documents (`replaceOne`), and insert/delete.
- **Redis** — `SCAN`‑based key browser with pattern filtering, type‑aware viewers/editors (string / hash / list / set / zset / stream), a TTL editor, and a raw command console.

### Data movement
- **Export** result sets or tables to **CSV / JSON / JSON Lines / HTML / Markdown / XML / SQL / Excel (`.xlsx`)** — streamed directly in Rust with progress reporting and cancellation, so millions of rows never pass through the UI bridge. SQL can be written as extended `INSERT`, `INSERT IGNORE`, `REPLACE` / upsert, `UPDATE` or `DELETE` + `INSERT`; text formats can also go straight to the clipboard.
- **Import CSV** — detects the separator and encoding (UTF‑8/16, Windows‑125x, Shift_JIS, GBK…), maps columns from the header with a preview, and loads fast with PostgreSQL `COPY` or multi‑row INSERTs. It can empty the table first and skip or overwrite rows whose key exists.
- **Run SQL file** — execute a `.sql` file statement‑by‑statement with progress and an optional stop‑on‑error.
- **Dump & restore** — dump a database (structure and/or data; tables, views, routines, events, triggers) to a `.sql` file, a gzip `.sql.gz` or one file per object, with DROP / IF NOT EXISTS, transaction, foreign‑key and DEFINER options; restore runs the script on one connection.
- **Data transfer** — copy tables between connections, including **cross‑engine** transfer with automatic type mapping.
- **Scheduled backup** — recurring in‑app dump jobs that run while the application is open.

### Schema tools
- **Table designer** — manage columns, indexes, foreign keys, CHECK constraints and table options with every attribute kept; DDL is generated per dialect (SQLite emits a full rebuild script when required) and always previewed before running.
- **ERD** — auto‑laid‑out entity‑relationship diagrams (React Flow + `elkjs`); double‑click a table to open the designer, and export to PNG.
- **Database objects** — edit views, procedures, functions, triggers and events (in a form on MySQL/MariaDB); rename, truncate and drop tables, or **copy a table** with a choice of parts and rows — all previewed first.
- **Routines & templates** — run a procedure or function with a parameter form; start a new view, procedure, function, trigger or event from a template; **create a database** with its character set/collation (MySQL) or encoding/template (PostgreSQL).
- **Structure Sync** — diff two same‑engine schemas (missing / extra / different objects) and apply the generated, editable script to the target with a two‑step confirmation.
- **User management** — edit rights per server, database, table and column, role membership and account limits; copy, create or drop accounts, with the statements previewed.
- **Database‑wide tools** — **find text** in every table, **generate test data** that respects types and foreign keys, **bulk table edits** (move, AUTO_INCREMENT, engine, charset), and **object sizes** in the tree plus a sortable overview.
- **Maintenance** — run engine‑appropriate `ANALYZE` / `OPTIMIZE` / `VACUUM` / `REINDEX` on one table or many at once.
- **Server monitor** — live process list with the ability to kill a query, plus server variables and status.

### Productivity & workspace
- **Command palette** (`Ctrl+K`) — jump to any table, tab, or connection, and trigger actions.
- **Favorites** — pin frequently used tables, views, and collections.
- **Query history** — stored locally in SQLite; searchable, double‑click to re‑run.
- **Workspace restore** — open tabs are remembered between sessions; tabs that need a live connection offer an inline reconnect.
- **AI SQL** *(bring your own key)* — generate SQL from natural language, explain or optimize a query, or hold an **iterative chat** that refines a query over several turns and runs it in one click. Every call is schema‑aware (tables, columns, current namespace, and the shape of your last result). Uses **Anthropic Claude** (default `claude-opus-4-8`) or **Google Gemini** (default `gemini-2.5-flash`); provider, model, and API key are configured in Settings; the key is kept in the OS credential store.
- **Plugins** — declarative JSON manifests add SQL snippets, context‑menu commands, and column formatters, with no executable code. See [docs/PLUGINS.md](docs/PLUGINS.md).
- **Team sharing** — export connection configurations without their secrets, and move a whole workspace (tabs, favorites, snippets, schedules, dashboards) between machines.
- **In‑app updates** — a daily check announces new versions in the status bar (can be turned off); download and install signed releases from Settings → Updates. See [docs/UPDATES.md](docs/UPDATES.md).
- **Light & dark themes**, adjustable batch size / row limits / editor font, and per‑profile connection colors.
- **Keyboard shortcuts** — `Ctrl+Enter` run · `Ctrl+Shift+Enter` run current statement · `Ctrl+T` new query tab · `Ctrl+W` close tab · `Ctrl+K` command palette · `Ctrl+F` find in results · `Ctrl+S` save `.sql` · `Delete` on the grid: set NULL (cell) / mark for deletion (row). Most can be changed in Settings → Shortcuts.
- **Window state** is remembered across launches.

---

## Supported databases

| Engine | Notes |
|---|---|
| **MySQL / MariaDB** | Full SQL, editing, DDL, ERD; SSL modes; server monitoring & maintenance |
| **PostgreSQL** | Adds a schema layer in the tree; full SQL, editing, DDL, ERD |
| **SQLite** | File‑based, no server; DDL via table‑rebuild where ALTER is limited |
| **MongoDB** | Collection browsing, `find`/`aggregate`, document editing (Extended JSON) |
| **Redis** | `SCAN` key browser, typed viewers/editors, TTL, raw command console |

> Primary development and manual testing happen on **Windows 11**. macOS and Linux are built and gated by CI on every push.

---

## Screenshots

> _TODO: add screenshots (connection manager, SQL editor + grid, ERD, structure sync) before publishing._

---

## Installation

Download an installer from the Releases page, or build it yourself (see [Build](#build)):

| Platform | Formats |
|---|---|
| **Windows** | NSIS `*.exe`, MSI `*.msi` |
| **macOS** | `*.dmg` (Intel and Apple Silicon) |
| **Linux** | `*.AppImage`, `*.deb` |

Windows 11 already includes the **WebView2** runtime required to run the app; on Linux you need `libwebkit2gtk-4.1`.

Once installed, **Settings → Updates** checks for new signed releases and installs them in place — see [docs/UPDATES.md](docs/UPDATES.md) to enable that for your own builds.

---

## Development

**Prerequisites:** Node.js ≥ 20.19, Rust (stable), and a system WebView — WebView2 on Windows (preinstalled on Windows 11), WebKit on macOS, `libwebkit2gtk-4.1-dev` on Linux.

```bash
npm install --legacy-peer-deps   # glide-data-grid doesn't yet declare a React 19 peer
npm run tauri dev                # run in dev (Vite + Cargo)
```

**Checks:**

```bash
npm run check                    # tsc --noEmit
npm test                         # vitest (frontend unit tests)
npm run clippy                   # cargo clippy -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

> Low on RAM? Add `-j 2` to Cargo to avoid out‑of‑memory during parallel builds.

**Testing against real databases:**

```bash
docker run -d -p 3306:3306 -e MYSQL_ROOT_PASSWORD=root mysql:8
docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:16
docker run -d -p 27017:27017 mongo:7
docker run -d -p 6379:6379 redis:7
```

SQLite needs no server — create a connection pointing at any `.db` file (a new file will be created if it doesn't exist).

---

## Build

```bash
npm run tauri build
```

Output lands in `src-tauri/target/release/bundle/` — `nsis/*.exe` and `msi/*.msi` on Windows, `dmg/*.dmg` on macOS, `appimage/*.AppImage` and `deb/*.deb` on Linux. The release profile enables **LTO + strip** to reduce binary size.

Pushing a `v*` tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml), which builds every platform and attaches the updater manifest to a draft GitHub release.

---

## Architecture

A single Rust trait, `Connection`, unifies the three data paradigms (relational / document / key‑value) through **navigation + execution + capabilities** — without forcing everything into SQL. `DbValue` is a tagged wire format shared by every engine so the grid renders each type correctly without lossy stringification. A session registry keeps result cursors open in the backend for pagination, and secrets are stored separately from profiles.

```
src/            React frontend (Zustand stores, components by domain)
src-tauri/src/
  core/         Connection trait, DbValue, QueryInput/Result, SessionRegistry, tunnel
  drivers/      sqlite | mysql | postgres | mongo | redis + shared SQL exec engine
  storage/      profiles.json, keyring, history.db, plugin manifests
  commands/     thin #[tauri::command] handlers, one file per domain
```

See [PLAN.md](PLAN.md) for the full technical design and rationale.

---

## Roadmap & changelog

- **[ROADMAP.md](ROADMAP.md)** — shipped milestones and what's under consideration next.
- **[CHANGELOG.md](CHANGELOG.md)** — version history (v0.8.0 → v0.9.0 → v1.0.0 → v1.1.0 → v1.2.0 → v1.3.0 → v1.4.0 → v1.5.0 → v1.5.1 → v1.6.0).
- **[docs/PLUGINS.md](docs/PLUGINS.md)** — writing a plugin manifest.
- **[docs/UPDATES.md](docs/UPDATES.md)** — enabling in‑app updates for your own builds.

---

## Security

- Passwords and SSH secrets are stored in the **OS credential store**, never in `profiles.json`. Exported connection bundles carry configuration only — no password, passphrase, or pinned host key.
- SSH host keys use **trust‑on‑first‑use** with SHA‑256 pinning; a changed key is surfaced, never silently accepted.
- AI provider API keys are kept in the **OS credential store**, are added to requests by the backend, and are sent solely to the provider you select.
- All mutations are **previewed before execution** and SQL edits run in a transaction.
- Plugins are **data, not code** — a manifest may declare SQL and formatting rules, and nothing else.
- Updates install only when the release's **minisign signature** matches the public key compiled into the build.

---

## License

Licensed under either of

- **Apache License, Version 2.0** ([LICENSE-APACHE](LICENSE-APACHE) or <https://www.apache.org/licenses/LICENSE-2.0>)
- **MIT License** ([LICENSE-MIT](LICENSE-MIT) or <https://opensource.org/licenses/MIT>)

at your option.

### Contribution

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in this work by you, as defined in the Apache‑2.0 license, shall be dual licensed as above, without any additional terms or conditions.
