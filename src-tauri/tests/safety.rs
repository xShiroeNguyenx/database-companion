//! Read-only connections and manual transactions against real engines.
//! SQLite always runs. The others need a THROWAWAY server on localhost
//! without a password (a database/schema called `dbc_safety_test` is dropped):
//!   DBC_TEST_MYSQL_PORT=… DBC_TEST_PG_PORT=… cargo test --test safety -- --ignored

use std::sync::Arc;

use database_companion_lib::core::admin::session_setup;
use database_companion_lib::core::driver::Connection;
use database_companion_lib::core::query::{EntityPath, ExecOpts, NamespacePath, OnDuplicate, QueryInput, QueryResult};
use database_companion_lib::core::read_only::ReadOnlyConnection;
use database_companion_lib::core::session::SessionRegistry;
use database_companion_lib::core::transaction::{TxAction, TxState};
use database_companion_lib::core::value::DbValue;
use database_companion_lib::drivers::mysql::{MysqlConfig, MysqlDriver};
use database_companion_lib::drivers::postgres::{PostgresConfig, PostgresDriver};
use database_companion_lib::drivers::sql_common::Dialect;
use database_companion_lib::drivers::sqlite::SqliteDriver;
use database_companion_lib::error::AppError;

const DB: &str = "dbc_safety_test";

struct T {
    d: Arc<dyn Connection>,

    ns: NamespacePath,
    s: SessionRegistry,
}

impl T {
    /// `lock` = the setup of a read-only profile, without the app's own check.
    async fn open(dialect: Dialect, name: &str, lock: bool) -> Self {
        let port = |var: &str| std::env::var(var).unwrap_or_else(|_| panic!("set {var}")).parse().unwrap();
        let (host, no) = ("127.0.0.1".to_string(), String::new);
        let (d, ns): (Arc<dyn Connection>, _) = match dialect {
            Dialect::Sqlite => {
                let f = std::env::temp_dir().join(format!("dbc-safety-{}-{name}.db", std::process::id()));
                if !lock {
                    let _ = std::fs::remove_file(&f);
                }
                let setup = session_setup("sqlite", "", 0, &[], lock).unwrap();
                let d = SqliteDriver::connect_with_setup(f.to_str().unwrap(), setup).await.unwrap();
                (Arc::new(d), NamespacePath::default())
            }
            Dialect::Mysql => {
                let cfg = MysqlConfig {
                    host,
                    port: port("DBC_TEST_MYSQL_PORT"),
                    user: "root".into(),
                    password: no(),
                    database: None,
                    ssl_mode: "disabled".into(),
                    ssl_ca_path: no(),
                    ssl_cert_path: no(),
                    ssl_key_path: no(),
                    setup: session_setup("mysql", "", 0, &[], lock).unwrap(),
                };
                let ns = NamespacePath { database: Some(format!("{DB}_{name}")), schema: None };
                (Arc::new(MysqlDriver::connect(cfg).await.unwrap()), ns)
            }
            Dialect::Postgres => {
                let cfg = PostgresConfig {
                    host,
                    port: port("DBC_TEST_PG_PORT"),
                    user: "postgres".into(),
                    password: no(),
                    database: None,
                    ssl_mode: "disabled".into(),
                    ssl_ca_path: no(),
                    ssl_cert_path: no(),
                    ssl_key_path: no(),
                    setup: session_setup("postgres", "", 0, &[], lock).unwrap(),
                };
                let ns = NamespacePath { database: None, schema: Some(format!("{DB}_{name}")) };
                (Arc::new(PostgresDriver::connect(cfg).await.unwrap()), ns)
            }
        };
        let t = Self { d, ns, s: SessionRegistry::new() };
        if !lock {
            let reset = match dialect {
                Dialect::Sqlite => vec![],
                Dialect::Mysql => vec![format!("DROP DATABASE IF EXISTS {DB}_{name}"), format!("CREATE DATABASE {DB}_{name}")],
                Dialect::Postgres => {
                    vec![format!("DROP SCHEMA IF EXISTS {DB}_{name} CASCADE"), format!("CREATE SCHEMA {DB}_{name}")]
                }
            };
            t.d.apply_ddl(reset).await.unwrap();
            let engine = if dialect == Dialect::Mysql { " ENGINE=InnoDB" } else { "" };
            t.run(&format!("CREATE TABLE t (id INT PRIMARY KEY, v INT){engine}"), None).await.unwrap();
            t.run("INSERT INTO t VALUES (1, 10), (2, 20)", None).await.unwrap();
        }
        t
    }

    async fn run(&self, sql: &str, tx: Option<&str>) -> Result<QueryResult, AppError> {
        self.run_batch(sql, tx, 100).await
    }

