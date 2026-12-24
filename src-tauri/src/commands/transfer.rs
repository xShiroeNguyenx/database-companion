use std::collections::{BTreeMap, HashSet};
use std::io::{Read, Write};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::State;
use uuid::Uuid;

use crate::core::csv_import::{
    decode_sample, field_value, resolve_delimiter, resolve_encoding, DecodeReader, SNIFF_BYTES,
};
use crate::core::dump::{
    add_if_not_exists, drop_statement, object_file_name, preamble, script_statement,
    strip_definer, strip_table_auto_increment, Sink,
};
use crate::core::export::{ExportOptions, Exporter, Format};
use crate::core::query::{
    OnDuplicate,
    DdlPlan, EntityPath, ExecOpts, NamespacePath, QueryInput, QueryResult,
    RowChange,
};
use crate::core::session::SessionRegistry;
use crate::core::value::{with_full_values, DbValue};
use crate::drivers::sql_common::{on_duplicate_sql, split_statements, Dialect};
use crate::error::AppError;
use crate::state::AppState;

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ProgressEvent {
    Progress {
        rows: u64,
    },
    Done {
        rows: u64,
        /// Something the user should know about a finished job (skipped
        /// statements, objects that could not be read…).
        #[serde(skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    Error {
        message: String,
    },
}

fn done(rows: u64) -> ProgressEvent {
    ProgressEvent::Done { rows, note: None }
}

fn write_xlsx_cell(
    ws: &mut rust_xlsxwriter::Worksheet,
    row: u32,
    col: u16,
    v: &DbValue,
) -> Result<(), rust_xlsxwriter::XlsxError> {
    match v {
        DbValue::Null => Ok(()),
        DbValue::Bool(b) => ws.write_boolean(row, col, *b).map(|_| ()),
        DbValue::Int(i) => ws.write_number(row, col, *i as f64).map(|_| ()),
        DbValue::UInt(u) => ws.write_number(row, col, *u as f64).map(|_| ()),
        DbValue::Float(f) => ws.write_number(row, col, *f).map(|_| ()),
        DbValue::Decimal(s) | DbValue::Text(s) | DbValue::DateTime(s) | DbValue::ObjectId(s) => {
            ws.write_string(row, col, s).map(|_| ())
        }
        DbValue::TextPreview(s, _) => ws.write_string(row, col, s).map(|_| ()),
        DbValue::Bytes { base64, .. } => ws.write_string(row, col, base64).map(|_| ()),
        DbValue::Json(j) => ws.write_string(row, col, j.to_string()).map(|_| ()),
    }
}

fn xlsx_err(e: rust_xlsxwriter::XlsxError) -> AppError {
    AppError::Internal(e.to_string())
}

/// Feed every row of `qr` to `sink`, paging through its session; `on_page`
/// gets the running total after each page. The session is closed on error.
async fn drain_rows(
    sessions: &SessionRegistry,
    mut qr: QueryResult,
    mut sink: impl FnMut(&[DbValue]) -> Result<(), AppError>,
    mut on_page: impl FnMut(u64),
) -> Result<u64, AppError> {
    let mut total: u64 = 0;
    loop {
        let rows = std::mem::take(&mut qr.rows);
        for row in &rows {
            if let Err(e) = sink(row) {
                if let Some(sid) = &qr.session_id {
                    sessions.close(sid);
                }
                return Err(e);
            }
            total += 1;
        }
        on_page(total);
        match &qr.session_id {
            Some(sid) if qr.has_more => {
                let page = sessions.fetch(sid, 1000).await?;
                qr.rows = page.rows;
                qr.has_more = page.has_more;
                if !page.has_more {
                    qr.session_id = None;
                }
            }
            _ => break,
        }
    }
    Ok(total)
}

fn progress_every(total: u64) -> bool {
    total % 5000 < 1000
}

/// Stream a query straight to a file in Rust — rows never cross IPC.
/// Returns a job id; progress arrives on the channel; cancel with
/// `cancel_job`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_query(
    state: State<'_, AppState>,
    profile_id: String,
    input: QueryInput,
    opts: Option<ExecOpts>,
    format: String,
    table_name: Option<String>,
    path: String,
    export_opts: Option<ExportOptions>,
    on_progress: Channel<ProgressEvent>,
) -> Result<String, AppError> {
    let conn = state.connection(&profile_id)?;
    let dialect = dialect_of(&state.profiles.get(&profile_id)?.engine);
    let sessions = state.sessions.clone();
    let job_id = Uuid::new_v4().to_string();
    // Validate the format up front so a typo fails the call, not the job.
    let text_format = if format == "xlsx" { None } else { Some(Format::parse(&format)?) };
    let export_opts = export_opts.unwrap_or_default();
    let title = table_name.unwrap_or_default();

    let mut opts = opts.unwrap_or_default();
    opts.batch_size = 1000;

    let handle = tauri::async_runtime::spawn(with_full_values(async move {
        let progress = |n: u64| {
            if progress_every(n) {
                let _ = on_progress.send(ProgressEvent::Progress { rows: n });
            }
        };
        let result: Result<u64, AppError> = async {
            let qr = conn.execute(input, opts, &sessions).await?;
            let col_names: Vec<String> = qr.columns.iter().map(|c| c.name.clone()).collect();

            let Some(fmt) = text_format else {
                // Excel: constant-memory worksheet (rows flushed to a temp
                // file as we go), saved at the end.
                let mut workbook = rust_xlsxwriter::Workbook::new();
                let ws = workbook.add_worksheet_with_constant_memory();
                for (c, name) in col_names.iter().enumerate() {
                    ws.write_string(0, c as u16, name).map_err(xlsx_err)?;
                }
                let mut r: u32 = 1;
                let total = drain_rows(
                    &sessions,
                    qr,
                    |row| {
                        for (c, v) in row.iter().enumerate() {
                            write_xlsx_cell(ws, r, c as u16, v).map_err(xlsx_err)?;
                        }
                        r += 1;
                        Ok(())
                    },
                    progress,
                )
                .await?;
                workbook.save(&path).map_err(xlsx_err)?;
                return Ok(total);
            };

            let mut ex = Exporter::new(fmt, dialect, &title, col_names, export_opts)?;
            let mut w = std::io::BufWriter::new(std::fs::File::create(&path)?);
            w.write_all(ex.header().as_bytes())?;
            let total = drain_rows(
                &sessions,
                qr,
                |row| Ok(w.write_all(ex.row(row).as_bytes())?),
                progress,
            )
            .await?;
            w.write_all(ex.finish().as_bytes())?;
            // Surface a full disk here instead of reporting success.
            w.flush()?;
            Ok(total)
        }
        .await;
        let _ = on_progress.send(match result {
            Ok(n) => done(n),
            Err(e) => ProgressEvent::Error { message: e.to_string() },
        });
    }));

    state.jobs.insert(job_id.clone(), handle);
    Ok(job_id)
}

