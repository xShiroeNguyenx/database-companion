//! The designer must change what was asked for and nothing else. Each test
//! builds a table using every attribute we know of, alters one thing, reads the
//! table back from the engine and compares the complete definitions.
//!
//! SQLite always runs. MySQL/MariaDB and PostgreSQL need a THROWAWAY server on
//! localhost without a password, because the tests drop and create a database
//! (MySQL) or schema (PostgreSQL) called `dbc_ddl_test`:
//!   DBC_TEST_MYSQL_PORT=… DBC_TEST_PG_PORT=… cargo test --test table_ddl -- --ignored

use std::sync::Arc;
use std::time::{Duration, Instant};

use database_companion_lib::core::driver::Connection;
use database_companion_lib::core::query::{
    CheckDef, ColumnDef, DdlPlan, EntityPath, ExecOpts, IndexDef, NamespacePath, OnDuplicate, ProgramSession, QueryInput, TableDef,
};
use database_companion_lib::core::session::{CancelTarget, SessionRegistry};
use database_companion_lib::core::value::DbValue;
use database_companion_lib::drivers::mysql::{MysqlConfig, MysqlDriver};
use database_companion_lib::drivers::postgres::{PostgresConfig, PostgresDriver};
use database_companion_lib::drivers::sqlite::SqliteDriver;
use database_companion_lib::error::AppError;

const DB: &str = "dbc_ddl_test";

struct T {
    d: Arc<dyn Connection>,
    ns: NamespacePath,
    s: SessionRegistry,
}

impl T {
    fn new(d: Arc<dyn Connection>, ns: NamespacePath) -> Self {
        Self { d, ns, s: SessionRegistry::new() }
    }
    async fn sql(&self, text: &str) -> Vec<Vec<DbValue>> {
        let opts = ExecOpts { namespace: Some(self.ns.clone()), ..Default::default() };
        let r = self.d.execute(QueryInput::Sql { text: text.into() }, opts, &self.s).await;
        r.unwrap_or_else(|e| panic!("{e}\n{text}")).rows
    }
    async fn def(&self, t: &str) -> TableDef {
        self.d.table_def(&EntityPath { namespace: self.ns.clone(), name: t.into() }).await.unwrap()
    }
    async fn alter(&self, from: &TableDef, to: &TableDef) -> Vec<String> {
        let plan = DdlPlan::Alter { namespace: self.ns.clone(), from: Box::new(from.clone()), to: Box::new(to.clone()) };
        let s = self.d.generate_ddl(&plan).await.unwrap();
        self.d.apply_ddl(s.clone()).await.unwrap_or_else(|e| panic!("{e}\n{}", s.join(";\n")));
        s
    }
    /// Alter, read back, and expect exactly `to`.
    async fn check(&self, from: &TableDef, to: &TableDef) -> TableDef {
        let s = self.alter(from, to).await;
        let got = self.def(&to.name).await;
        assert_eq!(norm(&got), norm(to), "\n{}", s.join(";\n"));
        got
    }
    /// A copy made from the definition reads back the same.
    async fn copy(&self, t: &str, name: &str, rename: impl Fn(&mut TableDef)) {
        let mut def = self.def(t).await;
        def.name = name.into();
        rename(&mut def);
        let s = self.d.generate_ddl(&DdlPlan::Create { namespace: self.ns.clone(), table: Box::new(def.clone()) }).await.unwrap();
        self.d.apply_ddl(s.clone()).await.unwrap_or_else(|e| panic!("{e}\n{}", s.join(";\n")));
        assert_eq!(norm(&self.def(name).await), norm(&def), "\n{}", s.join(";\n"));
    }
}

/// Order of keys is the engine's business; the AUTO_INCREMENT counter moves.
/// MySQL shows `(a * 2)` for an expression written as `a * 2`; MariaDB does not.
fn bare(expr: &mut String) {
    if let Some(inner) = expr.strip_prefix('(').and_then(|e| e.strip_suffix(')')) {
        *expr = inner.to_string();
    }
}

fn norm(d: &TableDef) -> TableDef {
    let mut d = d.clone();
    for c in &mut d.columns {
        c.original_name = None;
        // MySQL 8 no longer keeps the display width: `bigint(20)` reads back as `bigint`.
        if let (Some(a), Some(b)) = (c.data_type.find("int("), c.data_type.find(')')) {
            c.data_type.replace_range(a + 3..=b, "");
        }
        if let Some(g) = &mut c.generated {
            bare(g);
        }
    }
    d.checks.iter_mut().for_each(|c| bare(&mut c.expr));
    d.pk_columns = d.pk_order();
    d.pk_name = None;
    d.indexes.sort_by(|a, b| a.name.cmp(&b.name));
    d.foreign_keys.sort_by(|a, b| a.name.cmp(&b.name));
    d.checks.sort_by(|a, b| a.name.cmp(&b.name));
    d.options.auto_increment = None;
    d
}

fn col<'a>(d: &'a mut TableDef, n: &str) -> &'a mut ColumnDef {
    d.columns.iter_mut().find(|c| c.name == n).unwrap()
}

fn new_col(name: &str, ty: &str) -> ColumnDef {
    ColumnDef { name: name.into(), data_type: ty.into(), nullable: true, ..Default::default() }
}

