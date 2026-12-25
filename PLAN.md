# PLAN: database-companion — Tool quản lý database kiểu Navicat

## Bối cảnh (Context)

Mục tiêu: xây dựng một desktop app quản lý database giống Navicat, chạy trên Windows (ưu tiên), hỗ trợ **MySQL/MariaDB, PostgreSQL, SQLite, MongoDB, Redis**, với phạm vi tính năng **MVP + nâng cao**:

- Quản lý connection (tạo/sửa/xóa/test, lưu mật khẩu an toàn)
- Cây schema browser (database → table/collection/key → column/index)
- SQL editor: syntax highlight, autocomplete, nhiều tab
- Result grid: xem kết quả, edit inline, phân trang
- Export/Import (CSV, JSON, SQL dump)
- Table designer (DDL: create/alter table, index, foreign key)
- ERD diagram
- Query history

**Nền tảng**: Tauri 2.x (Rust backend + web frontend) — nhẹ hơn Electron, đã có kinh nghiệm Tauri từ dự án `anime-companion-vscode`.

---

## 1. Tech Stack

### 1.1 Backend Rust (`src-tauri`)

| Thành phần | Lựa chọn | Lý do |
|---|---|---|
| App shell | `tauri 2.x` (pin minor, vd `2.5`) | Tauri 2 có IPC Channels (cần cho streaming), tokio runtime sẵn |
| Async runtime | `tokio 1` (full) | Chuẩn của Tauri 2, mọi driver DB đều hỗ trợ |
| SQL drivers (MySQL/PG/SQLite) | `sqlx 0.8` — features: `runtime-tokio`, `tls-rustls`, `mysql`, `postgres`, `sqlite` | 1 crate cho cả 3 engine: pooling, row-metadata API, TLS thống nhất. **Chỉ dùng dynamic API** `sqlx::query(&str)`, không dùng macro compile-time. **KHÔNG dùng `sqlx::Any`** — mất type info; tự viết abstraction riêng (§2.1) |
| MongoDB | `mongodb 3.x` + `bson 2` | Driver chính thức, async, hỗ trợ Extended JSON |
| Redis | `redis 0.27+` — features: `tokio-comp`, `connection-manager` | ConnectionManager tự reconnect |
| Lưu mật khẩu | `keyring 3.x` (feature `windows-native`) | Lưu vào Windows Credential Manager, không ghi file |
| Lưu profile/config | `serde_json` → file JSON trong `app_data_dir()` | Đơn giản, không chứa secret |
| Query history | SQLite (`history.db`) qua sqlx-sqlite (đã có sẵn dependency) | |
| Error handling | `thiserror 2` — enum `AppError` implement `serde::Serialize` | Tauri command cần error serialize được qua IPC |
| Khác | `async-trait`, `uuid`, `chrono`, `base64`, `dashmap` (session registry), `csv` (export), `futures` | |

### 1.2 Frontend

**React 18/19 + TypeScript strict + Vite** — vì 3 thành phần nặng nhất của app (data grid, code editor, diagram) đều có thư viện tốt nhất ở hệ React:

| Thành phần | Lựa chọn | Lý do |
|---|---|---|
| Result grid | `@glideapps/glide-data-grid` v6 | Render bằng canvas, hàng triệu row vẫn 60fps, có sẵn cell editing, resize, copy/paste — đúng trải nghiệm grid Navicat |
| Virtualize tree/list | `@tanstack/react-virtual 3` | Cho schema tree và history list |
| SQL editor | CodeMirror 6 (`@codemirror/lang-sql`, `@codemirror/autocomplete`, wrapper `@uiw/react-codemirror`) | Nhẹ hơn Monaco ~10 lần, có sẵn dialect MySQL/PostgreSQL/SQLite, autocomplete theo schema qua config `schema` |
| ERD | `@xyflow/react` (React Flow 12) + `elkjs` auto-layout (chạy trong Web Worker) | Chuẩn cho node/edge editor; custom node hiển thị table + columns |
| State | Zustand 5 | Store theo domain (connections, tabs, results, tree), gọn nhẹ |
| Styling | Tailwind CSS 4 + Radix/shadcn primitives + `react-resizable-panels` (layout 3 pane) | |
| Mongo document editor | CodeMirror 6 + `@codemirror/lang-json` (edit dạng relaxed Extended JSON) | |

### 1.3 Thiết kế IPC (Tauri)

- **Commands (request/response)**: connect, test, list schema, run query (trả page đầu), fetch trang tiếp, apply row edits, DDL.
- **`tauri::ipc::Channel<T>`**: cho streaming — export job, progress query dài, load-all-rows.
- **Mô hình phân trang**: `execute_query` trả `{ session_id, columns, rows (batch đầu), has_more, affected_rows, elapsed_ms }`. Backend giữ cursor mở trong `DashMap<SessionId, QuerySession>`; `fetch_more(session_id, n)` lấy batch tiếp; `close_session` đóng. Batch **500–1.000 rows** để mỗi payload IPC < vài trăm KB.
- Cell value serialize theo **tagged enum** (xem `DbValue` §2.1) để grid render đúng kiểu, không stringify mất thông tin.

---

## 2. Kiến trúc

### 2.1 Driver abstraction layer (Rust) — file quan trọng nhất

3 paradigm (quan hệ / document / key-value) thống nhất qua **navigation + execution + capabilities**, không ép tất cả thành SQL:

```rust
// core/value.rs — wire format chung cho mọi giá trị cell/field
#[derive(Serialize)]
#[serde(tag = "t", content = "v")]
pub enum DbValue {
    Null, Bool(bool), Int(i64), UInt(u64), Float(f64),
    Decimal(String),            // decimal chính xác → string
    Text(String),
    Bytes { base64: String, len: usize },
    DateTime(String),           // RFC3339
    Json(serde_json::Value),    // PG json/jsonb, MySQL JSON, Mongo subdoc
    ObjectId(String),           // Mongo
}

// core/driver.rs
#[async_trait]
pub trait Connection: Send + Sync {
    fn capabilities(&self) -> Capabilities; // bitflags: SQL, TRANSACTIONS,
                                            // SCHEMAS(pg), EDIT_ROWS, DDL, ERD...
    async fn ping(&self) -> Result<(), AppError>;

    // -- Navigation (nuôi schema tree) --
    async fn namespaces(&self) -> Result<Vec<Namespace>, AppError>;
    //  MySQL: databases | PG: db→schemas | SQLite: main/attached
    //  Mongo: databases | Redis: db index 0..15
    async fn entities(&self, ns: &NamespacePath) -> Result<Vec<Entity>, AppError>;
    //  tables/views | collections | key scan page (Redis: theo cursor!)
    async fn describe(&self, e: &EntityPath) -> Result<EntityMeta, AppError>;
    //  columns+indexes+FKs | inferred fields | key type+TTL+encoding

    // -- Execution --
    async fn execute(&self, q: QueryInput, opts: ExecOpts) -> Result<QueryResult, AppError>;
    async fn fetch_more(&self, session: SessionId, n: usize) -> Result<Page, AppError>;

    // -- Mutation (grid editing / designer) --
    async fn apply_row_changes(&self, e: &EntityPath, changes: Vec<RowChange>)
        -> Result<AppliedChanges, AppError>;   // trả SQL/ops đã sinh để preview
    async fn apply_ddl(&self, plan: DdlPlan) -> Result<(), AppError>;
}

#[derive(Deserialize)]
#[serde(tag = "kind")]
pub enum QueryInput {
    Sql       { text: String },                       // mysql/pg/sqlite
    MongoFind { collection: String, filter: String,   // Extended JSON
                projection: Option<String>, sort: Option<String>,
                limit: i64, skip: u64 },
    MongoAggregate { collection: String, pipeline: String },
    RedisCmd  { parts: Vec<String> },                 // raw command
}
```

Điểm mấu chốt:

