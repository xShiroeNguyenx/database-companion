use tauri::State;

use crate::core::query::{ExecOpts, Page, QueryInput, QueryResult};
use crate::core::session::CancelTarget;
use crate::core::value::full_values_scope;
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
    let mut opts = opts.unwrap_or_default();
    let query_id = opts.query_id.clone();
    opts.token = query_id.as_deref().map(|id| state.sessions.start_query(id));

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
    let full = opts.full_values;
    let result = full_values_scope(full, conn.execute(input, opts, &state.sessions)).await;
    if let Some(id) = &query_id {
        state.sessions.end_query(id);
    }

    if let Some(query_text) = history_text {
        match &result {
            Ok(r) => {
                let failed = r.errors.first().map(|e| {
                    format!("{} statement(s) failed; statement {}: {}", r.errors.len(), e.index, e.message)
                });
                state
                    .history
                    .record(
                        &profile_id,
                        &profile_name,
                        &query_text,
                        r.elapsed_ms as i64,
                        r.rows.len() as i64,
                        if failed.is_some() { "error" } else { "ok" },
                        failed.as_deref(),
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

/// Stop a query started with `opts.query_id`. `false` = it had already ended.
#[tauri::command]
pub async fn cancel_query(
    state: State<'_, AppState>,
    profile_id: String,
    query_id: String,
) -> Result<bool, AppError> {
    let Some(token) = state.sessions.running_query(&query_id) else { return Ok(false) };
    token.cancel();
    if let Some(CancelTarget::Backend(id)) = token.target() {
        state.connection(&profile_id)?.cancel_backend(id).await?;
    }
    Ok(true)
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