async fn sqlite(name: &str) -> T {
    let dir = std::env::temp_dir().join(format!("dbc-ddl-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("{name}.db"));
    let _ = std::fs::remove_file(&path);
    T::new(Arc::new(SqliteDriver::connect(path.to_str().unwrap()).await.unwrap()), NamespacePath::default())
}

const SQLITE: &str = "
CREATE TABLE people (id INTEGER PRIMARY KEY);
CREATE TABLE t (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT 'it''s' COLLATE NOCASE,
  qty INT CONSTRAINT pos CHECK (qty >= 0),
  owner INT,
  twice INT GENERATED ALWAYS AS (qty * 2) STORED,
  note TEXT,
  CONSTRAINT uq UNIQUE (name, owner) ON CONFLICT IGNORE,
  CONSTRAINT own FOREIGN KEY (owner) REFERENCES people (id) ON DELETE CASCADE ON UPDATE SET NULL
);
CREATE INDEX plain ON t (qty);
CREATE INDEX partial ON t (lower(name)) WHERE qty > 1;
CREATE TABLE log (msg TEXT);
CREATE TRIGGER trg AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.name); SELECT 1; END;
CREATE TABLE child (t_id INTEGER REFERENCES t (id) ON DELETE CASCADE);
CREATE VIEW v AS SELECT id, name FROM t;
INSERT INTO people VALUES (1);
INSERT INTO t (id, name, qty, owner) VALUES (1, 'a', 2, 1), (9, 'b', 3, 1);
INSERT INTO child VALUES (1);
DELETE FROM t WHERE id = 9;";

#[tokio::test]
async fn sqlite_rebuild_keeps_everything_else() {
    let t = sqlite("rebuild").await;
    t.sql(SQLITE).await;
    let from = t.def("t").await;
    assert!(from.warnings.is_empty(), "{:?}", from.warnings);
    assert_eq!((from.triggers.len(), from.indexes.len(), from.checks.len()), (1, 3, 1));
    let mut to = from.clone();
    col(&mut to, "note").data_type = "VARCHAR(50)".into();
    t.check(&from, &to).await;

    // Rows, dependants and the AUTOINCREMENT counter survived.
    assert_eq!(t.sql("SELECT name, twice FROM v JOIN t USING (id, name)").await.len(), 1);
    assert_eq!(t.sql("SELECT * FROM child").await.len(), 1);
    t.sql("INSERT INTO t (name, qty) VALUES ('c', 1)").await;
    assert_eq!(t.sql("SELECT max(id) FROM t").await[0][0], DbValue::Int(10));
    assert_eq!(t.sql("SELECT * FROM log").await.len(), 3);
    // Foreign keys are enforced again, and still cascade.
    t.sql("DELETE FROM people").await;
    assert_eq!(t.sql("SELECT * FROM child").await.len(), 0);
    assert_eq!(t.sql("PRAGMA foreign_keys").await[0][0], DbValue::Int(1));
}

#[tokio::test]
async fn sqlite_small_changes_and_copy() {
    let t = sqlite("small").await;
    t.sql(SQLITE).await;
    t.copy("t", "t2", |d| {
        d.indexes.iter_mut().for_each(|i| i.name += "2");
        d.triggers.clear();
    })
    .await;

    // Add with a default (used to emit DEFAULT twice), drop, rename: no rebuild.
    let from = t.def("t").await;
    let mut to = from.clone();
    to.columns.retain(|c| c.name != "note");
    to.columns.push(ColumnDef { nullable: false, default: Some("5".into()), ..new_col("rank", "INT") });
    let s = t.alter(&from, &to).await;
    assert!(!s.iter().any(|x| x.contains("CREATE TABLE")), "{s:?}");
    assert_eq!(norm(&t.def("t").await), norm(&to));

    let from = t.def("child").await;
    let mut to = from.clone();
    to.checks.push(CheckDef { name: "c".into(), expr: "t_id > 0".into(), extra: None });
    to.columns.insert(0, new_col("first", "TEXT"));
    col(&mut to, "t_id").name = "parent".into();
    to.checks[0].expr = "parent > 0".into();
    to.foreign_keys[0].columns = vec!["parent".into()];
    t.check(&from, &to).await;
}

#[tokio::test]
async fn sqlite_failed_rebuild_changes_nothing() {
    let t = sqlite("fail").await;
    t.sql("CREATE TABLE t (a INT, b TEXT); INSERT INTO t VALUES (1, NULL);").await;
    let from = t.def("t").await;
    let mut to = from.clone();
    col(&mut to, "b").nullable = false;
    let s = t.d.generate_ddl(&DdlPlan::Alter { namespace: t.ns.clone(), from: Box::new(from.clone()), to: Box::new(to) }).await.unwrap();
    assert!(t.d.apply_ddl(s).await.is_err());
    assert_eq!(norm(&t.def("t").await), norm(&from));
    for _ in 0..4 {
        assert_eq!(t.sql("PRAGMA foreign_keys").await[0][0], DbValue::Int(1));
    }
}

/// Cancel `sql` shortly after it starts; it must end soon as `Cancelled`, and
/// the connection must still work.
async fn cancels(t: &T, sql: &str) {
    let token = t.s.start_query("q");
    let opts = ExecOpts { namespace: Some(t.ns.clone()), token: Some(token.clone()), ..Default::default() };
    let started = Instant::now();
    let (res, _) = tokio::join!(t.d.execute(QueryInput::Sql { text: sql.into() }, opts, &t.s), async {
        tokio::time::sleep(Duration::from_millis(400)).await;
        token.cancel();
        if let Some(CancelTarget::Backend(id)) = token.target() {
            t.d.cancel_backend(id).await.unwrap();
        }
    });
    assert!(matches!(res, Err(AppError::Cancelled)), "{res:?}");
    assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
    for _ in 0..4 {
        assert_eq!(t.sql("SELECT 1").await.len(), 1);
    }
}

#[tokio::test]
async fn sqlite_query_can_be_stopped() {
    let t = sqlite("cancel").await;
    let endless = "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT count(*) FROM r";
    cancels(&t, endless).await;
    // Stopped before it had a connection at all.
    let token = t.s.start_query("q");
    token.cancel();
    let opts = ExecOpts { token: Some(token), ..Default::default() };
    let res = t.d.execute(QueryInput::Sql { text: endless.into() }, opts, &t.s).await;
    assert!(matches!(res, Err(AppError::Cancelled)));
}

fn port(var: &str) -> u16 {
    std::env::var(var).unwrap_or_else(|_| panic!("set {var}")).parse().unwrap()
}

async fn mysql() -> T {
    let cfg = MysqlConfig {
        host: "127.0.0.1".into(),
        port: port("DBC_TEST_MYSQL_PORT"),
        user: "root".into(),
        password: String::new(),
        database: None,
        ssl_mode: "disabled".into(),
        ssl_ca_path: String::new(),
        ssl_cert_path: String::new(),
        ssl_key_path: String::new(),
        setup: Default::default(),
    };
    T::new(Arc::new(MysqlDriver::connect(cfg).await.unwrap()), NamespacePath { database: Some(DB.into()), schema: None })
}

#[tokio::test]
#[ignore = "needs a throwaway server: DBC_TEST_MYSQL_PORT"]
async fn mysql_alter_keeps_everything_else() {
    let mut t = mysql().await;
    let ns = std::mem::take(&mut t.ns);
    t.sql(&format!("DROP DATABASE IF EXISTS {DB}; CREATE DATABASE {DB} CHARACTER SET utf8mb4")).await;
    t.ns = ns;
    t.sql("CREATE TABLE people (id INT PRIMARY KEY) ENGINE=InnoDB").await;
    t.sql(
        "CREATE TABLE t (
          id INT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'it''s \\\\ the; key',
          name VARCHAR(20) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL DEFAULT 'a,b;c',
          kind ENUM('x','y,z') DEFAULT 'x',
          at TIMESTAMP(3) NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
          qty INT DEFAULT 1,
          twice INT GENERATED ALWAYS AS (qty * 2) STORED COMMENT 'gen',
          doc JSON,
          body TEXT,
          owner INT,
          PRIMARY KEY (id),
          UNIQUE KEY uq (name(5), kind),
          KEY own (owner),
          FULLTEXT KEY ft (body),
          CONSTRAINT own_fk FOREIGN KEY (owner) REFERENCES people (id) ON DELETE SET NULL ON UPDATE CASCADE,
          CONSTRAINT pos CHECK (qty > 0)
        ) ENGINE=InnoDB ROW_FORMAT=DYNAMIC COMMENT='tab; le'",
    )
    .await;
    t.sql("INSERT INTO t (name, doc) VALUES ('n', '{\"a\":1}')").await;

    let from = t.def("t").await;
    assert_eq!(from.columns.len(), 9);
    t.copy("t", "t2", |d| {
        d.foreign_keys[0].name = "own_fk2".into();
        // MySQL 8: one name per database.
        d.checks.iter_mut().for_each(|c| c.name = "pos2".into());
    })
    .await;

    // One change of each kind the old generator lost attributes on.
    let mut to = from.clone();
    col(&mut to, "id").data_type = "bigint(20) unsigned".into();
    col(&mut to, "name").data_type = "varchar(40)".into();
    col(&mut to, "at").name = "changed_at".into();
    col(&mut to, "twice").generated = Some("`qty` * 3".into());
    col(&mut to, "doc").comment = Some("json \\ 'doc'".into());
    let from = t.check(&from, &to).await;
    assert_eq!(t.sql("SELECT twice, name FROM t").await, [[DbValue::Int(3), DbValue::Text("n".into())]]);

    // Order, new columns, keys, constraints, options, table name in one go.
    let mut to = from.clone();
    let body = to.columns.remove(7);
    to.columns.insert(0, body);
    to.columns.insert(3, ColumnDef { default: Some("'q'".into()), ..new_col("extra", "varchar(5)") });
    let qty = to.columns.iter().position(|c| c.name == "qty").unwrap();
    let c = to.columns.remove(qty);
    to.columns.push(c);
    col(&mut to, "kind").nullable = false;
    col(&mut to, "kind").is_pk = true;
    to.pk_columns = vec!["id".into(), "kind".into()];
    to.indexes.retain(|i| i.name != "ft");
    to.indexes.push(IndexDef { name: "ex".into(), columns: vec!["extra".into()], ..Default::default() });
    to.foreign_keys[0].on_delete = Some("CASCADE".into());
    // MySQL before 8.0.16 reads CHECK and drops it.
    if let Some(c) = to.checks.first_mut() {
        c.expr = "`qty` >= 0".into();
    }
    to.options.comment = Some("new".into());
    to.options.collation = Some("utf8mb4_unicode_ci".into());
    to.name = "renamed".into();
    let s = t.alter(&from, &to).await;
    let got = t.def("renamed").await;
    let names = |d: &TableDef| d.columns.iter().map(|c| c.name.clone()).collect::<Vec<_>>();
    assert_eq!(names(&got), names(&to), "\n{}", s.join(";\n"));
    // Columns that followed the old table default now state it themselves.
    let mut g = got.clone();
    for c in &mut g.columns {
        if to.columns.iter().any(|x| x.name == c.name && x.collation.is_none()) {
            c.collation = None;
        }
    }
    let mut w = to.clone();
    w.options.charset = g.options.charset.clone();
    assert_eq!(norm(&g), norm(&w), "\n{}", s.join(";\n"));
    assert_eq!(t.sql("SELECT * FROM renamed").await.len(), 1);

    // Partitioning on and off.
    t.sql("CREATE TABLE p (id INT NOT NULL PRIMARY KEY) ENGINE=InnoDB").await;
    let from = t.def("p").await;
    let mut to = from.clone();
    to.options.partition = Some("PARTITION BY HASH (`id`) PARTITIONS 4".into());
    t.alter(&from, &to).await;
    let on = t.def("p").await;
    assert!(on.options.partition.as_deref().unwrap_or("").contains("PARTITIONS 4"), "{on:?}");
    t.alter(&on, &from).await;
    assert_eq!(t.def("p").await.options.partition, None);
    imports(&t).await;
}

