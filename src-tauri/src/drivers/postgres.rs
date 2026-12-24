use async_trait::async_trait;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgRow};
use sqlx::{Column, PgPool, Row, TypeInfo, ValueRef};

use crate::core::csv_import::copy_csv_line;
use crate::core::driver::{Capabilities, Connection, ScriptOutcome};
use crate::core::query::{
    AppliedChanges, ColumnInfo, DdlPlan, Entity, EntityMeta, EntityPath, ExecOpts, FkInfo,
    IndexInfo, Namespace, NamespacePath, QueryInput, QueryResult, RowChange, TableDef,
};
use crate::core::session::SessionRegistry;
use crate::core::value::DbValue;
use crate::error::AppError;

use super::sql_common::{
    build_row_change_sql, build_select_cell, create_table_sql, Dialect, MAX_CELL_BYTES,
};
use super::sql_exec::{apply_session_setup, preflight_session_setup, fetch_all_static, run_script, run_statements_isolated};

pub struct PostgresDriver {
    pool: PgPool,
}

pub struct PostgresConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    pub database: Option<String>,
    /// "disabled" | "preferred" | "required" | "verify_ca" (default prefer).
    pub ssl_mode: String,
    pub ssl_ca_path: String,
    /// Client certificate and key (PEM) for `cert` authentication.
    pub ssl_cert_path: String,
    pub ssl_key_path: String,
    /// Run on every new pooled connection.
    pub setup: crate::core::admin::SessionSetup,
}

impl PostgresDriver {
    pub async fn connect(cfg: PostgresConfig) -> Result<Self, AppError> {
        use sqlx::postgres::PgSslMode;
        let mut opts = PgConnectOptions::new()
            .host(&cfg.host)
            .port(cfg.port)
            .username(&cfg.user)
            .password(&cfg.password)
            .database(cfg.database.as_deref().filter(|d| !d.is_empty()).unwrap_or("postgres"))
            .ssl_mode(match cfg.ssl_mode.as_str() {
                "disabled" => PgSslMode::Disable,
                "required" => PgSslMode::Require,
                // Hostname check is skipped (VerifyCa, not VerifyFull) so it
                // also works through an SSH tunnel to 127.0.0.1.
                "verify_ca" => PgSslMode::VerifyCa,
                _ => PgSslMode::Prefer,
            });
        if !cfg.ssl_ca_path.is_empty() {
            opts = opts.ssl_root_cert(&cfg.ssl_ca_path);
        }
        if !cfg.ssl_cert_path.is_empty() {
            opts = opts.ssl_client_cert(&cfg.ssl_cert_path);
        }
        if !cfg.ssl_key_path.is_empty() {
            opts = opts.ssl_client_key(&cfg.ssl_key_path);
        }
        preflight_session_setup::<sqlx::Postgres>(&opts, &cfg.setup).await?;
        let pool = PgPoolOptions::new()
            .max_connections(4)
            .acquire_timeout(std::time::Duration::from_secs(10))
            .after_connect({
                let setup = std::sync::Arc::new(cfg.setup.clone());
                move |conn, _meta| {
                    let setup = setup.clone();
                    Box::pin(async move { apply_session_setup::<sqlx::Postgres>(conn, &setup).await })
                }
            })
            .connect_with(opts)
            .await
            .map_err(|e| AppError::Driver(e.to_string()))?;
        Ok(Self { pool })
    }

    fn q(ident: &str) -> String {
        Dialect::Postgres.quote_ident(ident)
    }

    fn qualified(entity: &EntityPath) -> String {
        let schema = entity.namespace.schema.as_deref().unwrap_or("public");
        format!("{}.{}", Self::q(schema), Self::q(&entity.name))
    }
}