- **Introspection theo engine**: MySQL/PG dùng `information_schema` (+ `pg_catalog` cho PG); SQLite dùng `pragma table_info / index_list / foreign_key_list` + `sqlite_master`; Mongo dùng `listCollections` + sample N document để suy field (UI ghi rõ "inferred"); Redis dùng `SCAN ... MATCH ... COUNT 500` — tree Redis là tree ảo, group key theo dấu `:`.
- **`fetch_more` & cursor**: SQL giữ `BoxStream<Row>` từ `sqlx::query(...).fetch(&pool)`; Mongo giữ `Cursor<Document>`; Redis giữ SCAN cursor. Cả 3 nhìn từ frontend giống hệt nhau.
- **Row editing do driver sinh lệnh**: frontend gửi `{pk_values, changed_cells}`; SQL driver sinh `UPDATE ... WHERE pk = ?` có tham số (từ chối edit khi không có key — SQLite fallback `rowid`, PG có thể `ctid`); Mongo sinh `updateOne({_id}, {$set})`; Redis sinh lệnh theo type (`SET`/`HSET`/`LSET`/`ZADD`...). **Luôn trả lại câu lệnh đã sinh để UI hiện dialog xác nhận** (kiểu Navicat).

### 2.2 Cấu trúc thư mục

```
database-companion/
├── PLAN.md
├── package.json / vite.config.ts / tsconfig.json / index.html
├── src/                            # React frontend
│   ├── main.tsx, App.tsx
│   ├── lib/
│   │   ├── ipc.ts                  # typed invoke() wrapper, 1 hàm / command
│   │   └── channels.ts             # helper cho streaming Channel
│   ├── stores/                     # zustand: connections, tabs, schemaTree,
│   │                               #   results, history
│   ├── types/                      # DbValue, QueryResult, EntityMeta (mirror Rust)
│   ├── components/
│   │   ├── layout/                 # shell 3 pane, tab bar, status bar
│   │   ├── connections/            # dialog manager, form profile, nút Test
│   │   ├── tree/                   # schema tree (virtualized)
│   │   ├── editor/                 # CodeMirror wrapper, dialect + autocomplete
│   │   ├── grid/                   # glide-data-grid wrapper, cell renderer,
│   │   │                           #   edit buffer, thanh pending-changes
│   │   ├── mongo/                  # document list + JSON editor + filter bar
│   │   ├── redis/                  # key browser + value editor theo type
│   │   ├── designer/               # table designer (tabs: columns/indexes/FK)
│   │   ├── erd/                    # React Flow canvas + elkjs worker
│   │   └── transfer/               # wizard export/import
│   └── styles/
└── src-tauri/
    ├── Cargo.toml, tauri.conf.json, capabilities/
    └── src/
        ├── main.rs, lib.rs
        ├── error.rs                # AppError (thiserror + Serialize)
        ├── state.rs                # AppState: ConnectionRegistry, SessionRegistry
        ├── commands/               # #[tauri::command] mỏng:
        │   │                       #   connections, schema, query, rows,
        │   │                       #   ddl, transfer, history
        ├── core/
        │   ├── driver.rs           # trait Connection + Capabilities ⭐
        │   ├── value.rs            # DbValue + decoder theo engine ⭐
        │   ├── query.rs            # QueryInput/QueryResult/Page
        │   └── session.rs          # registry cursor mở + task dọn TTL ⭐
        ├── drivers/
        │   ├── sql_common.rs       # plumbing sqlx row→DbValue dùng chung
        │   ├── sqlite.rs ⭐, mysql.rs, postgres.rs, mongo.rs, redis.rs
        └── storage/
            ├── profiles.rs         # profiles.json (KHÔNG chứa secret)
            ├── secrets.rs          # wrapper keyring
            └── history.rs          # history.db (sqlx-sqlite)
```

(⭐ = file then chốt, mọi thứ khác xây trên đó)

### 2.3 Lưu profile + credentials

- `profiles.json` trong `app_data_dir()`: `{ id (uuid), name, engine, host, port, user, database, ssl, color/tag, created_at }` — **không có field password**.
- Password lưu qua `keyring::Entry::new("database-companion", "{profile_id}:{user}")` → Windows Credential Manager. Xóa profile thì xóa luôn entry.
- Checkbox "không lưu mật khẩu / hỏi mỗi lần" cho từng profile.
- SQLite profile chỉ là đường dẫn file — không có secret.

### 2.4 Result set lớn không làm đơ UI

1. Mọi command là `async fn` — DB chạy trên tokio, không chặn webview.
2. Page đầu (mặc định 500 rows) trả về ngay; cursor giữ ở backend (session registry, TTL idle 10 phút có task dọn).
3. Grid scroll gần cuối → gọi `fetch_more`; glide-data-grid chỉ render cell visible.
4. Giá trị quá dài (`Text`/`Bytes` > ~4 KB) gửi dạng preview + flag `truncated`; cell inspector fetch full khi cần.
5. **Export không đi qua grid**: command riêng stream cursor → file trực tiếp trong Rust, báo progress qua `Channel<ProgressEvent>` — hàng triệu row không bao giờ đi qua IPC.

---

## 3. Roadmap theo phase (mỗi phase test độc lập được)

| Phase | Nội dung | Cách test |
|---|---|---|
| **0 — Scaffold** | `npm create tauri-app@latest` (React-TS + Vite); thêm Tailwind, zustand, resizable-panels; pin Tauri minor; dựng `AppError`, `AppState` rỗng; script `cargo clippy`, `tsc --noEmit` | Cửa sổ mở được với layout 3 pane |
| **1 — SQLite vertical slice** ⭐ | Profile store (chỉ file-path), trait `Connection` + driver sqlite, schema tree (tables → columns/indexes), CodeMirror cơ bản, chạy SQL → grid read-only + `fetch_more`, session registry | Không cần server — test với file `chinook.db` mẫu. Phase này chốt trait, `DbValue`, IPC shape |
| **2 — MySQL/MariaDB + PostgreSQL** | Form profile mạng (host/port/user/SSL), tích hợp keyring, nút "Test connection", driver mysql.rs + postgres.rs (PG có thêm tầng `schema` trong tree), health ping định kỳ + reconnect | docker-compose: mysql:8, mariadb, postgres:16 |
| **3 — Editor & history** | Multi-tab theo connection, đổi dialect, autocomplete từ cache schema tree, chạy selection vs cả statement, query history (sql, connection, duration, row count, status) + search + re-run | Chạy thử query trên cả 3 engine SQL |
| **4 — Editable grid** | Buffer pending-changes trong store, detect PK theo engine, `apply_row_changes` + dialog preview SQL, insert/delete row, xử lý NULL, cell inspector cho text dài/blob/JSON | Edit dữ liệu trên chinook.db + MySQL |
| **5 — MongoDB** | Driver mongo.rs, collection browser, document list (view bảng từ field sample + view JSON raw), document editor (Extended JSON trong CodeMirror, lưu qua `replaceOne`), filter/projection/sort, aggregate pipeline | docker mongo |
| **6 — Redis** | Driver redis.rs, key browser SCAN + filter pattern + group theo `:`, viewer/editor theo type (string/hash/list/set/zset/stream), TTL editor, raw command console | docker redis |
| **7 — Export/Import** | Export result-set/table → CSV/JSON/SQL INSERT (stream trong Rust, Channel progress, cancel token); Import CSV → table có preview mapping cột; chạy file .sql (statement splitter theo dialect) | Export bảng lớn, import lại |
| **8 — Table designer** | UI designer (tabs columns/indexes/FK), sinh DDL theo dialect cho CREATE, **ALTER kiểu diff** (SQLite cần quy trình rebuild-table 12 bước — sinh script đầy đủ); luôn preview SQL trước khi chạy | Tạo/sửa bảng trên cả 3 engine |
| **9 — ERD** | Introspect toàn bộ table + FK của schema, render React Flow node, elkjs auto-layout trong worker, click → mở designer, export PNG/SVG | Schema chinook / sakila |
| **10 — Polish & ship** | Keyboard shortcut, dark/light theme, màu connection, lưu window state, đóng gói NSIS/MSI, optional `tauri-plugin-updater` | Build installer, cài thử |

---

## 4. Rủi ro & trade-off chính

