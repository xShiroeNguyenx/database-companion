use tauri::State;

use crate::core::query::{ExecOpts, Page, QueryInput, QueryResult};
use crate::error::AppError;
use crate::state::AppState;

#[tauri::command]
pub async fn execute_query(
    state: State<'_, AppState>,
    profile_id: String,
    input: QueryInput,
    opts: Option<ExecOpts>,
) -> Result<QueryResult, AppError> {
    let conn = state.connection(&profile_id)?;
    let opts = opts.unwrap_or_default();

    let history_text = match &input {
        QueryInput::Sql { text } => Some(text.clone()),
        QueryInput::MongoFind { collection, filter, .. } => {
            Some(format!("db.{collection}.find({filter})"))
        }
        QueryInput::MongoAggregate { collection, pipeline } => {
            Some(format!("db.{collection}.aggregate({pipeline})"))
        }
        QueryInput::RedisCmd { parts } => Some(parts.join(" ")),
    };

    let profile_name =
        state.profiles.get(&profile_id).map(|p| p.name).unwrap_or_default();
    let result = conn.execute(input, opts, &state.sessions).await;

    if let Some(query_text) = history_text {
        match &result {
            Ok(r) => {
                state
                    .history
                    .record(
                        &profile_id,
                        &profile_name,
                        &query_text,
                        r.elapsed_ms as i64,
                        r.rows.len() as i64,
                        "ok",
                        None,
                    )
                    .await
            }
            Err(e) => {
                state
                    .history
                    .record(
                        &profile_id,
                        &profile_name,
                        &query_text,
                        0,
                        0,
                        "error",
                        Some(&e.to_string()),
                    )
                    .await
            }
        }
    }
    result
}

#[tauri::command]
pub async fn fetch_more(
    state: State<'_, AppState>,
    session_id: String,
    n: usize,
) -> Result<Page, AppError> {
    state.sessions.fetch(&session_id, n.clamp(1, 5000)).await
}

#[tauri::command]
pub async fn close_session(state: State<'_, AppState>, session_id: String) -> Result<(), AppError> {
    state.sessions.close(&session_id);
    Ok(())
}