/// Clipboard copies are capped: past this the user should export to a file.
const CLIPBOARD_CAP: usize = 20 * 1024 * 1024;

#[derive(Serialize)]
pub struct ExportText {
    pub text: String,
    pub rows: u64,
}

/// Same formats as `export_query`, returned as text for the clipboard.
#[tauri::command]
pub async fn export_query_text(
    state: State<'_, AppState>,
    profile_id: String,
    input: QueryInput,
    opts: Option<ExecOpts>,
    format: String,
    table_name: Option<String>,
    export_opts: Option<ExportOptions>,
) -> Result<ExportText, AppError> {
    let conn = state.connection(&profile_id)?;
    let dialect = dialect_of(&state.profiles.get(&profile_id)?.engine);
    let sessions = state.sessions.clone();
    let fmt = Format::parse(&format)?;
    let title = table_name.unwrap_or_default();
    let mut opts = opts.unwrap_or_default();
    opts.batch_size = 1000;
    with_full_values(async move {
        let qr = conn.execute(input, opts, &sessions).await?;
        let cols: Vec<String> = qr.columns.iter().map(|c| c.name.clone()).collect();
        let mut ex = Exporter::new(fmt, dialect, &title, cols, export_opts.unwrap_or_default())?;
        let mut text = ex.header();
        let rows = drain_rows(
            &sessions,
            qr,
            |row| {
                text.push_str(&ex.row(row));
                if text.len() > CLIPBOARD_CAP {
                    return Err(AppError::Query(
                        "result is over 20 MB: too large for the clipboard, export to a file instead"
                            .into(),
                    ));
                }
                Ok(())
            },
            |_| {},
        )
        .await?;
        text.push_str(&ex.finish());
        Ok(ExportText { text, rows })
    })
    .await
}

#[tauri::command]
pub async fn cancel_job(state: State<'_, AppState>, job_id: String) -> Result<(), AppError> {
    if let Some((_, handle)) = state.jobs.remove(&job_id) {
        handle.abort();
    }
    Ok(())
}

// ---------- CSV import ----------

#[derive(Serialize)]
pub struct CsvPreview {
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    /// The separator actually used (`"\t"` for tab) — detected when "auto".
    pub delimiter: String,
    /// The encoding actually used (WHATWG name) — detected when "auto".
    pub encoding: String,
}

fn read_sample(path: &str) -> Result<Vec<u8>, AppError> {
    let mut sample = Vec::with_capacity(SNIFF_BYTES);
    std::fs::File::open(path)?.take(SNIFF_BYTES as u64).read_to_end(&mut sample)?;
    Ok(sample)
}

