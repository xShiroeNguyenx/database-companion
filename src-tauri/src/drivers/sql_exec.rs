//! Generic streaming execution engine shared by the sqlite/mysql/postgres
//! drivers. Statements run sequentially on ONE pooled connection (so `USE db`
//! / `SET search_path` stick); the final row-returning statement is streamed
//! through a `SessionRegistry` channel for pagination.

use std::ops::{Deref, DerefMut};
use std::sync::Arc;
use std::time::Instant;

use futures::StreamExt;
use sqlx::pool::PoolConnection;
use sqlx::{Column, Database, Either, Executor, IntoArguments, Pool, Row, TypeInfo};
use tokio::sync::{oneshot, OwnedMutexGuard};

use crate::core::query::{ColumnMeta, ExecOpts, QueryResult, StatementError, StaticResult};
use crate::core::session::{row_channel, CancelTarget, QueryToken, SessionRegistry};
use crate::core::sql_guard::script_transactions;
use crate::core::transaction::{control_statement, TxPool};
use crate::core::value::DbValue;
use crate::error::AppError;

use super::sql_common::{returns_rows, split_statements, Dialect};

/// Lets a running query on `conn` be stopped through a `QueryToken`.
pub trait Cancellable: Database {
    fn arm<'a>(
        conn: &'a mut Self::Connection,
        token: &'a Arc<QueryToken>,
    ) -> futures::future::BoxFuture<'a, Result<(), sqlx::Error>>;
}

impl Cancellable for sqlx::MySql {
    fn arm<'a>(
        conn: &'a mut Self::Connection,
        token: &'a Arc<QueryToken>,
    ) -> futures::future::BoxFuture<'a, Result<(), sqlx::Error>> {
        Box::pin(async move {
            let row = sqlx::query("SELECT CONNECTION_ID()").fetch_one(conn).await?;
            token.set_target(Some(CancelTarget::Backend(super::mysql::any_int(&row, 0)?)));
            Ok(())
        })
    }
}

impl Cancellable for sqlx::Postgres {
    fn arm<'a>(
        conn: &'a mut Self::Connection,
        token: &'a Arc<QueryToken>,
    ) -> futures::future::BoxFuture<'a, Result<(), sqlx::Error>> {
        Box::pin(async move {
            let id: i32 = sqlx::query_scalar("SELECT pg_backend_pid()").fetch_one(conn).await?;
            token.set_target(Some(CancelTarget::Backend(id as i64)));
            Ok(())
        })
    }
}

impl Cancellable for sqlx::Sqlite {
    fn arm<'a>(
        conn: &'a mut Self::Connection,
        token: &'a Arc<QueryToken>,
    ) -> futures::future::BoxFuture<'a, Result<(), sqlx::Error>> {
        Box::pin(async move {
            token.set_target(Some(CancelTarget::Local));
            // Weak: once the query is over the handler stops nothing, so the
            // pooled connection can go on to other work with it still set.
            let weak = Arc::downgrade(token);
            conn.lock_handle().await?.set_progress_handler(2_000, move || {
                !weak.upgrade().is_some_and(|t| t.target().is_some() && t.is_cancelled())
            });
            Ok(())
        })
    }
}

/// Clears the target when the query is over, whichever way it ends, so a late
/// cancel cannot hit the next statement on the same connection.
struct Disarm(Option<Arc<QueryToken>>);
impl Drop for Disarm {
    fn drop(&mut self) {
        if let Some(t) = &self.0 {
            t.set_target(None);
        }
    }
}

/// Failures of a script that goes on after them.
struct Failures {
    keep_going: bool,
    list: Vec<StatementError>,
}

impl Failures {
    /// Note the failure of statement `index` (from 1), or hand it back when
    /// the script has to end: a lost connection fails everything after it too.
    fn note(
        &mut self,
        index: usize,
        stmt: &str,
        e: AppError,
        messages: &mut Vec<String>,
    ) -> Result<(), AppError> {
        if !self.keep_going || matches!(e, AppError::Driver(_)) {
            return Err(e);
        }
        messages.push(format!("statement {index}: failed: {e}"));
        self.list.push(StatementError {
            index,
            statement: stmt.trim().chars().take(200).collect(),
            message: e.to_string(),
        });
        Ok(())
    }
}

/// The connection a script runs on.
enum Held<DB: Database> {
    Pooled(PoolConnection<DB>),
    /// For a script that opens a transaction: closed at the end, so one left
    /// open cannot reach whoever gets the pooled connection next.
    Own(DB::Connection),
    /// The one of a manual transaction.
    Tx(OwnedMutexGuard<DB::Connection>),
}