#[tokio::test]
#[ignore = "needs a throwaway server: DBC_TEST_MYSQL_PORT"]
async fn mysql_query_can_be_stopped() {
    let mut t = mysql().await;
    t.ns = NamespacePath::default();
    cancels(&t, "SELECT SLEEP(30); SELECT SLEEP(30)").await;
    cancels(&t, "SELECT COUNT(*) FROM information_schema.COLUMNS a, information_schema.COLUMNS b, information_schema.COLUMNS c").await;
}

async fn postgres() -> T {
    let cfg = PostgresConfig {
        host: "127.0.0.1".into(),
        port: port("DBC_TEST_PG_PORT"),
        user: "postgres".into(),
        password: String::new(),
        database: None,
        ssl_mode: "disabled".into(),
        ssl_ca_path: String::new(),
        ssl_cert_path: String::new(),
        ssl_key_path: String::new(),
        setup: Default::default(),
    };
    T::new(Arc::new(PostgresDriver::connect(cfg).await.unwrap()), NamespacePath::default())
}

#[tokio::test]
#[ignore = "needs a throwaway server: DBC_TEST_PG_PORT"]
async fn postgres_query_can_be_stopped() {
    let t = postgres().await;
    cancels(&t, "SELECT pg_sleep(30); SELECT pg_sleep(30)").await;
    cancels(&t, "SELECT count(*) FROM generate_series(1, 100000) a, generate_series(1, 100000) b").await;
}

