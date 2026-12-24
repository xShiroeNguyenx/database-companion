//! End-to-end test of the Phase 1 vertical slice: connect → DDL → browse →
//! paginated query through the session registry → row edits. No GUI needed.

use std::collections::BTreeMap;

use database_companion_lib::core::driver::Connection;
use database_companion_lib::core::query::{
    DdlPlan, EntityPath, ExecOpts, NamespacePath, QueryInput, RowChange,
};
use database_companion_lib::core::query::table_def_from_meta;
use database_companion_lib::core::session::SessionRegistry;
use database_companion_lib::core::value::{with_full_values, DbValue};
use database_companion_lib::drivers::sqlite::SqliteDriver;

fn entity(name: &str) -> EntityPath {
    EntityPath { namespace: NamespacePath::default(), name: name.into() }
}

#[tokio::test]
async fn sqlite_vertical_slice() {
    let dir = std::env::temp_dir().join(format!("dbc-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("slice.db");
    let _ = std::fs::remove_file(&path);

    let drv = SqliteDriver::connect(path.to_str().unwrap()).await.unwrap();
    let sessions = SessionRegistry::new();

    // Multi-statement script: DDL + seed.
    let r = drv
        .execute(
            QueryInput::Sql {
                text: "CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT, score REAL); \
                       INSERT INTO t(name, score) VALUES ('a', 1.5), ('b', NULL), ('c', 3.0);"
                    .into(),
            },
            ExecOpts::default(),
            &sessions,
        )
        .await
        .unwrap();
    assert_eq!(r.affected_rows, 3);

    // Schema browsing.
    let ents = drv.entities(&NamespacePath::default()).await.unwrap();
    assert_eq!(ents.len(), 1);
    assert_eq!(ents[0].name, "t");
    let meta = drv.describe(&entity("t")).await.unwrap();
    assert_eq!(meta.columns.len(), 3);
    assert!(meta.columns[0].is_pk);

    // Paginated SELECT: batch of 2, then fetch the rest via the session.
    let r = drv
        .execute(
            QueryInput::Sql { text: "SELECT * FROM t ORDER BY id".into() },
            ExecOpts { namespace: None, batch_size: 2 },
            &sessions,
        )
        .await
        .unwrap();
    assert_eq!(r.columns.len(), 3);
    assert_eq!(r.rows.len(), 2);
    assert!(r.has_more);
    assert_eq!(r.rows[0][1], DbValue::Text("a".into()));
    assert_eq!(r.rows[1][2], DbValue::Null); // NULL score survives the wire

    let sid = r.session_id.expect("open session");
    let page = sessions.fetch(&sid, 10).await.unwrap();
    assert_eq!(page.rows.len(), 1);
    assert!(!page.has_more);

    // Row edit with preview-then-apply.
    let mut pk = BTreeMap::new();
    pk.insert("id".to_string(), DbValue::Int(1));
    let mut values = BTreeMap::new();
    values.insert("name".to_string(), DbValue::Text("renamed".into()));
    let change = RowChange { op: "update".into(), pk, values };

    let preview = drv.apply_row_changes(&entity("t"), vec![change.clone()], true).await.unwrap();
    assert_eq!(preview.affected, 0);
    assert!(preview.statements[0].contains("UPDATE"));

    let applied = drv.apply_row_changes(&entity("t"), vec![change], false).await.unwrap();
    assert_eq!(applied.affected, 1);

    let r = drv
        .execute(
            QueryInput::Sql { text: "SELECT name FROM t WHERE id = 1".into() },
            ExecOpts::default(),
            &sessions,
        )
        .await
        .unwrap();
    assert_eq!(r.rows[0][0], DbValue::Text("renamed".into()));

    // DDL generation: ALTER adding a column stays a plain ALTER (no rebuild).
    let from = table_def_of(&drv, "t").await;
    let mut to = from.clone();
    to.columns.push(database_companion_lib::core::query::ColumnDef {
        name: "tag".into(),
        original_name: None,
        data_type: "TEXT".into(),
        nullable: true,
        default: None,
        is_pk: false,
        auto_increment: false,
    });
    let stmts = drv
        .generate_ddl(&DdlPlan::Alter { namespace: NamespacePath::default(), from, to })
        .await
        .unwrap();
    assert!(stmts.iter().any(|s| s.contains("ADD COLUMN")));
    drv.apply_ddl(stmts).await.unwrap();
    let meta = drv.describe(&entity("t")).await.unwrap();
    assert_eq!(meta.columns.len(), 4);
}

/// `read_cell` must return the full value, unlike a normal query which sends a
/// truncated preview for oversized text/blob cells (Phase 11 cell inspector).
#[tokio::test]
async fn sqlite_read_cell_full() {
    let dir = std::env::temp_dir().join(format!("dbc-cell-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("cells.db");
    let _ = std::fs::remove_file(&path);

    let drv = SqliteDriver::connect(path.to_str().unwrap()).await.unwrap();
    let sessions = SessionRegistry::new();

    // A text value well past the 4096-char preview cutoff.
    let big = "x".repeat(10_000);
    drv.execute(
        QueryInput::Sql {
            text: format!(
                "CREATE TABLE t(id INTEGER PRIMARY KEY, body TEXT); \
                 INSERT INTO t(id, body) VALUES (1, '{big}');"
            ),
        },
        ExecOpts::default(),
        &sessions,
    )
    .await
    .unwrap();

    // A normal SELECT truncates to a preview.
    let r = drv
        .execute(
            QueryInput::Sql { text: "SELECT body FROM t WHERE id = 1".into() },
            ExecOpts::default(),
            &sessions,
        )
        .await
        .unwrap();
    assert!(matches!(r.rows[0][0], DbValue::TextPreview(_, 10_000)));

    // read_cell returns the whole thing.
    let mut pk = BTreeMap::new();
    pk.insert("id".to_string(), DbValue::Int(1));
    let full = drv.read_cell(&entity("t"), "body", pk).await.unwrap();
    assert_eq!(full, DbValue::Text(big));
}

/// Inside `with_full_values`, streaming decode must NOT truncate oversized
/// text — exports/dumps/transfers rely on this to carry the complete value.
#[tokio::test]
async fn full_values_scope_returns_untruncated() {
    let dir = std::env::temp_dir().join(format!("dbc-full-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("full.db");
    let _ = std::fs::remove_file(&path);

    let drv = SqliteDriver::connect(path.to_str().unwrap()).await.unwrap();
    let sessions = SessionRegistry::new();

    let big = "y".repeat(10_000);
    drv.execute(
        QueryInput::Sql {
            text: format!(
                "CREATE TABLE t(id INTEGER PRIMARY KEY, body TEXT); \
                 INSERT INTO t(id, body) VALUES (1, '{big}');"
            ),
        },
        ExecOpts::default(),
        &sessions,
    )
    .await
    .unwrap();

    // Full-fidelity scope: the whole value comes back as Text.
    let full = with_full_values(async {
        drv.execute(
            QueryInput::Sql { text: "SELECT body FROM t WHERE id = 1".into() },
            ExecOpts::default(),
            &sessions,
        )
        .await
        .unwrap()
    })
    .await;
    assert_eq!(full.rows[0][0], DbValue::Text(big));

    // Outside the scope, the interactive path still truncates to a preview.
    let preview = drv
        .execute(
            QueryInput::Sql { text: "SELECT body FROM t WHERE id = 1".into() },
            ExecOpts::default(),
            &sessions,
        )
        .await
        .unwrap();
    assert!(matches!(preview.rows[0][0], DbValue::TextPreview(_, 10_000)));
}

/// `snapshot_table_defs` builds each `TableDef` via `table_def_from_meta`;
/// verify that mapping captures columns, PK and indexes for the sync diff.
#[tokio::test]
async fn table_def_from_meta_captures_structure() {
    let dir = std::env::temp_dir().join(format!("dbc-snap-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("snap.db");
    let _ = std::fs::remove_file(&path);

    let drv = SqliteDriver::connect(path.to_str().unwrap()).await.unwrap();
    let sessions = SessionRegistry::new();

    drv.execute(
        QueryInput::Sql {
            text: "CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT NOT NULL); \
                   CREATE UNIQUE INDEX idx_name ON t(name);"
                .into(),
        },
        ExecOpts::default(),
        &sessions,
    )
    .await
    .unwrap();

    let meta = drv.describe(&entity("t")).await.unwrap();
    let def = table_def_from_meta("t", &meta);
    assert_eq!(def.name, "t");
    assert_eq!(def.columns.len(), 2);
    assert!(def.columns.iter().any(|c| c.name == "id" && c.is_pk));
    assert!(def.indexes.iter().any(|i| i.name == "idx_name" && i.unique));
}

async fn table_def_of(
    drv: &SqliteDriver,
    name: &str,
) -> database_companion_lib::core::query::TableDef {
    let meta = drv.describe(&entity(name)).await.unwrap();
    database_companion_lib::core::query::TableDef {
        name: name.into(),
        columns: meta
            .columns
            .iter()
            .map(|c| database_companion_lib::core::query::ColumnDef {
                name: c.name.clone(),
                original_name: Some(c.name.clone()),
                data_type: c.data_type.clone(),
                nullable: c.nullable,
                default: c.default.clone(),
                is_pk: c.is_pk,
                auto_increment: false,
            })
            .collect(),
        indexes: vec![],
        foreign_keys: vec![],
    }
}

/// A complete binary value (e.g. loaded from a file into the grid) is written
/// through a row change and reads back byte-for-byte; a clipped preview of a
/// larger value is refused instead of silently cutting it.
#[tokio::test]
async fn sqlite_blob_round_trip() {
    use base64::Engine;
    let dir = std::env::temp_dir().join(format!("dbc-blob-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("blob.db");
    let _ = std::fs::remove_file(&path);

    let drv = SqliteDriver::connect(path.to_str().unwrap()).await.unwrap();
    let sessions = SessionRegistry::new();
    drv.execute(
        QueryInput::Sql {
            text: "CREATE TABLE f(id INTEGER PRIMARY KEY, data BLOB); INSERT INTO f(id) VALUES (1);".into(),
        },
        ExecOpts::default(),
        &sessions,
    )
    .await
    .unwrap();

    // Larger than the grid's preview cutoff, with every byte value present.
    let bytes: Vec<u8> = (0..10_000u32).map(|i| (i % 256) as u8).collect();
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let mut pk = BTreeMap::new();
    pk.insert("id".to_string(), DbValue::Int(1));
    let mut values = BTreeMap::new();
    values.insert("data".to_string(), DbValue::Bytes { base64: b64.clone(), len: bytes.len() });
    let change = RowChange { op: "update".into(), pk: pk.clone(), values };

    let preview = drv.apply_row_changes(&entity("f"), vec![change.clone()], true).await.unwrap();
    assert!(preview.statements[0].contains("/* 10000 bytes */"), "{:?}", preview.statements);
    drv.apply_row_changes(&entity("f"), vec![change], false).await.unwrap();

    let stored = drv.read_cell(&entity("f"), "data", pk.clone()).await.unwrap();
    assert_eq!(stored, DbValue::Bytes { base64: b64, len: bytes.len() });

    // The grid's clipped preview of that value must not be written back.
    let clipped = base64::engine::general_purpose::STANDARD.encode(&bytes[..4096]);
    let mut values = BTreeMap::new();
    values.insert("data".to_string(), DbValue::Bytes { base64: clipped, len: bytes.len() });
    let err = drv
        .apply_row_changes(&entity("f"), vec![RowChange { op: "update".into(), pk, values }], false)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("4096 of 10000 bytes"), "{err}");
}