impl<DB: Database> Deref for Held<DB> {
    type Target = DB::Connection;
    fn deref(&self) -> &Self::Target {
        match self {
            Held::Pooled(c) => c,
            Held::Own(c) => c,
            Held::Tx(c) => c,
        }
    }
}

impl<DB: Database> DerefMut for Held<DB> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        match self {
            Held::Pooled(c) => c,
            Held::Own(c) => c,
            Held::Tx(c) => c,
        }
    }
}

impl<DB: Database> Held<DB> {
    async fn finish(self) {
        if let Held::Own(c) = self {
            let _ = sqlx::Connection::close(c).await;
        }
    }
}

const LEFT_OPEN: &str = "the script left a transaction open, so it was rolled back; \
    turn on Manual commit to keep one open between runs";

pub type DecodeFn<DB> = fn(&<DB as Database>::Row) -> Result<Vec<DbValue>, AppError>;
pub type AffectedFn<DB> = fn(&<DB as Database>::QueryResult) -> u64;

#[allow(deprecated)] // fetch_many: the Either<done, row> stream has no 0.8 replacement
#[allow(clippy::too_many_arguments)]
pub async fn run_script<DB>(
    pool: &Pool<DB>,
    txs: &TxPool<DB>,
    dialect: Dialect,
    script: &str,
    opts: &ExecOpts,
    sessions: &SessionRegistry,
    init_sql: Option<String>,
    decode: DecodeFn<DB>,
    affected_of: AffectedFn<DB>,
) -> Result<QueryResult, AppError>
where
    DB: Cancellable,
    for<'c> &'c mut DB::Connection: Executor<'c, Database = DB>,
    for<'q> DB::Arguments<'q>: IntoArguments<'q, DB>,
{
    let _disarm = Disarm(opts.token.clone());
    let stmts = split_statements(script, dialect);
    if let Some(e) = opts.tx_id.as_ref().and_then(|_| control_statement(&stmts, dialect)) {
        return Err(e);
    }
    let res =
        run_script_inner(pool, txs, dialect, stmts, opts, sessions, init_sql, decode, affected_of).await;
    if let (Some(id), Err(e)) = (&opts.tx_id, &res) {
        txs.failed(id, e);
    }
    match (&opts.token, res) {
        // Each server words an interrupted statement differently.
        (Some(t), Err(_)) if t.is_cancelled() => Err(AppError::Cancelled),
        (_, r) => r,
    }
}