1. **Dynamic decoding của sqlx** — việc khó nhất phía Rust: map `column.type_info().name()` → `DbValue` theo từng backend (PG `NUMERIC`, MySQL `DECIMAL`/`YEAR`/`BIT`, SQLite type affinity). Giải pháp: tập trung vào `sql_common.rs` + bảng decode theo driver, fallback `Text(lossy)` để type lạ không crash query. Lưu ý: sqlx MySQL kém với multi-statement — tự split statement và chạy tuần tự.
2. **Không dùng `sqlx::Any`** — mất type info, chậm theo feature backend; trait riêng mới là đúng tầng abstraction.
3. **BSON ↔ JSON (Mongo)** — JSON thường làm mất ObjectId/Date/Decimal128/Binary. Dùng **relaxed Extended JSON** để hiển thị/edit, canonical EJSON để round-trip; ghi rõ trên UI.
4. **Redis keyspace lớn** — tuyệt đối không `KEYS *`; luôn `SCAN ... COUNT 500` phân trang qua session-cursor; tree group phải lazy; `TYPE` + `TTL` chỉ pipeline cho key đang visible.
5. **Giới hạn Windows Credential Manager** — blob ~2.560 bytes (đủ cho password, không đủ cho SSH private key — lưu *đường dẫn* key trong profiles.json). Thêm action "dọn credential mồ côi".
6. **Throughput IPC** — bottleneck là JSON serialize, không phải DB. Đã xử lý trong thiết kế: batch 500 rows, truncate value, export chạy thuần Rust. Nếu profiling cần, Tauri 2 có raw binary `ipc::Response`.
7. **Edit row không có primary key** — mặc định read-only (WHERE sai âm thầm là phá data). SQLite có `rowid`, PG có `ctid`; MySQL không có → hiện "no key, read-only".
8. **SQLite ALTER hạn chế** — đa số thay đổi cột phải create-new/copy/drop/rename; designer phải sinh và preview toàn bộ script.
9. **glide-data-grid là canvas** — custom cell renderer (badge NULL, chip JSON) cần học; accessibility kém hơn DOM grid — chấp nhận được cho đối tượng dev; fallback là TanStack Table + Virtual (nhưng phải tự build editing UX).
10. **Connection liveness** — pool che giấu việc server rớt cho đến khi query fail; cần health ping + nút reconnect ngay từ Phase 2, không để dồn về polish.

---

## 5. Verification (sau khi implement từng phase)

- **Phase 1**: mở app → tạo profile SQLite trỏ `chinook.db` → tree hiện tables → chạy `SELECT * FROM Track` → grid hiện 500 rows đầu, scroll load tiếp.
- **Phase 2+**: `docker-compose up` (mysql:8, mariadb, postgres:16, mongo, redis) → test connection, browse, query từng engine.
- **Rust**: `cargo clippy -- -D warnings`, `cargo test` (unit test cho decoder DbValue, statement splitter, DDL generator).
- **Frontend**: `tsc --noEmit`, test thủ công qua `npm run tauri dev`.
- **Edit an toàn**: mọi mutation (row edit, DDL) phải hiện preview SQL trước khi thực thi — verify bằng cách edit thử và đối chiếu SQL sinh ra.


---

# PLAN: Database Companion — Roadmap Phase 11→17 (ngang tầm Navicat / HeidiSQL)

## Context

App đã hoàn thành Phase 0-10 (PLAN.md gốc): 5 driver (SQLite/MySQL/PG/Mongo/Redis), schema tree, SQL editor, grid edit có preview, export/import, designer, ERD, history, installer NSIS/MSI — và đã chạy thật với MySQL staging. So với Navicat/HeidiSQL vẫn thiếu nhiều tính năng quan trọng. User chọn làm **tất cả các nhóm**: Grid/Editor nâng cao, SSH tunnel + SSL, DB objects (view/proc/trigger), Dump/Restore/Transfer, Structure Sync, Process list/monitoring, Multiple result sets + EXPLAIN, User management, và polish (workspace restore, settings, light theme, Excel export).

**Nguyên tắc tận dụng hạ tầng sẵn có:**
- Trait `Connection` ([driver.rs](src-tauri/src/core/driver.rs)) — thêm method mới với default `Unsupported`, capability flag mới
- DDL generators đã có: `create_table_sql` (sql_common.rs), `mysql_alter`/`pg_alter`/`sqlite_alter` — Structure Sync tái dùng nguyên xi
- Job pattern (`AppState.jobs` + `Channel<ProgressEvent>`, transfer.rs) — dump/restore/transfer dùng lại
- Session registry — multiple result sets mở rộng từ `run_script` (sql_exec.rs)
- Mọi mutation giữ nguyên triết lý **preview trước khi chạy**

Thứ tự phase theo giá trị sử dụng hằng ngày; mỗi phase độc lập, ship được riêng.

---

## Phase 11 — Grid + Editor power-ups (thuần frontend là chính) ✅ DONE

> **Trạng thái (2026-06-20):** Hoàn tất. Backend `read_cell` (sqlite/mysql/pg) + command + `save_text_file`;
> grid sort-on-header (DataTab re-query, QueryTab client-side), filter từng cột + COUNT(*), context menu
> copy CSV/TSV/JSON/SQL + Set NULL/Duplicate/Delete/Copy cell, cell inspector hex+image+Load full value,
> Find in results (Ctrl+F); editor find&replace, Format SQL, Save .sql (Ctrl+S), Snippets.
> Verify: cargo test (gồm `sqlite_read_cell_full`), clippy, tsc, npm build — tất cả pass.

### Grid (ResultGrid.tsx + DataTab.tsx)
1. **Sort khi click header**: DataTab → đổi `orderBy` state + re-query (toggle ASC/DESC/none, icon ▲▼ trên header qua glide `onHeaderClicked`). QueryTab: sort client-side các row đã load (ghi chú "sorted loaded rows only").
2. **Filter từng cột**: hàng input dưới header (DataTab) — mỗi cột 1 ô, build mệnh đề `WHERE col LIKE/=` AND với ô WHERE tổng (đã có). Enter để apply, dùng chung `filterRef` pattern hiện có.
3. **Tổng số row**: sau khi load, chạy async `SELECT COUNT(*) FROM t [WHERE...]` → status bar hiện "500 of 1,234,567". Timeout 5s thì hiện "~?".
4. **Copy selection**: context menu trên grid (chuột phải): Copy as CSV / TSV / JSON / SQL INSERT — dữ liệu lấy từ selection của glide (`getCellsForSelection` đã bật) + `navigator.clipboard`.
5. **Context menu cell/row**: Set NULL, Duplicate row (copy values → `edits.inserts`), Delete row, Copy cell.
6. **Cell inspector nâng cấp**: BLOB → hex dump view + nhận diện ảnh (magic bytes PNG/JPEG/GIF → render `<img>`); nút "Load full value" cho `TextPreview`/`Bytes` bị truncate.
   - **Backend mới**: trait method `read_cell(entity, column, pk) -> DbValue` (KHÔNG truncate, cap 50MB) cho 3 SQL driver + command `read_cell`. Đây là lỗ hổng hiện tại: `DbValue::bytes()` cap 4KB không có đường lấy full.
7. **Find in results**: Ctrl+F trong grid → overlay tìm client-side trên rows đã load, highlight + jump.

### Editor (SqlEditor.tsx + QueryTab.tsx)
8. **Find & replace**: thêm `@codemirror/search` keymap (Ctrl-F có sẵn trong package, chỉ cần bật extension).
9. **Format SQL**: npm `sql-formatter` (hỗ trợ dialect mysql/postgresql/sqlite) — nút Format + Ctrl+Shift+F, format selection hoặc cả editor.
10. **Save .sql**: nút Save (Ctrl+S) → save dialog → command mới `save_text_file(path, content)` (thêm cạnh `read_text_file` trong lib.rs).
11. **Snippets**: lưu localStorage `{name, sql}[]`; dropdown trên toolbar: insert snippet / save selection as snippet / delete.

**Files chính**: `src/components/grid/ResultGrid.tsx`, `src/components/tabs/DataTab.tsx`, `src/components/editor/SqlEditor.tsx`, `src/components/tabs/QueryTab.tsx`, `src-tauri/src/core/driver.rs` (+3 driver), `src-tauri/src/commands/rows.rs`, `src-tauri/src/lib.rs`.

**Test**: click sort cột trên bảng MySQL staging; filter cột + count; copy 5 row ra CSV; mở BLOB xem hex; format query xấu; lưu/mở lại .sql.

---

## Phase 12 — SSH tunnel + SSL/TLS ✅ DONE

