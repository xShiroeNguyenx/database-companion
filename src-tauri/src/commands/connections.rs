use std::sync::Arc;

use tauri::State;

use crate::core::admin::{session_setup, SessionSetup};
use crate::core::driver::{Capabilities, Connection};
use crate::commands::transfer::dialect_of;
use crate::core::read_only::ReadOnlyConnection;
use crate::core::tunnel::{SshAuth, Tunnel, TunnelConfig};
use crate::drivers::mongo::{MongoConfig, MongoDriver};
use crate::drivers::mysql::{MysqlConfig, MysqlDriver};
use crate::drivers::postgres::{PostgresConfig, PostgresDriver};
use crate::drivers::redis::{RedisConfig, RedisDriver};
use crate::drivers::sqlite::SqliteDriver;
use crate::error::AppError;
use crate::state::{ActiveConnection, AppState};
use crate::storage::profiles::{self, ConnectionProfile};
use crate::storage::secrets;

fn default_port(engine: &str) -> u16 {
    match engine {
        "mysql" | "mariadb" => 3306,
        "postgres" => 5432,
        "mongodb" => 27017,
        "redis" => 6379,
        _ => 0,
    }
}

/// Open the SSH tunnel (if enabled) and connect the driver through it, applying
/// per-engine SSL options. Returns the driver and the tunnel that must outlive
/// it. `ssh_secret` is the SSH password or key passphrase.
pub async fn establish(
    profile: &ConnectionProfile,
    password: &str,
    ssh_secret: &str,
) -> Result<(Arc<dyn Connection>, Option<Tunnel>), AppError> {
    // Attachments, startup script and query timeout, applied by the pool to
    // every connection it opens. Mongo/Redis have none of these.
    let setup = if matches!(profile.engine.as_str(), "sqlite" | "mysql" | "mariadb" | "postgres") {
        session_setup(
            &profile.engine,
            &profile.startup_sql,
            profile.query_timeout_secs,
            &profile.sqlite_attach,
            profile.read_only,
        )?
    } else {
        SessionSetup::default()
    };

    if profile.engine == "sqlite" {
        let driver = SqliteDriver::connect_with_setup(&profile.file_path, setup).await?;
        return Ok((guarded(profile, Arc::new(driver)), None));
    }

    let db_port = if profile.port == 0 { default_port(&profile.engine) } else { profile.port };

    // SSH tunnel: connect the driver to 127.0.0.1:<ephemeral> instead.
    let (host, port, tunnel) = if profile.ssh_enabled {
        let auth = if profile.ssh_auth == "key" {
            SshAuth::Key {
                path: profile.ssh_key_path.clone(),
                passphrase: (!ssh_secret.is_empty()).then(|| ssh_secret.to_string()),
            }
        } else {
            SshAuth::Password(ssh_secret.to_string())
        };
        let tunnel = Tunnel::open(TunnelConfig {
            ssh_host: profile.ssh_host.clone(),
            ssh_port: if profile.ssh_port == 0 { 22 } else { profile.ssh_port },
            ssh_user: profile.ssh_user.clone(),
            auth,
            db_host: profile.host.clone(),
            db_port,
            expected_fingerprint: profile.ssh_fingerprint.clone(),
        })
        .await?;
        ("127.0.0.1".to_string(), tunnel.local_port, Some(tunnel))
    } else {
        (profile.host.clone(), db_port, None)
    };

    let ssl_mode = profile.ssl_mode.clone();
    let ssl_ca_path = profile.ssl_ca_path.clone();

    let driver: Arc<dyn Connection> = match profile.engine.as_str() {
        "mysql" | "mariadb" => Arc::new(
            MysqlDriver::connect(MysqlConfig {
                host,
                port,
                user: profile.user.clone(),
                password: password.to_string(),
                database: (!profile.database.is_empty()).then(|| profile.database.clone()),
                ssl_mode,
                ssl_ca_path,
                ssl_cert_path: profile.ssl_cert_path.clone(),
                ssl_key_path: profile.ssl_key_path.clone(),
                setup,
            })
            .await?,
        ),
        "postgres" => Arc::new(
            PostgresDriver::connect(PostgresConfig {
                host,
                port,
                user: profile.user.clone(),
                password: password.to_string(),
                database: (!profile.database.is_empty()).then(|| profile.database.clone()),
                ssl_mode,
                ssl_ca_path,
                ssl_cert_path: profile.ssl_cert_path.clone(),
                ssl_key_path: profile.ssl_key_path.clone(),
                setup,
            })
            .await?,
        ),
        "mongodb" => Arc::new(
            MongoDriver::connect(MongoConfig {
                host,
                port,
                user: profile.user.clone(),
                password: password.to_string(),
                ssl_mode,
                ssl_ca_path,
            })
            .await?,
        ),
        "redis" => Arc::new(
            RedisDriver::connect(RedisConfig {
                host,
                port,
                user: profile.user.clone(),
                password: password.to_string(),
                ssl_mode,
                ssl_ca_path,
            })
            .await?,
        ),
        other => return Err(AppError::Config(format!("unknown engine '{other}'"))),
    };
    Ok((guarded(profile, driver), tunnel))
}

fn guarded(profile: &ConnectionProfile, driver: Arc<dyn Connection>) -> Arc<dyn Connection> {
    if profile.read_only {
        Arc::new(ReadOnlyConnection::new(driver, dialect_of(&profile.engine)))
    } else {
        driver
    }
}