#[allow(deprecated)]
#[allow(clippy::too_many_arguments)]
async fn run_script_inner<DB>(
    pool: &Pool<DB>,
    txs: &TxPool<DB>,
    dialect: Dialect,
    stmts: Vec<String>,
    opts: &ExecOpts,
    sessions: &SessionRegistry,
    init_sql: Option<String>,
    decode: DecodeFn<DB>,
    affected_of: AffectedFn<DB>,
) -> Result<QueryResult, AppError>
where
    DB: Cancellable,
    for<'c> &'c mut DB::Connection: Executor<'c, Database = DB>,
    for<'q> DB::Arguments<'q>: IntoArguments<'q, DB>,
{
    let started = Instant::now();
    if stmts.is_empty() {
        return Ok(empty_result(started, vec!["empty script".into()]));
    }

    // Non-row-returning statements execute as plain `&str` queries — sqlx
    // sends those over the TEXT protocol (no prepare), which matters for
    // MySQL: USE/LOCK TABLES/RENAME are rejected by the prepared protocol
    // (error 1295 ER_UNSUPPORTED_PS).
    let (opens, left_open) = script_transactions(&stmts, dialect);
    let (manual, mut conn) = if let Some(id) = &opts.tx_id {
        let (entry, guard) = txs.checkout(pool, id, sessions).await?;
        (Some(entry), Held::<DB>::Tx(guard))
    } else {
        let c = match &opts.token {
            Some(t) => tokio::select! {
                c = pool.acquire() => c?,
                _ = t.wait() => return Err(AppError::Cancelled),
            },
            None => pool.acquire().await?,
        };
        (None, if opens { Held::Own(c.detach()) } else { Held::Pooled(c) })
    };
    if let Some(t) = &opts.token {
        DB::arm(&mut conn, t).await?;
        t.check()?;
    }
    if let Some(init) = &init_sql {
        (&mut *conn).execute(init.as_str()).await?;
    }

    let mut messages = Vec::new();
    let mut total_affected = 0u64;
    let mut prior_results: Vec<StaticResult> = Vec::new();
    let batch = opts.batch_size.max(1);
    let mut failures = Failures { keep_going: !opts.stop_on_error && stmts.len() > 1 && manual.is_none(), list: Vec::new() };
    let (head, last) = stmts.split_at(stmts.len() - 1);
    for (i, stmt) in head.iter().enumerate() {
        messages.extend(manual.as_ref().and_then(|t| t.before(stmt, dialect)));
        let failed = if returns_rows(stmt) {
            // Row-returning intermediate statement: materialize eagerly (capped
            // at `batch`). The full stream is drained so the connection stays
            // usable for the next statement.
            match collect_static(&mut conn, stmt, batch, decode, affected_of).await {
                Ok(sr) => {
                    total_affected += sr.affected;
                    messages.push(format!(
                        "statement {}: {} row(s){}",
                        i + 1,
                        sr.rows.len(),
                        if sr.truncated { " (truncated)" } else { "" }
                    ));
                    prior_results.push(sr);
                    None
                }
                Err(e) => Some(e),
            }
        } else {
            match (&mut *conn).execute(stmt.as_str()).await {
                Ok(res) => {
                    let n = affected_of(&res);
                    total_affected += n;
                    messages.push(format!("statement {}: {} row(s) affected", i + 1, n));
                    None
                }
                Err(e) => Some(AppError::from(e)),
            }
        };
        // A stopped statement ends the script even when errors do not, and
        // MySQL ends an interrupted SLEEP() without any error.
        if let Some(t) = &opts.token {
            t.check()?;
        }
        match failed {
            Some(e) => failures.note(i + 1, stmt, e, &mut messages)?,
            None => manual.iter().for_each(|t| t.after(stmt, dialect)),
        }
    }

    let last_sql = last[0].clone();
    messages.extend(manual.as_ref().and_then(|t| t.before(&last_sql, dialect)));
    // What the script gives when its last statement has no rows to show.
    let without_rows = |messages, total_affected, prior_results, failures: Failures| {
        let mut r = empty_result(started, messages);
        r.affected_rows = total_affected;
        r.prior_results = prior_results;
        r.errors = failures.list;
        r
    };
    if !returns_rows(&last_sql) {
        match (&mut *conn).execute(last_sql.as_str()).await {
            Ok(res) => {
                let n = affected_of(&res);
                total_affected += n;
                if stmts.len() > 1 {
                    messages.push(format!("statement {}: {} row(s) affected", stmts.len(), n));
                } else {
                    messages.push(format!("{n} row(s) affected"));
                }
                manual.iter().for_each(|t| t.after(&last_sql, dialect));
            }
            Err(e) => {
                if let Some(t) = &opts.token {
                    t.check()?;
                }
                failures.note(stmts.len(), &last_sql, e.into(), &mut messages)?;
            }
        }
        if left_open && manual.is_none() {
            messages.push(LEFT_OPEN.into());
        }
        conn.finish().await;
        return Ok(without_rows(messages, total_affected, prior_results, failures));
    }
    if left_open && manual.is_none() {
        messages.push(LEFT_OPEN.into());
    }

    // Stream the final statement. The pooled connection moves into the task;
    // rows flow through a bounded channel so memory stays at ~one batch.
    let (tx, rx) = row_channel(batch);
    type Meta = Result<(Vec<ColumnMeta>, u64), AppError>;
    let (meta_tx, meta_rx) = oneshot::channel::<Meta>();

    // Row decoding runs in this spawned task, which does not inherit the
    // caller's task-local; carry the full-fidelity flag across explicitly.
    let full_values = crate::core::value::full_values_enabled();
    let stream_sql = last_sql.clone();
    let producer = tokio::spawn(crate::core::value::full_values_scope(full_values, async move {
        let mut conn = conn;
        let mut stream = sqlx::query(&stream_sql).fetch_many(&mut *conn);
        let mut meta_tx = Some(meta_tx);
        let mut affected = 0u64;
        while let Some(item) = stream.next().await {
            match item {
                Ok(Either::Left(done)) => affected += affected_of(&done),
                Ok(Either::Right(row)) => {
                    if let Some(m) = meta_tx.take() {
                        let cols = row
                            .columns()
                            .iter()
                            .map(|c| ColumnMeta {
                                name: c.name().to_string(),
                                type_name: c.type_info().name().to_string(),
                            })
                            .collect();
                        let _ = m.send(Ok((cols, affected)));
                    }
                    match decode(&row) {
                        Ok(values) => {
                            if tx.send(Ok(values)).await.is_err() {
                                return; // consumer closed the session
                            }
                        }
                        Err(e) => {
                            let _ = tx.send(Err(e)).await;
                            return;
                        }
                    }
                }
                Err(e) => {
                    let err = AppError::from(e);
                    match meta_tx.take() {
                        Some(m) => {
                            let _ = m.send(Err(err));
                        }
                        None => {
                            let _ = tx.send(Err(err)).await;
                        }
                    }
                    return;
                }
            }
        }
        // Stream ended without any row (empty result or non-SELECT).
        if let Some(m) = meta_tx.take() {
            let _ = m.send(Ok((Vec::new(), affected)));
        }
    }));

    let first = match meta_rx.await {
        Ok(Ok((columns, last_affected))) => {
            total_affected += last_affected;
            let sid = sessions.register(rx, producer);
            if let Some(t) = &manual {
                t.after(&last_sql, dialect);
                t.set_cursor(sid.clone());
            }
            sessions.fetch(&sid, batch).await.map(|page| (columns, sid, page))
        }
        Ok(Err(e)) => Err(e),
        Err(_) => return Err(AppError::Internal("query task terminated unexpectedly".into())),
    };
    let (columns, sid, page) = match first {
        Ok(v) => v,
        Err(e) => {
            if let Some(t) = &opts.token {
                t.check()?;
            }
            failures.note(stmts.len(), &last_sql, e, &mut messages)?;
            return Ok(without_rows(messages, total_affected, prior_results, failures));
        }
    };
    let session_id = if page.has_more { Some(sid) } else { None };

    Ok(QueryResult {
        session_id,
        columns,
        rows: page.rows,
        has_more: page.has_more,
        affected_rows: total_affected,
        elapsed_ms: started.elapsed().as_millis() as u64,
        messages,
        prior_results,
        errors: failures.list,
    })
}