fn decode_row(row: &PgRow) -> Result<Vec<DbValue>, AppError> {
    let mut out = Vec::with_capacity(row.columns().len());
    for i in 0..row.columns().len() {
        let raw = row.try_get_raw(i).map_err(|e| AppError::Query(e.to_string()))?;
        if raw.is_null() {
            out.push(DbValue::Null);
            continue;
        }
        let t = row.columns()[i].type_info().name().to_uppercase();
        let v = match t.as_str() {
            "BOOL" => row.try_get::<bool, _>(i).map(DbValue::Bool).ok(),
            "INT2" => row.try_get::<i16, _>(i).map(|n| DbValue::Int(n as i64)).ok(),
            "INT4" => row.try_get::<i32, _>(i).map(|n| DbValue::Int(n as i64)).ok(),
            "INT8" | "OID" => row.try_get::<i64, _>(i).map(DbValue::Int).ok(),
            "FLOAT4" => row.try_get::<f32, _>(i).map(|f| DbValue::Float(f as f64)).ok(),
            "FLOAT8" => row.try_get::<f64, _>(i).map(DbValue::Float).ok(),
            "NUMERIC" => row
                .try_get::<rust_decimal::Decimal, _>(i)
                .map(|d| DbValue::Decimal(d.to_string()))
                .ok(),
            "TEXT" | "VARCHAR" | "BPCHAR" | "NAME" | "CHAR" | "CITEXT" => {
                row.try_get::<String, _>(i).map(DbValue::text).ok()
            }
            "BYTEA" => row.try_get::<Vec<u8>, _>(i).map(|b| DbValue::bytes(&b)).ok(),
            "DATE" => row
                .try_get::<chrono::NaiveDate, _>(i)
                .map(|d| DbValue::DateTime(d.to_string()))
                .ok(),
            "TIME" => row
                .try_get::<chrono::NaiveTime, _>(i)
                .map(|d| DbValue::DateTime(d.to_string()))
                .ok(),
            "TIMESTAMP" => row
                .try_get::<chrono::NaiveDateTime, _>(i)
                .map(|d| DbValue::DateTime(d.to_string()))
                .ok(),
            "TIMESTAMPTZ" => row
                .try_get::<chrono::DateTime<chrono::Utc>, _>(i)
                .map(|d| DbValue::DateTime(d.to_rfc3339()))
                .ok(),
            "UUID" => row
                .try_get::<uuid::Uuid, _>(i)
                .map(|u| DbValue::Text(u.to_string()))
                .ok(),
            "JSON" | "JSONB" => row.try_get::<serde_json::Value, _>(i).map(DbValue::Json).ok(),
            _ => None,
        };
        let v = v
            .or_else(|| row.try_get::<String, _>(i).map(DbValue::text).ok())
            .or_else(|| row.try_get::<i64, _>(i).map(DbValue::Int).ok())
            .or_else(|| row.try_get::<f64, _>(i).map(DbValue::Float).ok())
            .unwrap_or_else(|| DbValue::Text(format!("<undecodable: {t}>")));
        out.push(v);
    }
    Ok(out)
}

fn affected(r: &sqlx::postgres::PgQueryResult) -> u64 {
    r.rows_affected()
}

