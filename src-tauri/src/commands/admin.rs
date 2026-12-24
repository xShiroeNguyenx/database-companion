use tauri::State;

use crate::core::admin::{random_salt, user_password_sql, PasswordAction};
use crate::core::query::{ExecOpts, QueryInput};
use crate::error::AppError;
use crate::state::AppState;

/// Create a user (`create`) or set an existing user's password. The password
/// only ever exists in this call: the statement goes straight to the driver,
/// bypassing `execute_query` and its on-disk query history, and the caller
/// gets back a masked copy for its SQL log. PostgreSQL receives a SCRAM
/// verifier instead of the password.
#[tauri::command]
pub async fn set_user_password(
    state: State<'_, AppState>,
    profile_id: String,
    user: String,
    host: Option<String>,
    password: String,
    create: bool,
) -> Result<String, AppError> {
    let conn = state.connection(&profile_id)?;
    let engine = state.profiles.get(&profile_id)?.engine;
    let action = if create { PasswordAction::Create } else { PasswordAction::Change };
    let sql = user_password_sql(
        &engine,
        action,
        &user,
        host.as_deref().unwrap_or(""),
        &password,
        &random_salt()?,
    )?;
    conn.execute(QueryInput::Sql { text: sql.statement }, ExecOpts::default(), &state.sessions)
        .await?;
    Ok(sql.masked)
}