/// Eagerly run one row-returning statement, keeping at most `cap` rows. The
/// stream is fully drained so the shared connection is ready for the next one.
#[allow(deprecated)]
async fn collect_static<DB>(
    conn: &mut DB::Connection,
    sql: &str,
    cap: usize,
    decode: DecodeFn<DB>,
    affected_of: AffectedFn<DB>,
) -> Result<StaticResult, AppError>
where
    DB: Database,
    for<'c> &'c mut DB::Connection: Executor<'c, Database = DB>,
    for<'q> DB::Arguments<'q>: IntoArguments<'q, DB>,
{
    let mut stream = sqlx::query(sql).fetch_many(&mut *conn);
    let mut columns: Vec<ColumnMeta> = Vec::new();
    let mut rows: Vec<Vec<DbValue>> = Vec::new();
    let mut affected = 0u64;
    let mut total = 0usize;
    while let Some(item) = stream.next().await {
        match item {
            Ok(Either::Left(done)) => affected += affected_of(&done),
            Ok(Either::Right(row)) => {
                if columns.is_empty() {
                    columns = row
                        .columns()
                        .iter()
                        .map(|c| ColumnMeta {
                            name: c.name().to_string(),
                            type_name: c.type_info().name().to_string(),
                        })
                        .collect();
                }
                total += 1;
                if rows.len() < cap {
                    rows.push(decode(&row)?);
                }
            }
            Err(e) => return Err(AppError::from(e)),
        }
    }
    Ok(StaticResult {
        statement: sql.to_string(),
        columns,
        rows,
        affected,
        truncated: total > cap,
    })
}

/// Run one query and materialize ALL rows (no cursor) — for small admin
/// queries like process lists and server variables.
pub async fn fetch_all_static<DB>(
    pool: &Pool<DB>,
    sql: &str,
    decode: DecodeFn<DB>,
    affected_of: AffectedFn<DB>,
) -> Result<QueryResult, AppError>
where
    DB: Database,
    for<'c> &'c mut DB::Connection: Executor<'c, Database = DB>,
    for<'q> DB::Arguments<'q>: IntoArguments<'q, DB>,
{
    let started = Instant::now();
    let mut conn = pool.acquire().await?;
    let sr = collect_static(&mut conn, sql, usize::MAX, decode, affected_of).await?;
    Ok(QueryResult {
        session_id: None,
        columns: sr.columns,
        rows: sr.rows,
        has_more: false,
        affected_rows: sr.affected,
        elapsed_ms: started.elapsed().as_millis() as u64,
        messages: Vec::new(),
        prior_results: Vec::new(),
        errors: Vec::new(),
    })
}