fn resolve_password(
    profile: &ConnectionProfile,
    provided: Option<String>,
) -> Result<String, AppError> {
    if let Some(p) = provided {
        return Ok(p);
    }
    if profile.save_password {
        if let Some(p) = secrets::get_password(&profile.id)? {
            return Ok(p);
        }
    }
    Ok(String::new())
}

/// SSH secret: prefer the value supplied by the dialog, else the saved one.
fn resolve_ssh_secret(
    profile: &ConnectionProfile,
    provided: Option<String>,
) -> Result<String, AppError> {
    if let Some(p) = provided {
        return Ok(p);
    }
    if profile.ssh_enabled {
        if let Some(p) = secrets::get_ssh_secret(&profile.id)? {
            return Ok(p);
        }
    }
    Ok(String::new())
}

#[tauri::command]
pub async fn profiles_list(state: State<'_, AppState>) -> Result<Vec<ConnectionProfile>, AppError> {
    state.profiles.load()
}

#[tauri::command]
pub async fn profile_save(
    state: State<'_, AppState>,
    profile: ConnectionProfile,
    password: Option<String>,
    ssh_secret: Option<String>,
) -> Result<Vec<ConnectionProfile>, AppError> {
    if let Some(p) = &password {
        if profile.save_password && !p.is_empty() {
            secrets::set_password(&profile.id, p)?;
        }
    }
    if !profile.save_password {
        secrets::delete_password(&profile.id);
    }
    // SSH secret (password / passphrase) follows the SSH toggle.
    match (&ssh_secret, profile.ssh_enabled) {
        (Some(s), true) if !s.is_empty() => secrets::set_ssh_secret(&profile.id, s)?,
        (_, false) => secrets::delete_ssh_secret(&profile.id),
        _ => {}
    }
    state.profiles.upsert(profile)
}

#[tauri::command]
pub async fn profile_delete(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<ConnectionProfile>, AppError> {
    if let Some((_, conn)) = state.connections.remove(&id) {
        conn.close().await;
    }
    secrets::delete_password(&id);
    secrets::delete_ssh_secret(&id);
    state.profiles.delete(&id)
}

#[tauri::command]
pub async fn connect(
    state: State<'_, AppState>,
    profile_id: String,
    password: Option<String>,
    ssh_secret: Option<String>,
) -> Result<Capabilities, AppError> {
    let mut profile = state.profiles.get(&profile_id)?;
    let pw = resolve_password(&profile, password)?;
    let ssh = resolve_ssh_secret(&profile, ssh_secret)?;
    let (driver, tunnel) = establish(&profile, &pw, &ssh).await?;
    let caps = driver.capabilities();

    // Trust-on-first-use: pin the SSH host fingerprint the first time we see it.
    if profile.ssh_enabled && profile.ssh_fingerprint.is_empty() {
        if let Some(t) = &tunnel {
            if !t.fingerprint.is_empty() {
                profile.ssh_fingerprint = t.fingerprint.clone();
                let _ = state.profiles.upsert(profile.clone());
            }
        }
    }

    if let Some((_, old)) = state.connections.remove(&profile_id) {
        old.close().await;
    }
    state.connections.insert(profile_id, ActiveConnection { driver, tunnel });
    Ok(caps)
}

#[tauri::command]
pub async fn disconnect(state: State<'_, AppState>, profile_id: String) -> Result<(), AppError> {
    if let Some((_, conn)) = state.connections.remove(&profile_id) {
        conn.close().await;
    }
    Ok(())
}

/// Test an unsaved profile (used by the "Test connection" button).
#[tauri::command]
pub async fn test_connection(
    profile: ConnectionProfile,
    password: Option<String>,
    ssh_secret: Option<String>,
) -> Result<(), AppError> {
    let pw = resolve_password(&profile, password)?;
    let ssh = resolve_ssh_secret(&profile, ssh_secret)?;
    let (driver, tunnel) = establish(&profile, &pw, &ssh).await?;
    let res = driver.ping().await;
    driver.close().await;
    drop(tunnel); // tear the tunnel down
    res
}

#[tauri::command]
pub async fn connected_ids(state: State<'_, AppState>) -> Result<Vec<String>, AppError> {
    Ok(state.connections.iter().map(|e| e.key().clone()).collect())
}

#[tauri::command]
pub async fn ping_connection(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<bool, AppError> {
    match state.connection(&profile_id) {
        Ok(conn) => Ok(conn.ping().await.is_ok()),
        Err(_) => Ok(false),
    }
}

/// Whether a saved password exists for the profile (UI hint).
#[tauri::command]
pub async fn has_saved_password(profile_id: String) -> Result<bool, AppError> {
    Ok(secrets::get_password(&profile_id)?.is_some())
}

/// Serialise connection configs for sharing. `ids` empty ⇒ every profile.
/// Secrets are never included (they live in the OS credential store).
#[tauri::command]
pub async fn profiles_export(
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<String, AppError> {
    let all = state.profiles.load()?;
    let picked: Vec<ConnectionProfile> = if ids.is_empty() {
        all
    } else {
        all.into_iter().filter(|p| ids.contains(&p.id)).collect()
    };
    Ok(serde_json::to_string_pretty(&profiles::export_bundle(picked))?)
}

/// Merge a shared bundle into the local profile list.
/// `mode` = "merge" (overwrite by id) | "copy" (always add as new).
#[tauri::command]
pub async fn profiles_import(
    state: State<'_, AppState>,
    json: String,
    mode: String,
) -> Result<Vec<ConnectionProfile>, AppError> {
    let existing = state.profiles.load()?;
    let (merged, _) = profiles::import_bundle(&json, existing, &mode)?;
    state.profiles.save_all(&merged)?;
    Ok(merged)
}