#[tokio::test]
#[ignore = "needs a throwaway server: DBC_TEST_PG_PORT"]
async fn postgres_alter_keeps_everything_else() {
    let ns = NamespacePath { database: None, schema: Some(DB.into()) };
    let mut t = postgres().await;
    t.sql(&format!("DROP SCHEMA IF EXISTS {DB} CASCADE")).await;
    t.sql(&format!("CREATE SCHEMA {DB}")).await;
    t.ns = ns;
    t.sql("CREATE TABLE people (a int, b int, PRIMARY KEY (b, a))").await;
    t.sql(
        "CREATE TABLE t (
          id integer GENERATED ALWAYS AS IDENTITY,
          name varchar(20) COLLATE \"C\" NOT NULL DEFAULT 'it''s',
          qty numeric(10,2) DEFAULT 1,
          twice numeric GENERATED ALWAYS AS (qty * 2) STORED,
          oa int, ob int,
          tags text[],
          CONSTRAINT t_key PRIMARY KEY (name, id),
          CONSTRAINT uq UNIQUE (qty, name),
          CONSTRAINT pos CHECK (qty > 0),
          CONSTRAINT own FOREIGN KEY (ob, oa) REFERENCES people (b, a) ON DELETE CASCADE DEFERRABLE
        )",
    )
    .await;
    t.sql("CREATE INDEX rev ON t (qty, name)").await;
    t.sql("CREATE INDEX low ON t (lower(name)) WHERE qty > 1").await;
    t.sql("CREATE INDEX g ON t USING gin (tags)").await;
    t.sql("COMMENT ON TABLE t IS 'ta''ble'").await;
    t.sql("COMMENT ON COLUMN t.name IS 'na;me'").await;
    t.sql("INSERT INTO t (name) VALUES ('n')").await;

    let from = t.def("t").await;
    assert!(from.warnings.is_empty(), "{:?}", from.warnings);
    assert_eq!(from.pk_columns, ["name", "id"]);
    assert_eq!(from.indexes.iter().filter(|i| i.definition.is_some()).count(), 2);
    let meta = t.d.describe(&EntityPath { namespace: t.ns.clone(), name: "t".into() }).await.unwrap();
    assert_eq!(meta.foreign_keys[0].columns, ["ob", "oa"]);
    assert_eq!(meta.foreign_keys[0].ref_columns, ["b", "a"]);
    assert_eq!(meta.indexes.iter().find(|i| i.name == "rev").unwrap().columns, ["qty", "name"]);
    t.copy("t", "t2", |d| {
        d.pk_name = Some("t2_key".into());
        d.indexes.iter_mut().for_each(|i| i.name += "2");
    })
    .await;

    let mut to = from.clone();
    col(&mut to, "name").data_type = "text".into();
    col(&mut to, "name").name = "title".into();
    col(&mut to, "oa").comment = Some("it's".into());
    col(&mut to, "id").auto_increment = false;
    col(&mut to, "id").extra = None;
    col(&mut to, "id").is_pk = false;
    to.columns.push(ColumnDef { nullable: false, auto_increment: true, ..new_col("seq", "bigint") });
    to.foreign_keys[0].on_delete = Some("SET NULL".into());
    to.checks[0].expr = "(qty >= (0)::numeric)".into();
    to.options.comment = None;
    to.name = "renamed".into();
    let s = t.alter(&from, &to).await;
    let got = t.def("renamed").await;
    // The engine rewrites the expression index for the new column itself.
    let mut want = to.clone();
    let low = |d: &TableDef| d.indexes.iter().find(|i| i.name == "low").unwrap().definition.clone();
    assert!(low(&got).unwrap().contains("title"));
    want.indexes.iter_mut().find(|i| i.name == "low").unwrap().definition = low(&got);
    for ix in &mut want.indexes {
        ix.columns.iter_mut().filter(|c| *c == "name").for_each(|c| *c = "title".into());
    }
    assert_eq!(norm(&got), norm(&want), "\n{}", s.join(";\n"));
    assert_eq!(t.sql("SELECT title FROM renamed").await, [[DbValue::Text("n".into())]]);
    imports(&t).await;
}