> **Trạng thái (2026-06-21):** Hoàn tất. Dep `russh 0.61` backend **`ring`** (tránh aws-lc-rs/NASM trên MSVC),
> redis thêm `tokio-rustls-comp`. `core/tunnel.rs` (direct-tcpip, auth password/key, host-key TOFU + pin
> fingerprint). Registry đổi thành `ActiveConnection { driver, tunnel }`. `establish()` mở tunnel khi
> `ssh_enabled` + áp SSL per engine (MySQL `ssl_mode`/`ssl_ca`, PG `ssl_mode`/`ssl_root_cert` dùng VerifyCa
> để qua tunnel, Mongo `tls=true&tlsCAFile`, Redis `TcpTls`). Secret SSH lưu keyring `{id}:ssh`.
> UI ConnectionDialog có tab General/SSH/SSL. Verify: clippy + cargo test (9) + tsc + npm build — pass.



### SSH tunnel (Rust)
- Crate **`russh` + `russh-keys`** (pure Rust async, không cần libssh2/C — tránh rủi ro build MSVC).
- Module mới `src-tauri/src/core/tunnel.rs`:
  - `Tunnel::open(cfg) -> Result<Tunnel>`: connect SSH (password hoặc private key + passphrase) → bind `TcpListener` 127.0.0.1:0 (port ephemeral) → tokio task accept loop: mỗi local conn mở `channel_open_direct_tcpip(db_host, db_port)` → `copy_bidirectional`.
  - `Tunnel { local_port, handle }` — drop/abort khi disconnect.
- `ConnectionProfile` thêm: `ssh_enabled, ssh_host, ssh_port, ssh_user, ssh_auth ("password"|"key"), ssh_key_path` (serde default — file profiles.json cũ vẫn đọc được). Secret: keyring key `"{id}:ssh"` (password hoặc passphrase).
- `build_driver` (connections.rs): nếu ssh_enabled → mở tunnel trước, driver connect tới `127.0.0.1:{local_port}`; lưu tunnel vào registry cạnh connection (đổi `DashMap<String, Arc<dyn Connection>>` → struct `ActiveConnection { driver, tunnel: Option<Tunnel> }`).
- Host key: v1 accept-on-first-use, lưu fingerprint vào profile, cảnh báo khi đổi (note rõ trong UI).

### SSL/TLS per engine
- Profile thêm: `ssl_mode ("disabled"|"preferred"|"required"|"verify_ca")`, `ssl_ca_path`.
- MySQL: `MySqlConnectOptions::ssl_mode + ssl_ca`; PG: `PgConnectOptions::ssl_mode + ssl_root_cert`; Mongo: `?tls=true&tlsCAFile=`; Redis: feature `tokio-rustls-comp` + `rediss://` scheme.

### UI (ConnectionDialog.tsx)
- Tab "SSH" + tab "SSL" trong dialog (giữ form chính gọn): các field trên + nút browse key file. Test connection đi qua tunnel thật.

**Rủi ro**: russh API đổi giữa minor version — pin version; MySQL caching_sha2 qua tunnel OK (vẫn là TCP thường). Tunnel chết giữa chừng → health ping 30s (đã có) sẽ báo mất kết nối.

**Test**: docker SSH server (linuxserver/openssh-server) + mysql chỉ bind localhost → connect xuyên tunnel; sai key/passphrase phải báo lỗi rõ.

---

## Phase 13 — Database objects đầy đủ (Views / Procedures / Functions / Triggers) ✅ DONE

> **Trạng thái (2026-06-21):** Hoàn tất. Trait thêm `object_definition`/`table_info`/`table_ops`.
> `entities()` mở rộng: MySQL (procedure/function/trigger/event), PG (function/procedure/trigger),
> SQLite (trigger). `object_definition`: MySQL `SHOW CREATE …`, PG `pg_get_viewdef/functiondef/triggerdef`
> + table reconstruct từ catalog (ghi chú "reconstructed"), SQLite `sqlite_master.sql`. `table_ops`
> rename/truncate/drop/duplicate per dialect. Commands `object_definition/table_info/table_ops_preview`.
> SchemaTree: gom folder theo kind + ô search; context menu View DDL/Design/Table info/Rename/Duplicate/
> Truncate/Drop (preview rồi chạy). Tab `definition` (CodeMirror) — view sửa được (DROP+CREATE preview),
> còn lại read-only. Verify: clippy + cargo test (9) + tsc + npm build — pass.



### Backend
- Trait mới: `object_definition(entity, kind) -> Result<String>`:
  - MySQL: `SHOW CREATE TABLE/VIEW/PROCEDURE/FUNCTION/TRIGGER/EVENT`
  - PG: `pg_get_viewdef`, `pg_get_functiondef`, `pg_get_triggerdef`; table → tái tạo từ describe + `create_table_sql` (ghi chú "reconstructed")
  - SQLite: `sqlite_master.sql`
- Mở rộng `entities()` trả thêm kind: `procedure`, `function`, `trigger`, `event` (MySQL: information_schema.ROUTINES/TRIGGERS/EVENTS; PG: pg_proc + pg_trigger; SQLite: sqlite_master type='trigger').
- Trait `table_info(entity) -> Json`: MySQL information_schema.TABLES (rows, data_length, engine, collation, auto_increment); PG reltuples + pg_total_relation_size; SQLite best-effort.
- Trait `table_ops(entity, op) -> Vec<String>` sinh SQL cho: rename, truncate, drop, duplicate (CREATE TABLE .. AS SELECT / LIKE) — preview rồi chạy qua `apply_ddl` sẵn có.
- Commands: `object_definition`, `table_info`, `table_ops_preview`.

### Frontend
- **SchemaTree**: dưới mỗi namespace nhóm thành folder: Tables / Views / Procedures / Functions / Triggers (lazy load). Search box lọc tree (client-side trên node đã load).
- Tab kind mới **`definition`**: CodeMirror hiện DDL; với view/proc cho phép sửa → Apply chạy `DROP + CREATE` (preview như mọi mutation).
- Context menu table thêm: View DDL, Rename, Truncate, Drop, Duplicate (tất cả qua preview dialog), Table info (panel nhỏ hiện row count/size/engine).

**Test**: MySQL staging — mở SHOW CREATE TABLE của một bảng lớn, browse procedures của db, sửa 1 view trên db test, rename/duplicate bảng test.

---

## Phase 14 — Multiple result sets + EXPLAIN + Monitoring ✅ DONE

> **Trạng thái (2026-06-21):** Hoàn tất. `run_script` capture rows các statement đầu vào
> `prior_results: Vec<StaticResult>` (cap batch_size, cờ `truncated`), statement cuối vẫn streaming;
> helper `fetch_all_static` cho admin query. Trait `process_list`/`kill_process`/`server_info` (MySQL
> SHOW FULL PROCESSLIST/KILL/SHOW VARIABLES; PG pg_stat_activity/pg_terminate_backend/pg_settings;
> Redis+Mongo để default Unsupported). Commands trong `commands/monitor.rs`. FE: `StaticResultGrid`,
> `QueryResults` (sub-tab Result 1…N · Messages), nút **Explain** (per dialect), `MonitorTab` (bảng
> process + Kill + auto 5s, server info + search), menu connection "Server monitor", menu table
> Maintenance (ANALYZE/OPTIMIZE/VACUUM…) mở query tab. Verify (đọc nội dung, không tin exit-code bị
> `tail` che): cargo test 9 · clippy sạch · tsc · npm build — tất cả pass.
>
> ⚠️ Bài học: các lệnh verify nền dùng `| tail`/`| grep` khiến exit-code là của tail/grep → một lỗi
> trait-bound (`IntoArguments` thiếu ở `collect_static`/`fetch_all_static`) từng bị "exit 0" giả; đã
> sửa và verify lại bằng cách đọc nội dung output. Các phase sau nên verify không pipe.

### Multiple result sets (sql_exec.rs)
- `run_script` hiện chỉ stream statement cuối; sửa thành: mỗi statement **trả rows** (trừ cái cuối) fetch eager tối đa `batch_size` rows → gom vào `prior_results: Vec<StaticResult { statement, columns, rows, affected, truncated }>`; statement cuối giữ streaming session như cũ. `QueryResult` thêm field `prior_results` (serde default → tương thích cũ).
- **QueryTab UI**: dải sub-tab "Result 1 … N | Messages" dưới editor; result cuối có infinite scroll, các result trước static (badge "first 500 rows" nếu truncated).

