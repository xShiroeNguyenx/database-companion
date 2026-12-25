use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::AppError;

/// A saved connection profile. NEVER contains a password — secrets live in
/// the OS credential store (see `secrets.rs`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionProfile {
    pub id: String,
    pub name: String,
    /// "sqlite" | "mysql" | "mariadb" | "postgres" | "mongodb" | "redis"
    pub engine: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub database: String,
    /// SQLite only: path to the database file.
    #[serde(default)]
    pub file_path: String,
    #[serde(default)]
    pub color: String,
    /// false ⇒ prompt for the password on every connect.
    #[serde(default = "default_true")]
    pub save_password: bool,
    #[serde(default)]
    pub created_at: String,

    // --- SSH tunnel (optional). All serde-default so old profiles.json loads. ---
    #[serde(default)]
    pub ssh_enabled: bool,
    #[serde(default)]
    pub ssh_host: String,
    #[serde(default)]
    pub ssh_port: u16,
    #[serde(default)]
    pub ssh_user: String,
    /// "password" | "key"
    #[serde(default)]
    pub ssh_auth: String,
    /// Path to the private key file (key auth). Never stored as a secret.
    #[serde(default)]
    pub ssh_key_path: String,
    /// SSH host-key fingerprint (`SHA256:…`) pinned on first use (TOFU).
    #[serde(default)]
    pub ssh_fingerprint: String,

    // --- SSL/TLS (optional). ---
    /// "disabled" | "preferred" | "required" | "verify_ca"
    #[serde(default)]
    pub ssl_mode: String,
    /// Path to a CA bundle for verify_ca.
    #[serde(default)]
    pub ssl_ca_path: String,
    /// Client certificate / private key files (PEM) for servers that require
    /// certificate authentication (MySQL/MariaDB, PostgreSQL). Paths only.
    #[serde(default)]
    pub ssl_cert_path: String,
    #[serde(default)]
    pub ssl_key_path: String,

    // --- Organisation & session (M6 P5). ---
    /// Tree folder, `/`-separated for nesting; empty = top level.
    #[serde(default)]
    pub folder: String,
    /// SQL run on every new connection (SET …, USE …, PRAGMA …).
    #[serde(default)]
    pub startup_sql: String,
    /// Per-statement timeout enforced by the server; 0 = none.
    #[serde(default)]
    pub query_timeout_secs: u32,
    /// Keep-alive ping interval in seconds; 0 = never.
    #[serde(default = "default_ping")]
    pub ping_secs: u32,
    /// Database/schema names hidden in the tree: `*` / `?` patterns, one per
    /// line or comma-separated.
    #[serde(default)]
    pub hidden_databases: String,
    /// SQLite only: other database files attached on every connection.
    #[serde(default)]
    pub sqlite_attach: Vec<SqliteAttach>,

    // --- Safety (v1.6.0). ---
    /// Refuse everything that writes, in the app and on the server.
    #[serde(default)]
    pub read_only: bool,
    /// "" | "production" | "staging" | "development"
    #[serde(default)]
    pub environment: String,
}

/// One `ATTACH DATABASE path AS alias` of a SQLite profile.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SqliteAttach {
    pub alias: String,
    pub path: String,
}

fn default_ping() -> u32 {
    30
}

fn default_true() -> bool {
    true
}

pub struct ProfileStore {
    path: PathBuf,
}

impl ProfileStore {
    pub fn new(data_dir: &Path) -> Self {
        Self { path: data_dir.join("profiles.json") }
    }

    pub fn load(&self) -> Result<Vec<ConnectionProfile>, AppError> {
        if !self.path.exists() {
            return Ok(vec![]);
        }
        let text = std::fs::read_to_string(&self.path)?;
        Ok(serde_json::from_str(&text)?)
    }

