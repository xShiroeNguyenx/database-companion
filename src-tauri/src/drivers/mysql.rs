use async_trait::async_trait;
use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions, MySqlRow};
use sqlx::{Column, MySql, MySqlPool, Row, TypeInfo, ValueRef};

use crate::core::admin::SessionSetup;
use crate::core::driver::{Capabilities, Connection, ScriptOutcome};
use crate::core::query::{
    OnDuplicate,
    AppliedChanges, ColumnInfo, DdlPlan, Entity, EntityMeta, EntityPath, ExecOpts, FkInfo,
    IndexInfo, Namespace, NamespacePath, ProgramSession, QueryInput, QueryResult, RowChange, TableDef,
};
use crate::core::session::SessionRegistry;
use crate::core::transaction::{TxAction, TxPool, TxState};
use crate::core::value::DbValue;
use crate::error::AppError;

use super::ddl_gen::{mysql_alter, mysql_create};
use super::ddl_parse::parse_create_table;
use super::sql_common::{
    on_duplicate_sql,
    bulk_rows_per_statement, multi_insert_sql,
    build_row_change_sql, build_select_cell, complete_bytes, parse_enum_values,
    Dialect,
    MAX_CELL_BYTES,
};
use super::sql_exec::{apply_session_setup, preflight_session_setup, fetch_all_static, run_script, run_statements_isolated};

pub struct MysqlDriver {
    pool: MySqlPool,
    txs: TxPool<MySql>,
    /// For the extra connections (see `cancel_backend` and `open_utc`).
    opts: MySqlConnectOptions,
    setup: SessionSetup,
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
    pub setup: SessionSetup,
}

impl MysqlDriver {
    pub async fn connect(cfg: MysqlConfig) -> Result<Self, AppError> {
        use sqlx::mysql::MySqlSslMode;
        let mut opts = MySqlConnectOptions::new()
            // sqlx would change the server's SQL mode: `||` would no longer
            // mean OR, and routines created here would keep that for good.
            .pipes_as_concat(false)
            .no_engine_substitution(false)
            // Nor its time zone: sqlx would set UTC, and NOW() would write
            // other values than the server's own clients do.
            .timezone(None)
            .host(&cfg.host)
            .port(cfg.port)
            .username(&cfg.user)
            .ssl_mode(match cfg.ssl_mode.as_str() {
                "disabled" => MySqlSslMode::Disabled,
                "required" => MySqlSslMode::Required,
                "verify_ca" => MySqlSslMode::VerifyCa,
                _ => MySqlSslMode::Preferred,
            });
        // An empty password must be left out: sent as one, the server refuses
        // an account that has none.
        if !cfg.password.is_empty() {
            opts = opts.password(&cfg.password);
        }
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
        Self::with_pool(opts, cfg.setup, false).await
    }

