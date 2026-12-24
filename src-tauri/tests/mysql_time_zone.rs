//! What a MySQL/MariaDB connection does with time: NOW() is the server's, and
//! an instant in a TIMESTAMP column stays the same instant through edits,
//! dumps, transfers and comparisons between servers in different time zones.
//!
//! Needs two THROWAWAY servers on localhost without a password, whose
//! `--default-time-zone` differs from UTC and from each other. The tests drop
//! and create databases called `dbc_tz_…` on both:
//!   DBC_TEST_MYSQL_PORT=… DBC_TEST_MYSQL_PORT2=… cargo test --test mysql_time_zone -- --ignored

use std::collections::BTreeMap;
use std::sync::Arc;

use database_companion_lib::commands::transfer::{
    compare, dump, restore, transfer, CompareSpec, Conn, DumpOpts, TransferSpec,
};
use database_companion_lib::core::admin::SessionSetup;
use database_companion_lib::core::query::{EntityPath, ExecOpts, NamespacePath, QueryInput, RowChange};
use database_companion_lib::core::session::SessionRegistry;
use database_companion_lib::core::value::DbValue;
use database_companion_lib::drivers::mysql::{MysqlConfig, MysqlDriver};
use database_companion_lib::drivers::sqlite::SqliteDriver;
use serde_json::json;
use tauri::ipc::Channel;

/// 2026-01-15 03:04:05.250 UTC.
const EPOCH: &str = "1768446245.250";

struct S {
    c: Conn,
    ns: NamespacePath,
    reg: SessionRegistry,
}

impl S {
    async fn open(var: &str, db: &str, startup: &[&str]) -> Self {
        let port = std::env::var(var).unwrap_or_else(|_| panic!("set {var}")).parse().unwrap();
        let cfg = MysqlConfig {
            host: "127.0.0.1".into(),
            port,
            user: "root".into(),
            password: String::new(),
            database: None,
            ssl_mode: "disabled".into(),
            ssl_ca_path: String::new(),
            ssl_cert_path: String::new(),
            ssl_key_path: String::new(),
            setup: SessionSetup { statements: startup.iter().map(|s| s.to_string()).collect(), timeout: vec![] },
        };
        let c: Conn = Arc::new(MysqlDriver::connect(cfg).await.unwrap());
        Self { c, ns: NamespacePath { database: Some(db.into()), schema: None }, reg: SessionRegistry::new() }
    }
    /// The two servers, each with an empty database.
    async fn pair(db: &str) -> (Self, Self) {
        let (a, b) = (Self::open("DBC_TEST_MYSQL_PORT", db, &[]).await, Self::open("DBC_TEST_MYSQL_PORT2", db, &[]).await);
        for s in [&a, &b] {
            s.recreate().await;
        }
        let zone = "SELECT CAST(TIMEDIFF(NOW(), UTC_TIMESTAMP()) AS CHAR)";
        let (za, zb) = (a.one(zone).await, b.one(zone).await);
        assert!(za != zb && za != "00:00:00" && zb != "00:00:00", "the servers need different zones: {za} {zb}");
        (a, b)
    }
    async fn recreate(&self) {
        let db = self.ns.database.as_deref().unwrap();
        let s = vec![format!("DROP DATABASE IF EXISTS {db}"), format!("CREATE DATABASE {db}")];
        self.c.apply_ddl(s).await.unwrap();
    }
    async fn sql(&self, text: &str) -> Vec<Vec<DbValue>> {
        let opts = ExecOpts { namespace: Some(self.ns.clone()), ..Default::default() };
        let r = self.c.execute(QueryInput::Sql { text: text.into() }, opts, &self.reg).await;
        r.unwrap_or_else(|e| panic!("{e}\n{text}")).rows
    }
    async fn one(&self, text: &str) -> String {
        match self.sql(text).await.remove(0).remove(0) {
            DbValue::Text(s) | DbValue::DateTime(s) | DbValue::Decimal(s) => s,
            v => panic!("{v:?}"),
        }
    }
    fn ent(&self, name: &str) -> EntityPath {
        EntityPath { namespace: self.ns.clone(), name: name.into() }
    }
    async fn fill(&self) {
        self.sql(&format!(
            "CREATE TABLE t (id INT PRIMARY KEY, at TIMESTAMP(3) NULL, plain DATETIME NULL,
               dflt TIMESTAMP NOT NULL DEFAULT '2026-01-15 12:00:00');
             INSERT INTO t VALUES (1, FROM_UNIXTIME({EPOCH}), '2026-01-15 03:04:05', FROM_UNIXTIME(1768446245)), (2, NULL, NULL, FROM_UNIXTIME(1))"
        ))
        .await;
    }
    /// Instants as the server stores them, whatever the session's zone.
    async fn stored(&self) -> Vec<Vec<DbValue>> {
        self.sql("SELECT id, CAST(UNIX_TIMESTAMP(at) AS CHAR), CAST(plain AS CHAR), CAST(UNIX_TIMESTAMP(dflt) AS CHAR) FROM t ORDER BY id").await
    }
    /// The instant a row gets from the column's literal default.
    async fn default_instant(&self) -> String {
        self.sql("INSERT INTO t (id) VALUES (99)").await;
        let v = self.one("SELECT CAST(UNIX_TIMESTAMP(dflt) AS CHAR) FROM t WHERE id = 99").await;
        self.sql("DELETE FROM t WHERE id = 99").await;
        v
    }
    /// Every pooled connection still has the server's zone.
    async fn pool_is_clean(&self) {
        use futures::future::join_all;
        let zones = join_all((0..4).map(|_| self.one("SELECT CONCAT(@@SESSION.time_zone = @@GLOBAL.time_zone, SLEEP(0.2))"))).await;
        assert_eq!(zones, ["10"; 4]);
    }
}

