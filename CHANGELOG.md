# Changelog

**English** · [Tiếng Việt](CHANGELOG.vi.md) · [日本語](CHANGELOG.ja.md)

All notable changes to Database Companion are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project adheres to [Semantic Versioning](https://semver.org/).

---

## [1.6.0] — 2026-12-25

Safer work on production: read‑only connections, environment labels, questions before dangerous statements, and manual commit.

### Added
- **Read‑only connections** — an option in the connection settings that refuses everything that writes: the editor, the grid, the designer, imports, restores, sync, MongoDB and Redis. MySQL/MariaDB, PostgreSQL and SQLite are also told to refuse writes themselves. Procedures cannot be called, because they may change data. It guards against mistakes; for a real lock, use an account without write rights.
- **Environment labels** — mark a connection as Production, Staging or Development. The label shows in the tree, on tabs and in the status bar.
- **Typed confirmation on production** — DROP, TRUNCATE, `ALTER … DROP`, updates and deletes without WHERE, SQL files, and Redis commands such as `FLUSHALL` ask for the database name before they run.
- **Warning for UPDATE and DELETE without WHERE** on every connection.
- **Manual commit** — an option of each query tab (*Options → Manual commit*). Runs stay in one transaction until you press *Commit* or *Rollback*; closing the tab, disconnecting or quitting asks first. MySQL commits by itself around statements such as CREATE and DROP, and the tab says so when it happens.
- **Compare query plans** — in the plan viewer, *Keep to compare* puts a plan aside. Add an index or change the query, re‑run, and both plans stand side by side: which steps changed, which index is used now, and how cost and time moved.

### Changed
- **AI keys moved to the credential store** of your system, where passwords already are. Before, they were kept unencrypted in the app's local settings. Existing keys move by themselves at the first start; the app no longer shows a saved key, only lets you replace or remove it.
- Saving a connection with a different read‑only setting disconnects it, so the open connection never works in the old mode.

### Fixed
- **A `BEGIN` without `COMMIT` in a query tab stayed open on a shared connection**, and could hold back or swallow later changes made anywhere in the app. It is now rolled back at the end of the run, with a message.
- **Questions before deleting, discarding or closing never appeared**, and the action went ahead at once, for example when deleting a connection or clearing the history. The app now asks in its own dialog and waits for the answer.
- **An error could go unseen after a successful INSERT, UPDATE or DELETE**: when the next run in the tab failed, *Messages* still showed the success of the run before. The error now comes first.
- **The plan viewer left steps out**: on MariaDB only the last table of a join and no subqueries, on MySQL 8 with ANALYZE every filter and most index lookups. MySQL costs were missing as well.
- **ANALYZE in the plan viewer failed on MariaDB**, which has its own command for it.
- With ANALYZE, the bars of the plan viewer now show measured time as described, not estimated cost.
- Light theme: amber, green and blue text was too pale to read.

---

## [1.5.1] — 2026-12-24

Queries work again on MySQL-compatible servers that v1.3.0 to v1.5.0 could not read from.

### Fixed
- **Every query and table failed on some MySQL‑compatible servers** with *mismatched types; Rust type `u64` … is not compatible with SQL type `BIGINT`*. These servers send the connection id, which *Stop* needs, as a signed number, and the app accepted only an unsigned one.
- **MySQL 8: the schema tree and table structure could not be loaded** when the server sends object names and column types as binary values.
- The estimated rows, sizes and next AUTO_INCREMENT value in the table information were left empty when the server sends them as unsigned numbers.

---

## [1.5.0] — 2026-12-24

The app now tells you when a new version is out.

### Added
- **Update notice** — once a day the app looks for a new version and shows it in the status bar; click the notice to read the release notes and install. Nothing is installed on its own. The check asks GitHub for the latest release, and can be turned off in Settings → Updates.

---

## [1.4.0] — 2026-12-24

Edit data right in a query result, drop objects from the tree, paste from a spreadsheet, and use parameters in queries. MySQL and MariaDB connections now use the server's time zone.

### Added
- **Edit query results** — the result of a plain `SELECT` from one table can be edited like the table itself, with the same SQL preview, when it includes the whole primary key. Other results stay read‑only and say why.
- **Drop objects from the tree** — views, procedures, functions, triggers, events, databases and schemas, and several tables at once (drop or empty). The SQL is shown first; dropping a database or schema also asks for its name.
- **Paste a block of cells** from Excel or another spreadsheet into the grid. Rows past the end become new rows, and nothing is saved until you apply the changes.
- **Query parameters** — write `:name` in a query and fill in the value when it runs, with a preview of what goes into the SQL.
- **Table views are remembered** — filter, sort order and hidden columns come back when the table is opened again, with a notice when a saved filter is active.
- **Go on after an error** — an option in query tabs that runs the remaining statements of a script and lists the failures in *Messages*.

### Changed
- **Dumps, data transfer, data compare and structure sync work in UTC**, so a `TIMESTAMP` stays the same moment between servers in different time zones. Dump files set the time zone themselves, as mysqldump does. Dumps made by earlier versions are recognised and restored as UTC.
- Exports from a grid or a query (CSV, Excel, SQL…) hold `TIMESTAMP` values in the server's time zone, as shown. To move data to a server in another time zone, use a dump or data transfer.

### Fixed
- **`NOW()` and `TIMESTAMP` columns follow the server's time zone** on MySQL/MariaDB. The app used to set every connection to UTC, so `NOW()` written into a `DATETIME` column was off by the server's offset. A `SET time_zone` in the startup script still wins, and is no longer needed just to undo this.
- **`TIMESTAMP` values are written without an offset.** MariaDB in strict mode refused the old form (`2026-01-01T00:00:00+00:00`), so editing, restoring or transferring such a column could fail.
- Dumps of a MySQL/MariaDB database with scheduled events contained the SQL mode instead of the event, and the definition of an event could not be opened. Events now also keep their own time zone.

---

## [1.3.0] — 2026-12-24

A complete table designer and user rights, forms for views and routines, and a way to stop a running query. It also fixes table changes that silently lost column attributes.

### Added
- **Stop a running query** — *■ Stop* in query, table and search tabs ends the query on the server, not just in the window. A row count that takes longer than five seconds is now ended on the server too.
- **Complete table designer** — comments, character set and collation, `ON UPDATE`, generated columns, column order, primary-key order, index types and prefix lengths, foreign keys into another database or schema, CHECK constraints, and table options (engine, charset, comment, AUTO_INCREMENT, row format). Parts of a table the designer cannot represent are listed.
- **User rights** — *User management* edits rights per server, database/schema, table and column, role membership, account limits and attributes, and can copy or drop an account. The GRANT/REVOKE statements are shown before they run.
- **Edit views, routines, triggers and events** — MySQL/MariaDB objects open in a form (definer, parameters, security, schedule…), also for new ones. They keep the SQL mode and time zone they were created with; where MySQL has to drop an object to change it, the old version is put back if creating the new one fails. PostgreSQL and SQLite definitions are edited as text and applied in one transaction.
- **Copy table…** replaces *Duplicate…*: choose indexes, foreign keys, CHECK constraints, rows (with a WHERE condition) and the target database or schema. The statements are shown first, and copying rows can be stopped.
- **CSV import** — empty the table first, and choose what happens to a row whose key already exists: stop, keep the existing row, or overwrite it.
- **Maintain tables…** — run ANALYZE, OPTIMIZE, CHECK, REPAIR, VACUUM or REINDEX over many tables with a result per table.
- **Insert files…** — one new row per file into a binary column, with the file name in another column if you like.
- **Generate SQL** — right-click a table for a SELECT, INSERT, UPDATE or DELETE with its columns filled in.
- **Insert value** — right-click cells to write the current date and time, a date, a time, a UUID or a Unix timestamp.
- **Tabs** — rename (double-click), close others, to the left, to the right or all.
- **SQL editor** — code folding and optional line wrapping.
- **Keyboard shortcuts** can be changed or switched off in Settings → *Shortcuts*; Ctrl+PageUp / Ctrl+PageDown switch tabs.
- **SQL log to a file** — off by default; one file per day, kept for as many days as you choose. Passwords in account statements are masked, other values are not.

### Fixed
- **Changing a table no longer loses attributes.** On MySQL/MariaDB, editing a column in the designer dropped its comment, character set, collation, `ON UPDATE` and generated expression; SQLite rebuilds dropped CHECK constraints, triggers and more; *Structure Sync* did not notice such differences.
- MySQL/MariaDB connections no longer change the server's SQL mode: `||` means what the server says it means, and routines created from the app no longer keep a different mode.
- Opening a MySQL routine whose text the account may not read showed its SQL mode instead of its definition; it now says so.
- Data transfer and dumps keep identity values, binary columns and generated columns intact.

### Changed
- The context menus of the schema tree group *New object*, *Generate SQL* and *Maintain*.
- Statements longer than 100,000 characters are cut in the SQL log.

---

## [1.2.0] — 2026-12-24

Grid, data-editing, query-workflow, connection and server-admin features that HeidiSQL users rely on daily (roadmap M6, parts 1–5).

### Added
- **Quick filters** — right-click a cell in a table tab → *Quick filter* to add `= value`, `≠`, `>`, `<`, *contains*, *starts with*, *ends with*, `IS NULL` or `IS NOT NULL` to the WHERE box; *Filter by typed value / list…* also builds `IN (…)` from a pasted list. LIKE wildcards in the value are escaped, so `50%` matches literally. A ✕ next to the WHERE box clears it.
- **Follow a foreign key** — *Go to referenced row* opens the referenced table filtered to the parent row (composite keys and keys into another database/schema included).
- **Typed cell editors** — ENUM columns get a dropdown and SET columns a checklist (MySQL/MariaDB, and PostgreSQL enum types); DATE / DATETIME / TIMESTAMP / TIME columns get date and time pickers with *Now*; single-column foreign keys get a searchable lookup of the referenced table showing a label column. Every editor can also write NULL. Date edits keep the value's own format and time-zone offset.
- **Binary values** — *Load file into cell…* reads a file into a BLOB (up to 16 MB) or text column; the cell inspector's *Save to file…* writes the full value out (fetching it first when only a preview is loaded). Complete binary values can now be written in row edits; a clipped preview is still refused.
- **Multi-column sort** — Shift+click a header to add it as the next sort key (numbered ▲1 ▼2); the header menu offers sort, *then by*, remove and clear.
- **Hide columns** — right-click a header → *Hide column*; a badge shows how many are hidden and restores them.
- **Duplicate row without keys** — copies a row but leaves primary-key and auto-numbered columns to the database. Both duplicate actions now skip generated columns and SQLite's `rowid`.
- **SQL log** — a panel (status bar *SQL log*, or the command palette) lists every statement the app sends: time, duration, rows and errors. Filter it, show errors only, copy or save it as a `.sql` script, or open an entry in a query tab. It lives in memory only and keeps the last 1000 entries.
- **`DELIMITER` in scripts** — MySQL/MariaDB scripts can switch the statement terminator (`DELIMITER $$` … `DELIMITER ;`) to create procedures, functions, triggers and events whose bodies contain `;`, both in the query tab and in *Run SQL file*.
- **Run current statement** — *Run current* (Ctrl+Shift+Enter) runs only the statement under the cursor; a statement written under a custom DELIMITER runs whole.
- **Run routine…** — right-click a procedure or function (MySQL/MariaDB, PostgreSQL) to fill in its parameters and open the call in a query tab, with OUT parameters read back through session variables on MySQL. Overloaded PostgreSQL functions let you pick the signature.
- **New object templates** — right-click a database/schema → *New view / procedure / function / trigger / event…* opens a ready-to-edit CREATE statement in a query tab.
- **Create database…** — on MySQL/MariaDB with the server's character sets and collations, on PostgreSQL with encoding, template and LC_COLLATE; the statement is shown before it runs.
- **Find text** — right-click a database/schema → *Find text…* searches every table (optionally views and non-text columns) for a value: contains, starts with or exact, case-sensitive or not. Results arrive table by table with a match count, the search can be stopped, and *Show rows* opens the table filtered to the matching rows.
- **Generate data** — right-click a table → *Generate data…* inserts test rows: a generator per column type (numbers, decimals, dates, text within the column length, ENUM/SET values, UUID, JSON, binary), a NULL percentage, foreign keys pointing at existing rows, unique columns kept unique, and auto-numbered/generated columns left to the database. Rows go in batches of 100 with a preview first, and can be stopped.
- **Bulk table edit** — select several tables and move them to another database (PostgreSQL: schema), reset AUTO_INCREMENT, change the storage engine, or change/convert the character set and collation (MySQL/MariaDB); the statements are previewed before they run.
- **Object sizes** — the schema tree shows each table's size (data + indexes) and each database's total; *Overview & sizes* lists every table and view with estimated rows, data, index and free space, engine, collation and last update, sortable and with totals.
- **More export formats** — HTML, Markdown and XML tables and JSON Lines, plus SQL written as `INSERT IGNORE`, `REPLACE` (SQLite `INSERT OR …`, PostgreSQL `ON CONFLICT`), `UPDATE … WHERE key` or `DELETE` + `INSERT`. Extended INSERTs take a rows-per-statement setting, CSV a separator and header choice, and every text format can go to the clipboard instead of a file (up to 20 MB).
- **Dump options** — choose tables, views, routines, events and triggers; `DROP … IF EXISTS` or `CREATE TABLE IF NOT EXISTS`; rows per INSERT (each statement kept under 1 MB); wrap in a transaction; disable foreign-key checks (MySQL/MariaDB, SQLite); remove `DEFINER` and `AUTO_INCREMENT=n` (MySQL/MariaDB); gzip compression (`.sql.gz`, which *Run SQL file* reads directly); one file per object into a folder. MySQL routine and trigger bodies are wrapped in `DELIMITER ;;` so the dump restores as written.
- **Smarter CSV import** — the separator (`,` `;` tab `|`) and the encoding are detected and can be overridden (UTF-8, UTF-16, Windows-1252/1258, Shift_JIS, GBK, EUC-KR and more); empty fields and `\N` can be read as NULL; headers map to columns ignoring case, spaces and underscores. A fast mode loads with PostgreSQL `COPY FROM STDIN` or multi-row INSERTs (MySQL/MariaDB, SQLite), 5,000 rows per batch, and errors name the CSV line.
- **Connection folders** — give a connection a folder (`Production/EU` nests) to group it in the tree; folders fold and show how many connections they hold.
- **Startup script, query timeout, keep-alive** — a connection's new *Advanced* tab holds SQL that runs on every new connection (e.g. `SET time_zone = '+00:00'`), a query timeout (MySQL `max_execution_time`, MariaDB `max_statement_time`, PostgreSQL `statement_timeout`) and a ping interval (0 = off). A failing startup statement stops the connect with its number and the server's error.
- **Hidden databases** — patterns with `*` and `?` hide databases from the tree; the connection menu or the "N hidden — show" line brings them back.
- **SSL client certificate** — MySQL/MariaDB and PostgreSQL connections can present a client certificate and key.
- **Connection info…** — when the connection opened, statements sent and failed with total and slowest time (from the SQL log), plus server version, uptime and character set.
- **Edit server variables** — in *Server monitor → Server info*, pick a variable, choose `SET GLOBAL` / `SET PERSIST` (MySQL) or `ALTER SYSTEM` / `ALTER DATABASE … SET` / `ALTER ROLE … SET` (PostgreSQL, followed by `pg_reload_conf()`), review the statement and run it. `DEFAULT` resets a variable.
- **Flush…** (MySQL/MariaDB) — privileges, hosts, logs, binary logs, status, tables, user resources, query cache.
- **Create user / change password** — *User management* creates a user and changes a selected user's password without the password ever appearing in the SQL text; the SQL log shows `'********'`, and PostgreSQL receives a SCRAM-SHA-256 verifier instead of the password.
- **SQLite ATTACH** — attach other database files to a SQLite connection (*Attach database…* or the *Advanced* tab). Each one is a database of its own in the tree, with tables, views, triggers, data editing, DDL, export and dump; *Detach database* removes it. Attachments are applied to every pooled connection.

### Fixed
- Duplicating a row no longer drops MySQL columns whose default is an expression (`DEFAULT CURRENT_TIMESTAMP` is reported as `DEFAULT_GENERATED`, which was mistaken for a generated column).
- SQL export and dumps wrote binary values as a `/* n bytes */` comment, losing the data; they are now written in full (`X'…'`, PostgreSQL `'\x…'::bytea`).
- On MySQL/MariaDB, exported and dumped text containing a backslash (JSON with escaped quotes, Windows paths) came back altered on restore; backslashes are now escaped.
- *Run SQL file* ran each statement on whichever pooled connection was free, so `SET FOREIGN_KEY_CHECKS = 0`, `PRAGMA` and `BEGIN … COMMIT` in a script had no effect. A script now runs on one dedicated connection; stopping on an error rolls back a transaction the script opened, and skipped failures are counted and reported.
- SQLite triggers (`BEGIN …; … END`) were cut at their first `;` when run from a script or the query tab.
- Scheduled backups were marked "ok" as soon as the dump started, even if it then failed; they now record the real outcome.
- CSV export no longer holds the whole file in memory before writing it, and a full disk is reported as an error instead of a finished export.
- Cell editors in the grid could not open: the page lacked the `#portal` element glide-data-grid renders them into (it only logged an error).
- *User management* put a new user's password into the editable SQL text, from where it reached the query history and the SQL log; a password or user name containing `'` also broke the statement. Grant lookups and templates now escape user and host names too.
- Update errors blamed a placeholder endpoint for any network failure and called a signature that failed to verify "not configured"; they now say whether the server is unreachable, no release is published yet, or the update was rejected.

### Changed
- *Copy as CSV / TSV / JSON / SQL INSERT* moved into a *Copy selection as* submenu.
- Frontend unit tests (Vitest, `npm test`) now run in CI.
- CSV import uses the fast mode where the engine has one and reads `\N` as NULL; both can be switched off in the dialog.
- SQL export quotes table and column names, and writes booleans as `1`/`0` on MySQL/MariaDB and SQLite.
- Dumps disable foreign-key checks by default (MySQL/MariaDB, SQLite), so tables load in any order.
- The health ping follows each connection's own interval instead of a fixed 30 seconds, and its error says why it failed.
- In-app updates are switched on: release builds are signed and the app checks the `latest.json` of the newest published GitHub release. The release workflow stops at once, naming the missing secret, when the signing key is absent instead of failing after a full build.

---

## [1.1.0] — 2026-08-30

Delivers the post‑1.0 roadmap: query profiling, richer AI, dashboards, a plugin API, team sharing, in‑app updates, and builds for macOS and Linux.

### Added
- **Visual query plan** — a **Profile** button in the SQL editor opens a plan tab that runs `EXPLAIN` and draws the plan as a tree: a heat bar per step showing its own share of the plan's cost, and a flag when the planner's row estimate is off by more than 10×. PostgreSQL and MySQL/MariaDB can run it with `ANALYZE` for measured timings (with a confirmation, since that executes the statement); SQLite shows its access strategy. Unrecognised output falls back to the raw text.
- **More visualizations** — eight chart types (bar, horizontal bar, stacked bar, line, area, scatter, pie, donut) with **multi‑series** selection, plus a **Dashboard** view that puts several charts over the same result set. Dashboards are saved per tab and restored with the workspace.
- **AI chat** — an iterative conversation next to the editor: ask, then refine ("now group it by month"). Each turn carries the schema, the statement in the editor and the columns of the last result; any SQL the model proposes can be sent to the editor or run in one click. One‑shot generate/explain/optimize now also receive the current namespace and the tables that have not been described yet.
- **Plugin API** — declarative JSON manifests in the app's `plugins/` folder contribute SQL snippets, schema‑tree context‑menu commands (with `{{table}}` / `{{fqtn}}` / `{{db}}` / `{{schema}}` placeholders) and result‑grid column formatters (epoch, bytes, duration, JSON, boolean, case). Manifests contain no executable code. Managed in Settings → **Plugins**; see [docs/PLUGINS.md](docs/PLUGINS.md).
- **Team sharing** — export connection configurations to a JSON bundle (passwords, SSH passphrases and pinned host fingerprints are never included) and import them by merging or as copies; export/import the whole **workspace** — tabs, favorites, snippets, scheduled backups, dashboards and preferences — with AI keys excluded.
- **In‑app updates** — Settings → **Updates** checks a signed release manifest, downloads with progress, installs and relaunches. Ships with a placeholder endpoint and no signing key; see [docs/UPDATES.md](docs/UPDATES.md) to enable it.
- **macOS and Linux builds** — CI now runs the full gate (typecheck, build, `cargo test`, Clippy) on Windows, macOS and Ubuntu, and a tag‑triggered release workflow produces installers for all three (macOS Intel + Apple Silicon).

### Changed
- The credential store is now selected per platform: Windows Credential Manager, macOS Keychain, or the Linux Secret Service.
- Settings is organised into sections (General · AI SQL · Plugins · Sharing · Updates).
- Application version bumped to 1.1.0 in `package.json`, `Cargo.toml` and `tauri.conf.json` (previously still `0.1.0`, so the About line under‑reported the release).

---

## [1.0.0] — 2026-07-12

First stable release. Adds the advanced feature set, workspace polish, and reliability hardening on top of the v0.9.0 beta.

### Added
- **Structure Sync** — diff two same‑engine schemas (missing / extra / different objects) and apply the generated, editable script to the target with a two‑step confirmation.
- **User management** — list users/roles and their grants; generate `CREATE USER` / `GRANT` statements into a preview.
- **Cross‑engine data transfer** — copy tables between different engines with automatic type mapping (in addition to the same‑engine transfer added in 0.9.0).
- **Data compare** — compare two tables and review added / removed / changed / identical rows with generated sync statements.
- **Inline result charts** — visualize a result set as a bar, line, or pie chart (one X axis vs. one Y series) directly in the results view.
- **Scheduled backup** — recurring in‑app dump jobs that run while the application is open.
- **AI SQL** — generate SQL from natural language, and explain or optimize a query, using Anthropic Claude (default `claude-opus-4-8`) or Google Gemini (default `gemini-2.5-flash`); provider, model, and API key are configured in Settings and stored locally.
- **Command palette** (`Ctrl+K`) to jump to tables, tabs, and connections and to trigger actions.
- **Favorites** — pin frequently used tables, views, and collections.
- **Workspace restore** — open tabs are remembered across sessions, with inline reconnect for tabs that need a live connection.
- **Settings dialog** — batch size, default row limit, editor font size, and confirmation‑dialog toggles.
- **Light theme** alongside the existing dark theme.
- Continuous integration workflow (type‑check, build, `cargo test`, Clippy) on Windows.

### Fixed
- Large text and binary values (> 4 KB) are no longer truncated during export, dump, and data transfer; full values are streamed correctly.
- PostgreSQL column types retain their length/precision when definitions are reconstructed.

---

## [0.9.0] — 2026-06-21

Power‑user features that bring the tool up to par with established database clients.

### Added
- **Grid & editor power‑ups** — click‑to‑sort headers, per‑column filters, total‑row `COUNT(*)`, copy selection as CSV/TSV/JSON/SQL `INSERT`, cell/row context menus (Set NULL, duplicate, delete), an upgraded cell inspector (hex view, image detection, load‑full‑value), find‑in‑results (`Ctrl+F`), editor find & replace, **Format SQL**, save to `.sql` (`Ctrl+S`), and reusable snippets.
- **SSH tunneling** (pure‑Rust `russh`) with password or private‑key authentication and trust‑on‑first‑use host‑key pinning.
- **SSL/TLS** per engine (`disabled` / `preferred` / `required` / `verify‑ca`) with an optional CA certificate.
- **Database objects** — views, procedures, functions, triggers, and events in the tree; definition viewing and editing; table operations (rename, truncate, drop, duplicate); and table info (row count, size, engine).
- **Multiple result sets** — each statement in a script returns a result, browsable across `Result 1…N · Messages` sub‑tabs.
- **EXPLAIN** — wrap the current statement in the engine‑appropriate plan command.
- **Server monitoring** — live process list with kill, server variables/status, and maintenance operations (`ANALYZE` / `OPTIMIZE` / `VACUUM` / `REINDEX`).
- **Dump & restore** — dump a database (structure and/or data) to a `.sql` file, and restore a `.sql` file statement‑by‑statement with progress and optional stop‑on‑error.
- **Same‑engine data transfer** between connections.
- **Excel (`.xlsx`) export** for result sets and tables.

---

## [0.8.0] — 2026-06-11

Initial core release: a working multi‑engine database client.

### Added
- **Five engines** — MySQL/MariaDB, PostgreSQL, SQLite, MongoDB, Redis.
- **Connection manager** — create, edit, delete, and test connection profiles; passwords stored in the Windows Credential Manager (never on disk).
- **Schema tree** — databases/schemas → tables/views/collections, with lazy expansion.
- **SQL editor** — CodeMirror 6 with dialect‑aware highlighting, schema‑driven autocomplete, run selection or full script (`Ctrl+Enter`), and multiple tabs.
- **Result grid** — canvas‑rendered (`glide-data-grid`) with backend cursor pagination and a cell inspector for long/JSON/binary values.
- **Inline data editing** — edit cells and insert/delete rows; every change is previewed as SQL before running in a transaction; keyless tables are read‑only (SQLite falls back to `rowid`).
- **MongoDB** — collection browsing, `find`/`aggregate` with Extended JSON, and document editing (`replaceOne`), insert/delete.
- **Redis** — `SCAN` key browser (never `KEYS *`), typed viewers/editors (string/hash/list/set/zset/stream), TTL editor, and a raw command console.
- **Export** — CSV / JSON / SQL `INSERT`, streamed in Rust with progress and cancellation.
- **Import CSV** — with column‑mapping preview and batched inserts in a transaction.
- **Table designer** — columns, indexes, and foreign keys; DDL generated per dialect (SQLite rebuild where needed), always previewed.
- **ERD** — auto‑laid‑out diagrams (React Flow + `elkjs`) with PNG export.
- **Query history**, **filter bar**, **health ping**, **window‑state persistence**, keyboard shortcuts, and NSIS/MSI installers.

---

[1.5.1]: #151--2026-12-24
[1.5.0]: #150--2026-12-24
[1.4.0]: #140--2026-12-24
[1.3.0]: #130--2026-12-24
[1.2.0]: #120--2026-12-24
[1.1.0]: #110--2026-08-30
[1.0.0]: #100--2026-07-12
[0.9.0]: #090--2026-06-21
[0.8.0]: #080--2026-06-11
