use tauri::State;

use crate::error::AppError;
use crate::state::AppState;
use crate::storage::history::HistoryEntry;

#[tauri::command]
pub async fn history_list(
    state: State<'_, AppState>,
    search: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<HistoryEntry>, AppError> {
    state.history.list(search.as_deref().unwrap_or(""), limit.unwrap_or(200)).await
}

#[tauri::command]
pub async fn history_clear(state: State<'_, AppState>) -> Result<(), AppError> {
    state.history.clear().await
}
