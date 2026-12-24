use std::path::Path;

use serde::Serialize;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::{Row, SqlitePool};

use crate::error::AppError;

#[derive(Debug, Serialize)]
pub struct HistoryEntry {
    pub id: i64,
    pub profile_id: String,
    pub profile_name: String,
    pub query: String,
    pub started_at: String,
    pub duration_ms: i64,
    pub row_count: i64,
    pub status: String,
    pub error: Option<String>,
}

/// Query history in a local SQLite db (`history.db` in app data).
pub struct HistoryStore {
    pool: SqlitePool,
}

impl HistoryStore {
    pub async fn open(data_dir: &Path) -> Result<Self, AppError> {
        std::fs::create_dir_all(data_dir)?;
        let opts = SqliteConnectOptions::new()
            .filename(data_dir.join("history.db"))
            .create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(2)
            .connect_with(opts)
            .await
            .map_err(|e| AppError::Driver(e.to_string()))?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                profile_id TEXT NOT NULL,
                profile_name TEXT NOT NULL DEFAULT '',
                query TEXT NOT NULL,
                started_at TEXT NOT NULL,
                duration_ms INTEGER NOT NULL DEFAULT 0,
                row_count INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'ok',
                error TEXT
            )",
        )
        .execute(&pool)
        .await?;
        Ok(Self { pool })
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn record(
        &self,
        profile_id: &str,
        profile_name: &str,
        query: &str,
        duration_ms: i64,
        row_count: i64,
        status: &str,
        error: Option<&str>,
    ) {
        // History writing must never fail a user query — swallow errors.
        let _ = sqlx::query(
            "INSERT INTO history (profile_id, profile_name, query, started_at, duration_ms, row_count, status, error)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )
        .bind(profile_id)
        .bind(profile_name)
        .bind(query)
        .bind(chrono::Utc::now().to_rfc3339())
        .bind(duration_ms)
        .bind(row_count)
        .bind(status)
        .bind(error)
        .execute(&self.pool)
        .await;
    }

    pub async fn list(&self, search: &str, limit: i64) -> Result<Vec<HistoryEntry>, AppError> {
        let rows = if search.is_empty() {
            sqlx::query(
                "SELECT id, profile_id, profile_name, query, started_at, duration_ms, row_count, status, error
                 FROM history ORDER BY id DESC LIMIT ?1",
            )
            .bind(limit)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query(
                "SELECT id, profile_id, profile_name, query, started_at, duration_ms, row_count, status, error
                 FROM history WHERE query LIKE '%' || ?1 || '%' ORDER BY id DESC LIMIT ?2",
            )
            .bind(search)
            .bind(limit)
            .fetch_all(&self.pool)
            .await?
        };
        Ok(rows
            .iter()
            .map(|r| HistoryEntry {
                id: r.get(0),
                profile_id: r.get(1),
                profile_name: r.get(2),
                query: r.get(3),
                started_at: r.get(4),
                duration_ms: r.get(5),
                row_count: r.get(6),
                status: r.get(7),
                error: r.get(8),
            })
            .collect())
    }

    pub async fn clear(&self) -> Result<(), AppError> {
        sqlx::query("DELETE FROM history").execute(&self.pool).await?;
        Ok(())
    }
}