/// Importing rows whose key exists: refuse, keep the old row, or overwrite it.
async fn imports(t: &T) {
    t.sql("CREATE TABLE imp (id INT PRIMARY KEY, n INT, txt VARCHAR(20))").await;
    t.sql("INSERT INTO imp VALUES (1, 10, 'old'), (2, 20, 'old')").await;
    let ent = EntityPath { namespace: t.ns.clone(), name: "imp".into() };
    let cols = ["id".to_string(), "n".to_string()];
    let rows = |xs: &[(i32, i32)]| xs.iter().map(|(a, b)| vec![Some(a.to_string()), Some(b.to_string())]).collect::<Vec<_>>();
    let all = || async {
        let r = t.sql("SELECT id, n, txt FROM imp ORDER BY id").await;
        r.iter().map(|r| r.iter().map(|v| format!("{v:?}")).collect::<Vec<_>>().join("|")).collect::<Vec<_>>()
    };
    let before = all().await;

    assert!(t.d.bulk_insert_text(&ent, &cols, rows(&[(3, 30), (1, 99)]), &OnDuplicate::Fail).await.is_err());
    assert_eq!(all().await, before, "a refused batch leaves nothing behind");

    t.d.bulk_insert_text(&ent, &cols, rows(&[(1, 99), (3, 30)]), &OnDuplicate::Skip).await.unwrap();
    let r = all().await;
    assert_eq!((r.len(), &r[0]), (3, &before[0]));
    // Skipping duplicates must not hide values the column cannot hold.
    if t.ns.schema.is_some() || t.ns.database.is_some() {
        let bad = vec![vec![Some("4".into()), Some("not a number".into())]];
        assert!(t.d.bulk_insert_text(&ent, &cols, bad, &OnDuplicate::Skip).await.is_err());
    }

    let key = OnDuplicate::Update(vec!["id".into()]);
    t.d.bulk_insert_text(&ent, &cols, rows(&[(1, 5), (4, 40), (1, 11)]), &key).await.unwrap();
    let r = all().await;
    assert_eq!(r.len(), 4);
    assert!(r[0].contains("11") && r[0].contains("old"), "last row wins, other columns stay: {}", r[0]);
}

#[tokio::test]
async fn sqlite_import_modes() {
    let t = sqlite("import").await;
    imports(&t).await;
    let ent = EntityPath { namespace: t.ns.clone(), name: "imp".into() };
    let only_n = ["n".to_string()];
    let row = vec![vec![Some("1".to_string())]];
    let e = t.d.bulk_insert_text(&ent, &only_n, row, &OnDuplicate::Update(vec!["id".into()])).await.unwrap_err();
    assert!(e.to_string().contains("'id'"), "{e}");
}