/// A CSV reader over `path` decoded to UTF-8, with the resolved settings.
type CsvSource = (csv::Reader<DecodeReader<std::fs::File>>, &'static encoding_rs::Encoding, u8);

fn open_csv(
    path: &str,
    has_header: bool,
    delimiter: Option<&str>,
    encoding: Option<&str>,
) -> Result<CsvSource, AppError> {
    let sample = read_sample(path)?;
    let enc = resolve_encoding(encoding, &sample)?;
    let delim = resolve_delimiter(delimiter, &decode_sample(&sample, enc))?;
    let rdr = csv::ReaderBuilder::new()
        .has_headers(has_header)
        .flexible(true)
        .delimiter(delim)
        .from_reader(DecodeReader::new(std::fs::File::open(path)?, enc));
    Ok((rdr, enc, delim))
}

fn csv_err(e: csv::Error) -> AppError {
    AppError::Query(format!("CSV: {e}"))
}

#[tauri::command]
pub async fn import_csv_preview(
    path: String,
    has_header: bool,
    delimiter: Option<String>,
    encoding: Option<String>,
) -> Result<CsvPreview, AppError> {
    let (mut rdr, enc, delim) =
        open_csv(&path, has_header, delimiter.as_deref(), encoding.as_deref())?;
    let headers: Vec<String> = if has_header {
        rdr.headers().map_err(csv_err)?.iter().map(|s| s.to_string()).collect()
    } else {
        vec![]
    };
    let mut rows = Vec::new();
    for rec in rdr.records().take(20) {
        let rec = rec.map_err(csv_err)?;
        rows.push(rec.iter().map(|s| s.to_string()).collect());
    }
    let headers = if headers.is_empty() {
        (0..rows.first().map(|r: &Vec<String>| r.len()).unwrap_or(0))
            .map(|i| format!("column_{}", i + 1))
            .collect()
    } else {
        headers
    };
    Ok(CsvPreview {
        headers,
        rows,
        delimiter: (delim as char).to_string(),
        encoding: enc.name().to_string(),
    })
}

fn yes() -> bool {
    true
}

#[derive(Deserialize)]
pub struct CsvImportSpec {
    pub path: String,
    pub has_header: bool,
    /// Per-CSV-column target table column; `None` = skip this CSV column.
    pub mapping: Vec<Option<String>>,
    /// One character, `"\t"`, or `"auto"`/absent to detect.
    #[serde(default)]
    pub delimiter: Option<String>,
    /// WHATWG label, or `"auto"`/absent to detect.
    #[serde(default)]
    pub encoding: Option<String>,
    #[serde(default = "yes")]
    pub empty_is_null: bool,
    /// Treat a bare `\N` (MySQL `SELECT … INTO OUTFILE`) as NULL.
    #[serde(default)]
    pub backslash_n_null: bool,
    /// `"rows"` (default): row-by-row through the grid's insert path.
    /// `"bulk"`: PG `COPY`, others multi-row INSERT — much faster.
    #[serde(default)]
    pub method: Option<String>,
    /// Empty the table before the first row.
    #[serde(default)]
    pub truncate: bool,
    /// Rows whose key exists: `"error"` (default), `"skip"` or `"update"`.
    /// The last two always use the bulk path.
    #[serde(default)]
    pub on_duplicate: Option<String>,
}

/// Rows per `bulk_insert_text` call (one COPY / one transaction each).
const BULK_BATCH: usize = 5000;

#[tauri::command]
pub async fn import_csv(
    state: State<'_, AppState>,
    profile_id: String,
    entity: EntityPath,
    spec: CsvImportSpec,
    on_progress: Channel<ProgressEvent>,
) -> Result<String, AppError> {
    let conn = state.connection(&profile_id)?;
    let job_id = Uuid::new_v4().to_string();

    // Check the mapping before any row is written.
    let targets: Vec<(usize, String)> = spec
        .mapping
        .iter()
        .enumerate()
        .filter_map(|(i, t)| t.clone().map(|t| (i, t)))
        .collect();
    if targets.is_empty() {
        return Err(AppError::Query("no CSV column is mapped to a table column".into()));
    }
    let mut seen = HashSet::new();
    for (_, t) in &targets {
        if !seen.insert(t.as_str()) {
            return Err(AppError::Query(format!("two CSV columns are mapped to '{t}'")));
        }
    }
    let on_dup = match spec.on_duplicate.as_deref() {
        None | Some("error") => OnDuplicate::Fail,
        Some("skip") => OnDuplicate::Skip,
        Some("update") => {
            let meta = conn.describe(&entity).await?;
            OnDuplicate::Update(meta.columns.into_iter().filter(|c| c.is_pk).map(|c| c.name).collect())
        }
        Some(other) => return Err(AppError::Query(format!("unknown duplicate mode '{other}'"))),
    };
    // Report an impossible combination before anything is emptied or written.
    let names: Vec<String> = targets.iter().map(|(_, t)| t.clone()).collect();
    on_duplicate_sql(dialect_of(&state.profiles.get(&profile_id)?.engine), &names, &on_dup)?;
    let bulk = spec.method.as_deref() == Some("bulk") || on_dup != OnDuplicate::Fail;
    if spec.truncate {
        // Read the whole file once first: a broken one must not cost the table its rows.
        let (mut check, _, _) =
            open_csv(&spec.path, spec.has_header, spec.delimiter.as_deref(), spec.encoding.as_deref())?;
        if let Some(e) = check.records().find_map(|r| r.err()) {
            return Err(csv_err(e));
        }
        conn.apply_ddl(conn.table_ops(&entity, "truncate", "").await?).await?;
    }
    let (rdr, _, _) =
        open_csv(&spec.path, spec.has_header, spec.delimiter.as_deref(), spec.encoding.as_deref())?;

    let handle = tauri::async_runtime::spawn(async move {
        let mut rdr = rdr;
        let columns: Vec<String> = targets.iter().map(|(_, t)| t.clone()).collect();
        // Line numbers in errors count the header too, like an editor would.
        let first_line: u64 = if spec.has_header { 2 } else { 1 };
        let mut total: u64 = 0;
        let mut rows_batch: Vec<RowChange> = Vec::new();
        let mut bulk_batch: Vec<Vec<Option<String>>> = Vec::new();

        let result: Result<(), AppError> = async {
            for (n, rec) in rdr.records().enumerate() {
                let rec = rec.map_err(csv_err)?;
                let vals: Vec<Option<String>> = targets
                    .iter()
                    .map(|(i, _)| {
                        field_value(rec.get(*i).unwrap_or(""), spec.empty_is_null, spec.backslash_n_null)
                    })
                    .collect();
                if bulk {
                    bulk_batch.push(vals);
                    if bulk_batch.len() >= BULK_BATCH {
                        let chunk = std::mem::take(&mut bulk_batch);
                        total += conn.bulk_insert_text(&entity, &columns, chunk, &on_dup).await.map_err(|e| {
                            AppError::Query(format!("rows up to line {}: {e}", first_line + n as u64))
                        })?;
                        let _ = on_progress.send(ProgressEvent::Progress { rows: total });
                    }
                } else {
                    let values: BTreeMap<String, DbValue> = columns
                        .iter()
                        .cloned()
                        .zip(vals.into_iter().map(|v| v.map(DbValue::Text).unwrap_or(DbValue::Null)))
                        .collect();
                    rows_batch.push(RowChange { op: "insert".into(), pk: BTreeMap::new(), values });
                    if rows_batch.len() >= 200 {
                        let chunk = std::mem::take(&mut rows_batch);
                        let k = chunk.len() as u64;
                        conn.apply_row_changes(&entity, chunk, false).await.map_err(|e| {
                            AppError::Query(format!("rows up to line {}: {e}", first_line + n as u64))
                        })?;
                        total += k;
                        let _ = on_progress.send(ProgressEvent::Progress { rows: total });
                    }
                }
            }
            if !bulk_batch.is_empty() {
                total += conn.bulk_insert_text(&entity, &columns, bulk_batch, &on_dup).await?;
            }
            if !rows_batch.is_empty() {
                let k = rows_batch.len() as u64;
                conn.apply_row_changes(&entity, rows_batch, false).await?;
                total += k;
            }
            Ok(())
        }
        .await;
        let _ = on_progress.send(match result {
            Ok(()) => done(total),
            Err(e) => ProgressEvent::Error {
                message: format!("{e} ({total} row(s) were imported before this)"),
            },
        });
    });

    state.jobs.insert(job_id.clone(), handle);
    Ok(job_id)
}

/// Run a .sql script file (statement splitting happens in the driver).
#[tauri::command]
pub async fn run_sql_file(
    state: State<'_, AppState>,
    profile_id: String,
    path: String,
    opts: Option<ExecOpts>,
) -> Result<crate::core::query::QueryResult, AppError> {
    let text = read_script(&path).await?;
    let conn = state.connection(&profile_id)?;
    conn.execute(QueryInput::Sql { text }, opts.unwrap_or_default(), &state.sessions).await
}

/// A script file as text; `.gz` files (compressed dumps) are inflated.
async fn read_script(path: &str) -> Result<String, AppError> {
    let bytes = tokio::fs::read(path).await?;
    if path.to_ascii_lowercase().ends_with(".gz") {
        let mut text = String::new();
        flate2::read::GzDecoder::new(bytes.as_slice()).read_to_string(&mut text)?;
        Ok(text)
    } else {
        String::from_utf8(bytes)
            .map_err(|_| AppError::Query("the script is not valid UTF-8".into()))
    }
}

// ---------- Phase 15: dump / restore / transfer ----------

fn quote_ident(engine: &str, id: &str) -> String {
    if engine == "mysql" || engine == "mariadb" {
        format!("`{}`", id.replace('`', "``"))
    } else {
        format!("\"{}\"", id.replace('"', "\"\""))
    }
}

fn qualify(engine: &str, ns: &NamespacePath, name: &str) -> String {
    if (engine == "mysql" || engine == "mariadb") && ns.database.as_deref().is_some_and(|d| !d.is_empty())
    {
        format!("{}.{}", quote_ident(engine, ns.database.as_deref().unwrap()), quote_ident(engine, name))
    } else if engine == "postgres" && ns.schema.as_deref().is_some_and(|s| !s.is_empty()) {
        format!("{}.{}", quote_ident(engine, ns.schema.as_deref().unwrap()), quote_ident(engine, name))
    } else if let Some(db) = ns
        .database
        .as_deref()
        .filter(|d| engine == "sqlite" && !d.is_empty() && !d.eq_ignore_ascii_case("main"))
    {
        // A database ATTACHed to a SQLite connection.
        format!("{}.{}", quote_ident(engine, db), quote_ident(engine, name))
    } else {
        quote_ident(engine, name)
    }
}

fn dialect_of(engine: &str) -> Dialect {
    match engine {
        "postgres" => Dialect::Postgres,
        "sqlite" => Dialect::Sqlite,
        _ => Dialect::Mysql,
    }
}

#[derive(Deserialize)]
pub struct DumpOpts {
    pub structure: bool,
    pub data: bool,
    /// `None` = every object; otherwise only these, each `kind:name` (or a
    /// bare name, which matches any kind).
    pub tables: Option<Vec<String>>,
    /// `DROP … IF EXISTS` before each CREATE.
    #[serde(default = "yes")]
    pub drop: bool,
    /// `CREATE TABLE IF NOT EXISTS`.
    #[serde(default)]
    pub if_not_exists: bool,
    /// Rows per INSERT (default 500); 1 = one statement per row.
    #[serde(default)]
    pub rows_per_insert: Option<usize>,
    /// Byte cap per INSERT (default 1 MiB, below MySQL's max_allowed_packet).
    #[serde(default)]
    pub max_insert_bytes: Option<usize>,
    /// Wrap the script in a transaction.
    #[serde(default)]
    pub transaction: bool,
    /// MySQL `FOREIGN_KEY_CHECKS=0` / SQLite `PRAGMA foreign_keys=OFF`.
    #[serde(default)]
    pub disable_fk_checks: bool,
    /// MySQL: drop `DEFINER=` from views, triggers and routines.
    #[serde(default)]
    pub strip_definer: bool,
    /// MySQL: drop the `AUTO_INCREMENT=n` table option.
    #[serde(default)]
    pub strip_auto_increment: bool,
    /// gzip the output (`.sql.gz`).
    #[serde(default)]
    pub compress: bool,
    /// `path` is a folder; one file per object.
    #[serde(default)]
    pub split_files: bool,
}

/// Dump order: tables (with data) first, then what depends on them.
const DUMP_KINDS: [&str; 6] = ["table", "view", "function", "procedure", "event", "trigger"];

/// Dump a namespace to a `.sql` file (or a folder of them) — structure and
/// INSERTs. A practical backup, not a full replacement for mysqldump/pg_dump
/// (no users/grants; PG sequences are not dumped).
#[tauri::command]
pub async fn dump_database(
    state: State<'_, AppState>,
    profile_id: String,
    namespace: NamespacePath,
    path: String,
    opts: DumpOpts,
    on_progress: Channel<ProgressEvent>,
) -> Result<String, AppError> {
    let conn = state.connection(&profile_id)?;
    let engine = state.profiles.get(&profile_id)?.engine;
    let sessions = state.sessions.clone();
    let job_id = Uuid::new_v4().to_string();

    let handle = tauri::async_runtime::spawn(with_full_values(async move {
        let mut total: u64 = 0;
        let mut skipped: Vec<String> = Vec::new();
        let result = dump_to(
            &conn, &sessions, &engine, &namespace, &path, &opts, &on_progress, &mut total, &mut skipped,
        )
        .await;
        let _ = on_progress.send(match result {
            Ok(()) => ProgressEvent::Done {
                rows: total,
                note: (!skipped.is_empty())
                    .then(|| format!("not dumped: {}", skipped.join("; "))),
            },
            Err(e) => ProgressEvent::Error { message: e.to_string() },
        });
    }));

    state.jobs.insert(job_id.clone(), handle);
    Ok(job_id)
}

#[allow(clippy::too_many_arguments)]
async fn dump_to(
    conn: &std::sync::Arc<dyn crate::core::driver::Connection>,
    sessions: &SessionRegistry,
    engine: &str,
    ns: &NamespacePath,
    path: &str,
    opts: &DumpOpts,
    on_progress: &Channel<ProgressEvent>,
    total: &mut u64,
    skipped: &mut Vec<String>,
) -> Result<(), AppError> {
    let dialect = dialect_of(engine);
    let ents = conn.entities(ns).await?;
    let want = |kind: &str, name: &str| {
        opts.tables
            .as_ref()
            .map(|t| t.iter().any(|x| x == name || x.strip_prefix(kind).and_then(|r| r.strip_prefix(':')) == Some(name)))
            .unwrap_or(true)
    };
    let mut picked: Vec<&crate::core::query::Entity> = ents
        .iter()
        .filter(|e| DUMP_KINDS.contains(&e.kind.as_str()) && want(&e.kind, &e.name))
        .filter(|e| opts.structure || e.kind == "table")
        .collect();
    picked.sort_by_key(|e| DUMP_KINDS.iter().position(|k| *k == e.kind).unwrap_or(99));

    let label = ns.database.as_deref().or(ns.schema.as_deref()).unwrap_or("main");
    let header = format!(
        "-- Database Companion dump of {label} ({engine})\n-- {}\n\n",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S")
    );
    let disable_fk = opts.disable_fk_checks && dialect != Dialect::Postgres;
    let (pre, post) = preamble(dialect, disable_fk, opts.transaction);

    if opts.split_files {
        let dir = std::path::PathBuf::from(path);
        std::fs::create_dir_all(&dir)?;
        let mut used = HashSet::new();
        for ent in picked {
            let file = dir.join(object_file_name(&ent.name, &ent.kind, opts.compress, &mut used));
            let mut w = Sink::create(&file, opts.compress)?;
            w.write_all(header.as_bytes())?;
            w.write_all(pre.as_bytes())?;
            dump_object(conn, sessions, engine, dialect, ns, ent, opts, &mut w, total, skipped).await?;
            w.write_all(post.as_bytes())?;
            w.finish()?;
            let _ = on_progress.send(ProgressEvent::Progress { rows: *total });
        }
    } else {
        let mut w = Sink::create(std::path::Path::new(path), opts.compress)?;
        w.write_all(header.as_bytes())?;
        w.write_all(pre.as_bytes())?;
        for ent in picked {
            dump_object(conn, sessions, engine, dialect, ns, ent, opts, &mut w, total, skipped).await?;
            let _ = on_progress.send(ProgressEvent::Progress { rows: *total });
        }
        w.write_all(post.as_bytes())?;
        w.finish()?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn dump_object(
    conn: &std::sync::Arc<dyn crate::core::driver::Connection>,
    sessions: &SessionRegistry,
    engine: &str,
    dialect: Dialect,
    ns: &NamespacePath,
    ent: &crate::core::query::Entity,
    opts: &DumpOpts,
    w: &mut Sink,
    total: &mut u64,
    skipped: &mut Vec<String>,
) -> Result<(), AppError> {
    let qualified = qualify(engine, ns, &ent.name);
    if opts.structure {
        let ep = EntityPath { namespace: ns.clone(), name: ent.name.clone() };
        match conn.object_definition(&ep, &ent.kind).await {
            Ok(mut ddl) => {
                if dialect == Dialect::Mysql && opts.strip_definer {
                    ddl = strip_definer(&ddl);
                }
                if ent.kind == "table" {
                    if dialect == Dialect::Postgres && opts.data {
                        // The dumped rows carry their own ids.
                        ddl = ddl.replace("GENERATED ALWAYS AS IDENTITY", "GENERATED BY DEFAULT AS IDENTITY");
                    }
                    if dialect == Dialect::Mysql && opts.strip_auto_increment {
                        ddl = strip_table_auto_increment(&ddl);
                    }
                    if opts.if_not_exists {
                        ddl = add_if_not_exists(&ddl);
                    }
                }
                writeln!(w, "-- {} {}", ent.kind, ent.name)?;
                if opts.drop {
                    if let Some(d) = drop_statement(dialect, &ent.kind, &qualified) {
                        w.write_all(d.as_bytes())?;
                    }
                }
                w.write_all(script_statement(dialect, &ent.kind, &ddl).as_bytes())?;
            }
            // A table without its CREATE would leave the data unusable.
            Err(e) if ent.kind == "table" => return Err(e),
            Err(e) => {
                let msg = e.to_string().replace('\n', " ");
                writeln!(w, "-- skipped {} {}: {msg}\n", ent.kind, ent.name)?;
                skipped.push(format!("{} {} ({msg})", ent.kind, ent.name));
            }
        }
    }
    if opts.data && ent.kind == "table" {
        dump_table_data(conn, sessions, dialect, ns, &ent.name, &qualified, opts, w, total).await?;
        if dialect == Dialect::Postgres {
            let ep = EntityPath { namespace: ns.clone(), name: ent.name.clone() };
            dump_identity_values(conn, &ep, &qualified, w).await?;
        }
    }
    Ok(())
}

/// The column list to read when a table has generated columns (no engine
/// accepts values for them on INSERT); `None` = all columns.
async fn insertable_columns(
    conn: &std::sync::Arc<dyn crate::core::driver::Connection>,
    dialect: Dialect,
    entity: &EntityPath,
) -> Result<Option<String>, AppError> {
    let def = conn.table_def(entity).await?;
    if !def.columns.iter().any(|c| c.generated.is_some()) {
        return Ok(None);
    }
    let cols: Vec<String> = def
        .columns
        .iter()
        .filter(|c| c.generated.is_none())
        .map(|c| dialect.quote_ident(&c.name))
        .collect();
    Ok(Some(cols.join(", ")))
}

/// Advance identity sequences past the rows a PostgreSQL dump inserted.
async fn dump_identity_values(
    conn: &std::sync::Arc<dyn crate::core::driver::Connection>,
    entity: &EntityPath,
    qualified: &str,
    w: &mut Sink,
) -> Result<(), AppError> {
    let mut def = conn.table_def(entity).await?;
    crate::drivers::ddl_gen::pg_serial_to_identity(&mut def);
    for c in def.columns.iter().filter(|c| c.auto_increment) {
        let col = Dialect::Postgres.quote_ident(&c.name);
        let lit = |s: &str| format!("'{}'", s.replace('\'', "''"));
        writeln!(
            w,
            "SELECT setval(pg_get_serial_sequence({}, {}), MAX({col})) FROM {qualified} HAVING MAX({col}) IS NOT NULL;\n",
            lit(qualified),
            lit(&c.name)
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn dump_table_data(
    conn: &std::sync::Arc<dyn crate::core::driver::Connection>,
    sessions: &SessionRegistry,
    dialect: Dialect,
    ns: &NamespacePath,
    table: &str,
    qualified: &str,
    opts: &DumpOpts,
    w: &mut Sink,
    total: &mut u64,
) -> Result<(), AppError> {
    let entity = EntityPath { namespace: ns.clone(), name: table.to_string() };
    let fields = insertable_columns(conn, dialect, &entity).await?.unwrap_or_else(|| "*".into());
    let qr = conn
        .execute(
            QueryInput::Sql { text: format!("SELECT {fields} FROM {qualified}") },
            ExecOpts { namespace: Some(ns.clone()), batch_size: 1000, ..Default::default() },
            sessions,
        )
        .await?;
    let cols: Vec<String> = qr.columns.iter().map(|c| c.name.clone()).collect();
    let mut ex = Exporter::new(
        Format::Sql,
        dialect,
        table,
        cols,
        ExportOptions {
            rows_per_insert: opts.rows_per_insert.unwrap_or(500).max(1),
            max_insert_bytes: opts.max_insert_bytes.unwrap_or(0),
            ..Default::default()
        },
    )?
    .with_table_sql(qualified.to_string());
    let n = drain_rows(sessions, qr, |row| Ok(w.write_all(ex.row(row).as_bytes())?), |_| {}).await?;
    w.write_all(ex.finish().as_bytes())?;
    if n > 0 {
        w.write_all(b"\n")?;
    }
    *total += n;
    Ok(())
}

/// Restore: split a .sql (or .sql.gz) file and run the statements in order on
/// one dedicated connection, with progress. `stop_on_error` aborts (and rolls
/// back an open transaction) at the first failure; otherwise failures are
/// counted and the first one is reported at the end.
#[tauri::command]
pub async fn run_sql_file_progress(
    state: State<'_, AppState>,
    profile_id: String,
    path: String,
    stop_on_error: bool,
    on_progress: Channel<ProgressEvent>,
) -> Result<String, AppError> {
    let conn = state.connection(&profile_id)?;
    let engine = state.profiles.get(&profile_id)?.engine;
    let job_id = Uuid::new_v4().to_string();

    let handle = tauri::async_runtime::spawn(async move {
        let result: Result<crate::core::driver::ScriptOutcome, AppError> = async {
            let text = read_script(&path).await?;
            let stmts = split_statements(&text, dialect_of(&engine));
            drop(text);
            let progress = |n: u64| {
                if n.is_multiple_of(50) {
                    let _ = on_progress.send(ProgressEvent::Progress { rows: n });
                }
            };
            conn.run_statements(stmts, stop_on_error, &progress).await
        }
        .await;
        let _ = on_progress.send(match result {
            Ok(out) => ProgressEvent::Done {
                rows: out.done,
                note: out.first_error.map(|e| format!("{} statement(s) failed; first: {e}", out.failed)),
            },
            Err(e) => ProgressEvent::Error { message: e.to_string() },
        });
    });

    state.jobs.insert(job_id.clone(), handle);
    Ok(job_id)
}

#[derive(Deserialize)]
pub struct TransferSpec {
    pub src_profile: String,
    pub src_namespace: NamespacePath,
    pub tables: Vec<String>,
    pub dest_profile: String,
    pub dest_namespace: NamespacePath,
    pub create_tables: bool,
}

/// Copy tables between two same-engine connections: recreate the structure on
/// the destination (optional) then stream rows in batches.
#[tauri::command]
pub async fn data_transfer(
    state: State<'_, AppState>,
    spec: TransferSpec,
    on_progress: Channel<ProgressEvent>,
) -> Result<String, AppError> {
    let src = state.connection(&spec.src_profile)?;
    let dest = state.connection(&spec.dest_profile)?;
    let src_engine = state.profiles.get(&spec.src_profile)?.engine;
    let dest_engine = state.profiles.get(&spec.dest_profile)?.engine;
    let sessions = state.sessions.clone();
    let job_id = Uuid::new_v4().to_string();

    let handle = tauri::async_runtime::spawn(with_full_values(async move {
        let send_err = |msg: String| {
            let _ = on_progress.send(ProgressEvent::Error { message: msg });
        };
        let norm = |e: &str| if e == "mariadb" { "mysql" } else { e }.to_string();
        let cross_engine = norm(&src_engine) != norm(&dest_engine);

        let mut total: u64 = 0;
        for table in &spec.tables {
            let src_entity = EntityPath { namespace: spec.src_namespace.clone(), name: table.clone() };
            let dest_entity = EntityPath { namespace: spec.dest_namespace.clone(), name: table.clone() };

            if spec.create_tables {
                let mut def = match src.table_def(&src_entity).await {
                    Ok(d) => d,
                    Err(e) => return send_err(e.to_string()),
                };
                crate::drivers::ddl_gen::pg_serial_to_identity(&mut def);
                // The rows bring their own ids, which ALWAYS would refuse.
                def.columns.iter_mut().filter(|c| c.auto_increment).for_each(|c| {
                    if c.extra.as_deref() == Some("ALWAYS") {
                        c.extra = None;
                    }
                });
                // Cross-engine: translate column types to the destination dialect.
                if cross_engine {
                    def.make_portable();
                    for col in &mut def.columns {
                        col.data_type = crate::drivers::sql_common::map_data_type(
                            &src_engine,
                            &dest_engine,
                            &col.data_type,
                        );
                    }
                }
                let stmts = match dest
                    .generate_ddl(&DdlPlan::Create { namespace: spec.dest_namespace.clone(), table: Box::new(def) })
                    .await
                {
                    Ok(s) => s,
                    Err(e) => return send_err(e.to_string()),
                };
                if let Err(e) = dest.apply_ddl(stmts).await {
                    return send_err(format!("create {table}: {e}"));
                }
            }

            let qualified = qualify(&src_engine, &spec.src_namespace, table);
            let fields = match insertable_columns(&src, dialect_of(&src_engine), &src_entity).await {
                // Across engines generated columns were created as plain ones.
                Ok(Some(f)) if !cross_engine => f,
                Ok(_) => "*".to_string(),
                Err(e) => return send_err(e.to_string()),
            };
            let mut qr = match src
                .execute(
                    QueryInput::Sql { text: format!("SELECT {fields} FROM {qualified}") },
                    ExecOpts { namespace: Some(spec.src_namespace.clone()), batch_size: 1000, ..Default::default() },
                    &sessions,
                )
                .await
            {
                Ok(r) => r,
                Err(e) => return send_err(e.to_string()),
            };
            let col_names: Vec<String> = qr.columns.iter().map(|c| c.name.clone()).collect();
            // MySQL hands over a readable BLOB as text; another engine's
            // binary column must get it as bytes.
            let binary: HashSet<String> = match src.describe(&src_entity).await {
                Ok(m) if cross_engine => m
                    .columns
                    .into_iter()
                    .filter(|c| {
                        let t = c.data_type.to_lowercase();
                        t.contains("blob") || t.contains("binary")
                    })
                    .map(|c| c.name)
                    .collect(),
                _ => HashSet::new(),
            };

            loop {
                let rows = std::mem::take(&mut qr.rows);
                for chunk in rows.chunks(200) {
                    let changes: Vec<RowChange> = chunk
                        .iter()
                        .map(|row| {
                            let mut values = BTreeMap::new();
                            for (i, name) in col_names.iter().enumerate() {
                                let v = match row.get(i) {
                                    Some(DbValue::Text(s)) if binary.contains(name) => {
                                        use base64::Engine;
                                        DbValue::Bytes {
                                            base64: base64::engine::general_purpose::STANDARD.encode(s),
                                            len: s.len(),
                                        }
                                    }
                                    v => v.cloned().unwrap_or(DbValue::Null),
                                };
                                values.insert(name.clone(), v);
                            }
                            RowChange { op: "insert".into(), pk: BTreeMap::new(), values }
                        })
                        .collect();
                    if changes.is_empty() {
                        continue;
                    }
                    let n = changes.len() as u64;
                    if let Err(e) = dest.apply_row_changes(&dest_entity, changes, false).await {
                        return send_err(format!("insert into {table}: {e}"));
                    }
                    total += n;
                }
                let _ = on_progress.send(ProgressEvent::Progress { rows: total });
                match &qr.session_id {
                    Some(sid) if qr.has_more => {
                        let page = match sessions.fetch(sid, 1000).await {
                            Ok(p) => p,
                            Err(e) => return send_err(e.to_string()),
                        };
                        qr.rows = page.rows;
                        qr.has_more = page.has_more;
                        if !page.has_more {
                            qr.session_id = None;
                        }
                    }
                    _ => break,
                }
            }
        }
        let _ = on_progress.send(done(total));
    }));

    state.jobs.insert(job_id.clone(), handle);
    Ok(job_id)
}

#[derive(Deserialize)]
pub struct CompareSpec {
    pub src_profile: String,
    pub src_entity: EntityPath,
    pub dst_profile: String,
    pub dst_entity: EntityPath,
}

#[derive(Serialize)]
pub struct CompareResult {
    pub added: usize,
    pub removed: usize,
    pub changed: usize,
    pub identical: usize,
    /// DML making the target match the source, for preview-then-run.
    pub statements: Vec<String>,
    /// True if either side hit the row cap (result is partial).
    pub truncated: bool,
}

/// Compare is an in-memory diff; cap each side so a huge table can't OOM.
const COMPARE_CAP: usize = 50_000;

/// Drain a `SELECT *` fully (up to `COMPARE_CAP` rows) into memory.
async fn read_all_rows(
    conn: &std::sync::Arc<dyn crate::core::driver::Connection>,
    sessions: &crate::core::session::SessionRegistry,
    entity: &EntityPath,
    engine: &str,
) -> Result<(Vec<String>, Vec<Vec<DbValue>>, bool), AppError> {
    let qualified = qualify(engine, &entity.namespace, &entity.name);
    let mut qr = conn
        .execute(
            QueryInput::Sql { text: format!("SELECT * FROM {qualified}") },
            ExecOpts { namespace: Some(entity.namespace.clone()), batch_size: 1000, ..Default::default() },
            sessions,
        )
        .await?;
    let cols: Vec<String> = qr.columns.iter().map(|c| c.name.clone()).collect();
    let mut rows: Vec<Vec<DbValue>> = Vec::new();
    let mut truncated = false;
    loop {
        rows.append(&mut qr.rows);
        if rows.len() >= COMPARE_CAP {
            truncated = true;
            if let Some(sid) = &qr.session_id {
                sessions.close(sid);
            }
            break;
        }
        match &qr.session_id {
            Some(sid) if qr.has_more => {
                let page = sessions.fetch(sid, 1000).await?;
                qr.rows = page.rows;
                qr.has_more = page.has_more;
                if !page.has_more {
                    qr.session_id = None;
                }
            }
            _ => break,
        }
    }
    Ok((cols, rows, truncated))
}

/// Row-level diff of two tables by the source's primary key. Produces the
/// INSERT/UPDATE/DELETE that makes the target match the source, as editable SQL.
#[tauri::command]
pub async fn compare_tables(
    state: State<'_, AppState>,
    spec: CompareSpec,
) -> Result<CompareResult, AppError> {
    let src = state.connection(&spec.src_profile)?;
    let dst = state.connection(&spec.dst_profile)?;
    let src_engine = state.profiles.get(&spec.src_profile)?.engine;
    let dst_engine = state.profiles.get(&spec.dst_profile)?.engine;
    let sessions = state.sessions.clone();

    let meta = src.describe(&spec.src_entity).await?;
    let pk_cols: Vec<String> =
        meta.columns.iter().filter(|c| c.is_pk).map(|c| c.name.clone()).collect();
    if pk_cols.is_empty() {
        return Err(AppError::Query(
            "data compare needs a primary key on the source table".into(),
        ));
    }

    // Read both sides at full fidelity so oversized cells compare correctly.
    let (src_cols, src_rows, t1) =
        with_full_values(read_all_rows(&src, &sessions, &spec.src_entity, &src_engine)).await?;
    let (dst_cols, dst_rows, t2) =
        with_full_values(read_all_rows(&dst, &sessions, &spec.dst_entity, &dst_engine)).await?;

    let key_of = |cols: &[String], row: &[DbValue]| -> String {
        pk_cols
            .iter()
            .map(|k| {
                cols.iter()
                    .position(|c| c == k)
                    .and_then(|i| row.get(i))
                    .map(|v| v.to_sql_literal())
                    .unwrap_or_default()
            })
            .collect::<Vec<_>>()
            .join("\u{1}")
    };
    let values_of = |cols: &[String], row: &[DbValue]| -> BTreeMap<String, DbValue> {
        cols.iter().cloned().zip(row.iter().cloned()).collect()
    };

    use std::collections::HashMap;
    let src_keys: HashMap<String, ()> = src_rows.iter().map(|r| (key_of(&src_cols, r), ())).collect();
    let dst_index: HashMap<String, &Vec<DbValue>> =
        dst_rows.iter().map(|r| (key_of(&dst_cols, r), r)).collect();

    let (mut added, mut removed, mut changed, mut identical) = (0usize, 0usize, 0usize, 0usize);
    let mut changes: Vec<RowChange> = Vec::new();

    for r in &src_rows {
        let key = key_of(&src_cols, r);
        let svals = values_of(&src_cols, r);
        match dst_index.get(&key) {
            None => {
                added += 1;
                changes.push(RowChange { op: "insert".into(), pk: BTreeMap::new(), values: svals });
            }
            Some(drow) => {
                if svals == values_of(&dst_cols, drow) {
                    identical += 1;
                } else {
                    changed += 1;
                    let pk = pk_cols
                        .iter()
                        .filter_map(|k| svals.get(k).map(|v| (k.clone(), v.clone())))
                        .collect();
                    changes.push(RowChange { op: "update".into(), pk, values: svals });
                }
            }
        }
    }
    for r in &dst_rows {
        let key = key_of(&dst_cols, r);
        if !src_keys.contains_key(&key) {
            removed += 1;
            let dvals = values_of(&dst_cols, r);
            let pk = pk_cols
                .iter()
                .filter_map(|k| dvals.get(k).map(|v| (k.clone(), v.clone())))
                .collect();
            changes.push(RowChange { op: "delete".into(), pk, values: BTreeMap::new() });
        }
    }

    let statements = if changes.is_empty() {
        Vec::new()
    } else {
        dst.apply_row_changes(&spec.dst_entity, changes, true).await?.statements
    };

    Ok(CompareResult { added, removed, changed, identical, statements, truncated: t1 || t2 })
}
