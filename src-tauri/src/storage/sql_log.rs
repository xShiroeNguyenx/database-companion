//! The optional on-disk SQL log: one file per day in the app's data folder.

use std::path::{Path, PathBuf};

use crate::error::AppError;

const PREFIX: &str = "sql-";

pub fn dir(data_dir: &Path) -> PathBuf {
    data_dir.join("sql-log")
}

/// Append `text` to the file of `day` (`YYYY-MM-DD`). The first write of a
/// day also removes files older than `keep_days`.
pub async fn append(dir: &Path, day: chrono::NaiveDate, text: &str, keep_days: u32) -> Result<(), AppError> {
    use tokio::io::AsyncWriteExt;
    tokio::fs::create_dir_all(dir).await?;
    let path = dir.join(format!("{PREFIX}{}.sql", day.format("%Y-%m-%d")));
    if !path.exists() {
        prune(dir, day, keep_days);
    }
    let mut f = tokio::fs::OpenOptions::new().create(true).append(true).open(&path).await?;
    f.write_all(text.as_bytes()).await?;
    f.flush().await?;
    Ok(())
}

/// Only files this module named are ever deleted.
fn prune(dir: &Path, today: chrono::NaiveDate, keep_days: u32) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let day = name
            .strip_prefix(PREFIX)
            .and_then(|s| s.strip_suffix(".sql"))
            .and_then(|s| chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").ok());
        if day.is_some_and(|d| (today - d).num_days() > i64::from(keep_days)) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn appends_by_day_and_prunes_only_its_own_old_files() {
        let dir = std::env::temp_dir().join(format!("dbc-sqllog-{}", uuid::Uuid::new_v4()));
        let day = |s: &str| chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap();
        append(&dir, day("2026-01-01"), "a\n", 30).await.unwrap();
        append(&dir, day("2026-01-01"), "b\n", 30).await.unwrap();
        std::fs::write(dir.join("notes.sql"), "mine").unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("sql-2026-01-01.sql")).unwrap(), "a\nb\n");
        append(&dir, day("2026-03-01"), "c\n", 30).await.unwrap();
        assert!(!dir.join("sql-2026-01-01.sql").exists());
        assert!(dir.join("notes.sql").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
