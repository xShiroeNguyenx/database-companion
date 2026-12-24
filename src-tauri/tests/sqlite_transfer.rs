//! Restore, bulk import and dump round trips against a real (temporary)
//! SQLite database: the parts of P4 that need an engine to prove.

use database_companion_lib::core::driver::Connection;
use database_companion_lib::core::dump::script_statement;
use database_companion_lib::core::query::{EntityPath, ExecOpts, NamespacePath, OnDuplicate, QueryInput};
use database_companion_lib::core::session::SessionRegistry;
use database_companion_lib::core::value::DbValue;
use database_companion_lib::drivers::sql_common::{split_statements, Dialect};
use database_companion_lib::drivers::sqlite::SqliteDriver;

async fn fresh(name: &str) -> (SqliteDriver, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("dbc-p4-{}-{}", std::process::id(), name));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.db");
    let _ = std::fs::remove_file(&path);
    (SqliteDriver::connect(path.to_str().unwrap()).await.unwrap(), dir)
}

async fn scalar(drv: &SqliteDriver, sql: &str) -> DbValue {
    let sessions = SessionRegistry::new();
    let r = drv
        .execute(QueryInput::Sql { text: sql.into() }, ExecOpts::default(), &sessions)
        .await
        .unwrap();
    r.rows[0][0].clone()
}

fn stmts(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

#[tokio::test]
async fn script_runs_on_one_connection_and_leaves_the_pool_clean() {
    let (drv, dir) = fresh("session").await;
    let noop = |_: u64| {};
    // The pool opens connections with foreign_keys=ON. A PRAGMA in the script
    // must hold for the statements after it, which only happens when they
    // share its connection.
    let out = drv
        .run_statements(
            stmts(&[
                "CREATE TABLE p (id INTEGER PRIMARY KEY)",
                "CREATE TABLE c (id INTEGER, pid INTEGER REFERENCES p(id))",
                "PRAGMA foreign_keys = OFF",
                "INSERT INTO c VALUES (1, 99)",
            ]),
            true,
            &noop,
        )
        .await
        .unwrap();
    assert_eq!(out.done, 4);
    assert_eq!(out.failed, 0);

    // That PRAGMA did not leak into the pool.
    let sessions = SessionRegistry::new();
    let leaked = drv
        .execute(
            QueryInput::Sql { text: "INSERT INTO c VALUES (2, 98)".into() },
            ExecOpts::default(),
            &sessions,
        )
        .await;
    assert!(leaked.is_err(), "foreign keys should still be enforced on pooled connections");

    // Stop on error rolls back the transaction the script opened.
    let err = drv
        .run_statements(
            stmts(&["BEGIN", "INSERT INTO p VALUES (1)", "INSERT INTO missing VALUES (1)", "COMMIT"]),
            true,
            &noop,
        )
        .await
        .unwrap_err();
    assert!(err.to_string().contains("statement 3"), "{err}");
    assert_eq!(scalar(&drv, "SELECT COUNT(*) FROM p").await, DbValue::Int(0));

    // Without stop on error, failures are counted and the rest still runs.
    let out = drv
        .run_statements(
            stmts(&["INSERT INTO p VALUES (5)", "NOT SQL", "INSERT INTO p VALUES (6)"]),
            false,
            &noop,
        )
        .await
        .unwrap();
    assert_eq!((out.done, out.failed), (2, 1));
    assert!(out.first_error.unwrap().starts_with("statement 2"));
    assert_eq!(scalar(&drv, "SELECT COUNT(*) FROM p").await, DbValue::Int(2));

    drv.close().await;
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn bulk_insert_text_writes_every_row_and_null() {
    let (drv, dir) = fresh("bulk").await;
    let noop = |_: u64| {};
    drv.run_statements(stmts(&["CREATE TABLE t (id INTEGER, name TEXT, note TEXT)"]), true, &noop)
        .await
        .unwrap();
    let ent = EntityPath { namespace: NamespacePath::default(), name: "t".into() };
    // More rows than fit in one statement (32766 params / 2 columns).
    let rows: Vec<Vec<Option<String>>> = (0..20_000)
        .map(|i| vec![Some(i.to_string()), if i % 10 == 0 { None } else { Some(format!("it's {i}")) }])
        .collect();
    let n = drv
        .bulk_insert_text(&ent, &["id".to_string(), "name".to_string()], rows, &OnDuplicate::Fail)
        .await
        .unwrap();
    assert_eq!(n, 20_000);
    assert_eq!(scalar(&drv, "SELECT COUNT(*) FROM t").await, DbValue::Int(20_000));
    assert_eq!(scalar(&drv, "SELECT COUNT(*) FROM t WHERE name IS NULL").await, DbValue::Int(2_000));
    assert_eq!(scalar(&drv, "SELECT name FROM t WHERE id = 7").await, DbValue::Text("it's 7".into()));
    // Text into an INTEGER column is stored as a number (type affinity).
    assert_eq!(scalar(&drv, "SELECT typeof(id) FROM t LIMIT 1").await, DbValue::Text("integer".into()));

    drv.close().await;
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn dumped_trigger_restores_and_fires() {
    let (src, dir1) = fresh("dump-src").await;
    let noop = |_: u64| {};
    src.run_statements(
        stmts(&[
            "CREATE TABLE t (a INTEGER, b TEXT)",
            "CREATE TRIGGER trg AFTER INSERT ON t BEGIN\n  UPDATE t SET b = 'x;y' WHERE rowid = NEW.rowid;\n  UPDATE t SET b = b || '!' WHERE rowid = NEW.rowid;\nEND",
        ]),
        true,
        &noop,
    )
    .await
    .unwrap();
    let ent = |n: &str| EntityPath { namespace: NamespacePath::default(), name: n.into() };
    let script = format!(
        "{}{}INSERT INTO t (a) VALUES (1);\n",
        script_statement(Dialect::Sqlite, "table", &src.object_definition(&ent("t"), "table").await.unwrap()),
        script_statement(Dialect::Sqlite, "trigger", &src.object_definition(&ent("trg"), "trigger").await.unwrap()),
    );

    let (dst, dir2) = fresh("dump-dst").await;
    let out = dst
        .run_statements(split_statements(&script, Dialect::Sqlite), true, &noop)
        .await
        .unwrap();
    assert_eq!(out.done, 3, "{script}");
    assert_eq!(scalar(&dst, "SELECT b FROM t").await, DbValue::Text("x;y!".into()));

    src.close().await;
    dst.close().await;
    let _ = std::fs::remove_dir_all(dir1);
    let _ = std::fs::remove_dir_all(dir2);
}
