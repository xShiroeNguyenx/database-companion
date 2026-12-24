use tauri::State;

use crate::core::driver::KeyScanPage;
use crate::core::query::{Entity, EntityMeta, EntityPath, Namespace, NamespacePath};
use crate::error::AppError;
use crate::state::AppState;

#[tauri::command]
pub async fn list_namespaces(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<Vec<Namespace>, AppError> {
    state.connection(&profile_id)?.namespaces().await
}

#[tauri::command]
pub async fn list_entities(
    state: State<'_, AppState>,
    profile_id: String,
    namespace: NamespacePath,
) -> Result<Vec<Entity>, AppError> {
    state.connection(&profile_id)?.entities(&namespace).await
}

#[tauri::command]
pub async fn describe_entity(
    state: State<'_, AppState>,
    profile_id: String,
    entity: EntityPath,
) -> Result<EntityMeta, AppError> {
    state.connection(&profile_id)?.describe(&entity).await
}

/// CREATE statement / source of a database object (table/view/proc/…).
#[tauri::command]
pub async fn object_definition(
    state: State<'_, AppState>,
    profile_id: String,
    entity: EntityPath,
    kind: String,
) -> Result<String, AppError> {
    state.connection(&profile_id)?.object_definition(&entity, &kind).await
}

/// Table metadata (row count, size, engine…) as a JSON object.
#[tauri::command]
pub async fn table_info(
    state: State<'_, AppState>,
    profile_id: String,
    entity: EntityPath,
) -> Result<serde_json::Value, AppError> {
    state.connection(&profile_id)?.table_info(&entity).await
}

/// SQL for a table op (rename/truncate/drop/duplicate) — preview before running.
#[tauri::command]
pub async fn table_ops_preview(
    state: State<'_, AppState>,
    profile_id: String,
    entity: EntityPath,
    op: String,
    arg: String,
) -> Result<Vec<String>, AppError> {
    state.connection(&profile_id)?.table_ops(&entity, &op, &arg).await
}

#[tauri::command]
pub async fn scan_keys(
    state: State<'_, AppState>,
    profile_id: String,
    db: i64,
    pattern: String,
    cursor: String,
    count: u64,
) -> Result<KeyScanPage, AppError> {
    state.connection(&profile_id)?.scan_keys(db, &pattern, &cursor, count).await
}
