//! User plugins: declarative JSON manifests dropped into
//! `<app data>/plugins/`. A plugin contributes SQL snippets, context-menu
//! commands (parameterised SQL) and column formatters — no executable code, so
//! installing one can never run arbitrary logic on the machine.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::AppError;

/// A reusable SQL snippet shown in the editor's Snippets menu.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginSnippet {
    pub name: String,
    pub sql: String,
}

/// A context-menu action. `sql` may use `{{table}}`, `{{qtable}}`, `{{db}}`,
/// `{{schema}}` and `{{fqtn}}` placeholders, substituted by the frontend.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginCommand {
    pub id: String,
    pub label: String,
    /// "table" | "namespace" | "connection" — where the item appears.
    #[serde(default = "default_scope")]
    pub scope: String,
    pub sql: String,
    /// Engines this command applies to; empty ⇒ all engines of the plugin.
    #[serde(default)]
    pub engines: Vec<String>,
}

/// Display rule for result-grid cells whose column name matches `column`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginFormatter {
    /// Regular expression matched (case-insensitively) against the column name.
    pub column: String,
    /// "epoch_ms" | "epoch_s" | "json" | "bytes" | "duration_ms" | "bool" | "upper" | "lower"
    pub kind: String,
}

fn default_scope() -> String {
    "table".to_string()
}

/// One installed plugin.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub author: String,
    /// Engines the plugin applies to; empty ⇒ all.
    #[serde(default)]
    pub engines: Vec<String>,
    #[serde(default)]
    pub snippets: Vec<PluginSnippet>,
    #[serde(default)]
    pub commands: Vec<PluginCommand>,
    #[serde(default)]
    pub formatters: Vec<PluginFormatter>,
    /// Filled in by the loader: the manifest file it came from.
    #[serde(default)]
    pub path: String,
}

/// Reject ids that could escape the plugins directory when used as a filename.
pub fn sanitize_id(id: &str) -> Result<String, AppError> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
        && !id.starts_with('.');
    if ok {
        Ok(id.to_string())
    } else {
        Err(AppError::Config(format!(
            "invalid plugin id '{id}' — use letters, digits, '-', '_' or '.' (max 64 chars)"
        )))
    }
}

/// Parse + validate a manifest. Errors carry the offending file so a bad
/// plugin is easy to find.
pub fn parse_manifest(text: &str, path: &str) -> Result<PluginManifest, AppError> {
    let mut m: PluginManifest = serde_json::from_str(text)
        .map_err(|e| AppError::Config(format!("{path}: invalid plugin manifest — {e}")))?;
    sanitize_id(&m.id)?;
    if m.name.trim().is_empty() {
        m.name = m.id.clone();
    }
    for c in &m.commands {
        if c.sql.trim().is_empty() {
            return Err(AppError::Config(format!(
                "{path}: command '{}' has no sql",
                c.id
            )));
        }
        if !matches!(c.scope.as_str(), "table" | "namespace" | "connection") {
            return Err(AppError::Config(format!(
                "{path}: command '{}' has unknown scope '{}'",
                c.id, c.scope
            )));
        }
    }
    m.path = path.to_string();
    Ok(m)
}

/// Scans `<app data>/plugins` for `*.json` and `*/plugin.json`.
pub struct PluginStore {
    dir: PathBuf,
}

impl PluginStore {
    pub fn new(data_dir: &Path) -> Self {
        Self { dir: data_dir.join("plugins") }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Manifest paths, sorted for a stable UI order.
    fn manifest_paths(&self) -> Vec<PathBuf> {
        let mut out = Vec::new();
        let Ok(entries) = std::fs::read_dir(&self.dir) else {
            return out;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let nested = path.join("plugin.json");
                if nested.is_file() {
                    out.push(nested);
                }
            } else if path.extension().and_then(|e| e.to_str()) == Some("json") {
                out.push(path);
            }
        }
        out.sort();
        out
    }

