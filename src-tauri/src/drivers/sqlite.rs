use async_trait::async_trait;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions, SqliteRow};
use sqlx::{Row, Sqlite, SqlitePool, TypeInfo, ValueRef};

use crate::core::driver::{Capabilities, Connection, ScriptOutcome};
use crate::core::query::{
    AppliedChanges, ColumnInfo, DdlPlan, Entity, EntityMeta, EntityPath, ExecOpts, FkInfo,
    IndexInfo, Namespace, NamespacePath, QueryInput, QueryResult, RowChange, TableDef,
};
use crate::core::session::SessionRegistry;
use crate::core::value::DbValue;
use crate::error::AppError;

use super::sql_common::{
    bulk_rows_per_statement, multi_insert_sql,
    build_row_change_sql, build_select_cell, complete_bytes, create_table_sql, Dialect,
    MAX_CELL_BYTES,
};
use super::sql_exec::{apply_session_setup, preflight_session_setup, run_script, run_statements_isolated};

pub struct SqliteDriver {
    pool: SqlitePool,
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
        let opts = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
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
        Ok(Self { pool })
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
            DdlPlan::Create { namespace, table } => {
                let target = Self::qualified(&EntityPath { namespace: namespace.clone(), name: table.name.clone() });
                let mut stmts = create_table_sql(Dialect::Sqlite, &target, table);
                if let Some(s) = Self::schema_of(namespace) {
                    // SQLite: an index names its schema; its table stays unqualified.
                    for (st, ix) in stmts.iter_mut().skip(1).zip(&table.indexes) {
                        let cols = ix.columns.iter().map(|c| Self::q(c)).collect::<Vec<_>>().join(", ");
                        *st = format!(
                            "CREATE {}INDEX {}.{} ON {} ({cols})",
                            if ix.unique { "UNIQUE " } else { "" },
                            Self::q(s),
                            Self::q(&ix.name),
                            Self::q(&table.name)
                        );
                    }
                }
                Ok(stmts)
            }
            DdlPlan::Drop { namespace, name } => Ok(vec![format!(
                "DROP TABLE {}",
                Self::qualified(&EntityPath { namespace: namespace.clone(), name: name.clone() })
            )]),
            DdlPlan::Alter { namespace, .. } if Self::schema_of(namespace).is_some() => Err(AppError::Unsupported(
                "altering a table of an attached database in the designer (use SQL instead)".into(),
            )),
            DdlPlan::Alter { from, to, .. } => Ok(sqlite_alter(from, to)),
        }
    }

    async fn apply_ddl(&self, statements: Vec<String>) -> Result<(), AppError> {
        use sqlx::Executor;
        let mut conn = self.pool.acquire().await?;
        for stmt in &statements {
            if let Err(e) = (&mut *conn).execute(stmt.as_str()).await {
                let _ = (&mut *conn).execute("ROLLBACK").await;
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
    ) -> Result<u64, AppError> {
        let table = Self::qualified(entity);
        let per = bulk_rows_per_statement(columns.len(), 32_766);
        let mut tx = self.pool.begin().await?;
        let mut total = 0u64;
        for chunk in rows.chunks(per) {
            let sql = multi_insert_sql(Dialect::Sqlite, &table, columns, chunk.len());
            let mut q = sqlx::query(&sql);
            for row in chunk {
                for i in 0..columns.len() {
                    q = q.bind(row.get(i).cloned().flatten());
                }
            }
            total += q.execute(&mut *tx).await?.rows_affected();
        }
        tx.commit().await?;
        Ok(total)
    }

    async fn close(&self) {
        self.pool.close().await;
    }
}

/// SQLite ALTER strategy: simple cases map to ALTER TABLE; anything touching
/// column types/nullability/defaults/PK/FKs requires the documented
/// create-new → copy → drop → rename rebuild dance.
fn sqlite_alter(from: &TableDef, to: &TableDef) -> Vec<String> {
    let q = |s: &str| Dialect::Sqlite.quote_ident(s);

    let needs_rebuild = {
        let from_cols: std::collections::HashMap<&str, _> =
            from.columns.iter().map(|c| (c.name.as_str(), c)).collect();
        let mut rebuild = false;
        for col in &to.columns {
            if let Some(orig) = col.original_name.as_deref().or(Some(col.name.as_str())) {
                if let Some(old) = from_cols.get(orig) {
                    if old.data_type != col.data_type
                        || old.nullable != col.nullable
                        || old.default != col.default
                        || old.is_pk != col.is_pk
                    {
                        rebuild = true;
                    }
                }
            }
        }
        let from_pk: Vec<_> = from.columns.iter().filter(|c| c.is_pk).map(|c| &c.name).collect();
        let to_pk: Vec<_> = to.columns.iter().filter(|c| c.is_pk).map(|c| &c.name).collect();
        rebuild
            || from_pk.len() != to_pk.len()
            || from.foreign_keys.len() != to.foreign_keys.len()
    };

    if !needs_rebuild {
        let mut stmts = Vec::new();
        if from.name != to.name {
            stmts.push(format!("ALTER TABLE {} RENAME TO {}", q(&from.name), q(&to.name)));
        }
        let table = q(&to.name);
        let to_names: std::collections::HashSet<&str> = to
            .columns
            .iter()
            .map(|c| c.original_name.as_deref().unwrap_or(c.name.as_str()))
            .collect();
        for old in &from.columns {
            if !to_names.contains(old.name.as_str()) {
                stmts.push(format!("ALTER TABLE {table} DROP COLUMN {}", q(&old.name)));
            }
        }
        for col in &to.columns {
            match col.original_name.as_deref() {
                None => {
                    let mut line =
                        format!("ALTER TABLE {table} ADD COLUMN {} {}", q(&col.name), col.data_type);
                    if !col.nullable {
                        line.push_str(" NOT NULL DEFAULT ''");
                    }
                    if let Some(d) = &col.default {
                        if !d.is_empty() {
                            line.push_str(&format!(" DEFAULT {d}"));
                        }
                    }
                    stmts.push(line);
                }
                Some(orig) if orig != col.name => {
                    stmts.push(format!(
                        "ALTER TABLE {table} RENAME COLUMN {} TO {}",
                        q(orig),
                        q(&col.name)
                    ));
                }
                _ => {}
            }
        }
        // Index diff.
        index_diff(&mut stmts, from, to, &table);
        return stmts;
    }

    // Full rebuild.
    let tmp = format!("__new_{}", to.name);
    let mut stmts = vec!["PRAGMA foreign_keys=off".to_string(), "BEGIN".to_string()];
    let mut create = create_table_sql(Dialect::Sqlite, &q(&tmp), to);
    let create_indexes = create.split_off(1);
    stmts.extend(create);

    // Copy data: only columns that exist in both (via original_name mapping).
    let pairs: Vec<(String, String)> = to
        .columns
        .iter()
        .filter_map(|c| {
            let orig = c.original_name.as_deref().unwrap_or(&c.name);
            from.columns
                .iter()
                .find(|f| f.name == orig)
                .map(|f| (c.name.clone(), f.name.clone()))
        })
        .collect();
    if !pairs.is_empty() {
        stmts.push(format!(
            "INSERT INTO {} ({}) SELECT {} FROM {}",
            q(&tmp),
            pairs.iter().map(|(n, _)| q(n)).collect::<Vec<_>>().join(", "),
            pairs.iter().map(|(_, o)| q(o)).collect::<Vec<_>>().join(", "),
            q(&from.name)
        ));
    }
    stmts.push(format!("DROP TABLE {}", q(&from.name)));
    stmts.push(format!("ALTER TABLE {} RENAME TO {}", q(&tmp), q(&to.name)));
    stmts.extend(create_indexes);
    stmts.push("COMMIT".to_string());
    stmts.push("PRAGMA foreign_keys=on".to_string());
    stmts
}

fn index_diff(stmts: &mut Vec<String>, from: &TableDef, to: &TableDef, table: &str) {
    let q = |s: &str| Dialect::Sqlite.quote_ident(s);
    let from_ix: std::collections::HashMap<&str, _> =
        from.indexes.iter().map(|i| (i.name.as_str(), i)).collect();
    let to_ix: std::collections::HashMap<&str, _> =
        to.indexes.iter().map(|i| (i.name.as_str(), i)).collect();
    for (name, _) in from_ix.iter() {
        if !to_ix.contains_key(name) {
            stmts.push(format!("DROP INDEX {}", q(name)));
        }
    }
    for ix in &to.indexes {
        let changed = from_ix
            .get(ix.name.as_str())
            .map(|old| old.columns != ix.columns || old.unique != ix.unique)
            .unwrap_or(true);
        if changed {
            if from_ix.contains_key(ix.name.as_str()) {
                stmts.push(format!("DROP INDEX {}", q(&ix.name)));
            }
            stmts.push(format!(
                "CREATE {}INDEX {} ON {} ({})",
                if ix.unique { "UNIQUE " } else { "" },
                q(&ix.name),
                table,
                ix.columns.iter().map(|c| q(c)).collect::<Vec<_>>().join(", ")
            ));
        }
    }
}