### EXPLAIN (frontend-only)
- Nút EXPLAIN trên QueryTab toolbar: bọc statement hiện tại theo dialect — MySQL `EXPLAIN`, PG `EXPLAIN (FORMAT TEXT)`, SQLite `EXPLAIN QUERY PLAN` → chạy như query thường, kết quả ra grid.

### Process list + Server info + Maintenance
- Trait `process_list() -> QueryResult` (MySQL `SHOW FULL PROCESSLIST`; PG `pg_stat_activity`; Redis `CLIENT LIST`; Mongo `currentOp`), `kill_process(id)` (MySQL `KILL`; PG `pg_terminate_backend`; Redis `CLIENT KILL ID`), `server_info() -> QueryResult` (SHOW VARIABLES + SHOW STATUS / pg_settings / Redis INFO).
- Tab kind mới **`monitor`** (mở từ context menu connection): bảng process tự refresh 5s (toggle), nút Kill (confirm), tab con Variables/Status có search.
- Context menu table thêm Maintenance: MySQL ANALYZE/OPTIMIZE/CHECK/REPAIR; PG VACUUM/ANALYZE/REINDEX; SQLite VACUUM — preview rồi chạy, kết quả ra grid.

**Test**: chạy script 3 SELECT → 3 tab kết quả; EXPLAIN query có JOIN; mở process list staging, thấy query đang chạy; OPTIMIZE 1 bảng test.

---

## Phase 15 — Dump / Restore / Data Transfer / Excel ✅ DONE

> **Trạng thái (2026-06-21):** Hoàn tất. Dep `rust_xlsxwriter` (feature `constant_memory`). `export_query`
> thêm nhánh `xlsx` (worksheet constant-memory, save cuối). `dump_database` (job pattern): per table
> DDL từ `object_definition` + INSERT batch 500 (literal), views/triggers cuối file, progress + cancel.
> `run_sql_file_progress` (restore): split → chạy tuần tự, `stop_on_error` option, progress N statements.
> `data_transfer` same-engine: `describe → table_def_from_meta → generate_ddl(dest_ns) → apply_ddl`, rồi
> stream INSERT batch 200 qua `apply_row_changes` của đích. FE: ExportDialog thêm Excel; DumpDialog/
> RestoreDialog/TransferDialog (chọn nguồn/đích/bảng, progress, cancel); menu connection (Run SQL file,
> Data transfer) + namespace (Dump, Data transfer from here).
> ⚠️ V1: cell text/blob >4KB bị truncate khi stream (như export); transfer chỉ same-engine; PG data_type
> mất length khi tái tạo. Verify (đọc nội dung): cargo test 9/9 · clippy sạch · tsc · npm build — pass.
>
> ⚠️ Lưu ý build: chạy `cargo clippy` (metadata-only) rồi `cargo test` chung target gây `E0786 invalid
> metadata` — fix bằng `cargo clean -p database-companion` rồi test. Phase sau nên test trước clippy
> hoặc dùng target dir riêng.

### Dump database (transfer.rs mở rộng, dùng job pattern sẵn có)
- Command `dump_database(profile, namespace, path, opts {structure, data, tables: Option<Vec>}, channel)`:
  - Ghi `.sql`: header → per table: DDL từ `object_definition` + `INSERT` batch 500 row (literal qua `to_sql_literal` — escape sẵn có) → views/triggers cuối file.
  - Progress per table qua channel; cancel qua `cancel_job`.
  - V1 "good enough", không cam kết tương thích 100% mysqldump (ghi rõ trong UI).
- **Restore**: nâng `run_sql_file` → `run_sql_file_progress(channel)`: split trước (sql_common::split_statements), execute tuần tự, báo "N/M statements", dừng-hoặc-tiếp khi lỗi (option).

### Data Transfer (same-engine v1)
- Dialog mới: nguồn (profile + namespace + chọn bảng multi) → đích (profile + namespace). Per bảng: lấy DDL nguồn → tạo trên đích (`apply_ddl`) → stream `SELECT *` qua session → insert batch 200 qua `apply_row_changes` của driver đích. Job + progress + cancel. Khác engine: chặn (v2 mới làm type mapping).

### Excel export
- Crate `rust_xlsxwriter` — thêm nhánh `"xlsx"` trong `export_query` writer (constant memory mode cho file lớn).

**Test**: dump db test (structure+data) → restore vào db trống → diff bằng describe; transfer 1 bảng giữa 2 database trên staging; export 100k row ra xlsx mở bằng Excel.

---

## Phase 16 — Structure Sync + User management ✅ DONE

> **Trạng thái (2026-07 — giao trong roadmap M2):** Hoàn tất. Command `snapshot_table_defs` + tab
> `sync` (SyncTab) cho Structure Sync; trait `list_users`/`user_grants` + tab `users` (UsersTab) cho
> User management. Chi tiết sản phẩm nay ở ROADMAP.md / CHANGELOG.md.

### Structure Sync (tính năng đinh — tái dùng DDL generators)
- Command `snapshot_table_defs(profile, namespace) -> Vec<TableDef>` (mapping ColumnInfo→ColumnDef đã có trong DesignerTab — chuyển xuống backend làm util chung trong drivers).
- Tab kind mới **`sync`**: chọn Source + Target (cùng engine) → diff:
  - Bảng thiếu ở target → `create_table_sql`; bảng thừa → DROP (mặc định bỏ chọn ⚠️); bảng chung → `mysql_alter`/`pg_alter`/`sqlite_alter` (from=target, to=source).
  - UI: danh sách object 2 cột (trạng thái: missing/extra/different/same), checkbox từng object, panel script tổng (sửa được), nút Apply → chạy trên TARGET qua `apply_ddl` với confirm 2 bước.
- V1: tables + indexes + FKs, cùng engine. Procs/views v2.

### User management (v1 gọn)
- Trait `list_users() -> QueryResult` (mysql.user; pg_roles), `user_grants(user) -> Vec<String>` (SHOW GRANTS; pg: \du-style query).
- Tab kind **`users`**: bảng user + panel grants (read); form "New user / Grant" sinh SQL template (CREATE USER/GRANT) vào preview rồi chạy — không làm GUI phân quyền chi tiết từng bảng (v2).

**Test**: tạo 2 db test lệch nhau (thiếu bảng, lệch cột, lệch index) → sync → verify describe 2 bên khớp; xem grants user staging (read-only).

---

## Phase 17 — Polish: Workspace restore, Settings, Light theme ✅ DONE

> **Trạng thái (2026-07 — giao trong roadmap M1):** Hoàn tất. Settings store + SettingsDialog (⚙
> StatusBar), workspace restore + ReconnectGate, **light theme** (đảo ramp zinc+red dưới
> `[data-theme=light]`, glide-grid dùng `components/grid/gridTheme.ts`), command palette Ctrl+K +
> favorites. Chi tiết sản phẩm nay ở ROADMAP.md / CHANGELOG.md.

1. **Settings dialog** (gear ở status bar): batch size, default row limit, editor font size, confirm dialogs on/off — lưu localStorage, store `useSettings` (zustand) đọc ở các nơi tương ứng.
2. **Workspace restore**: persist `tabs` (kind/title/profileId/payload, bỏ kết quả) + activeId vào localStorage on change; khi mở app: khôi phục tab, tab nào cần connection thì hiện nút "Reconnect" inline thay vì tự connect ồ ạt.
3. **Light theme**: refactor màu sang CSS variables trong `styles/index.css` (`--bg-base`, `--bg-panel`, `--border`, `--text-1/2/3`, `--accent`) + map qua Tailwind `@theme`; đổi ~20 component từ `zinc-*` sang token; glide `Theme` object + CodeMirror theme chuyển theo; toggle trong Settings, lưu localStorage. Đây là phần tốn công nhất của phase — làm cuối.

**Test**: đổi theme qua lại không vỡ grid/editor/ERD; tắt app mở lại đúng tab cũ; đổi batch size thấy số row mỗi lần fetch đổi.

---

## Thứ tự & độ lớn (ước lượng tương đối)

| Phase | Nội dung | Độ lớn | Phụ thuộc |
|---|---|---|---|
| 11 | Grid + Editor power-ups | M | — |
| 12 | SSH tunnel + SSL | M (rủi ro kỹ thuật cao nhất) | — |
| 13 | DB objects (view/proc/trigger/DDL/table-ops) | M-L | — |
| 14 | Multi result sets + EXPLAIN + monitoring | M | — |
| 15 | Dump/Restore/Transfer/Excel | M-L | 13 (dùng object_definition) |
| 16 | Structure Sync + Users | M | 13 |
| 17 | Settings/Workspace/Light theme | M | — |

