//! P5 against a real (temporary) SQLite database: attached databases are
//! browsable like `main`, and the per-connection setup (ATTACH + startup
//! script) holds on every pooled connection.

use database_companion_lib::core::admin::session_setup;
use database_companion_lib::core::driver::Connection;
use database_companion_lib::core::query::{EntityPath, ExecOpts, NamespacePath, QueryInput};
use database_companion_lib::core::session::SessionRegistry;
use database_companion_lib::core::value::DbValue;
use database_companion_lib::drivers::sqlite::SqliteDriver;
use database_companion_lib::storage::profiles::SqliteAttach;

fn dir(name: &str) -> std::path::PathBuf {
    let d = std::env::temp_dir().join(format!("dbc-p5-{}-{}", std::process::id(), name));
    std::fs::create_dir_all(&d).unwrap();
    for f in ["main.db", "aux.db"] {
        let _ = std::fs::remove_file(d.join(f));
    }
    d
}

async fn scalar(drv: &SqliteDriver, sql: &str) -> DbValue {
    let sessions = SessionRegistry::new();
    let r = drv
        .execute(QueryInput::Sql { text: sql.into() }, ExecOpts::default(), &sessions)
        .await
        .unwrap();
    r.rows[0][0].clone()
}

#[tokio::test]
async fn attached_database_is_a_namespace_with_its_own_tables() {
    let d = dir("attach");
    let aux = d.join("aux.db");
    {
        // Fill the database that will be attached, on its own.
        let a = SqliteDriver::connect(aux.to_str().unwrap()).await.unwrap();
        a.run_statements(
            vec![
                "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)".into(),
                "CREATE INDEX ix_items_label ON items(label)".into(),
                "INSERT INTO items VALUES (1, 'one'), (2, 'two')".into(),
            ],
            true,
            &|_| {},
        )
        .await
        .unwrap();
        a.close().await;
    }

    let attach = vec![SqliteAttach { alias: "aux".into(), path: aux.to_str().unwrap().into() }];
    let setup = session_setup("sqlite", "", 0, &attach, false).unwrap();
    let drv = SqliteDriver::connect_with_setup(d.join("main.db").to_str().unwrap(), setup)
        .await
        .unwrap();

    let names: Vec<String> = drv.namespaces().await.unwrap().into_iter().map(|n| n.name).collect();
    assert_eq!(names, vec!["main".to_string(), "aux".to_string()]);

    let ns = NamespacePath { database: Some("aux".into()), schema: None };
    let ents = drv.entities(&ns).await.unwrap();
    assert_eq!(ents.len(), 1);
    assert_eq!(ents[0].name, "items");
    // `main` has nothing: the table is not mixed into it.
    let main = NamespacePath { database: Some("main".into()), schema: None };
    assert!(drv.entities(&main).await.unwrap().is_empty());

    let meta = drv
        .describe(&EntityPath { namespace: ns.clone(), name: "items".into() })
        .await
        .unwrap();
    let cols: Vec<&str> = meta.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(cols, vec!["id", "label"]);
    assert!(meta.indexes.iter().any(|i| i.name == "ix_items_label"));

    assert_eq!(scalar(&drv, "SELECT count(*) FROM \"aux\".\"items\"").await, DbValue::Int(2));
    drv.close().await;
}

#[tokio::test]
async fn startup_script_runs_on_every_pooled_connection() {
    let d = dir("startup");
    let setup =
        session_setup("sqlite", "CREATE TEMP VIEW marker AS SELECT 42 AS x;", 0, &[], false).unwrap();
    let drv = SqliteDriver::connect_with_setup(d.join("main.db").to_str().unwrap(), setup)
        .await
        .unwrap();
    assert_eq!(scalar(&drv, "SELECT x FROM temp.marker").await, DbValue::Int(42));

    // A script takes its connection out of the pool and closes it afterwards,
    // so the next query needs a brand new connection: the view is a TEMP
    // object, so it exists there only if the setup ran again.
    let out = drv
        .run_statements(vec!["SELECT x FROM temp.marker".into()], true, &|_| {})
        .await
        .unwrap();
    assert_eq!(out.failed, 0, "{:?}", out.first_error);
    assert_eq!(scalar(&drv, "SELECT x FROM temp.marker").await, DbValue::Int(42));
    drv.close().await;
}

#[tokio::test]
async fn failing_startup_statement_fails_the_connection_with_its_number() {
    let d = dir("badstartup");
    let setup = session_setup("sqlite", "SELECT 1; SELECT * FROM no_such_table", 0, &[], false).unwrap();
    let err = match SqliteDriver::connect_with_setup(d.join("main.db").to_str().unwrap(), setup)
        .await
    {
        Ok(_) => panic!("connect should fail"),
        Err(e) => e.to_string(),
    };
    assert!(err.contains("statement 2"), "{err}");
    assert!(err.contains("no_such_table"), "{err}");
}

#[test]
fn bad_attach_alias_is_refused_before_any_sql() {
    for alias in ["main", "temp", "x\"; DROP TABLE t; --", ""] {
        let attach = vec![SqliteAttach { alias: alias.into(), path: "a.db".into() }];
        assert!(session_setup("sqlite", "", 0, &attach, false).is_err(), "{alias}");
    }
}
