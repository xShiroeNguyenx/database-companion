use std::sync::Arc;

use async_trait::async_trait;
use serde::Serialize;

use crate::core::query::{
    OnDuplicate,
    AppliedChanges, DdlPlan, Entity, EntityMeta, EntityPath, ExecOpts, Namespace, NamespacePath,
    ProgramSession, QueryInput, QueryResult, RowChange, TableDef,
};
use crate::core::session::SessionRegistry;
use crate::core::transaction::{TxAction, TxState};
use crate::error::AppError;

/// What a connected engine can do; drives which UI affordances show up.
#[derive(Debug, Clone, Copy, Default, Serialize)]
pub struct Capabilities {
    pub sql: bool,
    pub schemas: bool,
    pub edit_rows: bool,
    pub ddl: bool,
    pub erd: bool,
    pub mongo: bool,
    pub redis: bool,
    /// Refuses to write (see `ReadOnlyConnection`).
    pub read_only: bool,
}

/// Paged key listing for Redis (SCAN-based).
#[derive(Debug, Serialize)]
pub struct KeyScanPage {
    pub keys: Vec<KeyEntry>,
    /// SCAN cursor; "0" ⇒ iteration complete.
    pub cursor: String,
}

#[derive(Debug, Serialize)]
pub struct KeyEntry {
    pub key: String,
    pub kind: String,
    pub ttl: i64,
}

/// One live connection to an engine. Implementations: sqlite, mysql,
/// postgres, mongo, redis. The three paradigms unify on navigation +
/// execution + capabilities — never on SQL.
#[async_trait]
pub trait Connection: Send + Sync {
    fn capabilities(&self) -> Capabilities;

    async fn ping(&self) -> Result<(), AppError>;

    /// Top tree level. MySQL: databases. PG: schemas of the connected db.
    /// SQLite: "main". Mongo: databases. Redis: db indexes.
    async fn namespaces(&self) -> Result<Vec<Namespace>, AppError>;

    /// Tables/views | collections | (Redis uses `scan_keys` instead).
    async fn entities(&self, ns: &NamespacePath) -> Result<Vec<Entity>, AppError>;

    /// Columns+indexes+FKs | inferred fields+indexes | key type+TTL.
    async fn describe(&self, entity: &EntityPath) -> Result<EntityMeta, AppError>;

    /// Everything about a table that DDL can state, for the designer,
    /// structure sync and table copies.
    async fn table_def(&self, entity: &EntityPath) -> Result<TableDef, AppError> {
        Ok(crate::core::query::table_def_from_meta(&entity.name, &self.describe(entity).await?))
    }

    async fn execute(
        &self,
        q: QueryInput,
        opts: ExecOpts,
        sessions: &SessionRegistry,
    ) -> Result<QueryResult, AppError>;

    /// Commit, roll back or look at the manual transaction `id`, which starts
    /// with the first `execute` that names it in `ExecOpts::tx_id`.
    async fn transaction(
        &self,
        id: &str,
        action: TxAction,
        sessions: &SessionRegistry,
    ) -> Result<TxState, AppError> {
        let _ = (id, action, sessions);
        Err(AppError::Unsupported("manual transactions".into()))
    }

    /// Grid mutations. `dry_run` ⇒ only generate preview statements.
    async fn apply_row_changes(
        &self,
        entity: &EntityPath,
        changes: Vec<RowChange>,
        dry_run: bool,
    ) -> Result<AppliedChanges, AppError> {
        let _ = (entity, changes, dry_run);
        Err(AppError::Unsupported("row editing".into()))
    }

    /// Generate DDL statements for the designer preview.
    async fn generate_ddl(&self, plan: &DdlPlan) -> Result<Vec<String>, AppError> {
        let _ = plan;
        Err(AppError::Unsupported("DDL".into()))
    }

    /// Create or replace a view, routine, trigger or event (MySQL family).
    /// When a statement fails after an earlier one took effect, `restore` puts
    /// the old object back; the error says how that went.
    async fn save_object(
        &self,
        namespace: &NamespacePath,
        session: ProgramSession,
        statements: Vec<String>,
        restore: Option<String>,
    ) -> Result<(), AppError> {
        let _ = (namespace, session, statements, restore);
        Err(AppError::Unsupported("saving database objects".into()))
    }

    /// Execute previously generated DDL statements.
    async fn apply_ddl(&self, statements: Vec<String>) -> Result<(), AppError> {
        let _ = statements;
        Err(AppError::Unsupported("DDL".into()))
    }

    /// Fetch ONE cell in full (no truncation, capped at ~50MB) for the cell
    /// inspector. `pk` identifies the row exactly like row editing does.
    async fn read_cell(
        &self,
        entity: &EntityPath,
        column: &str,
        pk: std::collections::BTreeMap<String, crate::core::value::DbValue>,
    ) -> Result<crate::core::value::DbValue, AppError> {
        let _ = (entity, column, pk);
        Err(AppError::Unsupported("read_cell".into()))
    }

