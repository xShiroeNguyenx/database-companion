use async_trait::async_trait;
use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions, MySqlRow};
use sqlx::{Column, MySql, MySqlPool, Row, TypeInfo, ValueRef};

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
    build_row_change_sql, build_select_cell, complete_bytes, create_table_sql, parse_enum_values,
    Dialect,
    MAX_CELL_BYTES,
};
use super::sql_exec::{apply_session_setup, preflight_session_setup, fetch_all_static, run_script, run_statements_isolated};

pub struct MysqlDriver {
    pool: MySqlPool,
}

pub struct MysqlConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    pub database: Option<String>,
    /// "disabled" | "preferred" | "required" | "verify_ca" (default preferred).
    pub ssl_mode: String,
    pub ssl_ca_path: String,
    /// Client certificate and key (PEM), for X509 / REQUIRE SUBJECT accounts.
    pub ssl_cert_path: String,
    pub ssl_key_path: String,
    /// Run on every new pooled connection.
    pub setup: crate::core::admin::SessionSetup,
}

impl MysqlDriver {
    pub async fn connect(cfg: MysqlConfig) -> Result<Self, AppError> {
        use sqlx::mysql::MySqlSslMode;
        let mut opts = MySqlConnectOptions::new()
            .host(&cfg.host)
            .port(cfg.port)
            .username(&cfg.user)
            .password(&cfg.password)
            .ssl_mode(match cfg.ssl_mode.as_str() {
                "disabled" => MySqlSslMode::Disabled,
                "required" => MySqlSslMode::Required,
                "verify_ca" => MySqlSslMode::VerifyCa,
                _ => MySqlSslMode::Preferred,
            });
        if !cfg.ssl_ca_path.is_empty() {
            opts = opts.ssl_ca(&cfg.ssl_ca_path);
        }
        if !cfg.ssl_cert_path.is_empty() {
            opts = opts.ssl_client_cert(&cfg.ssl_cert_path);
        }
        if !cfg.ssl_key_path.is_empty() {
            opts = opts.ssl_client_key(&cfg.ssl_key_path);
        }
        if let Some(db) = &cfg.database {
            if !db.is_empty() {
                opts = opts.database(db);
            }
        }
        preflight_session_setup::<sqlx::MySql>(&opts, &cfg.setup).await?;
        let pool = MySqlPoolOptions::new()
            .max_connections(4)
            .acquire_timeout(std::time::Duration::from_secs(10))
            .after_connect({
                let setup = std::sync::Arc::new(cfg.setup.clone());
                move |conn, _meta| {
                    let setup = setup.clone();
                    Box::pin(async move { apply_session_setup::<sqlx::MySql>(conn, &setup).await })
                }
            })
            .connect_with(opts)
            .await
            .map_err(|e| AppError::Driver(e.to_string()))?;
        Ok(Self { pool })
    }

    fn q(ident: &str) -> String {
        Dialect::Mysql.quote_ident(ident)
    }

    fn qualified(entity: &EntityPath) -> String {
        match &entity.namespace.database {
            Some(db) if !db.is_empty() => format!("{}.{}", Self::q(db), Self::q(&entity.name)),
            _ => Self::q(&entity.name),
        }
    }

    fn init_sql(opts: &ExecOpts) -> Option<String> {
        opts.namespace
            .as_ref()
            .and_then(|ns| ns.database.as_ref())
            .filter(|db| !db.is_empty())
            .map(|db| format!("USE {}", Self::q(db)))
    }
}

