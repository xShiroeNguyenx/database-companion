use serde::Serialize;
use serde_json::Value;

use crate::core::ai::{self, AiProvider, AiReply};
use crate::error::AppError;
use crate::storage::secrets;

/// Which providers have a saved key. The keys themselves are never sent out.
#[derive(Serialize)]
pub struct AiKeys {
    claude: bool,
    gemini: bool,
}

#[tauri::command]
pub async fn ai_keys() -> Result<AiKeys, AppError> {
    let has = |p| secrets::get_ai_key(p).map(|k| k.is_some());
    Ok(AiKeys { claude: has(AiProvider::Claude)?, gemini: has(AiProvider::Gemini)? })
}

/// Save the key of a provider; an empty one removes it.
#[tauri::command]
pub async fn ai_key_set(provider: AiProvider, key: String) -> Result<AiKeys, AppError> {
    match key.trim() {
        "" => secrets::delete_ai_key(provider)?,
        k => secrets::set_ai_key(provider, k)?,
    }
    ai_keys().await
}

/// Send a request to a provider with the saved key.
#[tauri::command]
pub async fn ai_request(provider: AiProvider, model: String, body: Value) -> Result<AiReply, AppError> {
    let key = secrets::get_ai_key(provider)?
        .ok_or_else(|| AppError::Config("Save an API key in Settings → AI SQL to use AI features.".into()))?;
    ai::ask(provider, &model, &key, &body).await
}
