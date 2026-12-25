use std::sync::Arc;

use dashmap::DashMap;

use crate::core::driver::Connection;
use crate::core::session::SessionRegistry;
use crate::core::tunnel::Tunnel;
use crate::storage::history::HistoryStore;
use crate::storage::plugins::PluginStore;
use crate::storage::profiles::ProfileStore;

/// A live driver plus the SSH tunnel (if any) it rides on. The tunnel must
/// outlive the driver — dropping `ActiveConnection` tears down both.
pub struct ActiveConnection {
    pub driver: Arc<dyn Connection>,
    pub tunnel: Option<Tunnel>,
}

impl ActiveConnection {
    pub async fn close(self) {
        self.driver.close().await;
        // `tunnel` drops here, aborting its accept loop.
    }
}

/// Global app state, registered via `app.manage` in `lib.rs::setup`.
pub struct AppState {
    /// Open connections keyed by profile id.
    pub connections: DashMap<String, ActiveConnection>,
    /// Open result cursors (pagination / streaming).
    pub sessions: Arc<SessionRegistry>,
    pub profiles: ProfileStore,
    pub history: HistoryStore,
    /// Declarative user plugins loaded from `<app data>/plugins`.
    pub plugins: PluginStore,
    /// Long-running export/import jobs, abortable by id.
    pub jobs: DashMap<String, tauri::async_runtime::JoinHandle<()>>,
}

impl AppState {
    pub fn connection(
        &self,
        profile_id: &str,
    ) -> Result<Arc<dyn Connection>, crate::error::AppError> {
        self.connections
            .get(profile_id)
            .map(|e| e.value().driver.clone())
            .ok_or_else(|| crate::error::AppError::NotConnected(profile_id.to_string()))
    }

    /// `connection` for a job that writes, so a read-only profile is refused
    /// before the job starts rather than halfway.
    pub fn writable(&self, profile_id: &str) -> Result<Arc<dyn Connection>, crate::error::AppError> {
        let conn = self.connection(profile_id)?;
        if conn.capabilities().read_only {
            return Err(crate::error::AppError::ReadOnly("nothing can be written to it".into()));
        }
        Ok(conn)
    }
}