    async fn run_batch(&self, sql: &str, tx: Option<&str>, batch_size: usize) -> Result<QueryResult, AppError> {
        let opts =
            ExecOpts { namespace: Some(self.ns.clone()), batch_size, tx_id: tx.map(String::from), ..Default::default() };
        self.d.execute(QueryInput::Sql { text: sql.into() }, opts, &self.s).await
    }

    async fn count(&self, tx: Option<&str>) -> i64 {
        match self.run("SELECT COUNT(*) FROM t", tx).await.unwrap().rows[0][0] {
            DbValue::Int(n) => n,
            ref v => panic!("{v:?}"),
        }
    }

    async fn act(&self, a: TxAction) -> Result<TxState, AppError> {
        self.d.transaction("tab", a, &self.s).await
    }
}

async fn read_only(dialect: Dialect) {
    let rw = T::open(dialect, "ro", false).await;
    // The server refuses by itself, without the app looking at the SQL.
    let mut ro = T::open(dialect, "ro", true).await;
    for sql in ["INSERT INTO t VALUES (3, 30)", "UPDATE t SET v = 0", "CREATE TABLE u (a INT)", "DROP TABLE t"] {
        assert!(ro.run(sql, None).await.is_err(), "the server let through: {sql}");
        assert!(ro.run(sql, Some("tab")).await.is_err(), "in a transaction: {sql}");
        ro.act(TxAction::Release).await.unwrap();
    }
    // And the app refuses before anything is sent.
    ro.d = Arc::new(ReadOnlyConnection::new(ro.d.clone(), dialect));
    assert!(ro.d.capabilities().read_only && ro.d.capabilities().sql);
    let refused = |r: Result<(), AppError>| matches!(r, Err(AppError::ReadOnly(_)));
    assert!(refused(ro.run("SELECT 1; DELETE FROM t", None).await.map(|_| ())));
    assert!(refused(ro.d.apply_ddl(vec!["DROP TABLE t".into()]).await));
    assert!(refused(ro.d.run_statements(vec!["DELETE FROM t".into()], true, &|_| {}).await.map(|_| ())));
    let e = EntityPath { namespace: ro.ns.clone(), name: "t".into() };
    assert!(refused(ro.d.bulk_insert_text(&e, &["id".into()], vec![], &OnDuplicate::Fail).await.map(|_| ())));
    if let Some(utc) = ro.d.open_utc().await.unwrap() {
        assert!(refused(utc.apply_ddl(vec![]).await), "the second connection is locked too");
        utc.close().await;
    }
    // Reading works, through every path the app reads with.
    assert_eq!(ro.count(None).await, 2);
    assert_eq!(ro.d.describe(&e).await.unwrap().columns.len(), 2);
    assert_eq!(ro.d.table_def(&e).await.unwrap().columns.len(), 2);
    assert_eq!(ro.d.entities(&ro.ns).await.unwrap().len(), 1);
    ro.d.close().await;
    assert_eq!(rw.count(None).await, 2);
    rw.d.close().await;
}

async fn manual_commit(dialect: Dialect) {
    let t = T::open(dialect, "tx", false).await;
    let tab = Some("tab");
    assert_eq!(t.act(TxAction::State).await.unwrap(), TxState::default());

    // Kept between runs, invisible to others, and gone after a rollback.
    t.run("DELETE FROM t WHERE id = 1", tab).await.unwrap();
    assert_eq!(t.count(tab).await, 1);
    let st = t.act(TxAction::State).await.unwrap();
    assert!(st.open && !st.failed && st.changes == 1, "{st:?}");
    assert_eq!(t.count(None).await, 2, "others must not see it");
    assert!(!t.act(TxAction::Rollback).await.unwrap().open);
    assert_eq!(t.count(tab).await, 2);

    // Saved by a commit, with a result still half read on the connection.
    t.run("INSERT INTO t VALUES (3, 30), (4, 40), (5, 50)", tab).await.unwrap();
    let r = t.run_batch("SELECT * FROM t ORDER BY id", tab, 1).await.unwrap();
    assert!(r.has_more);
    tokio::time::timeout(std::time::Duration::from_secs(10), t.act(TxAction::Commit)).await.expect("hung").unwrap();
    assert_eq!(t.count(None).await, 5);
    // The same with another statement instead of a commit.
    t.run_batch("SELECT * FROM t ORDER BY id", tab, 1).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), t.run("DELETE FROM t WHERE id = 5", tab))
        .await
        .expect("hung")
        .unwrap();

    // Typing COMMIT is refused before anything of the script runs.
    assert!(t.run("DELETE FROM t; COMMIT", tab).await.is_err());
    assert_eq!(t.act(TxAction::State).await.unwrap().changes, 1);

    // An error keeps the earlier work out of the table until a decision.
    assert!(t.run("SELECT nope FROM t", tab).await.is_err());
    let st = t.act(TxAction::State).await.unwrap();
    assert_eq!(st.failed, dialect == Dialect::Postgres, "{st:?}");
    if st.failed {
        assert!(t.run("SELECT 1", tab).await.is_err());
        assert!(t.act(TxAction::Commit).await.is_err(), "a failed transaction must not look committed");
    }
    t.act(TxAction::Rollback).await.unwrap();
    assert_eq!(t.count(None).await, 5);

    // DDL: MySQL commits what came before, and says so.
    t.run("DELETE FROM t WHERE id = 5", tab).await.unwrap();
    let r = t.run("CREATE TABLE u (a INT)", tab).await.unwrap();
    let mysql = dialect == Dialect::Mysql;
    assert_eq!(r.messages.iter().any(|m| m.contains("committed the 1 statement(s)")), mysql, "{:?}", r.messages);
    t.run("DELETE FROM t WHERE id = 4", tab).await.unwrap();
    assert_eq!(t.act(TxAction::State).await.unwrap().changes, if mysql { 1 } else { 3 });
    t.act(TxAction::Rollback).await.unwrap();
    assert_eq!(t.count(None).await, if mysql { 4 } else { 5 });

    // Letting go of the tab rolls back.
    t.run("DELETE FROM t", tab).await.unwrap();
    t.act(TxAction::Release).await.unwrap();
    assert!(t.count(None).await >= 4);
    assert!(t.act(TxAction::Commit).await.is_err(), "nothing left to commit");
    t.d.close().await;
}