    pub fn save_all(&self, profiles: &[ConnectionProfile]) -> Result<(), AppError> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let text = serde_json::to_string_pretty(profiles)?;
        std::fs::write(&self.path, text)?;
        Ok(())
    }

    pub fn upsert(&self, profile: ConnectionProfile) -> Result<Vec<ConnectionProfile>, AppError> {
        let mut all = self.load()?;
        match all.iter_mut().find(|p| p.id == profile.id) {
            Some(slot) => *slot = profile,
            None => all.push(profile),
        }
        self.save_all(&all)?;
        Ok(all)
    }

    pub fn delete(&self, id: &str) -> Result<Vec<ConnectionProfile>, AppError> {
        let mut all = self.load()?;
        all.retain(|p| p.id != id);
        self.save_all(&all)?;
        Ok(all)
    }

    pub fn get(&self, id: &str) -> Result<ConnectionProfile, AppError> {
        self.load()?
            .into_iter()
            .find(|p| p.id == id)
            .ok_or_else(|| AppError::Config(format!("profile '{id}' not found")))
    }
}

// --- Team sharing: connection configs travel without any secret ---------------

/// Marker so an import can tell a connection bundle from any other JSON file.
pub const BUNDLE_KIND: &str = "database-companion/connections";

/// A shareable set of connection configs. Passwords, SSH passphrases and
/// pinned host fingerprints never leave the machine that created them.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionBundle {
    pub kind: String,
    pub version: u32,
    #[serde(default)]
    pub exported_at: String,
    pub profiles: Vec<ConnectionProfile>,
}

/// Strip everything machine-local or secret-adjacent from a profile.
fn for_export(mut p: ConnectionProfile) -> ConnectionProfile {
    // No secret travels with the bundle, so a "saved password" claim would be
    // a lie on the importing machine.
    p.save_password = false;
    // Trust-on-first-use pinning is per-machine — re-pin on the other side.
    p.ssh_fingerprint = String::new();
    p
}

pub fn export_bundle(profiles: Vec<ConnectionProfile>) -> ConnectionBundle {
    ConnectionBundle {
        kind: BUNDLE_KIND.to_string(),
        version: 1,
        exported_at: chrono::Utc::now().to_rfc3339(),
        profiles: profiles.into_iter().map(for_export).collect(),
    }
}

/// Merge an exported bundle into `existing`.
///
/// `mode` = "merge" overwrites profiles with the same id; "copy" always creates
/// new ones (fresh ids, de-duplicated names) so an import never clobbers what
/// the user already has.
pub fn import_bundle(
    text: &str,
    existing: Vec<ConnectionProfile>,
    mode: &str,
) -> Result<(Vec<ConnectionProfile>, usize), AppError> {
    let bundle: ConnectionBundle = serde_json::from_str(text)
        .map_err(|e| AppError::Config(format!("not a connection bundle: {e}")))?;
    if bundle.kind != BUNDLE_KIND {
        return Err(AppError::Config(format!(
            "not a connection bundle (kind = '{}')",
            bundle.kind
        )));
    }
    if bundle.version > 1 {
        return Err(AppError::Config(format!(
            "bundle version {} is newer than this app understands",
            bundle.version
        )));
    }

    let mut all = existing;
    let mut imported = 0usize;
    for incoming in bundle.profiles {
        let mut p = for_export(incoming);
        if mode == "merge" {
            if let Some(slot) = all.iter_mut().find(|e| e.id == p.id) {
                // Keep the local fingerprint: the remote one was stripped.
                p.ssh_fingerprint = slot.ssh_fingerprint.clone();
                p.save_password = slot.save_password;
                // An import must not unlock what was locked here.
                p.read_only |= slot.read_only;
                *slot = p;
                imported += 1;
                continue;
            }
        } else {
            p.id = uuid::Uuid::new_v4().to_string();
        }
        p.name = unique_name(&p.name, &all);
        all.push(p);
        imported += 1;
    }
    Ok((all, imported))
}