#[tokio::test]
#[ignore = "needs a throwaway MySQL/MariaDB server"]
async fn mysql_objects_keep_their_session_settings_and_survive_a_failed_save() {
    let t = mysql().await;
    let db = "dbc_object_test";
    let ns = NamespacePath { database: Some(db.into()), schema: None };
    t.d.apply_ddl(vec![format!("DROP DATABASE IF EXISTS {db}"), format!("CREATE DATABASE {db}")]).await.unwrap();
    let session = |mode: Option<&str>| ProgramSession { sql_mode: mode.map(Into::into), time_zone: None };
    let t = T::new(t.d.clone(), ns.clone());
    // The app must not change what `||` means.
    assert_eq!(t.sql("SELECT 0 || 1").await[0][0], DbValue::Int(1));

    let old = "CREATE FUNCTION f() RETURNS INT DETERMINISTIC RETURN 1";
    t.d.save_object(&ns, session(Some("ANSI_QUOTES")), vec![old.into()], None).await.unwrap();
    let mode = "SELECT CAST(SQL_MODE AS CHAR) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()";
    assert_eq!(t.sql(mode).await, [[DbValue::Text("ANSI_QUOTES".into())]]);
    // Does not leak into the pool.
    assert_ne!(t.sql("SELECT @@SESSION.sql_mode").await[0][0], DbValue::Text("ANSI_QUOTES".into()));

    let bad = vec!["DROP FUNCTION f".to_string(), "CREATE FUNCTION f() RETURNS INT DETERMINISTIC RETURN (".to_string()];
    let e = t.d.save_object(&ns, session(None), bad, Some(old.into())).await.unwrap_err().to_string();
    assert!(e.contains("put back"), "{e}");
    assert_eq!(t.sql("SELECT f()").await[0][0], DbValue::Int(1));

    let ev = "CREATE EVENT e ON SCHEDULE EVERY 1 DAY STARTS '2035-01-01 05:00:00' DO SELECT 1";
    let zone = ProgramSession { sql_mode: None, time_zone: Some("+09:00".into()) };
    t.d.save_object(&ns, zone, vec![ev.into()], None).await.unwrap();
    let read = "SELECT TIME_ZONE, CAST(STARTS AS CHAR) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE()";
    assert_eq!(
        t.sql(read).await,
        [[DbValue::Text("+09:00".into()), DbValue::Text("2035-01-01 05:00:00".into())]]
    );
    t.d.apply_ddl(vec![format!("DROP DATABASE {db}")]).await.unwrap();
}

/// Statements the UI builds for *Copy table* and *Maintain*.
#[tokio::test]
#[ignore = "needs a throwaway PostgreSQL server"]
async fn postgres_copied_rows_move_the_sequence_and_maintenance_runs() {
    let t = postgres().await;
    let s = "dbc_copy_test";
    t.sql(&format!("DROP SCHEMA IF EXISTS {s} CASCADE")).await;
    t.sql(&format!("CREATE SCHEMA {s}")).await;
    for name in ["src", "Copy 2"] {
        t.sql(&format!("CREATE TABLE {s}.\"{name}\" (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, a text)")).await;
    }
    t.sql(&format!("INSERT INTO {s}.src (id, a) VALUES (5, 'x'), (40, 'y')")).await;
    let copy = format!("\"{s}\".\"Copy 2\"");
    let setval = format!(
        "SELECT setval(pg_get_serial_sequence('{copy}', 'id'), max(\"id\")) FROM {copy} HAVING max(\"id\") IS NOT NULL"
    );
    assert!(t.sql(&setval).await.is_empty()); // nothing copied: the sequence stays
    t.sql(&format!("INSERT INTO {copy} (\"id\", \"a\") SELECT \"id\", \"a\" FROM \"{s}\".\"src\" WHERE id > 9")).await;
    t.sql(&setval).await;
    let id = t.sql(&format!("INSERT INTO {copy} (a) VALUES ('z') RETURNING id")).await;
    assert_eq!(id, [[DbValue::Int(41)]]);
    for op in ["VACUUM", "VACUUM ANALYZE", "ANALYZE", "REINDEX TABLE"] {
        t.sql(&format!("{op} {copy}")).await;
    }
    t.sql(&format!("DROP SCHEMA {s} CASCADE")).await;
}

/// A script that goes on after errors: what works is done, what fails is
/// listed, and a stop still ends it.
async fn goes_on(t: &T, sleep: &str) {
    let run = |text: &str, stop_on_error| {
        let opts = ExecOpts { namespace: Some(t.ns.clone()), stop_on_error, ..Default::default() };
        t.d.execute(QueryInput::Sql { text: text.into() }, opts, &t.s)
    };
    t.sql("CREATE TABLE go_on (id INT PRIMARY KEY)").await;
    let script = "INSERT INTO go_on VALUES (1); SELECT * FROM nope; INSERT INTO go_on VALUES (1);
        SELECT 7; INSERT INTO go_on VALUES (2); SELECT id FROM go_on ORDER BY id";
    let r = run(script, false).await.unwrap();
    assert_eq!(r.errors.iter().map(|e| e.index).collect::<Vec<_>>(), [2, 3]);
    assert_eq!(r.errors[0].statement, "SELECT * FROM nope");
    assert_eq!((r.rows.len(), r.prior_results.len()), (2, 1));

    // The last statement fails, with and without rows to return.
    for last in ["SELECT * FROM nope", "INSERT INTO go_on VALUES (1)"] {
        let r = run(&format!("SELECT 7; {last}"), false).await.unwrap();
        assert_eq!(r.errors.iter().map(|e| e.index).collect::<Vec<_>>(), [2], "{last}");
        assert_eq!((r.columns.len(), r.prior_results.len()), (0, 1));
    }

    // One statement alone, or the default: the error itself.
    assert!(run("SELECT * FROM nope", false).await.is_err());
    assert!(run(script, true).await.is_err());

    if !sleep.is_empty() {
        cancels_going_on(t, &format!("{sleep}; INSERT INTO go_on VALUES (9)")).await;
        assert_eq!(t.sql("SELECT id FROM go_on WHERE id = 9").await.len(), 0);
    }
}