/// Without manual commit, a BEGIN left open used to stay on a pooled
/// connection and swallow whatever ran there next.
async fn stray_begin(dialect: Dialect) {
    let t = T::open(dialect, "stray", false).await;
    let r = t.run("BEGIN; DELETE FROM t WHERE id = 1", None).await.unwrap();
    assert!(r.messages.iter().any(|m| m.contains("left a transaction open")), "{:?}", r.messages);
    assert!(t.run("BEGIN; DELETE FROM t WHERE id = 1; SELECT nope FROM t", None).await.is_err());
    for _ in 0..6 {
        t.run("INSERT INTO t VALUES (9, 9)", None).await.unwrap();
        assert_eq!(t.count(None).await, 3);
        t.run("DELETE FROM t WHERE id = 9", None).await.unwrap();
    }
    let r = t.run("BEGIN; DELETE FROM t WHERE id = 1; COMMIT", None).await.unwrap();
    assert!(!r.messages.iter().any(|m| m.contains("left a transaction open")));
    assert_eq!(t.count(None).await, 1);
    t.d.close().await;
}

#[tokio::test]
async fn sqlite_read_only() {
    read_only(Dialect::Sqlite).await;
    let missing = std::env::temp_dir().join("dbc-safety-missing.db");
    let _ = std::fs::remove_file(&missing);
    let setup = session_setup("sqlite", "", 0, &[], true).unwrap();
    assert!(SqliteDriver::connect_with_setup(missing.to_str().unwrap(), setup).await.is_err());
    assert!(!missing.exists(), "a read-only connection must not create the file");
}

#[tokio::test]
async fn sqlite_manual_commit() {
    manual_commit(Dialect::Sqlite).await;
}

#[tokio::test]
async fn sqlite_stray_begin() {
    stray_begin(Dialect::Sqlite).await;
}

#[tokio::test]
async fn sqlite_notices_its_own_rollback() {
    let t = T::open(Dialect::Sqlite, "auto", false).await;
    t.run("DELETE FROM t WHERE id = 1", Some("tab")).await.unwrap();
    assert!(t.run("INSERT OR ROLLBACK INTO t VALUES (2, 2)", Some("tab")).await.is_err());
    t.run("DELETE FROM t WHERE id = 2", Some("tab")).await.unwrap();
    let st = t.act(TxAction::State).await.unwrap();
    assert!(st.open && st.changes == 1 && st.note.is_some(), "{st:?}");
    t.act(TxAction::Rollback).await.unwrap();
    assert_eq!(t.count(None).await, 2);
    t.d.close().await;
}

macro_rules! live {
    ($($name:ident: $f:ident($d:expr);)*) => {$(
        #[tokio::test]
        #[ignore = "needs a throwaway server"]
        async fn $name() {
            $f($d).await;
        }
    )*};
}

live! {
    mysql_read_only: read_only(Dialect::Mysql);
    mysql_manual_commit: manual_commit(Dialect::Mysql);
    mysql_stray_begin: stray_begin(Dialect::Mysql);
    pg_read_only: read_only(Dialect::Postgres);
    pg_manual_commit: manual_commit(Dialect::Postgres);
    pg_stray_begin: stray_begin(Dialect::Postgres);
}