fn decode_row(row: &MySqlRow) -> Result<Vec<DbValue>, AppError> {
    let mut out = Vec::with_capacity(row.columns().len());
    for i in 0..row.columns().len() {
        let raw = row.try_get_raw(i).map_err(|e| AppError::Query(e.to_string()))?;
        if raw.is_null() {
            out.push(DbValue::Null);
            continue;
        }
        let t = row.columns()[i].type_info().name().to_uppercase();
        let v = match t.as_str() {
            "BOOLEAN" | "BOOL" => row.try_get::<bool, _>(i).map(DbValue::Bool).ok(),
            "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "BIGINT" => {
                row.try_get::<i64, _>(i).map(DbValue::Int).ok()
            }
            "TINYINT UNSIGNED" | "SMALLINT UNSIGNED" | "MEDIUMINT UNSIGNED" | "INT UNSIGNED"
            | "BIGINT UNSIGNED" | "YEAR" | "BIT" => {
                row.try_get::<u64, _>(i).map(DbValue::UInt).ok()
            }
            "FLOAT" => row.try_get::<f32, _>(i).map(|f| DbValue::Float(f as f64)).ok(),
            "DOUBLE" => row.try_get::<f64, _>(i).map(DbValue::Float).ok(),
            "DECIMAL" | "NEWDECIMAL" => row
                .try_get::<rust_decimal::Decimal, _>(i)
                .map(|d| DbValue::Decimal(d.to_string()))
                .ok(),
            "DATETIME" => row
                .try_get::<chrono::NaiveDateTime, _>(i)
                .map(|d| DbValue::DateTime(d.to_string()))
                .ok(),
            "TIMESTAMP" => row
                .try_get::<chrono::DateTime<chrono::Utc>, _>(i)
                .map(|d| DbValue::DateTime(d.to_rfc3339()))
                .ok(),
            "DATE" => row
                .try_get::<chrono::NaiveDate, _>(i)
                .map(|d| DbValue::DateTime(d.to_string()))
                .ok(),
            "TIME" => row
                .try_get::<chrono::NaiveTime, _>(i)
                .map(|d| DbValue::DateTime(d.to_string()))
                .ok(),
            "JSON" => row.try_get::<serde_json::Value, _>(i).map(DbValue::Json).ok(),
            "CHAR" | "VARCHAR" | "TEXT" | "TINYTEXT" | "MEDIUMTEXT" | "LONGTEXT" | "ENUM"
            | "SET" => row.try_get::<String, _>(i).map(DbValue::text).ok(),
            "BINARY" | "VARBINARY" | "BLOB" | "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB"
            | "GEOMETRY" => row.try_get::<Vec<u8>, _>(i).map(|b| DbValue::bytes(&b)).ok(),
            _ => None,
        };
        let v = v
            .or_else(|| row.try_get::<i64, _>(i).map(DbValue::Int).ok())
            .or_else(|| row.try_get::<u64, _>(i).map(DbValue::UInt).ok())
            .or_else(|| row.try_get::<f64, _>(i).map(DbValue::Float).ok())
            .or_else(|| row.try_get::<String, _>(i).map(DbValue::text).ok())
            .or_else(|| row.try_get::<Vec<u8>, _>(i).map(|b| DbValue::bytes(&b)).ok())
            .unwrap_or_else(|| DbValue::Text(format!("<undecodable: {t}>")));
        out.push(v);
    }
    Ok(out)
}

fn affected(r: &sqlx::mysql::MySqlQueryResult) -> u64 {
    r.rows_affected()
}

/// Full-fidelity single-cell decode for the inspector — NO preview truncation
/// (capped at `MAX_CELL_BYTES` so a rogue blob cannot blow up IPC). Only text
/// and blob columns are ever fetched this way (small types are never
/// truncated), so string/bytes lead and everything else falls back.
fn decode_cell_full(row: &MySqlRow) -> Result<DbValue, AppError> {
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
    Ok(decode_row(row)?.into_iter().next().unwrap_or(DbValue::Null))
}

type MysqlQuery<'q> = sqlx::query::Query<'q, MySql, sqlx::mysql::MySqlArguments>;

