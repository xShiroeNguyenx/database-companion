pub mod commands;
pub mod core;
pub mod drivers;
pub mod error;
pub mod state;
pub mod storage;

use std::sync::Arc;
use std::time::Duration;

use tauri::Manager;

use crate::core::session::SessionRegistry;
use crate::error::AppError;
use crate::state::AppState;
use crate::storage::history::HistoryStore;
use crate::storage::plugins::PluginStore;
use crate::storage::profiles::ProfileStore;

#[tauri::command]
fn app_info() -> Result<serde_json::Value, AppError> {
    Ok(serde_json::json!({
        "name": "Database Companion",
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

/// Load a user-picked .sql file into the editor (size-capped).
#[tauri::command]
async fn read_text_file(path: String) -> Result<String, AppError> {
    const MAX: u64 = 10 * 1024 * 1024;
    let meta = tokio::fs::metadata(&path).await?;
    if meta.len() > MAX {
        return Err(AppError::Config(format!(
            "file is {} MB — max 10 MB for the editor; use 'Run SQL file' instead",
            meta.len() / (1024 * 1024)
        )));
    }
    Ok(tokio::fs::read_to_string(&path).await?)
}

/// Save UTF-8 text to a user-picked path (Save .sql from the editor).
#[tauri::command]
async fn save_text_file(path: String, content: String) -> Result<(), AppError> {
    tokio::fs::write(&path, content).await?;
    Ok(())
}

/// Save base64 payload to a user-picked path (ERD PNG export).
#[tauri::command]
async fn save_binary_file(path: String, base64_data: String) -> Result<(), AppError> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_data.as_bytes())
        .map_err(|e| AppError::Internal(format!("base64: {e}")))?;
    tokio::fs::write(&path, bytes).await?;
    Ok(())
}

/// Largest file the grid accepts as a BLOB value. The bytes travel to the
/// webview and back as base64, so this stays well below MAX_CELL_BYTES.
const MAX_BLOB_FILE: u64 = 16 * 1024 * 1024;

/// Load a user-picked file as a complete binary cell value (grid
/// "Load from file…"). The value is only written by a later, previewed
/// row change.
#[tauri::command]
async fn read_binary_file(path: String) -> Result<crate::core::value::DbValue, AppError> {
    use base64::Engine;
    let meta = tokio::fs::metadata(&path).await?;
    if meta.len() > MAX_BLOB_FILE {
        return Err(AppError::Config(format!(
            "file is {:.1} MB — the grid loads files up to {} MB into a cell",
            meta.len() as f64 / (1024.0 * 1024.0),
            MAX_BLOB_FILE / (1024 * 1024)
        )));
    }
    let bytes = tokio::fs::read(&path).await?;
    Ok(crate::core::value::DbValue::Bytes {
        base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        len: bytes.len(),
    })
}

/// Append finished statements to today's SQL log file (opt-in setting).
/// Returns the folder, so the UI can say where the files are.
#[tauri::command]
async fn append_sql_log(app: tauri::AppHandle, text: String, keep_days: u32) -> Result<String, AppError> {
    let data_dir = app.path().app_data_dir().map_err(|e| AppError::Internal(e.to_string()))?;
    let dir = storage::sql_log::dir(&data_dir);
    if !text.is_empty() {
        storage::sql_log::append(&dir, chrono::Local::now().date_naive(), &text, keep_days).await?;
    }
    Ok(dir.to_string_lossy().into_owned())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_window_state::Builder::default().build());

    // Auto-update is desktop-only; `process` supplies the relaunch after install.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    builder
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;

            let history = tauri::async_runtime::block_on(HistoryStore::open(&data_dir))?;
            let sessions = Arc::new(SessionRegistry::new());

            // Reap idle result cursors every minute.
            let sweeper = sessions.clone();
            tauri::async_runtime::spawn(async move {
                let mut tick = tokio::time::interval(Duration::from_secs(60));
                loop {
                    tick.tick().await;
                    sweeper.sweep().await;
                }
            });

            app.manage(AppState {
                connections: dashmap::DashMap::new(),
                sessions,
                profiles: ProfileStore::new(&data_dir),
                history,
                plugins: PluginStore::new(&data_dir),
                jobs: dashmap::DashMap::new(),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            read_text_file,
            save_text_file,
            append_sql_log,
            save_binary_file,
            read_binary_file,
            commands::connections::profiles_list,
            commands::connections::profile_save,
            commands::connections::profile_delete,
            commands::connections::connect,
            commands::connections::disconnect,
            commands::connections::test_connection,
            commands::connections::connected_ids,
            commands::connections::ping_connection,
            commands::connections::has_saved_password,
            commands::connections::profiles_export,
            commands::connections::profiles_import,
            commands::schema::list_namespaces,
            commands::schema::list_entities,
            commands::schema::describe_entity,
            commands::schema::object_definition,
            commands::schema::table_info,
            commands::schema::table_ops_preview,
            commands::schema::scan_keys,
            commands::query::execute_query,
            commands::query::cancel_query,
            commands::query::query_risks,
            commands::query::statement_risks,
            commands::query::transaction,
            commands::query::fetch_more,
            commands::query::close_session,
            commands::rows::preview_row_changes,
            commands::rows::apply_row_changes,
            commands::rows::read_cell,
            commands::ddl::generate_ddl,
            commands::ddl::apply_ddl,
            commands::ddl::save_object,
            commands::ddl::table_def,
            commands::ddl::erd_schema,
            commands::ddl::snapshot_table_defs,
            commands::transfer::export_query,
            commands::transfer::export_query_text,
            commands::transfer::cancel_job,
            commands::transfer::import_csv_preview,
            commands::transfer::import_csv,
            commands::transfer::run_sql_file,
            commands::transfer::run_sql_file_progress,
            commands::transfer::dump_database,
            commands::transfer::data_transfer,
            commands::transfer::compare_tables,
            commands::history::history_list,
            commands::history::history_clear,
            commands::monitor::process_list,
            commands::monitor::kill_process,
            commands::monitor::server_info,
            commands::monitor::list_users,
            commands::monitor::user_grants,
            commands::admin::set_user_password,
            commands::ai::ai_keys,
            commands::ai::ai_key_set,
            commands::ai::ai_request,
            commands::plugins::plugins_list,
            commands::plugins::plugins_dir,
            commands::plugins::plugin_install,
            commands::plugins::plugin_remove,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