async fn cancels_going_on(t: &T, sql: &str) {
    let token = t.s.start_query("q");
    let opts = ExecOpts {
        namespace: Some(t.ns.clone()),
        token: Some(token.clone()),
        stop_on_error: false,
        ..Default::default()
    };
    let (res, _) = tokio::join!(t.d.execute(QueryInput::Sql { text: sql.into() }, opts, &t.s), async {
        tokio::time::sleep(Duration::from_millis(400)).await;
        token.cancel();
        if let Some(CancelTarget::Backend(id)) = token.target() {
            t.d.cancel_backend(id).await.unwrap();
        }
    });
    assert!(matches!(res, Err(AppError::Cancelled)), "{res:?}");
}

/// The statements `src/lib/dropObjects.ts` writes, on tables that refer to
/// each other. `q` is the namespace prefix.
async fn drops_and_empties(t: &T, empty: &[&str], drop: &[&str]) {
    let own = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    t.sql("CREATE TABLE parent (id INT PRIMARY KEY)").await;
    t.sql("CREATE TABLE child (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES parent (id))").await;
    t.sql("INSERT INTO parent VALUES (1); INSERT INTO child VALUES (1, 1)").await;
    t.d.apply_ddl(own(empty)).await.unwrap();
    assert_eq!(t.sql("SELECT id FROM parent UNION ALL SELECT id FROM child").await.len(), 0);
    t.d.apply_ddl(own(drop)).await.unwrap();
    let left = t.d.entities(&t.ns).await.unwrap();
    assert!(left.iter().all(|e| e.name != "parent" && e.name != "child"), "{left:?}");
}

#[tokio::test]
async fn sqlite_script_goes_on_and_tables_are_dropped() {
    let t = sqlite("go_on").await;
    goes_on(&t, "").await;
    let around = |a: &'static str, b: &'static str| ["PRAGMA foreign_keys = off", "BEGIN", a, b, "COMMIT", "PRAGMA foreign_keys = on"];
    drops_and_empties(
        &t,
        &around("DELETE FROM \"parent\"", "DELETE FROM \"child\""),
        &around("DROP TABLE \"parent\"", "DROP TABLE \"child\""),
    )
    .await;
    for _ in 0..4 {
        assert_eq!(t.sql("PRAGMA foreign_keys").await[0][0], DbValue::Int(1));
    }
}

#[tokio::test]
#[ignore = "needs a throwaway server: DBC_TEST_MYSQL_PORT"]
async fn mysql_script_goes_on_and_tables_are_dropped() {
    let t = mysql().await;
    goes_on(&t, "SELECT SLEEP(10)").await;
    drops_and_empties(
        &t,
        &[
            "SET foreign_key_checks = 0",
            "TRUNCATE TABLE `dbc_ddl_test`.`parent`",
            "TRUNCATE TABLE `dbc_ddl_test`.`child`",
        ],
        &["SET foreign_key_checks = 0", "DROP TABLE `dbc_ddl_test`.`parent`, `dbc_ddl_test`.`child`"],
    )
    .await;
    for _ in 0..4 {
        assert_eq!(t.sql("SELECT @@foreign_key_checks = 1").await[0][0], DbValue::Int(1));
    }
    t.sql("CREATE TABLE d (id INT)").await;
    for (kind, create) in [
        ("VIEW", "CREATE VIEW x AS SELECT 1"),
        ("PROCEDURE", "CREATE PROCEDURE x() SELECT 1"),
        ("FUNCTION", "CREATE FUNCTION x() RETURNS INT DETERMINISTIC RETURN 1"),
        ("TRIGGER", "CREATE TRIGGER x BEFORE INSERT ON d FOR EACH ROW SET NEW.id = 1"),
        ("EVENT", "CREATE EVENT x ON SCHEDULE EVERY 1 DAY DO SELECT 1"),
    ] {
        t.d.apply_ddl(vec![format!("USE `{DB}`"), create.into()]).await.unwrap();
        t.d.apply_ddl(vec![format!("DROP {kind} `{DB}`.`x`")]).await.unwrap_or_else(|e| panic!("{kind}: {e}"));
    }
}

