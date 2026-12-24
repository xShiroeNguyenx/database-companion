use tauri::State;

use crate::core::query::QueryResult;
use crate::error::AppError;
use crate::state::AppState;

/// Live server activity (processlist / pg_stat_activity).
#[tauri::command]
pub async fn process_list(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<QueryResult, AppError> {
    state.connection(&profile_id)?.process_list().await
}

/// Kill/terminate a server session by id.
#[tauri::command]
pub async fn kill_process(
    state: State<'_, AppState>,
    profile_id: String,
    id: String,
) -> Result<(), AppError> {
    state.connection(&profile_id)?.kill_process(&id).await
}

/// Server configuration / variables.
#[tauri::command]
pub async fn server_info(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<QueryResult, AppError> {
    state.connection(&profile_id)?.server_info().await
}

/// Database users/roles as a result grid.
#[tauri::command]
pub async fn list_users(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<QueryResult, AppError> {
    state.connection(&profile_id)?.list_users().await
}

/// Grants/privileges for one user/role.
#[tauri::command]
pub async fn user_grants(
    state: State<'_, AppState>,
    profile_id: String,
    user: String,
) -> Result<Vec<String>, AppError> {
    state.connection(&profile_id)?.user_grants(&user).await
}