/// Full-fidelity single-cell decode for the inspector — NO preview truncation
/// (capped at `MAX_CELL_BYTES`). Only text/bytea columns are fetched this way.
fn decode_cell_full(row: &PgRow) -> Result<DbValue, AppError> {
    use base64::Engine;
    let raw = row.try_get_raw(0).map_err(|e| AppError::Query(e.to_string()))?;
    if raw.is_null() {
        return Ok(DbValue::Null);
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
    if let Ok(s) = row.try_get::<String, _>(0) {
        if s.len() > MAX_CELL_BYTES {
            return Err(AppError::Query("value larger than 50MB — export it instead".into()));
        }
        return Ok(DbValue::Text(s));
    }
    Ok(decode_row(row)?.into_iter().next().unwrap_or(DbValue::Null))
}

#[async_trait]
impl Connection for PostgresDriver {
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            sql: true,
            schemas: true,
            edit_rows: true,
            ddl: true,
            erd: true,
            ..Default::default()
        }
    }

    async fn ping(&self) -> Result<(), AppError> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }

    async fn namespaces(&self) -> Result<Vec<Namespace>, AppError> {
        let rows = sqlx::query(
            "SELECT nspname FROM pg_namespace \
             WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' \
             ORDER BY nspname",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .iter()
            .map(|r| Namespace {
                name: r.get::<String, _>(0),
                kind: "schema".into(),
                children: None,
            })
            .collect())
    }

    async fn entities(&self, ns: &NamespacePath) -> Result<Vec<Entity>, AppError> {
        let schema = ns.schema.clone().unwrap_or_else(|| "public".into());
        let mut out = Vec::new();

        let rows = sqlx::query(
            "SELECT table_name, table_type FROM information_schema.tables \
             WHERE table_schema = $1 ORDER BY table_name",
        )
        .bind(&schema)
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

        // Functions / procedures (skip aggregates & window functions).
        let routines = sqlx::query(
            "SELECT p.proname, p.prokind FROM pg_proc p \
             JOIN pg_namespace n ON n.oid = p.pronamespace \
             WHERE n.nspname = $1 AND p.prokind IN ('f','p') ORDER BY p.proname",
        )
        .bind(&schema)
        .fetch_all(&self.pool)
        .await?;
        for r in &routines {
            // prokind is the internal "char" type (OID 18) → i8.
            let prokind: i8 = r.get(1);
            out.push(Entity {
                name: r.get(0),
                kind: if prokind == b'p' as i8 { "procedure".into() } else { "function".into() },
                info: None,
            });
        }

        // Triggers (user-defined only).
        let triggers = sqlx::query(
            "SELECT DISTINCT t.tgname FROM pg_trigger t \
             JOIN pg_class c ON c.oid = t.tgrelid \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = $1 AND NOT t.tgisinternal ORDER BY t.tgname",
        )
        .bind(&schema)
        .fetch_all(&self.pool)
        .await?;
        for r in &triggers {
            out.push(Entity { name: r.get(0), kind: "trigger".into(), info: None });
        }

        Ok(out)
    }

    async fn describe(&self, entity: &EntityPath) -> Result<EntityMeta, AppError> {
        let schema = entity.namespace.schema.clone().unwrap_or_else(|| "public".into());

        let pk_rows = sqlx::query(
            "SELECT a.attname FROM pg_index i \
             JOIN pg_class c ON c.oid = i.indrelid \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey) \
             WHERE n.nspname = $1 AND c.relname = $2 AND i.indisprimary",
        )
        .bind(&schema)
        .bind(&entity.name)
        .fetch_all(&self.pool)
        .await?;
        let pk_cols: std::collections::HashSet<String> =
            pk_rows.iter().map(|r| r.get::<String, _>(0)).collect();

        // `format_type` keeps length/precision (varchar(255), numeric(10,2)…)
        // that information_schema.data_type drops — needed to regenerate DDL
        // faithfully for the designer, dumps and structure sync.
        let cols = sqlx::query(
            "SELECT a.attname AS column_name, \
                    format_type(a.atttypid, a.atttypmod) AS data_type, \
                    CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS is_nullable, \
                    pg_get_expr(d.adbin, d.adrelid) AS column_default, \
                    CASE WHEN t.typtype = 'e' THEN \
                      (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) \
                         FROM pg_enum e WHERE e.enumtypid = t.oid) \
                    END AS enum_values \
             FROM pg_attribute a \
             JOIN pg_class c ON c.oid = a.attrelid \
             JOIN pg_type t ON t.oid = a.atttypid \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
             WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY a.attnum",
        )
        .bind(&schema)
        .bind(&entity.name)
        .fetch_all(&self.pool)
        .await?;
        let columns = cols
            .iter()
            .map(|r| {
                let name: String = r.get(0);
                ColumnInfo {
                    is_pk: pk_cols.contains(&name),
                    name,
                    data_type: r.get(1),
                    nullable: r.get::<String, _>(2) == "YES",
                    default: r.get(3),
                    extra: None,
                    enum_values: r.try_get::<Option<Vec<String>>, _>(4).ok().flatten(),
                }
            })
            .collect();

        let idx = sqlx::query(
            "SELECT ic.relname, i.indisunique, a.attname \
             FROM pg_index i \
             JOIN pg_class ic ON ic.oid = i.indexrelid \
             JOIN pg_class tc ON tc.oid = i.indrelid \
             JOIN pg_namespace n ON n.oid = tc.relnamespace \
             JOIN pg_attribute a ON a.attrelid = tc.oid AND a.attnum = ANY(i.indkey) \
             WHERE n.nspname = $1 AND tc.relname = $2 AND NOT i.indisprimary \
             ORDER BY ic.relname",
        )
        .bind(&schema)
        .bind(&entity.name)
        .fetch_all(&self.pool)
        .await?;
        let mut indexes: Vec<IndexInfo> = Vec::new();
        for r in &idx {
            let name: String = r.get(0);
            let unique: bool = r.get(1);
            let col: String = r.get(2);
            match indexes.last_mut() {
                Some(last) if last.name == name => last.columns.push(col),
                _ => indexes.push(IndexInfo { name, columns: vec![col], unique }),
            }
        }

        let fks = sqlx::query(
            "SELECT tc.constraint_name, kcu.column_name, ccu.table_name, ccu.column_name, \
                    ccu.table_schema \
             FROM information_schema.table_constraints tc \
             JOIN information_schema.key_column_usage kcu \
               ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema \
             JOIN information_schema.constraint_column_usage ccu \
               ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema \
             WHERE tc.constraint_type = 'FOREIGN KEY' \
               AND tc.table_schema = $1 AND tc.table_name = $2 \
             ORDER BY tc.constraint_name",
        )
        .bind(&schema)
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
                let init = opts
                    .namespace
                    .as_ref()
                    .and_then(|ns| ns.schema.as_ref())
                    .filter(|s| !s.is_empty())
                    .map(|s| format!("SET search_path TO {}", Self::q(s)));
                run_script(
                    &self.pool,
                    Dialect::Postgres,
                    &text,
                    &opts,
                    sessions,
                    init,
                    decode_row,
                    affected,
                )
                .await
            }
            _ => Err(AppError::Unsupported("only SQL on PostgreSQL".into())),
        }
    }

    /// PG is strict about bound parameter types (a TEXT param cannot fill a
    /// timestamp column), so row edits execute the literal-inlined preview
    /// statements. Escaping is handled by `DbValue::to_sql_literal`.
    async fn apply_row_changes(
        &self,
        entity: &EntityPath,
        changes: Vec<RowChange>,
        dry_run: bool,
    ) -> Result<AppliedChanges, AppError> {
        let table = Self::qualified(entity);
        let mut statements = Vec::with_capacity(changes.len());
        for ch in &changes {
            let (_, _, preview) = build_row_change_sql(Dialect::Postgres, &table, ch)?;
            statements.push(preview);
        }
        if dry_run {
            return Ok(AppliedChanges { statements, affected: 0 });
        }
        let mut tx = self.pool.begin().await?;
        let mut total = 0u64;
        for stmt in &statements {
            total += sqlx::query(stmt).execute(&mut *tx).await?.rows_affected();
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
        // Mirror apply_row_changes: PG executes the escaped literal directly.
        let (_, _, literal) = build_select_cell(Dialect::Postgres, &table, column, &pk)?;
        let row = sqlx::query(&literal)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| AppError::Query("row not found".into()))?;
        decode_cell_full(&row)
    }

    async fn process_list(&self) -> Result<QueryResult, AppError> {
        fetch_all_static(
            &self.pool,
            "SELECT pid, usename, datname, state, wait_event_type, query, query_start \
             FROM pg_stat_activity WHERE pid <> pg_backend_pid() ORDER BY query_start NULLS LAST",
            decode_row,
            affected,
        )
        .await
    }

    async fn kill_process(&self, id: &str) -> Result<(), AppError> {
        use sqlx::Executor;
        let pid: i32 = id
            .trim()
            .parse()
            .map_err(|_| AppError::Query(format!("invalid pid '{id}'")))?;
        self.pool.execute(format!("SELECT pg_terminate_backend({pid})").as_str()).await?;
        Ok(())
    }

    async fn server_info(&self) -> Result<QueryResult, AppError> {
        fetch_all_static(
            &self.pool,
            "SELECT name, setting, unit, short_desc FROM pg_settings ORDER BY name",
            decode_row,
            affected,
        )
        .await
    }

    async fn list_users(&self) -> Result<QueryResult, AppError> {
        fetch_all_static(
            &self.pool,
            "SELECT rolname AS role, rolsuper AS superuser, rolcreatedb AS createdb, \
                    rolcanlogin AS can_login, rolconnlimit AS conn_limit \
             FROM pg_roles ORDER BY rolname",
            decode_row,
            affected,
        )
        .await
    }

    async fn user_grants(&self, user: &str) -> Result<Vec<String>, AppError> {
        use sqlx::Row;
        // Best-effort, read-only: table privileges granted to the role.
        let rows = sqlx::query(
            "SELECT table_schema || '.' || table_name || ': ' \
                    || string_agg(DISTINCT privilege_type, ', ') AS line \
             FROM information_schema.role_table_grants WHERE grantee = $1 \
             GROUP BY table_schema, table_name ORDER BY 1",
        )
        .bind(user)
        .fetch_all(&self.pool)
        .await?;
        let mut out = Vec::with_capacity(rows.len());
        for r in &rows {
            if let Ok(Some(s)) = r.try_get::<Option<String>, _>(0) {
                out.push(s);
            }
        }
        Ok(out)
    }

    async fn object_definition(&self, entity: &EntityPath, kind: &str) -> Result<String, AppError> {
        let schema = entity.namespace.schema.as_deref().unwrap_or("public");
        let qualified = Self::qualified(entity);
        match kind {
            "view" => {
                let def: String = sqlx::query_scalar("SELECT pg_get_viewdef($1::regclass, true)")
                    .bind(&qualified)
                    .fetch_one(&self.pool)
                    .await?;
                Ok(format!("CREATE OR REPLACE VIEW {qualified} AS\n{def}"))
            }
            "function" | "procedure" => {
                let def: Option<String> = sqlx::query_scalar(
                    "SELECT pg_get_functiondef(p.oid) FROM pg_proc p \
                     JOIN pg_namespace n ON n.oid = p.pronamespace \
                     WHERE n.nspname = $1 AND p.proname = $2 LIMIT 1",
                )
                .bind(schema)
                .bind(&entity.name)
                .fetch_optional(&self.pool)
                .await?;
                def.ok_or_else(|| AppError::Query(format!("no definition for '{}'", entity.name)))
            }
            "trigger" => {
                let def: Option<String> = sqlx::query_scalar(
                    "SELECT pg_get_triggerdef(t.oid) FROM pg_trigger t \
                     JOIN pg_class c ON c.oid = t.tgrelid \
                     JOIN pg_namespace n ON n.oid = c.relnamespace \
                     WHERE n.nspname = $1 AND t.tgname = $2 AND NOT t.tgisinternal LIMIT 1",
                )
                .bind(schema)
                .bind(&entity.name)
                .fetch_optional(&self.pool)
                .await?;
                def.ok_or_else(|| AppError::Query(format!("no definition for '{}'", entity.name)))
            }
            _ => {
                // PG has no SHOW CREATE TABLE — rebuild from the catalog.
                let meta = self.describe(entity).await?;
                let table = crate::core::query::TableDef {
                    name: entity.name.clone(),
                    columns: meta
                        .columns
                        .iter()
                        .map(|c| crate::core::query::ColumnDef {
                            name: c.name.clone(),
                            original_name: None,
                            data_type: c.data_type.clone(),
                            nullable: c.nullable,
                            default: c.default.clone(),
                            is_pk: c.is_pk,
                            auto_increment: false,
                        })
                        .collect(),
                    indexes: meta
                        .indexes
                        .iter()
                        .filter(|i| !i.name.ends_with("_pkey"))
                        .map(|i| crate::core::query::IndexDef {
                            name: i.name.clone(),
                            columns: i.columns.clone(),
                            unique: i.unique,
                        })
                        .collect(),
                    foreign_keys: meta
                        .foreign_keys
                        .iter()
                        .map(|f| crate::core::query::FkDef {
                            name: f.name.clone(),
                            columns: f.columns.clone(),
                            ref_table: f.ref_table.clone(),
                            ref_columns: f.ref_columns.clone(),
                            on_delete: None,
                            on_update: None,
                        })
                        .collect(),
                };
                let mut sql = String::from("-- Reconstructed from the catalog (not the original DDL)\n");
                sql.push_str(&create_table_sql(Dialect::Postgres, &qualified, &table).join(";\n"));
                sql.push(';');
                Ok(sql)
            }
        }
    }

    async fn table_info(&self, entity: &EntityPath) -> Result<serde_json::Value, AppError> {
        let schema = entity.namespace.schema.as_deref().unwrap_or("public");
        let row = sqlx::query(
            "SELECT c.reltuples::bigint, pg_total_relation_size(c.oid), \
                    pg_relation_size(c.oid), c.relkind::text \
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = $1 AND c.relname = $2",
        )
        .bind(schema)
        .bind(&entity.name)
        .fetch_optional(&self.pool)
        .await?
        .ok_or_else(|| AppError::Query(format!("no info for '{}'", entity.name)))?;
        Ok(serde_json::json!({
            "rows_estimate": row.try_get::<i64, _>(0).unwrap_or(0),
            "total_size": row.try_get::<i64, _>(1).unwrap_or(0),
            "table_size": row.try_get::<i64, _>(2).unwrap_or(0),
            "relkind": row.try_get::<String, _>(3).unwrap_or_default(),
        }))
    }

    async fn table_ops(
        &self,
        entity: &EntityPath,
        op: &str,
        arg: &str,
    ) -> Result<Vec<String>, AppError> {
        let schema = entity.namespace.schema.as_deref().unwrap_or("public");
        let src = Self::qualified(entity);
        let target = format!("{}.{}", Self::q(schema), Self::q(arg));
        Ok(match op {
            "rename" => vec![format!("ALTER TABLE {src} RENAME TO {}", Self::q(arg))],
            "truncate" => vec![format!("TRUNCATE TABLE {src}")],
            "drop" => vec![format!("DROP TABLE {src}")],
            "duplicate" => vec![
                format!("CREATE TABLE {target} (LIKE {src} INCLUDING ALL)"),
                format!("INSERT INTO {target} SELECT * FROM {src}"),
            ],
            other => return Err(AppError::Unsupported(format!("table op '{other}'"))),
        })
    }

    async fn generate_ddl(&self, plan: &DdlPlan) -> Result<Vec<String>, AppError> {
        match plan {
            DdlPlan::Create { namespace, table } => {
                let schema = namespace.schema.as_deref().unwrap_or("public");
                let name = format!("{}.{}", Self::q(schema), Self::q(&table.name));
                Ok(create_table_sql(Dialect::Postgres, &name, table))
            }
            DdlPlan::Drop { namespace, name } => {
                let schema = namespace.schema.as_deref().unwrap_or("public");
                Ok(vec![format!("DROP TABLE {}.{}", Self::q(schema), Self::q(name))])
            }
            DdlPlan::Alter { namespace, from, to } => Ok(pg_alter(namespace, from, to)),
        }
    }

    async fn apply_ddl(&self, statements: Vec<String>) -> Result<(), AppError> {
        use sqlx::Executor;
        let mut tx = self.pool.begin().await?;
        for stmt in &statements {
            (&mut *tx).execute(stmt.as_str()).await?;
        }
        tx.commit().await?;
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

    /// `COPY … FROM STDIN` in CSV form: NULL is the bare `\N` marker and every
    /// value is quoted, so empty strings and a literal `\N` survive. The
    /// server converts the text to each column's type, as it would for COPY.
    async fn bulk_insert_text(
        &self,
        entity: &EntityPath,
        columns: &[String],
        rows: Vec<Vec<Option<String>>>,
    ) -> Result<u64, AppError> {
        use sqlx::postgres::PgPoolCopyExt;
        let cols: Vec<String> = columns.iter().map(|c| Self::q(c)).collect();
        let stmt = format!(
            "COPY {} ({}) FROM STDIN WITH (FORMAT csv, NULL '\\N')",
            Self::qualified(entity),
            cols.join(", ")
        );
        let mut copy = self.pool.copy_in_raw(&stmt).await?;
        let mut buf = String::with_capacity(256 * 1024);
        for row in &rows {
            buf.push_str(&copy_csv_line(row));
            if buf.len() >= 256 * 1024 {
                copy.send(buf.as_bytes()).await?;
                buf.clear();
            }
        }
        if !buf.is_empty() {
            copy.send(buf.as_bytes()).await?;
        }
        Ok(copy.finish().await?)
    }

    async fn close(&self) {
        self.pool.close().await;
    }
}

