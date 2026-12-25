use async_trait::async_trait;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions, SqliteRow};
use sqlx::{Row, Sqlite, SqlitePool, TypeInfo, ValueRef};

use crate::core::driver::{Capabilities, Connection, ScriptOutcome};
use crate::core::query::{
    OnDuplicate,
    AppliedChanges, ColumnInfo, DdlPlan, Entity, EntityMeta, EntityPath, ExecOpts, FkInfo,
    IndexInfo, Namespace, NamespacePath, QueryInput, QueryResult, RowChange, TableDef,
};
use crate::core::session::SessionRegistry;
use crate::core::transaction::{TxAction, TxPool, TxState};
use crate::core::value::DbValue;
use crate::error::AppError;

use super::ddl_gen::{sqlite_alter, sqlite_create};
use super::ddl_parse::{parse_create_table, parse_sqlite_index};
use super::sql_common::{
    on_duplicate_sql,
    bulk_rows_per_statement, multi_insert_sql,
    build_row_change_sql, build_select_cell, complete_bytes, Dialect,
    MAX_CELL_BYTES,
};
use super::sql_exec::{apply_session_setup, preflight_session_setup, run_script, run_statements_isolated};

pub struct SqliteDriver {
    pool: SqlitePool,
    txs: TxPool<Sqlite>,
}

impl SqliteDriver {
    pub async fn connect(path: &str) -> Result<Self, AppError> {
        Self::connect_with_setup(path, crate::core::admin::SessionSetup::default()).await
    }

    /// `setup` runs on every new pooled connection: ATTACH is per connection
    /// in SQLite, so attached databases must be re-attached on each one.
    pub async fn connect_with_setup(
        path: &str,
        setup: crate::core::admin::SessionSetup,
    ) -> Result<Self, AppError> {
        let read_only = crate::core::sql_guard::read_only_statement("sqlite")
            .is_some_and(|s| setup.statements.iter().any(|x| x == s));
        let opts = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(!read_only)
            .foreign_keys(true);
        preflight_session_setup::<Sqlite>(&opts, &setup).await?;
        let pool = SqlitePoolOptions::new()
            .max_connections(4)
            .after_connect({
                let setup = std::sync::Arc::new(setup);
                move |conn, _meta| {
                    let setup = setup.clone();
                    Box::pin(async move { apply_session_setup::<Sqlite>(conn, &setup).await })
                }
            })
            .connect_with(opts)
            .await
            .map_err(|e| AppError::Driver(e.to_string()))?;
        Ok(Self { pool, txs: TxPool::new(Dialect::Sqlite) })
    }

    fn q(ident: &str) -> String {
        Dialect::Sqlite.quote_ident(ident)
    }

    /// The attached schema an entity lives in, or None for `main`.
    fn schema_of(ns: &NamespacePath) -> Option<&str> {
        ns.database.as_deref().filter(|d| !d.is_empty() && !d.eq_ignore_ascii_case("main"))
    }

    /// `"t"` in main, `"aux"."t"` in an attached database.
    fn qualified(entity: &EntityPath) -> String {
        match Self::schema_of(&entity.namespace) {
            Some(s) => format!("{}.{}", Self::q(s), Self::q(&entity.name)),
            None => Self::q(&entity.name),
        }
    }

    /// The catalog table of a schema.
    fn master(ns: &NamespacePath) -> String {
        match Self::schema_of(ns) {
            Some(s) => format!("{}.sqlite_master", Self::q(s)),
            None => "sqlite_master".into(),
        }
    }

    /// `PRAGMA [schema.]name('arg')`.
    fn pragma(ns: &NamespacePath, name: &str, arg: &str) -> String {
        let arg = arg.replace('\'', "''");
        match Self::schema_of(ns) {
            Some(s) => format!("PRAGMA {}.{name}('{arg}')", Self::q(s)),
            None => format!("PRAGMA {name}('{arg}')"),
        }
    }
}