#[tokio::test]
#[ignore = "needs a throwaway server: DBC_TEST_PG_PORT"]
async fn postgres_script_goes_on_and_objects_are_dropped() {
    let mut t = postgres().await;
    t.sql(&format!("DROP SCHEMA IF EXISTS {DB} CASCADE; CREATE SCHEMA {DB}")).await;
    t.ns = NamespacePath { schema: Some(DB.into()), ..Default::default() };
    goes_on(&t, "SELECT pg_sleep(10)").await;
    drops_and_empties(
        &t,
        &["TRUNCATE TABLE \"dbc_ddl_test\".\"parent\", \"dbc_ddl_test\".\"child\""],
        &["DROP TABLE \"dbc_ddl_test\".\"parent\", \"dbc_ddl_test\".\"child\""],
    )
    .await;
    t.sql("CREATE TABLE \"D t\" (id INT)").await;
    t.sql("CREATE FUNCTION \"F x\"(a INT, b TEXT DEFAULT 'z') RETURNS INT LANGUAGE sql AS 'SELECT 1'").await;
    t.sql("CREATE FUNCTION \"F x\"(VARIADIC a INT[]) RETURNS INT LANGUAGE sql AS 'SELECT 1'").await;
    t.sql("CREATE PROCEDURE pr(INOUT a INT) LANGUAGE sql AS 'SELECT 1'").await;
    t.sql("CREATE FUNCTION trg() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'").await;
    t.sql("CREATE TRIGGER tr BEFORE INSERT ON \"D t\" FOR EACH ROW EXECUTE FUNCTION trg()").await;
    // The same lookups as dropTargetsSql.
    let routines = |name: &str, kind: &str| {
        format!(
            "SELECT format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) \
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace \
             WHERE n.nspname = '{DB}' AND p.proname = '{name}' AND p.prokind = '{kind}' ORDER BY 1"
        )
    };
    let trigger = format!(
        "SELECT format('%I ON %I.%I', t.tgname, n.nspname, c.relname) \
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = '{DB}' AND t.tgname = 'tr' AND NOT t.tgisinternal ORDER BY 1"
    );
    for (kind, lookup, count) in [
        ("TRIGGER", trigger, 1),
        ("PROCEDURE", routines("pr", "p"), 1),
        ("FUNCTION", routines("F x", "f"), 2),
    ] {
        let found = t.sql(&lookup).await;
        assert_eq!(found.len(), count, "{kind}");
        for row in found {
            let DbValue::Text(target) = &row[0] else { panic!("{row:?}") };
            t.d.apply_ddl(vec![format!("DROP {kind} {target}")]).await.unwrap_or_else(|e| panic!("{target}: {e}"));
        }
        assert_eq!(t.sql(&lookup).await.len(), 0);
    }
}

/// Servers disagree on whether CONNECTION_ID() and the sizes in
/// information_schema are signed. The token makes the driver ask for the id,
/// as every query from the window does.
#[tokio::test]
#[ignore = "needs a throwaway server: DBC_TEST_MYSQL_PORT"]
async fn mysql_everyday_reads_work_on_any_version() {
    let mut t = mysql().await;
    let ns = std::mem::take(&mut t.ns);
    t.sql(&format!("CREATE DATABASE IF NOT EXISTS {DB}; DROP TABLE IF EXISTS {DB}.r2, {DB}.r")).await;
    t.ns = ns;
    t.sql("CREATE TABLE r (id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(20)); INSERT INTO r (name) VALUES ('a'), ('b')").await;
    let opts = ExecOpts { namespace: Some(t.ns.clone()), token: Some(t.s.start_query("read")), ..Default::default() };
    let r = t.d.execute(QueryInput::Sql { text: "SELECT * FROM r ORDER BY id".into() }, opts, &t.s).await.unwrap();
    assert_eq!(r.rows.len(), 2);

    let info = t.d.table_info(&EntityPath { namespace: t.ns.clone(), name: "r".into() }).await.unwrap();
    for key in ["rows_estimate", "data_length", "index_length", "auto_increment"] {
        assert!(info[key].is_i64(), "{key}: {info}");
    }
    // MySQL 8 sends these names as binary.
    let found = t.d.entities(&t.ns).await.unwrap();
    assert!(found.iter().any(|e| e.name == "r" && e.kind == "table"));
    t.sql("CREATE TABLE r2 (id INT NOT NULL, up INT, KEY k (id), CONSTRAINT r_fk FOREIGN KEY (up) REFERENCES r (id)) ENGINE=InnoDB").await;
    let m = t.d.describe(&EntityPath { namespace: t.ns.clone(), name: "r2".into() }).await.unwrap();
    assert!(m.columns[0].name == "id" && !m.columns[0].nullable && m.columns[1].nullable, "{m:?}");
    assert_eq!(m.foreign_keys[0].ref_table, "r");
    assert!(m.indexes.iter().any(|i| i.name == "k" && !i.unique));
    assert!(t.d.namespaces().await.unwrap().iter().any(|n| n.name == DB));
    assert!(!t.d.user_grants("'root'@'localhost'").await.unwrap().is_empty());
    assert!(!t.d.process_list().await.unwrap().rows.is_empty());
    assert!(!t.d.server_info().await.unwrap().rows.is_empty());
    assert!(!t.d.list_users().await.unwrap().rows.is_empty());
}