fn pg_alter(ns: &NamespacePath, from: &TableDef, to: &TableDef) -> Vec<String> {
    let q = |s: &str| Dialect::Postgres.quote_ident(s);
    let schema = ns.schema.as_deref().unwrap_or("public");
    let table_now = format!("{}.{}", q(schema), q(&from.name));
    let mut stmts = Vec::new();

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
            None => {
                let mut s =
                    format!("ALTER TABLE {table_now} ADD COLUMN {} {}", q(&c.name), c.data_type);
                if !c.nullable {
                    s.push_str(" NOT NULL");
                }
                if let Some(d) = &c.default {
                    if !d.is_empty() {
                        s.push_str(&format!(" DEFAULT {d}"));
                    }
                }
                stmts.push(s);
            }
            Some(orig) => {
                let cur_name = if orig != c.name {
                    stmts.push(format!(
                        "ALTER TABLE {table_now} RENAME COLUMN {} TO {}",
                        q(orig),
                        q(&c.name)
                    ));
                    c.name.as_str()
                } else {
                    c.name.as_str()
                };
                if let Some(old) = from_cols.get(orig) {
                    if old.data_type != c.data_type {
                        stmts.push(format!(
                            "ALTER TABLE {table_now} ALTER COLUMN {} TYPE {} USING {}::{}",
                            q(cur_name),
                            c.data_type,
                            q(cur_name),
                            c.data_type
                        ));
                    }
                    if old.nullable != c.nullable {
                        stmts.push(format!(
                            "ALTER TABLE {table_now} ALTER COLUMN {} {} NOT NULL",
                            q(cur_name),
                            if c.nullable { "DROP" } else { "SET" }
                        ));
                    }
                    if old.default != c.default {
                        match &c.default {
                            Some(d) if !d.is_empty() => stmts.push(format!(
                                "ALTER TABLE {table_now} ALTER COLUMN {} SET DEFAULT {d}",
                                q(cur_name)
                            )),
                            _ => stmts.push(format!(
                                "ALTER TABLE {table_now} ALTER COLUMN {} DROP DEFAULT",
                                q(cur_name)
                            )),
                        }
                    }
                }
            }
        }
    }

    // Index diff (indexes are schema-qualified objects in PG).
    let from_ix: std::collections::HashMap<&str, _> =
        from.indexes.iter().map(|i| (i.name.as_str(), i)).collect();
    let to_ix: std::collections::HashMap<&str, _> =
        to.indexes.iter().map(|i| (i.name.as_str(), i)).collect();
    for name in from_ix.keys() {
        if !to_ix.contains_key(name) {
            stmts.push(format!("DROP INDEX {}.{}", q(schema), q(name)));
        }
    }
    for ix in &to.indexes {
        let changed = from_ix
            .get(ix.name.as_str())
            .map(|old| old.columns != ix.columns || old.unique != ix.unique)
            .unwrap_or(true);
        if changed {
            if from_ix.contains_key(ix.name.as_str()) {
                stmts.push(format!("DROP INDEX {}.{}", q(schema), q(&ix.name)));
            }
            stmts.push(format!(
                "CREATE {}INDEX {} ON {table_now} ({})",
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
            stmts.push(format!("ALTER TABLE {table_now} DROP CONSTRAINT {}", q(name)));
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

    if from.name != to.name {
        stmts.push(format!("ALTER TABLE {table_now} RENAME TO {}", q(&to.name)));
    }
    stmts
}
