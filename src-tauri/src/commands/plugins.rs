use tauri::State;

use crate::error::AppError;
use crate::state::AppState;
use crate::storage::plugins::PluginManifest;

/// Every manifest found in the plugins directory (broken ones included, with
/// the parse error in their description).
#[tauri::command]
pub async fn plugins_list(state: State<'_, AppState>) -> Result<Vec<PluginManifest>, AppError> {
    Ok(state.plugins.list())
}

/// Absolute path of the plugins directory — created on demand so "Open folder"
/// always lands somewhere real.
#[tauri::command]
pub async fn plugins_dir(state: State<'_, AppState>) -> Result<String, AppError> {
    let dir = state.plugins.dir().to_path_buf();
    std::fs::create_dir_all(&dir)?;
    Ok(dir.display().to_string())
}

/// Copy a manifest the user picked into the plugins directory.
#[tauri::command]
pub async fn plugin_install(
    state: State<'_, AppState>,
    path: String,
) -> Result<Vec<PluginManifest>, AppError> {
    state.plugins.install(std::path::Path::new(&path))
}

#[tauri::command]
pub async fn plugin_remove(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<PluginManifest>, AppError> {
    state.plugins.remove(&id)
}