/// SQLite stores only NULL/INTEGER/REAL/TEXT/BLOB; the value-level type info
/// reports the actual storage class of each cell (type affinity means a
/// column can hold anything).
fn decode_row(row: &SqliteRow) -> Result<Vec<DbValue>, AppError> {
    let mut out = Vec::with_capacity(row.columns().len());
    for i in 0..row.columns().len() {
        let raw = row.try_get_raw(i).map_err(|e| AppError::Query(e.to_string()))?;
        if raw.is_null() {
            out.push(DbValue::Null);
            continue;
        }
        let storage = raw.type_info().name().to_uppercase();
        let v = match storage.as_str() {
            "INTEGER" | "INT" | "INT8" | "BIGINT" => {
                row.try_get::<i64, _>(i).map(DbValue::Int).ok()
            }
            "BOOLEAN" | "BOOL" => row.try_get::<bool, _>(i).map(DbValue::Bool).ok(),
            "REAL" | "FLOAT" | "DOUBLE" => row.try_get::<f64, _>(i).map(DbValue::Float).ok(),
            "TEXT" | "DATETIME" | "DATE" | "TIME" | "NUMERIC" => {
                row.try_get::<String, _>(i).map(DbValue::text).ok()
            }
            "BLOB" => row.try_get::<Vec<u8>, _>(i).map(|b| DbValue::bytes(&b)).ok(),
            _ => None,
        };
        // Affinity fallback chain — never let an odd cell kill the whole row.
        let v = v
            .or_else(|| row.try_get::<i64, _>(i).map(DbValue::Int).ok())
            .or_else(|| row.try_get::<f64, _>(i).map(DbValue::Float).ok())
            .or_else(|| row.try_get::<String, _>(i).map(DbValue::text).ok())
            .or_else(|| row.try_get::<Vec<u8>, _>(i).map(|b| DbValue::bytes(&b)).ok())
            .unwrap_or(DbValue::Null);
        out.push(v);
    }
    Ok(out)
}

fn affected(r: &sqlx::sqlite::SqliteQueryResult) -> u64 {
    r.rows_affected()
}

/// Full-fidelity single-cell decode — NO preview truncation (capped at
/// `MAX_CELL_BYTES` so a rogue blob cannot blow up IPC).
fn decode_cell_full(row: &SqliteRow) -> Result<DbValue, AppError> {
    use base64::Engine;
    let raw = row.try_get_raw(0).map_err(|e| AppError::Query(e.to_string()))?;
    if raw.is_null() {
        return Ok(DbValue::Null);
    }
    if let Ok(s) = row.try_get::<String, _>(0) {
        if s.len() > MAX_CELL_BYTES {
            return Err(AppError::Query("value larger than 50MB — export it instead".into()));
        }
        return Ok(DbValue::Text(s));
    }
    if let Ok(b) = row.try_get::<Vec<u8>, _>(0) {
        if b.len() > MAX_CELL_BYTES {
            return Err(AppError::Query("value larger than 50MB — export it instead".into()));
        }
        let len = b.len();
        return Ok(DbValue::Bytes {
            base64: base64::engine::general_purpose::STANDARD.encode(&b),
            len,
        });
    }
    if let Ok(i) = row.try_get::<i64, _>(0) {
        return Ok(DbValue::Int(i));
    }
    if let Ok(f) = row.try_get::<f64, _>(0) {
        return Ok(DbValue::Float(f));
    }
    Ok(DbValue::Null)
}

type SqliteQuery<'q> = sqlx::query::Query<'q, Sqlite, sqlx::sqlite::SqliteArguments<'q>>;

