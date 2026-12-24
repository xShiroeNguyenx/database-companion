//! SSH local port-forwarding tunnel built on pure-Rust `russh`.
//!
//! `Tunnel::open` dials the SSH server, authenticates (password or private
//! key), binds an ephemeral `127.0.0.1:0` listener, and forwards every local
//! connection to `db_host:db_port` over a `direct-tcpip` channel. The DB driver
//! then connects to the local port as if the database were on localhost.
//!
//! Host keys use trust-on-first-use: the first connect pins the server's
//! SHA256 fingerprint into the profile; a later mismatch is refused loudly.

use std::sync::{Arc, Mutex as StdMutex};

use russh::client::{self, Config};
use russh::keys::ssh_key::PublicKey;
use russh::keys::{load_secret_key, HashAlg, PrivateKeyWithHashAlg};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

use crate::error::AppError;

pub enum SshAuth {
    Password(String),
    Key { path: String, passphrase: Option<String> },
}

pub struct TunnelConfig {
    pub ssh_host: String,
    pub ssh_port: u16,
    pub ssh_user: String,
    pub auth: SshAuth,
    pub db_host: String,
    pub db_port: u16,
    /// Pinned SHA256 fingerprint to verify; empty ⇒ trust on first use.
    pub expected_fingerprint: String,
}

/// A live tunnel. Dropping it aborts the accept loop and tears down the SSH
/// session once in-flight forwards finish.
pub struct Tunnel {
    pub local_port: u16,
    /// The server's actual SHA256 fingerprint (for first-use pinning).
    pub fingerprint: String,
    accept_task: JoinHandle<()>,
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}

struct Client {
    observed: Arc<StdMutex<String>>,
    expected: String,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, server_public_key: &PublicKey) -> Result<bool, Self::Error> {
        let fp = server_public_key.fingerprint(HashAlg::Sha256).to_string();
        if let Ok(mut slot) = self.observed.lock() {
            *slot = fp.clone();
        }
        // Empty ⇒ first use (accept & pin). Otherwise must match exactly; on a
        // mismatch we reject here so credentials are never sent to a new host.
        Ok(self.expected.is_empty() || self.expected == fp)
    }
}

impl Tunnel {
    pub async fn open(cfg: TunnelConfig) -> Result<Tunnel, AppError> {
        let observed = Arc::new(StdMutex::new(String::new()));
        let handler = Client { observed: observed.clone(), expected: cfg.expected_fingerprint.clone() };

        let config = Arc::new(Config { nodelay: true, ..Default::default() });
        let mut session = client::connect(config, (cfg.ssh_host.as_str(), cfg.ssh_port), handler)
            .await
            .map_err(|e| {
                let obs = observed.lock().map(|s| s.clone()).unwrap_or_default();
                if !cfg.expected_fingerprint.is_empty() && !obs.is_empty() && obs != cfg.expected_fingerprint {
                    AppError::Config(format!(
                        "SSH host key changed!\nexpected {}\ngot      {}\nIf this is expected, clear the saved fingerprint in the connection's SSH tab and reconnect.",
                        cfg.expected_fingerprint, obs
                    ))
                } else {
                    AppError::Driver(format!("SSH connect to {}:{} failed: {e}", cfg.ssh_host, cfg.ssh_port))
                }
            })?;

        let auth = match cfg.auth {
            SshAuth::Password(pw) => session.authenticate_password(cfg.ssh_user.clone(), pw).await?,
            SshAuth::Key { path, passphrase } => {
                let key = load_secret_key(&path, passphrase.as_deref())
                    .map_err(|e| AppError::Config(format!("load SSH key '{path}': {e}")))?;
                let hash = session.best_supported_rsa_hash().await?.flatten();
                session
                    .authenticate_publickey(
                        cfg.ssh_user.clone(),
                        PrivateKeyWithHashAlg::new(Arc::new(key), hash),
                    )
                    .await?
            }
        };
        if !auth.success() {
            return Err(AppError::Config("SSH authentication failed (check user/password or key)".into()));
        }

        let fingerprint = observed.lock().map(|s| s.clone()).unwrap_or_default();

        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let local_port = listener.local_addr()?.port();

        let session = Arc::new(session);
        let db_host = cfg.db_host;
        let db_port = cfg.db_port;
        let accept_task = tokio::spawn(async move {
            loop {
                let (mut socket, peer) = match listener.accept().await {
                    Ok(pair) => pair,
                    Err(_) => break,
                };
                let session = session.clone();
                let db_host = db_host.clone();
                tokio::spawn(async move {
                    let channel = match session
                        .channel_open_direct_tcpip(
                            db_host,
                            db_port as u32,
                            "127.0.0.1".to_string(),
                            peer.port() as u32,
                        )
                        .await
                    {
                        Ok(c) => c,
                        Err(_) => return,
                    };
                    let mut stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
                });
            }
        });

        Ok(Tunnel { local_port, fingerprint, accept_task })
    }
}
