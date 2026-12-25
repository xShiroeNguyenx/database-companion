//! Pure helpers for connection setup and server administration: what runs on
//! every new pooled connection (attachments, startup script, query timeout)
//! and the statements that set a user's password without leaking it.

use base64::Engine as _;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

use crate::core::sql_guard::read_only_statement;
use crate::drivers::sql_common::{split_statements, Dialect};
use crate::error::AppError;
use crate::storage::profiles::SqliteAttach;

/// Statements applied to each new connection of a pool, in order.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SessionSetup {
    /// SQLite `ATTACH`es, then the user's startup script.
    pub statements: Vec<String>,
    /// Alternatives for the query timeout: the first that the server accepts
    /// wins (MySQL and MariaDB name the variable differently). Empty = none.
    pub timeout: Vec<String>,
}

impl SessionSetup {
    pub fn is_empty(&self) -> bool {
        self.statements.is_empty() && self.timeout.is_empty()
    }
}

fn dialect_of(engine: &str) -> Option<Dialect> {
    match engine {
        "mysql" | "mariadb" => Some(Dialect::Mysql),
        "postgres" => Some(Dialect::Postgres),
        "sqlite" => Some(Dialect::Sqlite),
        _ => None,
    }
}

/// `ATTACH` alias: a plain identifier that is not one SQLite reserves.
pub fn valid_attach_alias(alias: &str) -> bool {
    let mut chars = alias.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !alias.eq_ignore_ascii_case("main")
        && !alias.eq_ignore_ascii_case("temp")
}

pub fn attach_statements(list: &[SqliteAttach]) -> Result<Vec<String>, AppError> {
    let mut seen = std::collections::HashSet::new();
    list.iter()
        .map(|a| {
            if !valid_attach_alias(&a.alias) {
                return Err(AppError::Config(format!(
                    "attached database alias '{}' must be a plain name (letters, digits, _), not main/temp",
                    a.alias
                )));
            }
            if !seen.insert(a.alias.to_ascii_lowercase()) {
                return Err(AppError::Config(format!("alias '{}' is used twice", a.alias)));
            }
            if a.path.trim().is_empty() {
                return Err(AppError::Config(format!("attached database '{}' has no file", a.alias)));
            }
            Ok(format!(
                "ATTACH DATABASE {} AS {}",
                Dialect::Sqlite.string_literal(&a.path),
                Dialect::Sqlite.quote_ident(&a.alias)
            ))
        })
        .collect()
}

/// Ways to set a per-session statement timeout, preferred first.
pub fn timeout_statements(engine: &str, secs: u32) -> Result<Vec<String>, AppError> {
    if secs == 0 {
        return Ok(Vec::new());
    }
    let ms = u64::from(secs) * 1000;
    // MySQL 5.7.8+: max_execution_time (ms, SELECT only).
    // MariaDB 10.1+: max_statement_time (seconds, any statement).
    let mysql = format!("SET SESSION max_execution_time = {ms}");
    let maria = format!("SET SESSION max_statement_time = {secs}");
    Ok(match engine {
        "mysql" => vec![mysql, maria],
        "mariadb" => vec![maria, mysql],
        "postgres" => vec![format!("SET statement_timeout = {ms}")],
        other => {
            return Err(AppError::Config(format!(
                "a query timeout is not supported for {other} connections"
            )))
        }
    })
}

/// Everything a new connection of this profile runs before use.
pub fn session_setup(
    engine: &str,
    startup_sql: &str,
    timeout_secs: u32,
    attach: &[SqliteAttach],
    read_only: bool,
) -> Result<SessionSetup, AppError> {
    let mut statements = Vec::new();
    // Around the startup script: it must not write, nor end the mode.
    let lock = if read_only { read_only_statement(engine) } else { None };
    statements.extend(lock.map(String::from));
    if engine == "sqlite" {
        statements.extend(attach_statements(attach)?);
    }
    if !startup_sql.trim().is_empty() {
        let d = dialect_of(engine).ok_or_else(|| {
            AppError::Config(format!("a startup script is not supported for {engine} connections"))
        })?;
        statements.extend(split_statements(startup_sql, d));
        statements.extend(lock.map(String::from));
    }
    Ok(SessionSetup { statements, timeout: timeout_statements(engine, timeout_secs)? })
}

// ---------------------------------------------------------------- passwords

