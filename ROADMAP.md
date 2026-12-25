# Roadmap

**English** · [Tiếng Việt](ROADMAP.vi.md) · [日本語](ROADMAP.ja.md)

This roadmap gives a product‑level view of Database Companion: what has shipped, and what is under consideration next. For the full technical design and architecture, see [PLAN.md](PLAN.md); for a detailed version history, see [CHANGELOG.md](CHANGELOG.md).

---

## Shipped

### ✅ v0.8.0 — Core (beta)
The foundation: a working multi‑engine client.

- Five engines: MySQL/MariaDB, PostgreSQL, SQLite, MongoDB, Redis.
- Connection manager with secure credential storage (Windows Credential Manager) and connection testing.
- Schema tree, dialect‑aware SQL editor (autocomplete, multiple tabs), and a canvas result grid with backend cursor pagination.
- Safe inline row editing with SQL preview inside a transaction.
- MongoDB browsing (`find`/`aggregate`/document editing) and Redis `SCAN` browser with typed editors, TTL, and a raw console.
- Export (CSV/JSON/SQL) and CSV import; table designer; ERD; query history; filter bar; health ping; window‑state persistence; NSIS/MSI installer.

### ✅ v0.9.0 — Power features (beta)
Bringing the tool up to par with established clients.

- Grid & editor power‑ups: header sort, per‑column filters, `COUNT(*)`, copy as CSV/TSV/JSON/SQL, rich cell inspector (hex/image/full value), find‑in‑results, find & replace, Format SQL, save `.sql`, snippets.
- SSH tunneling and per‑engine SSL/TLS.
- Full database objects: views, procedures, functions, triggers, events — with definition viewing/editing and table operations (rename/truncate/drop/duplicate).
- Multiple result sets, EXPLAIN, and server monitoring (process list/kill, variables/status, maintenance).
- Dump/restore, same‑engine data transfer, and Excel (`.xlsx`) export.

### ✅ v1.0.0 — First stable release
Polish, safety, and the advanced feature set.

- Settings dialog, workspace restore with inline reconnect, and light/dark themes.
- Command palette (`Ctrl+K`) and favorites.
- Structure Sync (schema diff + apply) and user management (users/roles + grants).
- Cross‑engine data transfer with type mapping, and data compare.
- Inline result charts (bar/line/pie).
- Scheduled backup.
- AI SQL — generate, explain, and optimize queries with Anthropic Claude or Google Gemini (bring your own key).
- Reliability: correct handling of large (>4 KB) values in export/dump/transfer; continuous integration workflow.

### ✅ v1.1.0 — Profiling, plugins & teams
The post‑1.0 roadmap, delivered.

- **Query profiling** — a visual plan viewer with per‑step cost heat bars, measured timings via `ANALYZE`, and a flag when the planner's row estimate is off by more than 10×.
- **More visualizations** — eight chart types with multi‑series selection, plus dashboards of several charts over one result set.
- **Richer AI** — schema‑aware prompts and an iterative chat that refines a query over several turns, with one‑click run.
- **Extensibility** — a declarative plugin API (snippets, context‑menu commands, column formatters) with no executable code.
- **Team features** — shareable connection bundles without secrets, and workspace export/import.
- **Auto‑update** — in‑app updates via `tauri-plugin-updater` (needs a signing key and release endpoint; see `docs/UPDATES.md`).
- **Cross‑platform builds** — CI and release workflows for Windows, macOS (Intel + Apple Silicon) and Linux, with the native credential store on each.

### ✅ v1.2.0 — HeidiSQL catch‑up
Closing the gaps with HeidiSQL in the features used every day.

- **Grid & data editing** — quick filters from a cell, foreign‑key navigation and lookup, ENUM/SET and date/time editors, load/save BLOBs from files, multi‑column sort, hidden columns, duplicate a row without its keys.
- **SQL execution** — a log of every statement the app sends, MySQL `DELIMITER` support, run the statement under the cursor, run routines with parameters, create‑object templates.
- **Database‑wide tools** — find text in every table, generate test data, bulk table edits, object sizes.
- **Export & dump** — HTML / Markdown / XML / JSON Lines and more SQL variants; richer dump options; smarter CSV import.
- **Connections & admin** — connection folders, startup scripts, query timeouts, keep‑alive, hidden databases, SSL client certificates, editing server variables, FLUSH, user passwords, SQLite ATTACH.
- **In‑app updates** — switched on, with signed releases published on GitHub.

### ✅ v1.3.0 — Complete designer, user rights & object forms
The second round of HeidiSQL catch‑up.

- **Table designer** — every column, index, foreign‑key, CHECK and table attribute, none lost when a table changes.
- **User rights** — per server, database, table and column, plus roles, limits and account copies.
- **Stop a running query** on the server.
- **Database objects** — forms for views, routines, triggers and events; copy a table with a choice of parts and rows; maintain many tables at once.
- **Data** — CSV import that skips or overwrites existing rows, one row per file into a BLOB column, generated SQL statements and cell values.
- **Workspace** — tab renaming and bulk closing, code folding, custom shortcuts, the SQL log on disk.

### ✅ v1.4.0 — Editable results, parameters & safer time zones
The third round of HeidiSQL catch‑up.

- **Query results** can be edited when they come from one table with its primary key.
- **Query tabs** — `:name` parameters, and an option to go on after an error.
- **Grid** — paste from a spreadsheet; each table remembers its filter, sort order and hidden columns.
- **Schema tree** — drop views, routines, triggers, events, databases, schemas and several tables at once.
- **MySQL time zones** — connections follow the server; dumps and transfers keep the same moment between servers.

### ✅ v1.5.0 — Update notice

- **Update notice** — a daily check that announces a new version in the status bar, and never installs it on its own.

### ✅ v1.6.0 — Safer work on production *(current)*

- **Read‑only connections** — refused by the app and by the server.
- **Environment labels** — Production, Staging, Development; dangerous statements on production ask for the database name.
- **Warning** for UPDATE and DELETE without WHERE.
- **Manual commit** — a query tab can keep its changes in a transaction until Commit or Rollback.
- **Plan comparison** — two query plans side by side, to see what an index actually changed.
- **AI keys** kept in the system's credential store.

---

## Planned / under consideration

These are directions we are exploring, not commitments. Priorities may shift based on feedback.

- **More engines** — Oracle.
- **Richer plugins** — contributing panels and export formats, not just SQL and formatting.
- **Workspace sync over a server** — today's sharing is file‑based; a hosted option could keep a team in step automatically.

Have a request? Please open an issue.