fn quiet<T>() -> Channel<T> {
    Channel::new(|_| Ok(()))
}

fn dump_opts() -> DumpOpts {
    serde_json::from_value(json!({ "structure": true, "data": true, "tables": null })).unwrap()
}

fn temp(name: &str) -> String {
    let dir = std::env::temp_dir().join(format!("dbc-tz-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join(name).to_str().unwrap().to_string()
}

#[tokio::test]
#[ignore = "needs two throwaway MySQL/MariaDB servers"]
async fn now_is_the_servers_and_edits_keep_the_instant() {
    let (a, _) = S::pair("dbc_tz_edit").await;
    a.pool_is_clean().await;
    // Against the clock of a session that uses the server's zone by definition.
    let drift = "SELECT CAST(ABS(TIMESTAMPDIFF(SECOND, NOW(), CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', @@GLOBAL.time_zone))) AS CHAR)";
    assert_eq!(a.one(drift).await, "0");

    a.fill().await;
    // Shown as the server's own client shows it, without a made-up offset.
    let local = a.one("SELECT CAST(at AS CHAR) FROM t WHERE id = 1").await;
    let shown = a.sql("SELECT at FROM t WHERE id = 1").await.remove(0).remove(0);
    assert_eq!(shown, DbValue::DateTime(local));

    let info = a.c.table_info(&a.ent("t")).await.unwrap();
    let created = "SELECT CAST(CREATE_TIME AS CHAR) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 't'";
    assert_eq!(info["create_time"], json!(a.one(created).await));

    // Write the shown value into another row, and use it to find the first.
    let edit = |pk: (&str, DbValue), v: (&str, DbValue)| RowChange {
        op: "update".into(),
        pk: BTreeMap::from([(pk.0.to_string(), pk.1)]),
        values: BTreeMap::from([(v.0.to_string(), v.1)]),
    };
    let changes = vec![
        edit(("at", shown.clone()), ("plain", DbValue::DateTime("2020-02-02 02:02:02".into()))),
        edit(("id", DbValue::Int(2)), ("at", shown.clone())),
    ];
    assert_eq!(a.c.apply_row_changes(&a.ent("t"), changes, false).await.unwrap().affected, 2);
    let rows = a.stored().await;
    assert_eq!(rows[0][1], DbValue::Text(EPOCH.into()));
    assert_eq!(rows[1][1], DbValue::Text(EPOCH.into()));
    assert_eq!(rows[0][2], DbValue::Text("2020-02-02 02:02:02".into()));
}

#[tokio::test]
#[ignore = "needs two throwaway MySQL/MariaDB servers"]
async fn the_startup_script_still_decides_the_time_zone() {
    let s = S::open("DBC_TEST_MYSQL_PORT", "mysql", &["SET time_zone = '+03:00'"]).await;
    assert_eq!(s.one("SELECT @@SESSION.time_zone").await, "+03:00");
    let utc = s.c.open_utc().await.unwrap().unwrap();
    let q = QueryInput::Sql { text: "SELECT @@SESSION.time_zone".into() };
    let r = utc.execute(q, ExecOpts::default(), &s.reg).await.unwrap();
    assert_eq!(r.rows, [[DbValue::Text("+00:00".into())]]);
}

#[tokio::test]
#[ignore = "needs two throwaway MySQL/MariaDB servers"]
async fn dump_and_restore_keep_the_instant() {
    let (a, b) = S::pair("dbc_tz_dump").await;
    a.fill().await;
    a.sql("CREATE EVENT e ON SCHEDULE EVERY 1 DAY STARTS '2035-01-01 05:00:00' DO SELECT 1").await;
    let event = "SELECT CAST(TIME_ZONE AS CHAR), CAST(STARTS AS CHAR) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE()";
    let (rows, ev, dflt) = (a.stored().await, a.sql(event).await, a.default_instant().await);

    let file = temp("new.sql");
    let (n, skipped) = dump(&a.c, &a.reg, "mysql", &a.ns, &file, &dump_opts(), &quiet()).await.unwrap();
    assert_eq!((n, skipped.len()), (2, 0));
    a.recreate().await;
    // Back into the same server, and into one in another zone.
    for s in [&a, &b] {
        // The dump names no database, so connect to the target one.
        let into = with_database(s).await;
        restore(&into, "mysql", &file, true, &quiet()).await.unwrap();
        assert_eq!(s.stored().await, rows);
        assert_eq!(s.sql(event).await, ev);
        assert_eq!(s.default_instant().await, dflt);
        s.pool_is_clean().await;
    }
}

/// A dump qualifies its rows with the database but not its CREATEs.
async fn with_database(s: &S) -> Conn {
    let setup = format!("USE {}", s.ns.database.as_deref().unwrap());
    let var = if s.one("SELECT CAST(@@port AS CHAR)").await == std::env::var("DBC_TEST_MYSQL_PORT").unwrap() {
        "DBC_TEST_MYSQL_PORT"
    } else {
        "DBC_TEST_MYSQL_PORT2"
    };
    S::open(var, "", &[&setup]).await.c
}

#[tokio::test]
#[ignore = "needs two throwaway MySQL/MariaDB servers"]
async fn dumps_from_before_the_change_restore_as_utc() {
    let (a, _) = S::pair("dbc_tz_old").await;
    a.fill().await;
    a.sql("DELETE FROM t").await;
    let file = temp("old.sql");
    let insert = "INSERT INTO `dbc_tz_old`.`t` (`id`, `at`, `plain`, `dflt`) VALUES (1, '2026-01-15 03:04:05.250', '2026-01-15 03:04:05', '2026-01-15 03:04:05');";
    std::fs::write(&file, format!("-- Database Companion dump of dbc_tz_old (mysql)\n-- 2026-01-15 10:00:00\n\nSET NAMES utf8mb4;\n\n{insert}\n")).unwrap();
    restore(&a.c, "mysql", &file, true, &quiet()).await.unwrap();
    let row = a.stored().await.remove(0);
    assert_eq!(row[1..3], [DbValue::Text(EPOCH.into()), DbValue::Text("2026-01-15 03:04:05".into())]);
    // Any other script runs in the server's zone, like in its own client.
    a.sql("DELETE FROM t").await;
    std::fs::write(&file, insert).unwrap();
    restore(&a.c, "mysql", &file, true, &quiet()).await.unwrap();
    assert_ne!(a.stored().await[0][1], DbValue::Text(EPOCH.into()));
}

#[tokio::test]
#[ignore = "needs two throwaway MySQL/MariaDB servers"]
async fn transfer_and_compare_across_zones() {
    let (a, b) = S::pair("dbc_tz_copy").await;
    a.fill().await;
    let spec: TransferSpec = serde_json::from_value(json!({
        "src_profile": "", "src_namespace": a.ns, "tables": ["t"],
        "dest_profile": "", "dest_namespace": b.ns, "create_tables": true,
    }))
    .unwrap();
    let n = transfer(&a.c, "mysql", &b.c, "mariadb", &spec, &a.reg, &quiet()).await.unwrap();
    assert_eq!(n, 2);
    assert_eq!(b.stored().await, a.stored().await);
    assert_eq!(b.default_instant().await, a.default_instant().await);

    let cmp: CompareSpec = serde_json::from_value(json!({
        "src_profile": "", "src_entity": a.ent("t"), "dst_profile": "", "dst_entity": b.ent("t"),
    }))
    .unwrap();
    let r = compare(&a.c, "mysql", &b.c, "mariadb", &cmp, &a.reg).await.unwrap();
    assert_eq!((r.identical, r.changed, r.statements.len()), (2, 0, 0));

    // One second off in one row, one row missing: the script repairs both.
    b.sql("UPDATE t SET at = at + INTERVAL 1 SECOND WHERE id = 1; DELETE FROM t WHERE id = 2").await;
    let r = compare(&a.c, "mysql", &b.c, "mariadb", &cmp, &a.reg).await.unwrap();
    assert_eq!((r.added, r.changed, r.statements.len()), (1, 1, 3), "{:?}", r.statements);
    b.c.apply_ddl(r.statements).await.unwrap();
    assert_eq!(b.stored().await, a.stored().await);
    b.pool_is_clean().await;
}

#[tokio::test]
#[ignore = "needs two throwaway MySQL/MariaDB servers"]
async fn other_engines_get_the_offset_and_give_it_back() {
    let (a, b) = S::pair("dbc_tz_cross").await;
    a.fill().await;
    let path = temp("cross.db");
    let _ = std::fs::remove_file(&path);
    let lite: Conn = Arc::new(SqliteDriver::connect(&path).await.unwrap());
    let main = NamespacePath::default();
    let spec = |src: &NamespacePath, dst: &NamespacePath, create: bool| -> TransferSpec {
        serde_json::from_value(json!({
            "src_profile": "", "src_namespace": src, "tables": ["t"],
            "dest_profile": "", "dest_namespace": dst, "create_tables": create,
        }))
        .unwrap()
    };
    transfer(&a.c, "mysql", &lite, "sqlite", &spec(&a.ns, &main, true), &a.reg, &quiet()).await.unwrap();
    let q = QueryInput::Sql { text: "SELECT CAST(at AS TEXT) || '' FROM t WHERE id = 1".into() };
    let r = lite.execute(q, ExecOpts { batch_size: 10, ..Default::default() }, &a.reg).await.unwrap();
    assert_eq!(r.rows, [[DbValue::Text("2026-01-15T03:04:05.250+00:00".into())]]);

    b.sql("CREATE TABLE t (id INT PRIMARY KEY, at TIMESTAMP(3) NULL, plain DATETIME NULL, dflt TIMESTAMP NULL)").await;
    transfer(&lite, "sqlite", &b.c, "mysql", &spec(&main, &b.ns, false), &a.reg, &quiet()).await.unwrap();
    assert_eq!(b.stored().await, a.stored().await);
}
