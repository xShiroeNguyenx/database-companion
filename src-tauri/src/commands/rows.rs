use std::collections::BTreeMap;

use tauri::State;

use crate::core::query::{AppliedChanges, EntityPath, RowChange};
use crate::core::value::DbValue;
use crate::error::AppError;
use crate::state::AppState;

/// Generate the statements without executing — powers the confirmation
/// dialog (Navicat-style "here is the SQL I am about to run").
#[tauri::command]
pub async fn preview_row_changes(
    state: State<'_, AppState>,
    profile_id: String,
    entity: EntityPath,
    changes: Vec<RowChange>,
) -> Result<AppliedChanges, AppError> {
    state.connection(&profile_id)?.apply_row_changes(&entity, changes, true).await
}

#[tauri::command]
pub async fn apply_row_changes(
    state: State<'_, AppState>,
    profile_id: String,
    entity: EntityPath,
    changes: Vec<RowChange>,
) -> Result<AppliedChanges, AppError> {
    state.connection(&profile_id)?.apply_row_changes(&entity, changes, false).await
}

/// Fetch ONE cell in full (no truncation, capped ~50MB) for the cell inspector
/// "Load full value" action. `pk` addresses the row exactly like row editing.
#[tauri::command]
pub async fn read_cell(
    state: State<'_, AppState>,
    profile_id: String,
    entity: EntityPath,
    column: String,
    pk: BTreeMap<String, DbValue>,
) -> Result<DbValue, AppError> {
    state.connection(&profile_id)?.read_cell(&entity, &column, pk).await
}
