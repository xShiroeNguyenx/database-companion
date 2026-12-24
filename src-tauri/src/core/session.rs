use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use dashmap::DashMap;
use tokio::sync::{mpsc, Mutex};
use uuid::Uuid;

use crate::core::query::Page;
use crate::core::value::DbValue;
use crate::error::AppError;

/// Idle sessions are reaped after this long without a `fetch_more`.
const SESSION_TTL: Duration = Duration::from_secs(600);

type RowResult = Result<Vec<DbValue>, AppError>;

/// How to reach the statement a running query is on.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CancelTarget {
    /// Server connection/process id: cancelled from another connection.
    Backend(i64),
    /// In-process (SQLite): the driver polls `QueryToken::is_cancelled`.
    Local,
}

/// One cancellable query. The UI picks the id; the driver fills in the target
/// once it has a connection. A cancel that arrives earlier, while the query
/// still waits for a free connection, takes effect without one.
#[derive(Debug, Default)]
pub struct QueryToken {
    cancelled: AtomicBool,
    target: std::sync::Mutex<Option<CancelTarget>>,
    notify: tokio::sync::Notify,
}

impl QueryToken {
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub fn set_target(&self, t: Option<CancelTarget>) {
        if let Ok(mut slot) = self.target.lock() {
            *slot = t;
        }
    }

    pub fn target(&self) -> Option<CancelTarget> {
        self.target.lock().ok().and_then(|t| *t)
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_one();
    }

    /// Resolves once `cancel` was called.
    pub async fn wait(&self) {
        while !self.is_cancelled() {
            self.notify.notified().await;
        }
    }

    pub fn check(&self) -> Result<(), AppError> {
        if self.is_cancelled() {
            Err(AppError::Cancelled)
        } else {
            Ok(())
        }
    }
}

/// An open server-side cursor. Drivers spawn a tokio task that pulls rows
/// from the engine, converts them to `DbValue`, and pushes them through a
/// bounded channel — so the engine stream never needs a `'static` lifetime
/// and backpressure caps memory at ~one batch.
pub struct QuerySession {
    rx: Mutex<mpsc::Receiver<RowResult>>,
    producer: tokio::task::JoinHandle<()>,
    last_used: Mutex<Instant>,
}

pub struct SessionRegistry {
    sessions: DashMap<String, Arc<QuerySession>>,
    /// Queries whose first page has not arrived yet, by UI-chosen id.
    running: DashMap<String, Arc<QueryToken>>,
}

impl Default for SessionRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionRegistry {
    pub fn new() -> Self {
        Self { sessions: DashMap::new(), running: DashMap::new() }
    }

    pub fn start_query(&self, id: &str) -> Arc<QueryToken> {
        let token = Arc::new(QueryToken::default());
        self.running.insert(id.to_string(), token.clone());
        token
    }

    pub fn end_query(&self, id: &str) {
        self.running.remove(id);
    }

    pub fn running_query(&self, id: &str) -> Option<Arc<QueryToken>> {
        self.running.get(id).map(|t| t.value().clone())
    }

    /// Register a producer task's channel; returns the session id.
    pub fn register(
        &self,
        rx: mpsc::Receiver<RowResult>,
        producer: tokio::task::JoinHandle<()>,
    ) -> String {
        let id = Uuid::new_v4().to_string();
        self.sessions.insert(
            id.clone(),
            Arc::new(QuerySession {
                rx: Mutex::new(rx),
                producer,
                last_used: Mutex::new(Instant::now()),
            }),
        );
        id
    }

    /// Pull up to `n` rows. `has_more=false` ⇒ the session is closed and removed.
    pub async fn fetch(&self, id: &str, n: usize) -> Result<Page, AppError> {
        let session = self
            .sessions
            .get(id)
            .map(|e| e.value().clone())
            .ok_or(AppError::SessionNotFound)?;

        *session.last_used.lock().await = Instant::now();
        let mut rx = session.rx.lock().await;
        let mut rows = Vec::with_capacity(n.min(1024));
        let mut has_more = true;
        while rows.len() < n {
            match rx.recv().await {
                Some(Ok(row)) => rows.push(row),
                Some(Err(e)) => {
                    drop(rx);
                    self.close(id);
                    return Err(e);
                }
                None => {
                    has_more = false;
                    break;
                }
            }
        }
        if !has_more {
            drop(rx);
            self.close(id);
        }
        Ok(Page { rows, has_more })
    }

    pub fn close(&self, id: &str) {
        if let Some((_, s)) = self.sessions.remove(id) {
            s.producer.abort();
        }
    }

    /// Reap idle sessions; called periodically from a background task.
    pub async fn sweep(&self) {
        let mut stale = Vec::new();
        for entry in self.sessions.iter() {
            let last = *entry.value().last_used.lock().await;
            if last.elapsed() > SESSION_TTL {
                stale.push(entry.key().clone());
            }
        }
        for id in stale {
            self.close(&id);
        }
    }
}

/// Helper for drivers: build a bounded channel sized to one batch.
pub fn row_channel(batch_size: usize) -> (mpsc::Sender<RowResult>, mpsc::Receiver<RowResult>) {
    mpsc::channel(batch_size.clamp(64, 2048))
}