Deps mới — Rust: `russh`, `russh-keys`, `rust_xlsxwriter`. NPM: `sql-formatter`, `@codemirror/search` (đã nằm trong basicSetup, chỉ bật keymap đầy đủ).

## Rủi ro chính

1. **russh**: API biến động giữa version — pin minor; host-key v1 accept-on-first-use (ghi rõ trên UI, không silent).
2. **Multiple result sets**: giữ memory bằng cap mỗi prior result = batch_size; chỉ statement cuối streaming.
3. **Dump fidelity**: không thay mysqldump cho production backup — disclaimer trong dialog.
4. **Structure Sync an toàn**: DROP mặc định bỏ chọn, confirm 2 bước, luôn hiện script editable; chỉ chạy trên target.
5. **Light theme regression**: canvas grid + CodeMirror + ReactFlow cần theme object riêng từng cái — test visual cả 3.
6. **read_cell 50MB cap** để khỏi nổ IPC/memory.

## Verification tổng

- Mỗi phase: `cargo test` (thêm unit test cho diff engine Phase 16, statement-progress splitter Phase 15), `cargo clippy --all-targets -- -D warnings`, `npx tsc --noEmit`, `npm run build`.
- Integration test mở rộng `tests/sqlite_driver.rs`: object_definition, table_ops, read_cell, snapshot_table_defs + diff.
- Test thật trên MySQL staging của user sau mỗi phase (user đã có sẵn connection).
- Build installer lại sau Phase 12 và Phase 17 (các phase đổi Cargo deps).

---

## Post-v1.0 — giao trong roadmap M1–M4 (2026-07)

Sau Phase 0–17, roadmap mở rộng M1–M4 đã được hiện thực và verify, hợp thành bản phát hành ổn định
**v1.0.0**:

- **M1 (UX):** settings + workspace restore + ReconnectGate, light theme, command palette Ctrl+K + favorites *(= Phase 17)*.
- **M2:** Structure Sync + User management *(= Phase 16)*.
- **M3 (độ tin cậy):** fix truncate giá trị >4 KB khi export/dump/transfer (qua `tokio::task_local FULL_VALUES` ở `drivers/sql_exec.rs` + helper ở `core/value.rs`); PG giữ length qua `format_type()`; CI `.github/workflows/ci.yml`.
- **M4 (v2.0 nội bộ):** cross-engine transfer (`map_data_type` ở `drivers/sql_common.rs`), data compare (`compare_tables` + tab `compare`), inline charting (`components/chart/ChartView.tsx`), scheduled backup (`stores/schedules.ts`), AI SQL (`lib/ai.ts` — Claude `claude-opus-4-8` / Gemini `gemini-2.5-flash`, cấu hình provider/key/model trong Settings).

> **PLAN.md là hồ sơ thiết kế/kiến trúc.** Trạng thái sản phẩm và lịch sử phiên bản (cấp người dùng)
> nay sống ở **[ROADMAP.md](ROADMAP.md)** và **[CHANGELOG.md](CHANGELOG.md)** (kèm bản dịch VI/JA).

---

## Post-v1.0 — vòng M5 (2026-08-30, phát hành v1.1.0)

Nốt nhạc cuối của mục "Planned / under consideration" trong ROADMAP (trừ *more engines* — MSSQL/
Oracle/ClickHouse vẫn để ngỏ theo quyết định của chủ dự án).

- **Query profiling** — `lib/explainPlan.ts` (parser) + `components/tabs/PlanTab.tsx` (tab kind
  `plan`). Ba định dạng: PG `EXPLAIN (FORMAT JSON)` (+ `ANALYZE, BUFFERS, VERBOSE`), MySQL
  `EXPLAIN FORMAT=JSON` **hoặc** cây text của `EXPLAIN ANALYZE` (regex theo thụt lề), SQLite
  `EXPLAIN QUERY PLAN` (dựng cây theo cột `parent`). Chuẩn hóa về `PlanNode` rồi tính `selfCost`
  = cost/time của subtree trừ tổng của con → thanh nhiệt. Không parse được ⇒ hiện raw text.
- **More visualizations** — tách renderer dùng chung `components/chart/Chart.tsx` +
  `chartTypes.ts` (8 loại, multi-series, palette dataviz). `ChartView` chỉ còn toolbar;
  `DashboardView` + `stores/dashboards.ts` (localStorage, theo tabId) cho nhiều biểu đồ/kết quả.
- **Richer AI** — `lib/ai.ts` chuyển sang API hội thoại (`askAI(system, turns)`), `schemaContext`
  gộp thêm bảng chưa describe (chỉ tên) + giới hạn namespace; `chatSql` đính kèm SQL đang mở và
  digest kết quả gần nhất. UI: `AiChat.tsx` + `stores/aichat.ts` (hội thoại theo tab).
- **Extensibility** — `storage/plugins.rs` (manifest JSON, không có code thực thi; `sanitize_id`
  chặn path traversal) + `commands/plugins.rs`. FE: `stores/plugins.ts` (bật/tắt trong
  localStorage, thay placeholder `{{fqtn}}`…), `lib/format.ts` (formatter cột — chỉ ảnh hưởng
  `displayData` của grid, KHÔNG đụng `data` nên copy/export/edit vẫn dùng giá trị gốc).
- **Team features** — `storage/profiles.rs::export_bundle/import_bundle` (bỏ `save_password` +
  `ssh_fingerprint`; mode `merge`/`copy`; có unit test) + `lib/workspace.ts` (gom 7 key
  localStorage, loại `aiApiKey`/`geminiApiKey`; import xong `location.reload()` thay vì
  re-hydrate từng store).
- **Auto-update** — `tauri-plugin-updater` + `tauri-plugin-process` (target-gate desktop),
  capability `updater:default` + `process:default`, `lib/updater.ts` map lỗi cấu hình thành thông
  báo dễ hiểu. Endpoint/pubkey còn là placeholder — quy trình bật ở `docs/UPDATES.md`.
- **Cross-platform** — keyring tách theo target (`windows-native` / `apple-native` /
  `sync-secret-service`), CI matrix 3 OS, `release.yml` dùng `tauri-action` +
  `includeUpdaterJson`.
- Version đồng bộ **1.1.0** ở `package.json` / `Cargo.toml` / `tauri.conf.json` (trước đây kẹt ở
  `0.1.0` nên màn About đọc `CARGO_PKG_VERSION` sai).

**Chưa làm / còn tồn:** engine mới (MSSQL/Oracle/ClickHouse); build macOS + Linux mới chỉ đúng về
cấu hình, chưa chạy thật (máy dev là Windows) — CI sẽ là nơi kiểm chứng đầu tiên; visual QA light
theme; test thật MySQL/PG cho sync/users/compare/cross-engine và cho plan viewer.


## M6 — Bắt kịp HeidiSQL (2026-12, phát hành v1.2.0 — 2026-12-24)

Đối chiếu với source HeidiSQL (Delphi, GPL-2.0 — **chỉ làm lại theo hành vi, không port code** vì
repo này là MIT/Apache): 160 action trong `main.dfm` + các form `tabletools`, `exportgrid`,
`connections`, `grideditlinks`. Ưu tiên theo giá trị dùng hằng ngày / công sức.

### P1 — Lưới & sửa dữ liệu ✅ DONE (chưa test GUI)
1. **Quick filter** từ menu ô: `=` `≠` `>` `<` contains/starts/ends, `IS [NOT] NULL`, `IN` từ danh
   sách dán/nhập — `lib/quickFilter.ts` (escape `\ % _` cho LIKE; SQLite thêm `ESCAPE '\'`;
   PG cast cột không phải text sang TEXT). `DataTab` AND điều kiện vào ô WHERE (`appendCondition`).
2. **Đi theo FK** — `fkFollowWhere` + `fkTargetNamespace`; `FkInfo.ref_schema` mới (MySQL
   `REFERENCED_TABLE_SCHEMA`, PG `ccu.table_schema`); mở tab bảng với `payload.initialWhere`.
3. **FK lookup** khi sửa ô (FK một cột) — `FkLookupEditor`, `fkLookupSql` (LIMIT 200, tìm theo
   key/label), `pickLabelColumn`.
