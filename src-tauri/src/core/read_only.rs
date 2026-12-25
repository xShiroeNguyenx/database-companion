//! A connection that refuses to write. Every command takes its connection from
//! `AppState`, so wrapping the driver covers the editor, the grid, the
//! designer, imports, restores and whatever is added later.

use std::collections::BTreeMap;
use std::sync::Arc;

use async_trait::async_trait;

use crate::core::driver::{Capabilities, Connection, KeyScanPage, ScriptOutcome};
use crate::core::query::{
    AppliedChanges, DdlPlan, Entity, EntityMeta, EntityPath, ExecOpts, Namespace, NamespacePath, OnDuplicate,
    ProgramSession, QueryInput, QueryResult, RowChange, TableDef,
};
use crate::core::session::SessionRegistry;
use crate::core::sql_guard::read_only_violation;
use crate::core::transaction::{TxAction, TxState};
use crate::core::value::DbValue;
use crate::drivers::sql_common::Dialect;
use crate::error::AppError;

pub struct ReadOnlyConnection {
    inner: Arc<dyn Connection>,
    dialect: Dialect,
}

impl ReadOnlyConnection {
    pub fn new(inner: Arc<dyn Connection>, dialect: Dialect) -> Self {
        Self { inner, dialect }
    }
}

fn refuse<T>(what: &str) -> Result<T, AppError> {
    Err(AppError::ReadOnly(what.to_string()))
}

// Every method of the trait is written out: one left to its default would
// answer "not supported" instead of asking the driver.
#[async_trait]
impl Connection for ReadOnlyConnection {
    fn capabilities(&self) -> Capabilities {
        Capabilities { read_only: true, ..self.inner.capabilities() }
    }

    async fn ping(&self) -> Result<(), AppError> {
        self.inner.ping().await
    }

    async fn namespaces(&self) -> Result<Vec<Namespace>, AppError> {
        self.inner.namespaces().await
    }

    async fn entities(&self, ns: &NamespacePath) -> Result<Vec<Entity>, AppError> {
        self.inner.entities(ns).await
    }

    async fn describe(&self, entity: &EntityPath) -> Result<EntityMeta, AppError> {
        self.inner.describe(entity).await
    }

    async fn table_def(&self, entity: &EntityPath) -> Result<TableDef, AppError> {
        self.inner.table_def(entity).await
    }

    async fn execute(
        &self,
        q: QueryInput,
        opts: ExecOpts,
        sessions: &SessionRegistry,
    ) -> Result<QueryResult, AppError> {
        // The whole script is checked first, so nothing of it runs.
        if let Some(why) = read_only_violation(&q, self.dialect) {
            return refuse(&why);
        }
        self.inner.execute(q, opts, sessions).await
    }

    async fn transaction(
        &self,
        id: &str,
        action: TxAction,
        sessions: &SessionRegistry,
    ) -> Result<TxState, AppError> {
        self.inner.transaction(id, action, sessions).await
    }

    async fn apply_row_changes(
        &self,
        entity: &EntityPath,
        changes: Vec<RowChange>,
        dry_run: bool,
    ) -> Result<AppliedChanges, AppError> {
        if !dry_run {
            return refuse("rows cannot be changed");
        }
        self.inner.apply_row_changes(entity, changes, true).await
    }

    async fn generate_ddl(&self, plan: &DdlPlan) -> Result<Vec<String>, AppError> {
        self.inner.generate_ddl(plan).await
    }

    async fn save_object(
        &self,
        _namespace: &NamespacePath,
        _session: ProgramSession,
        _statements: Vec<String>,
        _restore: Option<String>,
    ) -> Result<(), AppError> {
        refuse("objects cannot be changed")
    }

    async fn apply_ddl(&self, _statements: Vec<String>) -> Result<(), AppError> {
        refuse("the structure cannot be changed")
    }

    async fn read_cell(
        &self,
        entity: &EntityPath,
        column: &str,
        pk: BTreeMap<String, DbValue>,
    ) -> Result<DbValue, AppError> {
        self.inner.read_cell(entity, column, pk).await
    }

    async fn object_definition(&self, entity: &EntityPath, kind: &str) -> Result<String, AppError> {
        self.inner.object_definition(entity, kind).await
    }

    async fn table_info(&self, entity: &EntityPath) -> Result<serde_json::Value, AppError> {
        self.inner.table_info(entity).await
    }

    async fn table_ops(&self, entity: &EntityPath, op: &str, arg: &str) -> Result<Vec<String>, AppError> {
        self.inner.table_ops(entity, op, arg).await
    }

    async fn process_list(&self) -> Result<QueryResult, AppError> {
        self.inner.process_list().await
    }

    async fn kill_process(&self, _id: &str) -> Result<(), AppError> {
        refuse("sessions cannot be ended")
    }

    /// Only ever stops a query of this app.
    async fn cancel_backend(&self, id: i64) -> Result<(), AppError> {
        self.inner.cancel_backend(id).await
    }

    async fn server_info(&self) -> Result<QueryResult, AppError> {
        self.inner.server_info().await
    }

    async fn list_users(&self) -> Result<QueryResult, AppError> {
        self.inner.list_users().await
    }

    async fn user_grants(&self, user: &str) -> Result<Vec<String>, AppError> {
        self.inner.user_grants(user).await
    }

    async fn scan_keys(&self, db: i64, pattern: &str, cursor: &str, count: u64) -> Result<KeyScanPage, AppError> {
        self.inner.scan_keys(db, pattern, cursor, count).await
    }

    async fn run_statements(
        &self,
        _statements: Vec<String>,
        _stop_on_error: bool,
        _progress: &(dyn Fn(u64) + Send + Sync),
    ) -> Result<ScriptOutcome, AppError> {
        refuse("SQL files cannot be run")
    }

    async fn bulk_insert_text(
        &self,
        _entity: &EntityPath,
        _columns: &[String],
        _rows: Vec<Vec<Option<String>>>,
        _on_dup: &OnDuplicate,
    ) -> Result<u64, AppError> {
        refuse("rows cannot be imported")
    }

    async fn open_utc(&self) -> Result<Option<Arc<dyn Connection>>, AppError> {
        Ok(self.inner.open_utc().await?.map(|c| Arc::new(Self::new(c, self.dialect)) as Arc<dyn Connection>))
    }

    async fn close(&self) {
        self.inner.close().await
    }
}