    async fn with_pool(opts: MySqlConnectOptions, setup: SessionSetup, utc: bool) -> Result<Self, AppError> {
        let pool = MySqlPoolOptions::new()
            .max_connections(4)
            .acquire_timeout(std::time::Duration::from_secs(10))
            .after_connect({
                let setup = std::sync::Arc::new(setup.clone());
                move |conn, _meta| {
                    let setup = setup.clone();
                    Box::pin(async move {
                        apply_session_setup::<sqlx::MySql>(conn, &setup).await?;
                        if utc {
                            // Last: the startup script may set a zone too.
                            use sqlx::Executor;
                            conn.execute("SET time_zone = '+00:00'").await?;
                        }
                        Ok(())
                    })
                }
            })
            .connect_with(opts.clone())
            .await
            .map_err(|e| AppError::Driver(e.to_string()))?;
        Ok(Self { pool, txs: TxPool::new(Dialect::Mysql), opts, setup })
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

/// sqlx reports text columns with a `_bin` collation (every MariaDB JSON
/// column, for one) under the same names as real binary ones and does not
/// expose the charset that tells them apart. So go by content: valid UTF-8
/// without control characters is text.
fn readable_text(b: &[u8]) -> Option<String> {
    let s = std::str::from_utf8(b).ok()?;
    s.chars().all(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t')).then(|| s.to_string())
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
            // The server sends a TIMESTAMP in the session's time zone and does
            // not say which. No offset here: MariaDB refuses one on the way back.
            // Unchecked: same wire format, but sqlx ties this type to DATETIME.
            "DATETIME" | "TIMESTAMP" => row
                .try_get_unchecked::<chrono::NaiveDateTime, _>(i)
                .map(|d| DbValue::DateTime(d.to_string()))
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
            "BINARY" | "VARBINARY" | "BLOB" | "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB" => row
                .try_get_unchecked::<Vec<u8>, _>(i)
                .map(|b| match readable_text(&b) {
                    Some(s) => DbValue::text(s),
                    None => DbValue::bytes(&b),
                })
                .ok(),
            "GEOMETRY" => row.try_get::<Vec<u8>, _>(i).map(|b| DbValue::bytes(&b)).ok(),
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

/// An integer column whose signedness depends on the server: CONNECTION_ID()
/// is signed on some and unsigned on others, and sqlx refuses the wrong one.
pub(super) fn any_int(row: &MySqlRow, i: usize) -> Result<i64, sqlx::Error> {
    row.try_get::<i64, _>(i).or_else(|_| row.try_get::<u64, _>(i).map(|n| n as i64))
}

/// Text the server may label as binary: MySQL 8 sends the names and types in
/// information_schema as VARBINARY or BLOB. `None` for NULL.
fn opt_text(row: &MySqlRow, i: usize) -> Result<Option<String>, AppError> {
    if let Ok(s) = row.try_get::<Option<String>, _>(i) {
        return Ok(s);
    }
    row.try_get_unchecked::<Option<Vec<u8>>, _>(i)
        .map(|b| b.map(|b| String::from_utf8_lossy(&b).into_owned()))
        .map_err(|e| AppError::Query(e.to_string()))
}

fn text(row: &MySqlRow, i: usize) -> Result<String, AppError> {
    Ok(opt_text(row, i)?.unwrap_or_default())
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
        if let Some(s) = readable_text(&b).filter(|s| s.len() <= MAX_CELL_BYTES) {
            return Ok(DbValue::Text(s));
        }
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
        let names = rows.iter().map(|r| text(r, 0)).collect::<Result<Vec<_>, _>>()?;
        Ok(names
            .into_iter()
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
            let kind = text(r, 1)?;
            out.push(Entity {
                name: text(r, 0)?,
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
            let rtype = text(r, 1)?;
            out.push(Entity {
                name: text(r, 0)?,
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
            out.push(Entity { name: text(r, 0)?, kind: "trigger".into(), info: None });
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
            out.push(Entity { name: text(r, 0)?, kind: "event".into(), info: None });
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
                let data_type = text(r, 1)?;
                Ok(ColumnInfo {
                    name: text(r, 0)?,
                    enum_values: parse_enum_values(&data_type),
                    data_type,
                    nullable: text(r, 2)? == "YES",
                    default: opt_text(r, 3)?,
                    is_pk: text(r, 4)? == "PRI",
                    extra: {
                        let e = text(r, 5)?;
                        (!e.is_empty()).then_some(e)
                    },
                })
            })
            .collect::<Result<Vec<_>, AppError>>()?;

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
            let name = text(r, 0)?;
            let non_unique = any_int(r, 1)?;
            // NULL for an expression key part.
            let Some(col) = opt_text(r, 2)? else { continue };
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
            let name = text(r, 0)?;
            let col = text(r, 1)?;
            let ref_table = text(r, 2)?;
            let ref_col = text(r, 3)?;
            let ref_schema = opt_text(r, 4)?;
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

    async fn table_def(&self, entity: &EntityPath) -> Result<TableDef, AppError> {
        let sql = self.object_definition(entity, "table").await?;
        let mut def = parse_create_table(&sql, Dialect::Mysql)
            .ok_or_else(|| AppError::Query(format!("cannot read the definition of '{}'", entity.name)))?;
        def.name = entity.name.clone();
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
                let init = Self::init_sql(&opts);
                run_script(
                    &self.pool,
                    &self.txs,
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

    async fn cancel_backend(&self, id: i64) -> Result<(), AppError> {
        use sqlx::{ConnectOptions, Connection as _, Executor};
        let mut conn = self.opts.connect().await?;
        let res = conn.execute(format!("KILL QUERY {id}").as_str()).await;
        let _ = conn.close().await;
        match res {
            // 1094: it finished in the meantime.
            Err(sqlx::Error::Database(e)) if e.message().contains("Unknown thread id") => Ok(()),
            r => r.map(|_| ()).map_err(AppError::from),
        }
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
        // `user` is the caller-built identifier, e.g. `'name'@'host'`.
        let rows = sqlx::query(&format!("SHOW GRANTS FOR {user}"))
            .fetch_all(&self.pool)
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for r in &rows {
            out.push(text(r, 0)?);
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
        // NULL: the account may know that the object exists, but not its text.
        // By position: MariaDB names the columns of SHOW CREATE EVENT only in
        // the result, and sqlx looks names up in the prepared statement.
        let at = match row.columns().iter().position(|c| c.name() == col) {
            Some(i) => i,
            // SHOW CREATE TABLE on a view.
            None if keyword == "TABLE" => 1,
            None => return Err(AppError::Query(format!("the server did not return '{col}'"))),
        };
        opt_text(&row, at)?
            .ok_or_else(|| AppError::Query(format!("this account may not see the definition of '{}'", entity.name)))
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
            "rows_estimate": any_int(&row, 0).ok(),
            "data_length": any_int(&row, 1).ok(),
            "index_length": any_int(&row, 2).ok(),
            "engine": opt_text(&row, 3)?,
            "collation": opt_text(&row, 4)?,
            "auto_increment": any_int(&row, 5).ok(),
            "row_format": opt_text(&row, 6)?,
            "create_time": row.try_get_unchecked::<Option<chrono::NaiveDateTime>, _>(7).ok().flatten().map(|d| d.to_string()),
            "update_time": row.try_get_unchecked::<Option<chrono::NaiveDateTime>, _>(8).ok().flatten().map(|d| d.to_string()),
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
            DdlPlan::Create { namespace, table } => mysql_create(namespace, table),
            DdlPlan::Drop { namespace, name } => {
                let qn = match &namespace.database {
                    Some(db) => format!("{}.{}", Self::q(db), Self::q(name)),
                    None => Self::q(name),
                };
                Ok(vec![format!("DROP TABLE {qn}")])
            }
            DdlPlan::Alter { namespace, from, to } => mysql_alter(namespace, from, to),
        }
    }

    async fn save_object(
        &self,
        namespace: &NamespacePath,
        session: ProgramSession,
        statements: Vec<String>,
        restore: Option<String>,
    ) -> Result<(), AppError> {
        use sqlx::Executor;
        // Taken out of the pool for good, so the settings end with it.
        let mut conn = self.pool.acquire().await?.detach();
        let value = |v: Option<String>, global: &str| match v {
            Some(s) => Dialect::Mysql.string_literal(&s),
            None => global.to_string(),
        };
        let mut setup = vec![
            format!("SET SESSION sql_mode = {}", value(session.sql_mode, "@@GLOBAL.sql_mode")),
            format!("SET SESSION time_zone = {}", value(session.time_zone, "@@GLOBAL.time_zone")),
        ];
        if let Some(db) = &namespace.database {
            setup.push(format!("USE {}", Self::q(db)));
        }
        for s in &setup {
            conn.execute(s.as_str()).await?;
        }
        for (i, s) in statements.iter().enumerate() {
            let Err(e) = conn.execute(s.as_str()).await else { continue };
            return Err(match (&restore, i) {
                (_, 0) => e.into(),
                (None, _) => AppError::Query(format!("the new version was created, but the old one is still there: {e}")),
                (Some(old), _) => match conn.execute(old.as_str()).await {
                    Ok(_) => AppError::Query(format!("{e}\nNothing was changed: the old version was put back.")),
                    Err(e2) => AppError::Query(format!(
                        "{e}\nThe old version was dropped and could NOT be put back ({e2}). Its definition:\n\n{old}"
                    )),
                },
            });
        }
        let _ = sqlx::Connection::close(conn).await;
        Ok(())
    }

    async fn apply_ddl(&self, statements: Vec<String>) -> Result<(), AppError> {
        // Text protocol (&str query): RENAME TABLE & friends are rejected by
        // the prepared statement protocol (MySQL error 1295).
        use sqlx::Executor;
        let mut pooled = self.pool.acquire().await?;
        let mut own;
        // A script that changes session settings (a sync script sets the time
        // zone) gets a connection that ends with it, even when it fails.
        let conn: &mut sqlx::MySqlConnection = if statements.iter().any(|s| sets_session(s)) {
            own = pooled.detach();
            &mut own
        } else {
            &mut pooled
        };
        for (i, stmt) in statements.iter().enumerate() {
            if let Err(e) = (&mut *conn).execute(stmt.as_str()).await {
                // MySQL has no transactional DDL: say what is already done.
                return Err(match i {
                    0 => e.into(),
                    _ => AppError::Query(format!(
                        "statement {} of {} failed; the {i} before it already took effect: {e}",
                        i + 1,
                        statements.len()
                    )),
                });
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
        let tail = on_duplicate_sql(Dialect::Mysql, columns, on_dup)?;
        let table = Self::qualified(entity);
        let per = bulk_rows_per_statement(columns.len(), 65_535);
        let mut tx = self.pool.begin().await?;
        let mut total = 0u64;
        for chunk in rows.chunks(per) {
            let sql = multi_insert_sql(Dialect::Mysql, &table, columns, chunk.len()) + &tail;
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

    async fn open_utc(&self) -> Result<Option<std::sync::Arc<dyn Connection>>, AppError> {
        let d = Self::with_pool(self.opts.clone(), self.setup.clone(), true).await?;
        Ok(Some(std::sync::Arc::new(d)))
    }

    async fn close(&self) {
        self.txs.clear();
        self.pool.close().await;
    }
}

fn sets_session(stmt: &str) -> bool {
    stmt.split_whitespace().next().is_some_and(|w| w.eq_ignore_ascii_case("set"))
}

#[cfg(test)]
mod tests {
    use super::{any_int, readable_text};

    /// v1.3.0 to v1.5.0 insisted on an unsigned CONNECTION_ID(), and no query
    /// ran on servers that send a signed one.
    #[tokio::test]
    #[ignore = "needs a throwaway server: DBC_TEST_MYSQL_PORT"]
    async fn any_int_reads_signed_and_unsigned() {
        use sqlx::Connection;
        let port = std::env::var("DBC_TEST_MYSQL_PORT").expect("set DBC_TEST_MYSQL_PORT");
        let url = format!("mysql://root@127.0.0.1:{port}?ssl-mode=disabled");
        let mut c = sqlx::MySqlConnection::connect(&url).await.unwrap();
        let sql = "SELECT CAST(7 AS SIGNED), CAST(7 AS UNSIGNED), NULL, 'x'";
        let row = sqlx::query(sql).fetch_one(&mut c).await.unwrap();
        assert_eq!(any_int(&row, 0).unwrap(), 7);
        assert_eq!(any_int(&row, 1).unwrap(), 7);
        assert!(any_int(&row, 2).is_err() && any_int(&row, 3).is_err());
    }

    #[test]
    fn text_in_a_binary_looking_column_is_text() {
        assert_eq!(readable_text("{\"a\": \"việt\"}\n".as_bytes()).as_deref(), Some("{\"a\": \"việt\"}\n"));
        assert_eq!(readable_text(b"\x89PNG\r\n"), None);
        assert_eq!(readable_text(b"a\0b"), None);
    }
}