4. **Editor theo kiểu** — `ColumnInfo.enum_values` mới (MySQL: `parse_enum_values` từ
   `COLUMN_TYPE`; PG: `pg_enum`), editor ENUM/SET/date/datetime/time (`CellEditors.tsx`). Glide
   không đưa vị trí ô cho `provideEditor` ⇒ lấy từ selection hiện tại, truyền qua React context.
   Ngày giờ giữ nguyên dấu phân cách + offset múi giờ (`applyDateTimeEdit`).
5. **BLOB** — lệnh `read_binary_file` (≤16 MB) + "Load file into cell…"; "Save to file…" trong
   inspector. Backend: `complete_bytes` cho phép ghi `Bytes` đầy đủ (bind `Vec<u8>`; PG literal
   `'\x..'::bytea`), vẫn chặn bản preview bị cắt.
6. **Ẩn cột + sắp xếp nhiều cột** — `lib/gridSort.ts`; `ResultGrid` map cột hiển thị → cột vật lý
   (`visCols`), menu header.
7. **Nhân bản dòng không kèm khoá** — `duplicateRowValues` (bỏ PK/auto_increment/`nextval(`; luôn
   bỏ cột generated và `rowid`).

Kèm theo: thêm `<div id="portal">` vào `index.html` — thiếu nó glide **không mở editor ô nào**
(chỉ `console.error`). Thêm Vitest (`npm test`, chạy trong CI).

### P2 — Thực thi SQL ✅ DONE (chưa test GUI)
8. **SQL log** — `lib/sqlLog.ts` (thuần, có test) + store `stores/sqlLog.ts` (chỉ trong bộ nhớ,
   giữ 1000 dòng). `logged()` bọc các lệnh IPC chạy SQL trong `lib/ipc.ts` (executeQuery,
   applyRowChanges, applyDdl, runSqlFile*, dump, transfer, importCsv, killProcess, exportQuery).
   Panel `SqlLogPanel` (dưới workspace), bật từ StatusBar / command palette.
9. **DELIMITER** — `split_statements` (Rust) và `segments` (TS) nhận `DELIMITER x` ở đầu dòng, chỉ
   với MySQL/MariaDB (PG: `$$` vẫn là dollar-quote). *Run current* (Ctrl+Shift+Enter) dùng
   `runnableStatementAt`: câu viết dưới delimiter riêng được bọc lại `DELIMITER d … d DELIMITER ;`.
10. **Routine / mẫu / tạo DB** — `lib/dbObjects.ts` (thuần, có test). *Run procedure/function…*
    đọc tham số từ `information_schema.parameters`, chọn overload (PG), MySQL OUT/INOUT qua biến
    `@x`; chỉ **mở** câu gọi trong tab query, không tự chạy. *New view/procedure/…* trên namespace.
    *Create database…* (MySQL: `SHOW CHARACTER SET`/`SHOW COLLATION`; PG: encoding/template/
    LC_COLLATE) chạy qua `executeQuery`, không qua `apply_ddl` (PG cấm CREATE DATABASE trong transaction).

### P3 — Công cụ trên cả database ✅ DONE (chưa test GUI)
Không thêm lệnh Rust nào: mọi thứ chạy qua `executeQuery` / `describeEntity` / `applyDdl` sẵn có;
logic thuần ở `lib/dbTools.ts` + `lib/testData.ts` (có test), truy vấn một lần qua `lib/fetchRows.ts`.
11. **Find text** — tab `search` (`SearchTab`): mỗi bảng một `COUNT(*)` với `searchCondition`
    (MySQL CS: `CAST(c AS BINARY)`; PG `ILIKE` + CAST cột không phải text; SQLite CS: `instr`/`substr`).
    Dừng được giữa các bảng (query đang chạy thì không huỷ được). *Show rows* → DataTab `initialWhere`.
12. **Generate data** — `GenerateDataDialog`: `planColumn` theo kiểu; bỏ qua auto/identity/serial/
    generated (PG đọc `attidentity`/`attgenerated`; SQLite `INTEGER PRIMARY KEY`); cột unique một cột:
    số bắt đầu từ `MAX+1`, text thêm hậu tố run-token; FK lấy tối đa 500 khoá có sẵn, mọi cột của một
    FK dùng cùng một dòng. Lô 100 dòng, không bọc transaction (lô nào đã chèn thì giữ).
13. **Bulk table edit** — `BulkEditDialog` + `bulkTableStatements` (MySQL: RENAME TABLE sang DB khác,
    AUTO_INCREMENT, ENGINE, CONVERT TO / DEFAULT CHARACTER SET; PG: SET SCHEMA). Chạy qua `applyDdl`.
14. **Sizes** — `objectSizesSql` (MySQL `information_schema.TABLES`; PG `pg_table_size`/
    `pg_indexes_size`/`reltuples`; SQLite `dbstat`, fallback không có size nếu build thiếu dbstat).
    Tree store `sizes` + `loadSizes` (best effort); tab `overview` (`OverviewTab`).
Kèm theo: `isGenerated` không còn khớp nhầm `DEFAULT_GENERATED` của MySQL.