type HmacSha256 = Hmac<Sha256>;

fn hmac(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut m = HmacSha256::new_from_slice(key).expect("HMAC takes any key length");
    m.update(msg);
    m.finalize().into_bytes().into()
}

pub const SCRAM_ITERATIONS: u32 = 4096;

/// The SCRAM-SHA-256 verifier PostgreSQL stores for `password` (RFC 5803
/// format). Sending this instead of the password keeps the clear text out of
/// the server log (`log_statement`) and `pg_stat_activity`.
pub fn scram_sha256_verifier(password: &str, salt: &[u8]) -> String {
    let mut salted = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<Sha256>(password.as_bytes(), salt, SCRAM_ITERATIONS, &mut salted);
    let client_key = hmac(&salted, b"Client Key");
    let stored_key = Sha256::digest(client_key);
    let server_key = hmac(&salted, b"Server Key");
    let b64 = base64::engine::general_purpose::STANDARD;
    format!(
        "SCRAM-SHA-256${SCRAM_ITERATIONS}:{}${}:{}",
        b64.encode(salt),
        b64.encode(stored_key),
        b64.encode(server_key)
    )
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum PasswordAction {
    Create,
    Change,
}

/// The statement to run and a copy safe to log (password masked).
pub struct PasswordSql {
    pub statement: String,
    pub masked: String,
}

/// `CREATE USER` / `ALTER USER` (MySQL) or `CREATE ROLE … LOGIN` / `ALTER ROLE`
/// (PostgreSQL) with a password. PostgreSQL gets a SCRAM verifier, except for
/// non-ASCII passwords: the server normalises those (SASLprep) before hashing,
/// which this client does not reproduce, so they go as text.
pub fn user_password_sql(
    engine: &str,
    action: PasswordAction,
    user: &str,
    host: &str,
    password: &str,
    salt: &[u8],
) -> Result<PasswordSql, AppError> {
    if user.trim().is_empty() {
        return Err(AppError::Query("user name is empty".into()));
    }
    if password.is_empty() {
        return Err(AppError::Query("password is empty".into()));
    }
    const MASK: &str = "'********'";
    match engine {
        "mysql" | "mariadb" => {
            let d = Dialect::Mysql;
            let account = format!(
                "{}@{}",
                d.string_literal(user),
                d.string_literal(if host.is_empty() { "%" } else { host })
            );
            let verb = match action {
                PasswordAction::Create => "CREATE USER",
                PasswordAction::Change => "ALTER USER",
            };
            Ok(PasswordSql {
                statement: format!("{verb} {account} IDENTIFIED BY {}", d.string_literal(password)),
                masked: format!("{verb} {account} IDENTIFIED BY {MASK}"),
            })
        }
        "postgres" => {
            let d = Dialect::Postgres;
            let secret = if password.is_ascii() {
                scram_sha256_verifier(password, salt)
            } else {
                password.to_string()
            };
            let head = match action {
                PasswordAction::Create => format!("CREATE ROLE {} LOGIN PASSWORD", d.quote_ident(user)),
                PasswordAction::Change => format!("ALTER ROLE {} PASSWORD", d.quote_ident(user)),
            };
            Ok(PasswordSql {
                statement: format!("{head} {}", d.string_literal(&secret)),
                masked: format!("{head} {MASK}"),
            })
        }
        other => Err(AppError::Unsupported(format!("user passwords on {other}"))),
    }
}

/// 16 random bytes for a SCRAM salt.
pub fn random_salt() -> Result<[u8; 16], AppError> {
    let mut salt = [0u8; 16];
    getrandom::getrandom(&mut salt).map_err(|e| AppError::Internal(format!("no randomness: {e}")))?;
    Ok(salt)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn att(alias: &str, path: &str) -> SqliteAttach {
        SqliteAttach { alias: alias.into(), path: path.into() }
    }

    #[test]
    fn attach_statements_quote_and_validate() {
        assert_eq!(
            attach_statements(&[att("logs", "C:\\data\\it's.db")]).unwrap(),
            vec!["ATTACH DATABASE 'C:\\data\\it''s.db' AS \"logs\"".to_string()]
        );
        assert!(attach_statements(&[att("main", "x.db")]).is_err());
        assert!(attach_statements(&[att("a b", "x.db")]).is_err());
        assert!(attach_statements(&[att("x", "a.db"), att("X", "b.db")]).is_err());
        assert!(attach_statements(&[att("x", " ")]).is_err());
    }

    #[test]
    fn timeouts_per_engine() {
        assert!(timeout_statements("mysql", 0).unwrap().is_empty());
        assert_eq!(
            timeout_statements("mysql", 30).unwrap(),
            vec!["SET SESSION max_execution_time = 30000", "SET SESSION max_statement_time = 30"]
        );
        assert_eq!(timeout_statements("mariadb", 5).unwrap()[0], "SET SESSION max_statement_time = 5");
        assert_eq!(timeout_statements("postgres", 2).unwrap(), vec!["SET statement_timeout = 2000"]);
        assert!(timeout_statements("sqlite", 5).is_err());
    }

    #[test]
    fn session_setup_orders_attach_before_script() {
        let s = session_setup("sqlite", "PRAGMA cache_size = -2000;\nPRAGMA foreign_keys = ON;", 0, &[att("aux", "a.db")], false).unwrap();
        assert_eq!(s.statements.len(), 3);
        assert!(s.statements[0].starts_with("ATTACH"));
        assert!(s.timeout.is_empty());
        assert!(session_setup("mysql", "", 0, &[att("ignored", "")], false).unwrap().is_empty());
        assert!(session_setup("redis", "SELECT 1", 0, &[], false).is_err());
        let ro = session_setup("mysql", "SET @a = 1", 0, &[], true).unwrap().statements;
        assert_eq!(ro, ["SET SESSION TRANSACTION READ ONLY", "SET @a = 1", "SET SESSION TRANSACTION READ ONLY"]);
        assert_eq!(session_setup("postgres", "", 0, &[], true).unwrap().statements.len(), 1);
    }

    /// RFC 7677 §3: user "user", password "pencil". The server signature is
    /// HMAC(ServerKey, AuthMessage), so it checks the ServerKey we store.
    #[test]
    fn scram_verifier_matches_rfc_7677() {
        let b64 = base64::engine::general_purpose::STANDARD;
        let salt = b64.decode("W22ZaJ0SNY7soEsUEjb6gQ==").unwrap();
        let v = scram_sha256_verifier("pencil", &salt);
        let (head, keys) = v.split_once('$').unwrap().1.split_once('$').unwrap();
        assert_eq!(head, "4096:W22ZaJ0SNY7soEsUEjb6gQ==");
        let (_stored, server) = keys.split_once(':').unwrap();
        let server_key = b64.decode(server).unwrap();
        let auth = "n=user,r=rOprNGfwEbeRWgbNEkqO,\
                    r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,\
                    c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0";
        assert_eq!(
            b64.encode(hmac(&server_key, auth.as_bytes())),
            "6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4="
        );
    }

    #[test]
    fn password_sql_masks_and_escapes() {
        let salt = [7u8; 16];
        let my = user_password_sql("mysql", PasswordAction::Change, "o'neil", "", "p'w\\x", &salt).unwrap();
        assert_eq!(my.statement, "ALTER USER 'o''neil'@'%' IDENTIFIED BY 'p''w\\\\x'");
        assert_eq!(my.masked, "ALTER USER 'o''neil'@'%' IDENTIFIED BY '********'");
        assert!(!my.masked.contains("p''w"));

        let pg = user_password_sql("postgres", PasswordAction::Create, "app", "", "secret", &salt).unwrap();
        assert!(pg.statement.starts_with("CREATE ROLE \"app\" LOGIN PASSWORD 'SCRAM-SHA-256$4096:"));
        assert!(!pg.statement.contains("secret"));
        assert_eq!(pg.masked, "CREATE ROLE \"app\" LOGIN PASSWORD '********'");

        let pg = user_password_sql("postgres", PasswordAction::Change, "app", "", "mật khẩu", &salt).unwrap();
        assert_eq!(pg.statement, "ALTER ROLE \"app\" PASSWORD 'mật khẩu'");

        assert!(user_password_sql("mysql", PasswordAction::Create, "", "%", "x", &salt).is_err());
        assert!(user_password_sql("mysql", PasswordAction::Create, "u", "%", "", &salt).is_err());
        assert!(user_password_sql("sqlite", PasswordAction::Create, "u", "", "x", &salt).is_err());
    }
}