/// Run a profile's per-connection setup on a freshly opened pool connection
/// (sqlx `after_connect`). A failing startup statement or a timeout the
/// server cannot set fails the connection with a message saying which, so a
/// misconfigured profile never looks connected while ignoring its settings.
pub async fn apply_session_setup<DB>(
    conn: &mut DB::Connection,
    setup: &crate::core::admin::SessionSetup,
) -> Result<(), sqlx::Error>
where
    DB: Database,
    for<'c> &'c mut DB::Connection: Executor<'c, Database = DB>,
{
    let fail = |msg: String| sqlx::Error::Configuration(msg.into());
    for (i, stmt) in setup.statements.iter().enumerate() {
        if let Err(e) = (&mut *conn).execute(stmt.as_str()).await {
            let head: String = stmt.chars().take(60).collect();
            return Err(fail(format!("connection setup statement {} ({head}): {e}", i + 1)));
        }
    }
    if !setup.timeout.is_empty() {
        let mut last_err = None;
        for stmt in &setup.timeout {
            match (&mut *conn).execute(stmt.as_str()).await {
                Ok(_) => {
                    last_err = None;
                    break;
                }
                Err(e) => last_err = Some(e),
            }
        }
        if let Some(e) = last_err {
            return Err(fail(format!(
                "the server does not accept a query timeout ({e}); set it to 0 in the connection settings"
            )));
        }
    }
    Ok(())
}

/// Run the setup once on a standalone connection before the pool is built.
/// sqlx retries a connection that fails in `after_connect` until the acquire
/// timeout and then reports only "pool timed out", so without this a typo in
/// the startup script would look like an unreachable server.
pub async fn preflight_session_setup<DB>(
    opts: &<DB::Connection as sqlx::Connection>::Options,
    setup: &crate::core::admin::SessionSetup,
) -> Result<(), AppError>
where
    DB: Database,
    for<'c> &'c mut DB::Connection: Executor<'c, Database = DB>,
{
    use sqlx::{ConnectOptions as _, Connection as _};
    if setup.is_empty() {
        return Ok(());
    }
    let mut conn: DB::Connection =
        opts.connect().await.map_err(|e| AppError::Driver(e.to_string()))?;
    let res = apply_session_setup::<DB>(&mut conn, setup).await;
    let _ = conn.close().await;
    res.map_err(|e| AppError::Driver(e.to_string()))
}

/// `Connection::run_statements` for the SQL drivers: one connection taken
/// out of the pool for the script and closed at the end (a cancelled job drops
/// it, which closes it too), so `SET`/`PRAGMA`/open transactions never reach
/// other work.
pub async fn run_statements_isolated<DB>(
    pool: &Pool<DB>,
    statements: &[String],
    stop_on_error: bool,
    progress: &(dyn Fn(u64) + Send + Sync),
) -> Result<crate::core::driver::ScriptOutcome, AppError>
where
    DB: Database,
    for<'c> &'c mut DB::Connection: Executor<'c, Database = DB>,
{
    use sqlx::Connection as _;
    let mut conn = pool.acquire().await?.detach();
    let mut out = crate::core::driver::ScriptOutcome::default();
    let mut stopped: Option<String> = None;
    for (i, stmt) in statements.iter().enumerate() {
        if stmt.trim().is_empty() {
            continue;
        }
        match (&mut conn).execute(stmt.as_str()).await {
            Ok(_) => {
                out.done += 1;
                progress(out.done);
            }
            Err(e) => {
                out.failed += 1;
                let msg = format!("statement {}: {e}", i + 1);
                if out.first_error.is_none() {
                    out.first_error = Some(msg.clone());
                }
                if stop_on_error {
                    stopped = Some(msg);
                    break;
                }
            }
        }
    }
    if stopped.is_some() {
        // Leave nothing half-applied behind an explicit BEGIN in the script.
        let _ = (&mut conn).execute("ROLLBACK").await;
    }
    let _ = conn.close().await;
    match stopped {
        Some(msg) => Err(AppError::Query(msg)),
        None => Ok(out),
    }
}

fn empty_result(started: Instant, messages: Vec<String>) -> QueryResult {
    QueryResult {
        session_id: None,
        columns: Vec::new(),
        rows: Vec::new(),
        has_more: false,
        affected_rows: 0,
        elapsed_ms: started.elapsed().as_millis() as u64,
        messages,
        prior_results: Vec::new(),
        errors: Vec::new(),
    }
}