/// `name`, or `name (2)`, `name (3)`… until it no longer collides.
fn unique_name(name: &str, existing: &[ConnectionProfile]) -> String {
    if !existing.iter().any(|p| p.name == name) {
        return name.to_string();
    }
    (2..)
        .map(|n| format!("{name} ({n})"))
        .find(|candidate| !existing.iter().any(|p| &p.name == candidate))
        .unwrap_or_else(|| name.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(id: &str, name: &str) -> ConnectionProfile {
        ConnectionProfile {
            id: id.into(),
            name: name.into(),
            engine: "mysql".into(),
            host: "db.example.com".into(),
            port: 3306,
            user: "app".into(),
            database: "shop".into(),
            file_path: String::new(),
            color: "#ff0000".into(),
            save_password: true,
            created_at: "2026-01-01".into(),
            ssh_enabled: true,
            ssh_host: "bastion".into(),
            ssh_port: 22,
            ssh_user: "deploy".into(),
            ssh_auth: "key".into(),
            ssh_key_path: "C:/keys/id_ed25519".into(),
            ssh_fingerprint: "SHA256:abc".into(),
            ssl_mode: "required".into(),
            ssl_ca_path: String::new(),
            ssl_cert_path: String::new(),
            ssl_key_path: String::new(),
            folder: "Production/EU".into(),
            startup_sql: "SET time_zone = '+00:00'".into(),
            query_timeout_secs: 30,
            ping_secs: 60,
            hidden_databases: "information_schema, mysql".into(),
            sqlite_attach: vec![],
            read_only: false,
            environment: String::new(),
        }
    }

    #[test]
    fn export_drops_secret_adjacent_fields() {
        let b = export_bundle(vec![profile("a", "Prod")]);
        assert_eq!(b.kind, BUNDLE_KIND);
        assert_eq!(b.profiles.len(), 1);
        assert!(!b.profiles[0].save_password);
        assert!(b.profiles[0].ssh_fingerprint.is_empty());
        // Non-secret config survives so the bundle is actually useful.
        assert_eq!(b.profiles[0].host, "db.example.com");
        assert_eq!(b.profiles[0].ssh_user, "deploy");
    }

    #[test]
    fn merge_overwrites_same_id_and_keeps_local_fingerprint() {
        let text = serde_json::to_string(&export_bundle(vec![profile("a", "Prod v2")])).unwrap();
        let local = vec![profile("a", "Prod")];
        let (all, n) = import_bundle(&text, local, "merge").unwrap();
        assert_eq!(n, 1);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].name, "Prod v2");
        assert_eq!(all[0].ssh_fingerprint, "SHA256:abc");
        assert!(all[0].save_password, "local password preference is kept");
    }

    #[test]
    fn copy_creates_new_ids_and_unique_names() {
        let text = serde_json::to_string(&export_bundle(vec![profile("a", "Prod")])).unwrap();
        let local = vec![profile("a", "Prod")];
        let (all, n) = import_bundle(&text, local, "copy").unwrap();
        assert_eq!(n, 1);
        assert_eq!(all.len(), 2);
        assert_ne!(all[1].id, "a");
        assert_eq!(all[1].name, "Prod (2)");
    }

    #[test]
    fn old_profiles_load_with_defaults_and_new_fields_travel() {
        let old = r#"[{"id":"a","name":"Old","engine":"sqlite"}]"#;
        let all: Vec<ConnectionProfile> = serde_json::from_str(old).unwrap();
        assert_eq!(all[0].ping_secs, 30);
        assert_eq!(all[0].query_timeout_secs, 0);
        assert!(all[0].folder.is_empty() && all[0].sqlite_attach.is_empty());
        // Folder, startup script and timeouts are configuration, not secrets.
        let b = export_bundle(vec![profile("a", "Prod")]);
        assert_eq!(b.profiles[0].folder, "Production/EU");
        assert_eq!(b.profiles[0].query_timeout_secs, 30);
    }

    #[test]
    fn rejects_foreign_json() {
        assert!(import_bundle(r#"{"kind":"something-else","version":1,"profiles":[]}"#, vec![], "merge").is_err());
        assert!(import_bundle("[]", vec![], "merge").is_err());
    }

    #[test]
    fn rejects_newer_bundle_version() {
        let text = format!(r#"{{"kind":"{BUNDLE_KIND}","version":9,"profiles":[]}}"#);
        assert!(import_bundle(&text, vec![], "merge").is_err());
    }
}