### P4 — Export / Dump / Import ✅ DONE (chưa test GUI)
Logic thuần ở Rust `core/export.rs`, `core/dump.rs`, `core/csv_import.rs` (có test) + TS
`lib/transferOptions.ts` (có test). Dep mới: `encoding_rs`; `flate2` (đã có trong tree qua russh).
15. **Export** — `Exporter` (header/row/finish trả chuỗi) cho CSV (separator, header), JSON, JSONL,
    HTML, Markdown, XML (`xsi:nil` cho NULL), SQL: insert (extended, cap rows + 1 MiB) / insert_ignore /
    replace (PG: `ON CONFLICT (keys) DO UPDATE`) / update / delete_insert, khoá = PK thật của bảng.
    Lệnh mới `export_query_text` cho clipboard (cap 20 MB). `Dialect::script_literal`: bytes đầy đủ,
    MySQL escape `\` (sửa lỗi mất BLOB `/* n bytes */` và hỏng chuỗi có `\` khi restore). Lỗi ghi file
    (đĩa đầy) giờ báo lỗi.
16. **Dump** — `DumpOpts` thêm drop, if_not_exists, rows_per_insert, max_insert_bytes, transaction,
    disable_fk_checks, strip_definer, strip_auto_increment, compress (`Sink` gzip), split_files
    (`object_file_name`). Dump cả view/function/procedure/event/trigger (lọc `kind:name`); MySQL
    trigger/routine/event bọc `DELIMITER ;;`. Object không đọc được → comment + `note` trong Done.
    **Restore**: trait `Connection::run_statements` chạy cả script trên MỘT connection tách khỏi pool
    (`detach`, đóng sau khi xong) ⇒ SET/PRAGMA/BEGIN có tác dụng; stop-on-error thì ROLLBACK; đọc `.gz`.
    `split_statements` giữ nguyên trigger SQLite (`sqlite_trigger_open`, đếm BEGIN/CASE/END).
17. **Import CSV** — `detect_encoding` (BOM → UTF-8 hợp lệ → Windows-1252; ký tự bị cắt chỉ tính
    UTF-8 khi mẫu đủ 64 KB), `DecodeReader` (stream), `sniff_delimiter` (hiểu nháy kép). Trait
    `Connection::bulk_insert_text`: PG `COPY … FROM STDIN (FORMAT csv, NULL '\N')`, MySQL/SQLite
    INSERT nhiều dòng bind tham số trong transaction (5.000 dòng/lô). MySQL `LOAD DATA LOCAL` **không
    làm** vì sqlx không hỗ trợ local infile.
Kèm theo: lịch backup ghi kết quả thật (trước đây báo "ok" lúc job vừa bắt đầu).

### P5 — Kết nối & quản trị ✅ DONE (chưa test GUI, chưa thử MySQL/PG thật)
18. Thư mục connection, startup script, query timeout, chu kỳ ping, ẩn DB theo mẫu, SSL client
    cert/key, thống kê kết nối.
    → `core/admin.rs` (`session_setup`) + `sql_exec::apply_session_setup` qua `after_connect` của
    pool; `preflight_session_setup` chạy thử trên một connection lẻ trước khi dựng pool, vì sqlx
    thử lại connection hỏng ở `after_connect` tới hết timeout rồi chỉ báo "pool timed out".
    Phía UI: `src/lib/connAdmin.ts` (thư mục, glob ẩn DB, ping), tab *Advanced* trong
    ConnectionDialog, *Connection info…* (thống kê lấy từ SQL log trong bộ nhớ).
19. Sửa biến server (`SET GLOBAL/SESSION`), `FLUSH`, đổi mật khẩu user.
    → **SESSION bỏ** vì truy vấn chạy trên pool nhiều connection; dùng startup script thay thế.
    Tạo user / đổi mật khẩu qua lệnh `set_user_password`: không ghi history, log chỉ thấy bản
    masked, PostgreSQL nhận verifier SCRAM-SHA-256 (mật khẩu non-ASCII gửi dạng chữ vì SASLprep).
20. SQLite `ATTACH`/`DETACH`.
    → Lưu trong profile (`sqlite_attach`), ATTACH trên mọi connection của pool; driver SQLite
    qualify theo schema ở mọi đường (entities, describe, DDL, sửa dòng, export, dump). ALTER bảng
    trong DB đã attach trả Unsupported.

Không làm: engine MSSQL/Firebird/Interbase/ClickHouse/ProxySQL, named pipe, Windows auth, in ấn,
SQL help từ server, tuỳ biến highlighter, mở CLI, SQLCipher.

---

## M7 — Bắt kịp HeidiSQL, đợt 2 (v1.3.0 — 2026-12-24) ✅ DONE (CHƯA test GUI, chưa thử MySQL 8 thật)

1. **Sửa mất thuộc tính + dừng truy vấn.** `TableDef` chứa mọi thuộc tính, dùng chung cho designer,
   structure sync, transfer, dump, copy table (`drivers/ddl_parse.rs`, `ddl_gen.rs`). Dừng: `query_id`
   trong `ExecOpts` + lệnh `cancel_query` (KILL QUERY / pg_cancel_backend / interrupt).
2. **Designer đầy đủ + quyền user.** `lib/tableDef.ts`, `components/designer/`; `lib/privileges.ts` diff
   quyền → GRANT/REVOKE. Nhận MariaDB bằng `SELECT VERSION()`, không theo engine của profile.
3. **Nhóm vừa và thấp.** Form object (`lib/objectForm.ts` + lệnh `save_object`), copy table
   (`lib/copyTable.ts`), import trùng khoá, bảo trì nhiều bảng, chèn file, sinh SQL, tab, phím tắt
   (`lib/shortcuts.ts`), SQL log ra file (`storage/sql_log.rs`).
   - `save_object` chạy trên connection tách khỏi pool, đặt `sql_mode`/`time_zone` gốc của object, vì
     MySQL lưu hai giá trị đó vào object lúc CREATE. Hỏng giữa chừng thì chạy lại định nghĩa cũ.
   - Đọc định nghĩa phải bật `full_values`, nếu không thân dài hơn 4096 ký tự bị cắt.

Test sống: `tests/table_ddl.rs` (`--ignored`, cần server vứt đi; xem đầu file).

**Múi giờ MySQL (ship trong v1.4.0).** Connection thường dùng múi giờ server (`.timezone(None)`); TIMESTAMP decode thành giờ
địa phương, không offset (MariaDB strict từ chối offset). Dump, transfer, compare, structure sync chạy trên pool riêng
ở UTC (`Connection::open_utc`), không đặt `SET time_zone` lên pool chính. Dump cũ nhận bằng dòng đầu file
(`is_own_dump`) và restore ở UTC. Test sống: `tests/mysql_time_zone.rs`, cần hai server khác múi giờ.

---

## M8 — Bắt kịp HeidiSQL, đợt 3 (v1.4.0 — 2026-12-24) ✅ DONE (CHƯA test trong app Tauri thật, chưa thử MySQL 8 thật)

1. **Sửa kết quả truy vấn.** `lib/editableResult.ts` chỉ cho sửa khi chắc chắn là `SELECT … FROM <một bảng>` thuần,
   có đủ khoá chính. Script có `USE`/`SET`/DDL thì chỉ đọc. Lưu xong chỉ chạy lại câu SELECT cuối.
   `components/grid/RowEditing.tsx` dùng chung cho tab bảng và kết quả truy vấn.
2. **Xoá object từ cây.** `lib/dropObjects.ts` sinh SQL, `components/tree/DropDialogs.tsx`; database/schema phải gõ tên.
3. **Dán vùng ô.** `lib/pasteCells.ts`; bắt sự kiện `paste` của window vì WebView chưa bật quyền đọc clipboard.
4. **Tham số `:name`.** `lib/queryParams.ts` thay thành literal theo dialect, bỏ qua chuỗi, comment và `::` của PostgreSQL.
5. **Nhớ cách xem bảng.** `stores/tableViews.ts`, nằm ở localStorage, không vào workspace export vì bộ lọc có thể chứa dữ liệu.
6. **Chạy tiếp khi lỗi.** `ExecOpts.stop_on_error`, `QueryResult.errors`; mất kết nối hoặc bấm Stop thì vẫn dừng.

---

## Thông báo cập nhật (v1.5.0 — 2026-12-24) ✅ DONE (CHƯA thử update thật từ bản cũ lên bản mới)

`lib/updateCheck.ts` (luật: một ngày một lần, so version), `stores/updates.ts` (hook `useAutoUpdateCheck`, nhớ bản đã thấy ở
localStorage `dbc.updates` để mở lại app vẫn báo mà không gọi mạng), nút trên `StatusBar`. Bản dev không tự kiểm.

---

## An toàn trên production (v1.6.0 — 2026-12-25)

- **Chỉ đọc.** `core/read_only.rs` bọc driver ngay lúc kết nối nên mọi lệnh lấy connection từ `AppState` đều bị chặn, kể cả lệnh
  thêm sau này (viết đủ mọi method của trait). Lớp hai là `read_only_statement` trong `session_setup`, chạy cả trước lẫn sau
  startup script. `core/sql_guard.rs` chỉ cho qua câu **đã biết là đọc**; đây là chống nhầm, không phải ranh giới bảo mật.
- **Hỏi trước.** `sql_guard::risks` (Rust, dùng chung bộ tách câu với lúc chạy) → `stores/guard.ts` → `GuardDialog`. `ipc.applyDdl`
  tự hỏi trên production nên các dialog không phải gọi riêng.
- **Commit thủ công.** `core/transaction.rs`: mỗi tab một connection tách khỏi pool, khoá theo `ExecOpts.tx_id` = id tab. MySQL dùng
  `autocommit = 0` (vẫn đúng sau commit ngầm của DDL), PG/SQLite dùng `BEGIN`. COMMIT/ROLLBACK gõ tay bị từ chối. PG: kiểm transaction
  còn sống trước COMMIT, vì COMMIT của transaction hỏng là rollback mà vẫn báo thành công.
- Script tự mở `BEGIN` ngoài chế độ này chạy trên connection riêng rồi đóng, không trả connection bẩn về pool.
- **Hỏi có/không:** chỉ dùng `askYesNo`/`confirmAction` (`stores/confirm.ts`) và luôn `await`. Plugin dialog của Tauri thay
  `window.confirm` bằng hàm async nên kết quả luôn truthy; `confirm.test.ts` quét mã nguồn để chặn dùng lại.
- Test: `src-tauri/tests/safety.rs` (SQLite luôn chạy; MySQL/MariaDB/PG cần server vứt đi). CI job `live-databases` chạy các test
  `--ignored` trên MySQL 5.7/8.0, MariaDB 10.4, PostgreSQL 17.
- **Key AI:** `core/ai.rs` gắn key ở backend, `storage/secrets.rs` giữ trong keyring (`ai:claude`, `ai:gemini`); webview chỉ biết có
  key hay chưa. `stores/aiKeys.ts` chuyển key cũ từ localStorage, chỉ xoá bản cũ khi keyring đã đọc lại đúng.
- **So sánh plan:** `lib/planCompare.ts` (hàm thuần) canh hai plan theo thứ tự duyệt, ghép bước cùng bảng; `stores/plans.ts` chỉ giữ
  trong bộ nhớ vì plan chứa giá trị của truy vấn. MariaDB cũ trả khoá `"table"` lặp trong cùng object: `uniqueKeys` trước khi parse.
