use serde::ser::SerializeStruct;
use serde::{Serialize, Serializer};

/// Unified error type for every `#[tauri::command]`.
///
/// Crosses the IPC boundary as `{ "kind": "...", "message": "..." }` so the
/// frontend can branch on `kind` while showing `message` to the user.
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("{0}")]
    Io(#[from] std::io::Error),

    #[error("{0}")]
    Config(String),

    #[error("{0}")]
    Internal(String),

    /// Connection-level failures (connect, auth, network).
    #[error("{0}")]
    Driver(String),

    /// Statement/query execution failures, surfaced verbatim from the engine.
    #[error("{0}")]
    Query(String),

    #[error("profile '{0}' is not connected")]
    NotConnected(String),

    #[error("result session expired or not found")]
    SessionNotFound,

    #[error("credential store: {0}")]
    Keyring(String),

    /// Stopped by the user, not a failure.
    #[error("query stopped")]
    Cancelled,

    /// The profile is marked read-only.
    #[error("this connection is read-only: {0}")]
    ReadOnly(String),

    #[error("operation not supported by this engine: {0}")]
    Unsupported(String),
}

impl AppError {
    fn kind(&self) -> &'static str {
        match self {
            AppError::Io(_) => "io",
            AppError::Config(_) => "config",
            AppError::Internal(_) => "internal",
            AppError::Driver(_) => "driver",
            AppError::Query(_) => "query",
            AppError::NotConnected(_) => "not_connected",
            AppError::SessionNotFound => "session_not_found",
            AppError::Keyring(_) => "keyring",
            AppError::Cancelled => "cancelled",
            AppError::ReadOnly(_) => "read_only",
            AppError::Unsupported(_) => "unsupported",
        }
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut s = serializer.serialize_struct("AppError", 2)?;
        s.serialize_field("kind", self.kind())?;
        s.serialize_field("message", &self.to_string())?;
        s.end()
    }
}

impl From<sqlx::Error> for AppError {
    fn from(e: sqlx::Error) -> Self {
        match &e {
            sqlx::Error::Database(db) => AppError::Query(db.to_string()),
            sqlx::Error::Io(_) | sqlx::Error::Tls(_) | sqlx::Error::PoolTimedOut => {
                AppError::Driver(e.to_string())
            }
            _ => AppError::Query(e.to_string()),
        }
    }
}

impl From<mongodb::error::Error> for AppError {
    fn from(e: mongodb::error::Error) -> Self {
        AppError::Query(e.to_string())
    }
}

impl From<redis::RedisError> for AppError {
    fn from(e: redis::RedisError) -> Self {
        AppError::Query(e.to_string())
    }
}

impl From<keyring::Error> for AppError {
    fn from(e: keyring::Error) -> Self {
        AppError::Keyring(e.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        AppError::Internal(format!("JSON: {e}"))
    }
}

impl From<russh::Error> for AppError {
    fn from(e: russh::Error) -> Self {
        AppError::Driver(format!("SSH: {e}"))
    }
}