    /// The CREATE statement / source of an object. `kind` is one of
    /// table/view/procedure/function/trigger/event.
    async fn object_definition(&self, entity: &EntityPath, kind: &str) -> Result<String, AppError> {
        let _ = (entity, kind);
        Err(AppError::Unsupported("object definition".into()))
    }

    /// Table metadata (row count, size, engine…) as a flat JSON object.
    async fn table_info(&self, entity: &EntityPath) -> Result<serde_json::Value, AppError> {
        let _ = entity;
        Err(AppError::Unsupported("table info".into()))
    }

    /// SQL for a table operation, for preview-then-run. `op` is one of
    /// rename/truncate/drop/duplicate; `arg` is the new name (rename/duplicate).
    async fn table_ops(
        &self,
        entity: &EntityPath,
        op: &str,
        arg: &str,
    ) -> Result<Vec<String>, AppError> {
        let _ = (entity, op, arg);
        Err(AppError::Unsupported("table operations".into()))
    }

    /// Live server activity (MySQL processlist, PG pg_stat_activity…).
    async fn process_list(&self) -> Result<QueryResult, AppError> {
        Err(AppError::Unsupported("process list".into()))
    }

    /// Kill/terminate a server-side session by id.
    async fn kill_process(&self, id: &str) -> Result<(), AppError> {
        let _ = id;
        Err(AppError::Unsupported("kill process".into()))
    }

    /// Stop the statement a server connection is running, keeping the
    /// connection. Must not wait for a free pooled connection: the queries
    /// being cancelled may be holding all of them.
    async fn cancel_backend(&self, id: i64) -> Result<(), AppError> {
        let _ = id;
        Err(AppError::Unsupported("stopping a running query".into()))
    }

    /// Server configuration / status as name/value rows.
    async fn server_info(&self) -> Result<QueryResult, AppError> {
        Err(AppError::Unsupported("server info".into()))
    }

    /// Database users/roles as a result grid (mysql.user, pg_roles…).
    async fn list_users(&self) -> Result<QueryResult, AppError> {
        Err(AppError::Unsupported("user management".into()))
    }

    /// Grants/privileges for one user/role, one line per grant.
    async fn user_grants(&self, user: &str) -> Result<Vec<String>, AppError> {
        let _ = user;
        Err(AppError::Unsupported("user grants".into()))
    }

    /// Redis only: SCAN-paged key listing.
    async fn scan_keys(
        &self,
        db: i64,
        pattern: &str,
        cursor: &str,
        count: u64,
    ) -> Result<KeyScanPage, AppError> {
        let _ = (db, pattern, cursor, count);
        Err(AppError::Unsupported("key scan".into()))
    }

    /// Run script statements in order on ONE dedicated connection, so session
    /// settings (`SET FOREIGN_KEY_CHECKS`, `PRAGMA`, an explicit transaction)
    /// hold for the whole script. The connection is closed afterwards instead
    /// of going back to the pool, so that state never leaks into later work.
    /// `progress` receives the number of statements run so far.
    async fn run_statements(
        &self,
        statements: Vec<String>,
        stop_on_error: bool,
        progress: &(dyn Fn(u64) + Send + Sync),
    ) -> Result<ScriptOutcome, AppError> {
        let _ = (statements, stop_on_error, progress);
        Err(AppError::Unsupported("running SQL scripts".into()))
    }

    /// Fast import of text values (`None` = NULL) into `columns` of a table:
    /// PostgreSQL `COPY … FROM STDIN`, others multi-row INSERT with bound
    /// parameters in one transaction. Returns the rows written; with `on_dup`
    /// other than `Fail`, the rows handled (engines count skipped ones differently).
    async fn bulk_insert_text(
        &self,
        entity: &EntityPath,
        columns: &[String],
        rows: Vec<Vec<Option<String>>>,
        on_dup: &OnDuplicate,
    ) -> Result<u64, AppError> {
        let _ = (entity, columns, rows, on_dup);
        Err(AppError::Unsupported("bulk import".into()))
    }

    /// A second connection for work that moves rows between servers or files.
    /// On it instants read and write as UTC, so they do not depend on either
    /// server's time zone. `None`: this engine's values already carry their
    /// zone, use the normal connection. The caller closes it.
    async fn open_utc(&self) -> Result<Option<Arc<dyn Connection>>, AppError> {
        Ok(None)
    }

    /// Tear down pools/clients.
    async fn close(&self) {}
}

/// What `run_statements` did. With `stop_on_error` the first failure is an
/// `Err` instead, after rolling back whatever was left open.
#[derive(Debug, Default, Clone, Serialize)]
pub struct ScriptOutcome {
    pub done: u64,
    pub failed: u64,
    pub first_error: Option<String>,
}
