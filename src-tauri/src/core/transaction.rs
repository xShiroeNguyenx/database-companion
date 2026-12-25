//! Manual transactions: a query tab that commits by hand keeps one server
//! connection to itself, outside the pool, until the tab lets go of it.

use std::sync::{Arc, Mutex};

use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use sqlx::{Connection as _, Database, Executor, Pool};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

use crate::core::session::SessionRegistry;
use crate::core::sql_guard::{tx_effect, write_reason, TxEffect};
use crate::drivers::sql_common::Dialect;
use crate::error::AppError;

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TxAction {
    State,
    Commit,
    Rollback,
    /// Roll back and give up the connection.
    Release,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct TxState {
    pub open: bool,
    /// Statements since the last commit that may have changed something.
    pub changes: u32,
    /// PostgreSQL: an error ended the transaction, only a rollback is left.
    pub failed: bool,
    /// What happened to the transaction without the user asking for it.
    pub note: Option<String>,
}

pub struct TxEntry<DB: Database> {
    conn: Arc<AsyncMutex<DB::Connection>>,
    state: Mutex<TxState>,
    /// The result still being read from the connection, which has to end
    /// before anything else can run on it.
    cursor: Mutex<Option<String>>,
}

impl<DB: Database> TxEntry<DB> {
    pub fn state(&self) -> TxState {
        self.state.lock().map(|s| s.clone()).unwrap_or_default()
    }

    fn update(&self, f: impl FnOnce(&mut TxState)) {
        if let Ok(mut s) = self.state.lock() {
            f(&mut s);
        }
    }

    pub fn set_cursor(&self, id: String) {
        if let Ok(mut c) = self.cursor.lock() {
            *c = Some(id);
        }
    }

    async fn lock(&self, sessions: &SessionRegistry) -> OwnedMutexGuard<DB::Connection> {
        let cursor = self.cursor.lock().ok().and_then(|mut c| c.take());
        if let Some(id) = cursor {
            sessions.close(&id);
        }
        self.conn.clone().lock_owned().await
    }

    /// Call before a statement runs; returns a message when MySQL is about to
    /// commit on its own.
    pub fn before(&self, stmt: &str, dialect: Dialect) -> Option<String> {
        if tx_effect(stmt, dialect) != TxEffect::ImplicitCommit {
            return None;
        }
        let word = stmt.split_whitespace().next().unwrap_or_default().to_uppercase();
        let had = self.state().changes;
        let note = match had {
            0 => format!("{word} was saved at once: MySQL cannot roll it back"),
            n => format!("{word} committed the {n} statement(s) before it: MySQL cannot roll them back"),
        };
        self.update(|s| {
            s.changes = 0;
            s.note = Some(note.clone());
        });
        Some(note)
    }

    /// Call after a statement succeeded.
    pub fn after(&self, stmt: &str, dialect: Dialect) {
        if tx_effect(stmt, dialect) == TxEffect::None && write_reason(stmt, dialect).is_some() {
            self.update(|s| s.changes += 1);
        }
    }
}

pub struct TxPool<DB: Database> {
    dialect: Dialect,
    entries: DashMap<String, Arc<TxEntry<DB>>>,
}

/// Statements that would end or nest the transaction behind the buttons' back.
pub fn control_statement(stmts: &[String], dialect: Dialect) -> Option<AppError> {
    let s = stmts.iter().find(|s| matches!(tx_effect(s, dialect), TxEffect::Opens | TxEffect::Ends))?;
    let head: String = s.trim().chars().take(60).collect();
    Some(AppError::Query(format!(
        "this tab commits manually: use its Commit and Rollback buttons instead of \"{head}\". Nothing was run."
    )))
}

impl<DB> TxPool<DB>
where
    DB: Database,
    for<'c> &'c mut DB::Connection: Executor<'c, Database = DB>,
{
    pub fn new(dialect: Dialect) -> Self {
        Self { dialect, entries: DashMap::new() }
    }

    fn get(&self, id: &str) -> Option<Arc<TxEntry<DB>>> {
        self.entries.get(id).map(|e| e.value().clone())
    }

    /// The connection of transaction `id`, with a transaction open on it.
    pub async fn checkout(
        &self,
        pool: &Pool<DB>,
        id: &str,
        sessions: &SessionRegistry,
    ) -> Result<(Arc<TxEntry<DB>>, OwnedMutexGuard<DB::Connection>), AppError> {
        if let Some(entry) = self.get(id) {
            let st = entry.state();
            if st.failed {
                return Err(AppError::Query(
                    "an earlier error ended this transaction: roll it back before running anything else".into(),
                ));
            }
            let mut conn = entry.lock(sessions).await;
            if st.open {
                // SQLite rolls back by itself on some errors. BEGIN only
                // succeeds when that happened.
                if self.dialect == Dialect::Sqlite && (&mut *conn).execute("BEGIN").await.is_ok() {
                    entry.update(|s| {
                        *s = TxState {
                            open: true,
                            note: Some("SQLite had rolled the transaction back after an error".into()),
                            ..Default::default()
                        }
                    });
                } else {
                    entry.update(|s| s.note = None);
                }
                return Ok((entry, conn));
            }
            // Idle since the last commit: the server may have hung up.
            if conn.ping().await.is_ok() {
                self.begin(&mut conn).await?;
                entry.update(|s| *s = TxState { open: true, ..Default::default() });
                return Ok((entry, conn));
            }
            drop(conn);
            self.entries.remove(id);
        }
        let mut conn = pool.acquire().await?.detach();
        self.begin(&mut conn).await?;
        let entry = Arc::new(TxEntry {
            conn: Arc::new(AsyncMutex::new(conn)),
            state: Mutex::new(TxState { open: true, ..Default::default() }),
            cursor: Mutex::new(None),
        });
        self.entries.insert(id.to_string(), entry.clone());
        let guard = entry.conn.clone().lock_owned().await;
        Ok((entry, guard))
    }

    async fn begin(&self, conn: &mut DB::Connection) -> Result<(), AppError> {
        // MySQL commits by itself around DDL; with autocommit off whatever
        // follows is in a transaction again.
        let sql = if self.dialect == Dialect::Mysql { "SET autocommit = 0" } else { "BEGIN" };
        conn.execute(sql).await?;
        Ok(())
    }

    /// Note what a failed run did to the transaction.
    pub fn failed(&self, id: &str, e: &AppError) {
        let Some(entry) = self.get(id) else { return };
        if matches!(e, AppError::Driver(_)) {
            // The connection is gone, and the server rolled back with it.
            self.entries.remove(id);
            return;
        }
        match self.dialect {
            Dialect::Postgres => entry.update(|s| s.failed = true),
            Dialect::Mysql if e.to_string().contains("1213 (") => entry.update(|s| {
                s.changes = 0;
                s.note = Some("the server rolled the whole transaction back because of the deadlock".into());
            }),
            _ => {}
        }
    }

    pub async fn act(&self, id: &str, action: TxAction, sessions: &SessionRegistry) -> Result<TxState, AppError> {
        let Some(entry) = self.get(id) else {
            return match action {
                TxAction::Commit => Err(AppError::Driver(
                    "the transaction is gone: its connection was closed and the server rolled it back".into(),
                )),
                _ => Ok(TxState::default()),
            };
        };
        match action {
            TxAction::State => return Ok(entry.state()),
            TxAction::Release => {
                self.entries.remove(id);
                let mut conn = entry.lock(sessions).await;
                if entry.state().open {
                    // Closing the connection rolls back too, but later.
                    let _ = (&mut *conn).execute("ROLLBACK").await;
                }
                return Ok(TxState::default());
            }
            TxAction::Commit | TxAction::Rollback => {}
        }
        if !entry.state().open {
            return Ok(entry.state());
        }
        let mut conn = entry.lock(sessions).await;
        let commit = action == TxAction::Commit;
        if commit && self.dialect == Dialect::Postgres {
            // COMMIT of a failed transaction rolls back and reports success.
            if let Err(e) = (&mut *conn).execute("SELECT 1").await {
                let e = AppError::from(e);
                self.failed(id, &e);
                return Err(AppError::Query(format!("nothing was committed, the transaction had failed: {e}")));
            }
        }
        match (&mut *conn).execute(if commit { "COMMIT" } else { "ROLLBACK" }).await {
            Ok(_) => {
                entry.update(|s| *s = TxState::default());
                Ok(TxState::default())
            }
            Err(e) => {
                let e = AppError::from(e);
                if matches!(e, AppError::Driver(_)) {
                    self.entries.remove(id);
                    return Err(AppError::Driver(if commit {
                        format!("the connection was lost during the commit; check whether the changes were saved: {e}")
                    } else {
                        format!("the connection was lost; the server rolls the transaction back: {e}")
                    }));
                }
                // SQLite keeps the transaction (a busy file can be retried).
                if self.dialect != Dialect::Sqlite {
                    entry.update(|s| *s = TxState::default());
                }
                Err(e)
            }
        }
    }

    /// Drop every connection; the servers roll their transactions back.
    pub fn clear(&self) {
        self.entries.clear();
    }
}