    /// Load every manifest. A broken plugin is reported as a disabled entry
    /// carrying the parse error rather than failing the whole list.
    pub fn list(&self) -> Vec<PluginManifest> {
        let mut out = Vec::new();
        for path in self.manifest_paths() {
            let display = path.display().to_string();
            match std::fs::read_to_string(&path) {
                Ok(text) => match parse_manifest(&text, &display) {
                    Ok(m) => out.push(m),
                    Err(e) => out.push(broken(&path, &e.to_string())),
                },
                Err(e) => out.push(broken(&path, &e.to_string())),
            }
        }
        out
    }

    /// Copy an external manifest into the plugins directory (id ⇒ filename).
    pub fn install(&self, src: &Path) -> Result<Vec<PluginManifest>, AppError> {
        let text = std::fs::read_to_string(src)?;
        let m = parse_manifest(&text, &src.display().to_string())?;
        let id = sanitize_id(&m.id)?;
        std::fs::create_dir_all(&self.dir)?;
        std::fs::write(self.dir.join(format!("{id}.json")), &text)?;
        Ok(self.list())
    }

    /// Delete the manifest whose id matches (file or folder form).
    pub fn remove(&self, id: &str) -> Result<Vec<PluginManifest>, AppError> {
        let id = sanitize_id(id)?;
        let mut removed = false;
        for m in self.list() {
            if m.id != id {
                continue;
            }
            let path = PathBuf::from(&m.path);
            if path.file_name().and_then(|f| f.to_str()) == Some("plugin.json") {
                if let Some(folder) = path.parent() {
                    std::fs::remove_dir_all(folder)?;
                    removed = true;
                }
            } else {
                std::fs::remove_file(&path)?;
                removed = true;
            }
        }
        if !removed {
            return Err(AppError::Config(format!("plugin '{id}' is not installed")));
        }
        Ok(self.list())
    }
}

/// Placeholder entry for a manifest that failed to load.
fn broken(path: &Path, error: &str) -> PluginManifest {
    PluginManifest {
        id: path.file_stem().and_then(|s| s.to_str()).unwrap_or("?").to_string(),
        name: path.file_name().and_then(|s| s.to_str()).unwrap_or("?").to_string(),
        version: String::new(),
        description: format!("⚠ failed to load: {error}"),
        author: String::new(),
        engines: vec![],
        snippets: vec![],
        commands: vec![],
        formatters: vec![],
        path: path.display().to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_minimal_manifest() {
        let m = parse_manifest(r#"{"id":"demo","name":"Demo"}"#, "demo.json").unwrap();
        assert_eq!(m.id, "demo");
        assert_eq!(m.path, "demo.json");
        assert!(m.commands.is_empty());
    }

    #[test]
    fn name_falls_back_to_id() {
        let m = parse_manifest(r#"{"id":"demo","name":"  "}"#, "p.json").unwrap();
        assert_eq!(m.name, "demo");
    }

    #[test]
    fn command_defaults_to_table_scope() {
        let m = parse_manifest(
            r#"{"id":"d","name":"D","commands":[{"id":"c","label":"L","sql":"SELECT 1"}]}"#,
            "p.json",
        )
        .unwrap();
        assert_eq!(m.commands[0].scope, "table");
    }

    #[test]
    fn rejects_path_traversal_ids() {
        for bad in ["../evil", "a/b", "", ".hidden", "with space"] {
            assert!(sanitize_id(bad).is_err(), "{bad} should be rejected");
        }
        assert!(sanitize_id("my-tools_1.0").is_ok());
    }

    #[test]
    fn rejects_command_without_sql() {
        let err = parse_manifest(
            r#"{"id":"d","name":"D","commands":[{"id":"c","label":"L","sql":"  "}]}"#,
            "p.json",
        );
        assert!(err.is_err());
    }

    #[test]
    fn rejects_unknown_scope() {
        let err = parse_manifest(
            r#"{"id":"d","name":"D","commands":[{"id":"c","label":"L","scope":"galaxy","sql":"SELECT 1"}]}"#,
            "p.json",
        );
        assert!(err.is_err());
    }
}