fn bind_value(q: SqliteQuery<'_>, v: DbValue) -> SqliteQuery<'_> {
    match v {
        DbValue::Null => q.bind(None::<String>),
        DbValue::Bool(b) => q.bind(b),
        DbValue::Int(i) => q.bind(i),
        DbValue::UInt(u) => q.bind(u as i64),
        DbValue::Float(f) => q.bind(f),
        DbValue::Decimal(s) | DbValue::Text(s) | DbValue::DateTime(s) | DbValue::ObjectId(s) => {
            q.bind(s)
        }
        DbValue::Json(j) => q.bind(j.to_string()),
        // Clipped bytes are rejected upstream by build_row_change_sql.
        v @ DbValue::Bytes { .. } => q.bind(complete_bytes(&v).ok().flatten().unwrap_or_default()),
        DbValue::TextPreview(..) => q.bind(None::<String>),
    }
}

#[async_trait]
impl Connection for SqliteDriver {
    fn capabilities(&self) -> Capabilities {
        Capabilities { sql: true, edit_rows: true, ddl: true, erd: true, ..Default::default() }
    }

    async fn ping(&self) -> Result<(), AppError> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }

    /// `main` plus every attached database (the `temp` schema is left out).
    async fn namespaces(&self) -> Result<Vec<Namespace>, AppError> {
        let rows = sqlx::query("PRAGMA database_list").fetch_all(&self.pool).await?;
        let mut out: Vec<Namespace> = rows
            .iter()
            .map(|r| r.get::<String, _>("name"))
            .filter(|n| !n.eq_ignore_ascii_case("temp"))
            .map(|name| Namespace { name, kind: "database".into(), children: None })
            .collect();
        if out.is_empty() {
            out.push(Namespace { name: "main".into(), kind: "database".into(), children: None });
        }
        Ok(out)
    }

    async fn entities(&self, ns: &NamespacePath) -> Result<Vec<Entity>, AppError> {
        let rows = sqlx::query(&format!(
            "SELECT name, type FROM {} \
             WHERE type IN ('table','view','trigger') AND name NOT LIKE 'sqlite_%' \
             ORDER BY type, name",
            Self::master(ns)
        ))
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .iter()
            .map(|r| Entity {
                name: r.get::<String, _>(0),
                kind: r.get::<String, _>(1),
                info: None,
            })
            .collect())
    }

    async fn describe(&self, entity: &EntityPath) -> Result<EntityMeta, AppError> {
        let ns = &entity.namespace;
        let cols = sqlx::query(&Self::pragma(ns, "table_info", &entity.name))
            .fetch_all(&self.pool)
            .await?;
        let columns: Vec<ColumnInfo> = cols
            .iter()
            .map(|r| ColumnInfo {
                name: r.get::<String, _>("name"),
                data_type: r.get::<String, _>("type"),
                nullable: r.get::<i64, _>("notnull") == 0,
                default: r.get::<Option<String>, _>("dflt_value"),
                is_pk: r.get::<i64, _>("pk") > 0,
                extra: None,
                enum_values: None,
            })
            .collect();

        let mut indexes = Vec::new();
        let idx_rows = sqlx::query(&Self::pragma(ns, "index_list", &entity.name))
            .fetch_all(&self.pool)
            .await?;
        for ir in &idx_rows {
            let iname: String = ir.get("name");
            let unique: i64 = ir.get("unique");
            let cols = sqlx::query(&Self::pragma(ns, "index_info", &iname))
                .fetch_all(&self.pool)
                .await?;
            indexes.push(IndexInfo {
                name: iname,
                columns: cols.iter().filter_map(|c| c.get::<Option<String>, _>("name")).collect(),
                unique: unique == 1,
            });
        }

        let fk_rows = sqlx::query(&Self::pragma(ns, "foreign_key_list", &entity.name))
            .fetch_all(&self.pool)
            .await?;
        let mut fk_map: std::collections::BTreeMap<i64, FkInfo> = Default::default();
        for fr in &fk_rows {
            let id: i64 = fr.get("id");
            let entry = fk_map.entry(id).or_insert_with(|| FkInfo {
                name: format!("fk_{id}"),
                columns: vec![],
                ref_table: fr.get::<String, _>("table"),
                ref_columns: vec![],
                ref_schema: None,
            });
            entry.columns.push(fr.get::<String, _>("from"));
            if let Some(to) = fr.get::<Option<String>, _>("to") {
                entry.ref_columns.push(to);
            }
        }

        // Editing fallback: rowid works when there is no explicit PK and the
        // table is not WITHOUT ROWID.
        let has_pk = columns.iter().any(|c| c.is_pk);
        let sql_row = sqlx::query(&format!(
            "SELECT sql FROM {} WHERE name = ?1 AND type='table'",
            Self::master(ns)
        ))
            .bind(&entity.name)
            .fetch_optional(&self.pool)
            .await?;
        let without_rowid = sql_row
            .and_then(|r| r.get::<Option<String>, _>(0))
            .map(|s| s.to_uppercase().contains("WITHOUT ROWID"))
            .unwrap_or(false);
        let info = (!has_pk && !without_rowid)
            .then(|| serde_json::json!({ "row_key": "rowid" }));

        Ok(EntityMeta { columns, indexes, foreign_keys: fk_map.into_values().collect(), info })
    }

    async fn table_def(&self, entity: &EntityPath) -> Result<TableDef, AppError> {
        let ns = &entity.namespace;
        let master = Self::master(ns);
        let sql: String =
            sqlx::query_scalar(&format!("SELECT sql FROM {master} WHERE type = 'table' AND name = ?1"))
                .bind(&entity.name)
                .fetch_optional(&self.pool)
                .await?
                .ok_or_else(|| AppError::Query(format!("no table '{}'", entity.name)))?;

        // The PRAGMA is the authority on what the columns are; when the text
        // was read differently, say so rather than work from a wrong model.
        let names: Vec<String> = sqlx::query(&Self::pragma(ns, "table_xinfo", &entity.name))
            .fetch_all(&self.pool)
            .await?
            .iter()
            .filter(|r| r.get::<i64, _>("hidden") != 1)
            .map(|r| r.get("name"))
            .collect();
        let mut def = match parse_create_table(&sql, Dialect::Sqlite) {
            Some(d) if d.columns.iter().map(|c| &c.name).eq(names.iter()) => d,
            _ => {
                let mut d = crate::core::query::table_def_from_meta(&entity.name, &self.describe(entity).await?);
                d.indexes.clear();
                d.warnings.push("a definition this app cannot read".into());
                d
            }
        };
        def.name = entity.name.clone();

        let objects = sqlx::query(&format!(
            "SELECT type, sql FROM {master} \
             WHERE lower(tbl_name) = lower(?1) AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY rowid"
        ))
        .bind(&entity.name)
        .fetch_all(&self.pool)
        .await?;
        for r in &objects {
            let text: String = r.get(1);
            if r.get::<String, _>(0) == "trigger" {
                def.triggers.push(text);
            } else {
                match parse_sqlite_index(&text) {
                    Some(ix) => def.indexes.push(ix),
                    None => def.warnings.push(text),
                }
            }
        }
        Ok(def)
    }

    async fn execute(
        &self,
        q: QueryInput,
        opts: ExecOpts,
        sessions: &SessionRegistry,
    ) -> Result<QueryResult, AppError> {
        match q {
            QueryInput::Sql { text } => {
                run_script(
                    &self.pool,
                    &self.txs,
                    Dialect::Sqlite,
                    &text,
                    &opts,
                    sessions,
                    None,
                    decode_row,
                    affected,
                )
                .await
            }
            _ => Err(AppError::Unsupported("only SQL on SQLite".into())),
        }
    }

    async fn transaction(
        &self,
        id: &str,
        action: TxAction,
        sessions: &SessionRegistry,
    ) -> Result<TxState, AppError> {
        self.txs.act(id, action, sessions).await
    }

    async fn apply_row_changes(
        &self,
        entity: &EntityPath,
        changes: Vec<RowChange>,
        dry_run: bool,
    ) -> Result<AppliedChanges, AppError> {
        let table = Self::qualified(entity);
        let mut built = Vec::with_capacity(changes.len());
        for ch in &changes {
            built.push(build_row_change_sql(Dialect::Sqlite, &table, ch)?);
        }
        let statements: Vec<String> = built.iter().map(|(_, _, p)| p.clone()).collect();
        if dry_run {
            return Ok(AppliedChanges { statements, affected: 0 });
        }
        let mut tx = self.pool.begin().await?;
        let mut total = 0u64;
        for (sql, binds, _) in built {
            let mut q = sqlx::query(&sql);
            for v in binds {
                q = bind_value(q, v);
            }
            total += q.execute(&mut *tx).await?.rows_affected();
        }
        tx.commit().await?;
        Ok(AppliedChanges { statements, affected: total })
    }

    async fn read_cell(
        &self,
        entity: &EntityPath,
        column: &str,
        pk: std::collections::BTreeMap<String, DbValue>,
    ) -> Result<DbValue, AppError> {
        let table = Self::qualified(entity);
        let (sql, binds, _) = build_select_cell(Dialect::Sqlite, &table, column, &pk)?;
        let mut q = sqlx::query(&sql);
        for v in binds {
            q = bind_value(q, v);
        }
        let row = q
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| AppError::Query("row not found".into()))?;
        decode_cell_full(&row)
    }

    async fn object_definition(&self, entity: &EntityPath, _kind: &str) -> Result<String, AppError> {
        let sql: Option<String> =
            sqlx::query_scalar(&format!("SELECT sql FROM {} WHERE name = ?1", Self::master(&entity.namespace)))
            .bind(&entity.name)
            .fetch_optional(&self.pool)
            .await?;
        sql.ok_or_else(|| AppError::Query(format!("no definition for '{}'", entity.name)))
    }

    async fn table_info(&self, entity: &EntityPath) -> Result<serde_json::Value, AppError> {
        let count: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {}", Self::qualified(entity)))
            .fetch_one(&self.pool)
            .await?;
        Ok(serde_json::json!({ "rows": count, "note": "exact count" }))
    }

    async fn table_ops(
        &self,
        entity: &EntityPath,
        op: &str,
        arg: &str,
    ) -> Result<Vec<String>, AppError> {
        let t = Self::qualified(entity);
        // A copy lands next to its source, in the same (attached) schema.
        let copy = Self::qualified(&EntityPath { namespace: entity.namespace.clone(), name: arg.to_string() });
        Ok(match op {
            // The new name is never qualified: SQLite keeps the table in its schema.
            "rename" => vec![format!("ALTER TABLE {t} RENAME TO {}", Self::q(arg))],
            // SQLite has no TRUNCATE.
            "truncate" => vec![format!("DELETE FROM {t}")],
            "drop" => vec![format!("DROP TABLE {t}")],
            // SELECT-into copies data only (no PK/index/FK).
            "duplicate" => vec![format!("CREATE TABLE {copy} AS SELECT * FROM {t}")],
            other => return Err(AppError::Unsupported(format!("table op '{other}'"))),
        })
    }

    async fn generate_ddl(&self, plan: &DdlPlan) -> Result<Vec<String>, AppError> {
        match plan {
            DdlPlan::Create { namespace, table } => sqlite_create(Self::schema_of(namespace), table),
            DdlPlan::Drop { namespace, name } => Ok(vec![format!(
                "DROP TABLE {}",
                Self::qualified(&EntityPath { namespace: namespace.clone(), name: name.clone() })
            )]),
            DdlPlan::Alter { namespace, .. } if Self::schema_of(namespace).is_some() => Err(AppError::Unsupported(
                "altering a table of an attached database in the designer (use SQL instead)".into(),
            )),
            DdlPlan::Alter { from, to, .. } => sqlite_alter(from, to),
        }
    }

    async fn apply_ddl(&self, statements: Vec<String>) -> Result<(), AppError> {
        use sqlx::Executor;
        let mut conn = self.pool.acquire().await?;
        for stmt in &statements {
            if let Err(e) = (&mut *conn).execute(stmt.as_str()).await {
                // A rebuild switches these off for its connection; undo that
                // too, or the pool would hand out one that ignores foreign keys.
                for undo in ["ROLLBACK", "PRAGMA legacy_alter_table=off", "PRAGMA foreign_keys=on"] {
                    let _ = (&mut *conn).execute(undo).await;
                }
                return Err(e.into());
            }
        }
        Ok(())
    }

    async fn run_statements(
        &self,
        statements: Vec<String>,
        stop_on_error: bool,
        progress: &(dyn Fn(u64) + Send + Sync),
    ) -> Result<ScriptOutcome, AppError> {
        run_statements_isolated(&self.pool, &statements, stop_on_error, progress).await
    }

    async fn bulk_insert_text(
        &self,
        entity: &EntityPath,
        columns: &[String],
        rows: Vec<Vec<Option<String>>>,
        on_dup: &OnDuplicate,
    ) -> Result<u64, AppError> {
        let tail = on_duplicate_sql(Dialect::Sqlite, columns, on_dup)?;
        let table = Self::qualified(entity);
        let per = bulk_rows_per_statement(columns.len(), 32_766);
        let mut tx = self.pool.begin().await?;
        let mut total = 0u64;
        for chunk in rows.chunks(per) {
            let sql = multi_insert_sql(Dialect::Sqlite, &table, columns, chunk.len()) + &tail;
            let mut q = sqlx::query(&sql);
            for row in chunk {
                for i in 0..columns.len() {
                    q = q.bind(row.get(i).cloned().flatten());
                }
            }
            total += q.execute(&mut *tx).await?.rows_affected();
        }
        tx.commit().await?;
        Ok(if *on_dup == OnDuplicate::Fail { total } else { rows.len() as u64 })
    }

    async fn close(&self) {
        self.txs.clear();
        self.pool.close().await;
    }
}