fn bind_value(q: MysqlQuery<'_>, v: DbValue) -> MysqlQuery<'_> {
    match v {
        DbValue::Null => q.bind(None::<String>),
        DbValue::Bool(b) => q.bind(b),
        DbValue::Int(i) => q.bind(i),
        DbValue::UInt(u) => q.bind(u),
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

const SYSTEM_DBS: &[&str] = &["information_schema", "mysql", "performance_schema", "sys"];

#[async_trait]
impl Connection for MysqlDriver {
    fn capabilities(&self) -> Capabilities {
        Capabilities { sql: true, edit_rows: true, ddl: true, erd: true, ..Default::default() }
    }

    async fn ping(&self) -> Result<(), AppError> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }

    async fn namespaces(&self) -> Result<Vec<Namespace>, AppError> {
        let rows = sqlx::query("SHOW DATABASES").fetch_all(&self.pool).await?;
        Ok(rows
            .iter()
            .map(|r| r.get::<String, _>(0))
            .filter(|n| !SYSTEM_DBS.contains(&n.as_str()))
            .map(|name| Namespace { name, kind: "database".into(), children: None })
            .collect())
    }

    async fn entities(&self, ns: &NamespacePath) -> Result<Vec<Entity>, AppError> {
        let db = ns.database.clone().ok_or_else(|| AppError::Query("missing database".into()))?;
        let mut out = Vec::new();

        let rows = sqlx::query(
            "SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES \
             WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
        )
        .bind(&db)
        .fetch_all(&self.pool)
        .await?;
        for r in &rows {
            let kind: String = r.get(1);
            out.push(Entity {
                name: r.get(0),
                kind: if kind.contains("VIEW") { "view".into() } else { "table".into() },
                info: None,
            });
        }

        // Stored routines (procedures + functions).
        let routines = sqlx::query(
            "SELECT ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES \
             WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME",
        )
        .bind(&db)
        .fetch_all(&self.pool)
        .await?;
        for r in &routines {
            let rtype: String = r.get(1);
            out.push(Entity {
                name: r.get(0),
                kind: if rtype.eq_ignore_ascii_case("FUNCTION") {
                    "function".into()
                } else {
                    "procedure".into()
                },
                info: None,
            });
        }

        // Triggers.
        let triggers = sqlx::query(
            "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS \
             WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME",
        )
        .bind(&db)
        .fetch_all(&self.pool)
        .await?;
        for r in &triggers {
            out.push(Entity { name: r.get(0), kind: "trigger".into(), info: None });
        }

        // Scheduled events.
        let events = sqlx::query(
            "SELECT EVENT_NAME FROM information_schema.EVENTS \
             WHERE EVENT_SCHEMA = ? ORDER BY EVENT_NAME",
        )
        .bind(&db)
        .fetch_all(&self.pool)
        .await?;
        for r in &events {
            out.push(Entity { name: r.get(0), kind: "event".into(), info: None });
        }

        Ok(out)
    }

    async fn describe(&self, entity: &EntityPath) -> Result<EntityMeta, AppError> {
        let db = entity
            .namespace
            .database
            .clone()
            .ok_or_else(|| AppError::Query("missing database".into()))?;

        let cols = sqlx::query(
            "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA \
             FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
        )
        .bind(&db)
        .bind(&entity.name)
        .fetch_all(&self.pool)
        .await?;
        let columns = cols
            .iter()
            .map(|r| {
                let data_type: String = r.get(1);
                ColumnInfo {
                    name: r.get(0),
                    enum_values: parse_enum_values(&data_type),
                    data_type,
                    nullable: r.get::<String, _>(2) == "YES",
                    default: r.get(3),
                    is_pk: r.get::<String, _>(4) == "PRI",
                    extra: {
                        let e: String = r.get(5);
                        (!e.is_empty()).then_some(e)
                    },
                }
            })
            .collect();

        let idx = sqlx::query(
            "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME FROM information_schema.STATISTICS \
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME <> 'PRIMARY' \
             ORDER BY INDEX_NAME, SEQ_IN_INDEX",
        )
        .bind(&db)
        .bind(&entity.name)
        .fetch_all(&self.pool)
        .await?;
        let mut indexes: Vec<IndexInfo> = Vec::new();
        for r in &idx {
            let name: String = r.get(0);
            let non_unique: i64 = r.get::<i32, _>(1) as i64;
            let col: String = r.get(2);
            match indexes.last_mut() {
                Some(last) if last.name == name => last.columns.push(col),
                _ => indexes.push(IndexInfo { name, columns: vec![col], unique: non_unique == 0 }),
            }
        }

        let fks = sqlx::query(
            "SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME, \
                    REFERENCED_TABLE_SCHEMA \
             FROM information_schema.KEY_COLUMN_USAGE \
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL \
             ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION",
        )
        .bind(&db)
        .bind(&entity.name)
        .fetch_all(&self.pool)
        .await?;
        let mut foreign_keys: Vec<FkInfo> = Vec::new();
        for r in &fks {
            let name: String = r.get(0);
            let col: String = r.get(1);
            let ref_table: String = r.get(2);
            let ref_col: String = r.get(3);
            let ref_schema: Option<String> = r.try_get(4).ok().flatten();
            match foreign_keys.last_mut() {
                Some(last) if last.name == name => {
                    last.columns.push(col);
                    last.ref_columns.push(ref_col);
                }
                _ => foreign_keys.push(FkInfo {
                    name,
                    columns: vec![col],
                    ref_table,
                    ref_columns: vec![ref_col],
                    ref_schema,
                }),
            }
        }

        Ok(EntityMeta { columns, indexes, foreign_keys, info: None })
    }

    async fn execute(
        &self,
        q: QueryInput,
        opts: ExecOpts,
        sessions: &SessionRegistry,
    ) -> Result<QueryResult, AppError> {
        match q {
            QueryInput::Sql { text } => {
                let init = Self::init_sql(&opts);
                run_script(
                    &self.pool,
                    Dialect::Mysql,
                    &text,
                    &opts,
                    sessions,
                    init,
                    decode_row,
                    affected,
                )
                .await
            }
            _ => Err(AppError::Unsupported("only SQL on MySQL".into())),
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
            built.push(build_row_change_sql(Dialect::Mysql, &table, ch)?);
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
        let (sql, binds, _) = build_select_cell(Dialect::Mysql, &table, column, &pk)?;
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

    async fn process_list(&self) -> Result<QueryResult, AppError> {
        fetch_all_static(&self.pool, "SHOW FULL PROCESSLIST", decode_row, affected).await
    }

    async fn kill_process(&self, id: &str) -> Result<(), AppError> {
        use sqlx::Executor;
        let pid: u64 = id
            .trim()
            .parse()
            .map_err(|_| AppError::Query(format!("invalid process id '{id}'")))?;
        self.pool.execute(format!("KILL {pid}").as_str()).await?;
        Ok(())
    }

    async fn server_info(&self) -> Result<QueryResult, AppError> {
        fetch_all_static(&self.pool, "SHOW VARIABLES", decode_row, affected).await
    }

    async fn list_users(&self) -> Result<QueryResult, AppError> {
        fetch_all_static(
            &self.pool,
            "SELECT User AS user, Host AS host FROM mysql.user ORDER BY User, Host",
            decode_row,
            affected,
        )
        .await
    }

    async fn user_grants(&self, user: &str) -> Result<Vec<String>, AppError> {
        use sqlx::Row;
        // `user` is the caller-built identifier, e.g. `'name'@'host'`.
        let rows = sqlx::query(&format!("SHOW GRANTS FOR {user}"))
            .fetch_all(&self.pool)
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for r in &rows {
            out.push(r.try_get::<String, _>(0).map_err(|e| AppError::Query(e.to_string()))?);
        }
        Ok(out)
    }

    async fn object_definition(&self, entity: &EntityPath, kind: &str) -> Result<String, AppError> {
        let qualified = Self::qualified(entity);
        // (SHOW keyword, column holding the statement).
        let (keyword, col) = match kind {
            "view" => ("VIEW", "Create View"),
            "procedure" => ("PROCEDURE", "Create Procedure"),
            "function" => ("FUNCTION", "Create Function"),
            "trigger" => ("TRIGGER", "SQL Original Statement"),
            "event" => ("EVENT", "Create Event"),
            _ => ("TABLE", "Create Table"),
        };
        let row = sqlx::query(&format!("SHOW CREATE {keyword} {qualified}"))
            .fetch_one(&self.pool)
            .await?;
        row.try_get::<String, _>(col)
            .or_else(|_| row.try_get::<String, _>(1))
            .map_err(|e| AppError::Query(e.to_string()))
    }

    async fn table_info(&self, entity: &EntityPath) -> Result<serde_json::Value, AppError> {
        let db = entity.namespace.database.clone().unwrap_or_default();
        let row = sqlx::query(
            "SELECT TABLE_ROWS, DATA_LENGTH, INDEX_LENGTH, ENGINE, TABLE_COLLATION, \
                    AUTO_INCREMENT, ROW_FORMAT, CREATE_TIME, UPDATE_TIME \
             FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
        )
        .bind(&db)
        .bind(&entity.name)
        .fetch_optional(&self.pool)
        .await?
        .ok_or_else(|| AppError::Query(format!("no info for '{}'", entity.name)))?;
        Ok(serde_json::json!({
            "rows_estimate": row.try_get::<Option<i64>, _>(0).ok().flatten(),
            "data_length": row.try_get::<Option<i64>, _>(1).ok().flatten(),
            "index_length": row.try_get::<Option<i64>, _>(2).ok().flatten(),
            "engine": row.try_get::<Option<String>, _>(3).ok().flatten(),
            "collation": row.try_get::<Option<String>, _>(4).ok().flatten(),
            "auto_increment": row.try_get::<Option<i64>, _>(5).ok().flatten(),
            "row_format": row.try_get::<Option<String>, _>(6).ok().flatten(),
            "create_time": row.try_get::<Option<chrono::DateTime<chrono::Utc>>, _>(7).ok().flatten().map(|d| d.to_rfc3339()),
            "update_time": row.try_get::<Option<chrono::DateTime<chrono::Utc>>, _>(8).ok().flatten().map(|d| d.to_rfc3339()),
        }))
    }

    async fn table_ops(
        &self,
        entity: &EntityPath,
        op: &str,
        arg: &str,
    ) -> Result<Vec<String>, AppError> {
        let src = Self::qualified(entity);
        let target = match &entity.namespace.database {
            Some(db) if !db.is_empty() => format!("{}.{}", Self::q(db), Self::q(arg)),
            _ => Self::q(arg),
        };
        Ok(match op {
            "rename" => vec![format!("RENAME TABLE {src} TO {target}")],
            "truncate" => vec![format!("TRUNCATE TABLE {src}")],
            "drop" => vec![format!("DROP TABLE {src}")],
            "duplicate" => vec![
                format!("CREATE TABLE {target} LIKE {src}"),
                format!("INSERT INTO {target} SELECT * FROM {src}"),
            ],
            other => return Err(AppError::Unsupported(format!("table op '{other}'"))),
        })
    }

    async fn generate_ddl(&self, plan: &DdlPlan) -> Result<Vec<String>, AppError> {
        match plan {
            DdlPlan::Create { namespace, table } => {
                let name = match &namespace.database {
                    Some(db) => format!("{}.{}", Self::q(db), Self::q(&table.name)),
                    None => Self::q(&table.name),
                };
                Ok(create_table_sql(Dialect::Mysql, &name, table))
            }
            DdlPlan::Drop { namespace, name } => {
                let qn = match &namespace.database {
                    Some(db) => format!("{}.{}", Self::q(db), Self::q(name)),
                    None => Self::q(name),
                };
                Ok(vec![format!("DROP TABLE {qn}")])
            }
            DdlPlan::Alter { namespace, from, to } => Ok(mysql_alter(namespace, from, to)),
        }
    }

    async fn apply_ddl(&self, statements: Vec<String>) -> Result<(), AppError> {
        // Text protocol (&str query): RENAME TABLE & friends are rejected by
        // the prepared statement protocol (MySQL error 1295).
        use sqlx::Executor;
        let mut conn = self.pool.acquire().await?;
        for stmt in &statements {
            (&mut *conn).execute(stmt.as_str()).await?;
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
        let per = bulk_rows_per_statement(columns.len(), 65_535);
        let mut tx = self.pool.begin().await?;
        let mut total = 0u64;
        for chunk in rows.chunks(per) {
            let sql = multi_insert_sql(Dialect::Mysql, &table, columns, chunk.len());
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

fn mysql_alter(ns: &NamespacePath, from: &TableDef, to: &TableDef) -> Vec<String> {
    let q = |s: &str| Dialect::Mysql.quote_ident(s);
    let qualify = |name: &str| match &ns.database {
        Some(db) => format!("{}.{}", q(db), q(name)),
        None => q(name),
    };
    let mut stmts = Vec::new();
    let table_now = qualify(&from.name);

    let col_clause = |c: &crate::core::query::ColumnDef| {
        let mut s = format!("{} {}", q(&c.name), c.data_type);
        if !c.nullable {
            s.push_str(" NOT NULL");
        }
        if let Some(d) = &c.default {
            if !d.is_empty() {
                s.push_str(&format!(" DEFAULT {d}"));
            }
        }
        if c.auto_increment {
            s.push_str(" AUTO_INCREMENT");
        }
        s
    };

    let from_cols: std::collections::HashMap<&str, _> =
        from.columns.iter().map(|c| (c.name.as_str(), c)).collect();
    let to_origs: std::collections::HashSet<&str> = to
        .columns
        .iter()
        .map(|c| c.original_name.as_deref().unwrap_or(c.name.as_str()))
        .collect();

    for old in &from.columns {
        if !to_origs.contains(old.name.as_str()) {
            stmts.push(format!("ALTER TABLE {table_now} DROP COLUMN {}", q(&old.name)));
        }
    }
    for c in &to.columns {
        match c.original_name.as_deref() {
            None => stmts.push(format!("ALTER TABLE {table_now} ADD COLUMN {}", col_clause(c))),
            Some(orig) => {
                if let Some(old) = from_cols.get(orig) {
                    let changed = old.data_type != c.data_type
                        || old.nullable != c.nullable
                        || old.default != c.default
                        || old.auto_increment != c.auto_increment;
                    if orig != c.name {
                        stmts.push(format!(
                            "ALTER TABLE {table_now} CHANGE {} {}",
                            q(orig),
                            col_clause(c)
                        ));
                    } else if changed {
                        stmts.push(format!("ALTER TABLE {table_now} MODIFY {}", col_clause(c)));
                    }
                }
            }
        }
    }

    // PK diff.
    let from_pk: Vec<&str> = from.columns.iter().filter(|c| c.is_pk).map(|c| c.name.as_str()).collect();
    let to_pk: Vec<&str> = to.columns.iter().filter(|c| c.is_pk).map(|c| c.name.as_str()).collect();
    if from_pk != to_pk {
        if !from_pk.is_empty() {
            stmts.push(format!("ALTER TABLE {table_now} DROP PRIMARY KEY"));
        }
        if !to_pk.is_empty() {
            stmts.push(format!(
                "ALTER TABLE {table_now} ADD PRIMARY KEY ({})",
                to_pk.iter().map(|c| q(c)).collect::<Vec<_>>().join(", ")
            ));
        }
    }

    // Index diff.
    let from_ix: std::collections::HashMap<&str, _> =
        from.indexes.iter().map(|i| (i.name.as_str(), i)).collect();
    let to_ix: std::collections::HashMap<&str, _> =
        to.indexes.iter().map(|i| (i.name.as_str(), i)).collect();
    for name in from_ix.keys() {
        if !to_ix.contains_key(name) {
            stmts.push(format!("ALTER TABLE {table_now} DROP INDEX {}", q(name)));
        }
    }
    for ix in &to.indexes {
        let changed = from_ix
            .get(ix.name.as_str())
            .map(|old| old.columns != ix.columns || old.unique != ix.unique)
            .unwrap_or(true);
        if changed {
            if from_ix.contains_key(ix.name.as_str()) {
                stmts.push(format!("ALTER TABLE {table_now} DROP INDEX {}", q(&ix.name)));
            }
            stmts.push(format!(
                "ALTER TABLE {table_now} ADD {}INDEX {} ({})",
                if ix.unique { "UNIQUE " } else { "" },
                q(&ix.name),
                ix.columns.iter().map(|c| q(c)).collect::<Vec<_>>().join(", ")
            ));
        }
    }

    // FK diff.
    let from_fk: std::collections::HashMap<&str, _> =
        from.foreign_keys.iter().map(|f| (f.name.as_str(), f)).collect();
    let to_fk: std::collections::HashMap<&str, _> =
        to.foreign_keys.iter().map(|f| (f.name.as_str(), f)).collect();
    for name in from_fk.keys() {
        if !to_fk.contains_key(name) {
            stmts.push(format!("ALTER TABLE {table_now} DROP FOREIGN KEY {}", q(name)));
        }
    }
    for fk in &to.foreign_keys {
        if !from_fk.contains_key(fk.name.as_str()) {
            let mut s = format!(
                "ALTER TABLE {table_now} ADD CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {} ({})",
                q(&fk.name),
                fk.columns.iter().map(|c| q(c)).collect::<Vec<_>>().join(", "),
                q(&fk.ref_table),
                fk.ref_columns.iter().map(|c| q(c)).collect::<Vec<_>>().join(", ")
            );
            if let Some(od) = &fk.on_delete {
                s.push_str(&format!(" ON DELETE {od}"));
            }
            if let Some(ou) = &fk.on_update {
                s.push_str(&format!(" ON UPDATE {ou}"));
            }
            stmts.push(s);
        }
    }

    // Table rename last so all prior statements target the original name.
    if from.name != to.name {
        stmts.push(format!("RENAME TABLE {table_now} TO {}", qualify(&to.name)));
    }
    stmts
}
