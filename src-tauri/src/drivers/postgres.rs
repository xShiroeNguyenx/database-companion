use async_trait::async_trait;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgRow};
use sqlx::{Column, PgPool, Row, TypeInfo, ValueRef};

use crate::core::csv_import::copy_csv_line;
use crate::core::driver::{Capabilities, Connection, ScriptOutcome};
use crate::core::query::{
    OnDuplicate,
    AppliedChanges, CheckDef, ColumnDef, ColumnInfo, DdlPlan, Entity, EntityMeta, EntityPath, ExecOpts, FkDef,
    FkInfo, IndexDef,
    IndexInfo, Namespace, NamespacePath, QueryInput, QueryResult, RowChange, TableDef,
};
use crate::core::session::SessionRegistry;
use crate::core::transaction::{TxAction, TxPool, TxState};
use crate::core::value::DbValue;
use crate::error::AppError;

use super::ddl_gen::{pg_alter, pg_create, pg_serial_to_identity};
use super::sql_common::{
    on_duplicate_sql,
    build_row_change_sql, build_select_cell, Dialect, MAX_CELL_BYTES,
};
use super::sql_exec::{apply_session_setup, preflight_session_setup, fetch_all_static, run_script, run_statements_isolated};

pub struct PostgresDriver {
    pool: PgPool,
    txs: TxPool<sqlx::Postgres>,
    /// For the extra connection that stops a query (see `cancel_backend`).
    opts: PgConnectOptions,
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
            .connect_with(opts.clone())
            .await
            .map_err(|e| AppError::Driver(e.to_string()))?;
        Ok(Self { pool, txs: TxPool::new(Dialect::Postgres), opts })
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
             CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, pos) \
             JOIN pg_attribute a ON a.attrelid = tc.oid AND a.attnum = k.attnum \
             WHERE n.nspname = $1 AND tc.relname = $2 AND NOT i.indisprimary \
             ORDER BY ic.relname, k.pos",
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
            // conkey and confkey pair up by position; information_schema
            // cannot tell which column of a composite key references which.
            "SELECT con.conname, a.attname, rc.relname, ra.attname, rn.nspname \
             FROM pg_constraint con \
             JOIN pg_class c ON c.oid = con.conrelid \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             JOIN pg_class rc ON rc.oid = con.confrelid \
             JOIN pg_namespace rn ON rn.oid = rc.relnamespace \
             CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(col, ref, pos) \
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.col \
             JOIN pg_attribute ra ON ra.attrelid = rc.oid AND ra.attnum = k.ref \
             WHERE con.contype = 'f' AND n.nspname = $1 AND c.relname = $2 \
             ORDER BY con.conname, k.pos",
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

    async fn table_def(&self, entity: &EntityPath) -> Result<TableDef, AppError> {
        let schema = entity.namespace.schema.clone().unwrap_or_else(|| "public".into());
        let mut def = TableDef { name: entity.name.clone(), ..Default::default() };
        let head = sqlx::query(
            "SELECT c.oid::int8, obj_description(c.oid, 'pg_class'), \
                    CASE WHEN c.relkind = 'p' THEN 'PARTITION BY ' || pg_get_partkeydef(c.oid) END, \
                    c.relispartition, \
                    EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid) \
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'f')",
        )
        .bind(&schema)
        .bind(&entity.name)
        .fetch_optional(&self.pool)
        .await?
        .ok_or_else(|| AppError::Query(format!("no table '{}'", entity.name)))?;
        let oid: i64 = head.get(0);
        def.options.comment = head.get(1);
        def.options.partition = head.get(2);
        if head.get::<bool, _>(3) {
            def.warnings.push("this table is a partition of another table".into());
        } else if head.get::<bool, _>(4) {
            def.warnings.push("this table inherits from another table".into());
        }

        // to_jsonb: attgenerated does not exist before PostgreSQL 12.
        let cols = sqlx::query(
            "SELECT a.attname::text, format_type(a.atttypid, a.atttypmod), a.attnotnull, \
                    pg_get_expr(d.adbin, d.adrelid), a.attidentity::text, \
                    COALESCE(to_jsonb(a)->>'attgenerated', ''), \
                    CASE WHEN a.attcollation <> t.typcollation THEN co.collname::text END, \
                    col_description(a.attrelid, a.attnum::int4) \
             FROM pg_attribute a \
             JOIN pg_type t ON t.oid = a.atttypid \
             LEFT JOIN pg_collation co ON co.oid = a.attcollation \
             LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
             WHERE a.attrelid = $1::int8::oid AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY a.attnum",
        )
        .bind(oid)
        .fetch_all(&self.pool)
        .await?;
        for r in &cols {
            let name: String = r.get(0);
            let expr: Option<String> = r.get(3);
            let identity: String = r.get(4);
            let generated = !r.get::<String, _>(5).is_empty();
            def.columns.push(ColumnDef {
                original_name: Some(name.clone()),
                name,
                data_type: r.get(1),
                nullable: !r.get::<bool, _>(2),
                default: if generated { None } else { expr.clone() },
                generated: if generated { expr } else { None },
                generated_stored: generated,
                auto_increment: !identity.is_empty(),
                extra: (identity == "a").then(|| "ALWAYS".to_string()),
                collation: r.get(6),
                comment: r.get(7),
                ..Default::default()
            });
        }

        let cons = sqlx::query(
            "SELECT con.conname::text, con.contype::text, pg_get_constraintdef(con.oid), \
                    ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(n, pos) \
                          JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.pos), \
                    ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(n, pos) \
                          JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.pos), \
                    rc.relname::text, rn.nspname::text, con.confdeltype::text, con.confupdtype::text, \
                    con.confmatchtype::text, con.condeferrable, con.condeferred, con.convalidated \
             FROM pg_constraint con \
             LEFT JOIN pg_class rc ON rc.oid = con.confrelid \
             LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace \
             WHERE con.conrelid = $1::int8::oid ORDER BY con.conname",
        )
        .bind(oid)
        .fetch_all(&self.pool)
        .await?;
        for r in &cons {
            let name: String = r.get(0);
            let text: String = r.get(2);
            let columns: Vec<String> = r.get(3);
            match r.get::<String, _>(1).as_str() {
                "p" => {
                    for c in def.columns.iter_mut().filter(|c| columns.contains(&c.name)) {
                        c.is_pk = true;
                    }
                    def.pk_name = Some(name);
                    def.pk_columns = columns;
                }
                "c" => {
                    let (expr, extra) = split_check(&text);
                    def.checks.push(CheckDef { name, expr, extra });
                }
                "f" => {
                    let mut extra: Vec<&str> = Vec::new();
                    if r.get::<String, _>(9) == "f" {
                        extra.push("MATCH FULL");
                    }
                    if r.get::<bool, _>(10) {
                        extra.push("DEFERRABLE");
                    }
                    if r.get::<bool, _>(11) {
                        extra.push("INITIALLY DEFERRED");
                    }
                    if !r.get::<bool, _>(12) {
                        extra.push("NOT VALID");
                    }
                    let ref_schema: Option<String> = r.get(6);
                    def.foreign_keys.push(FkDef {
                        name,
                        columns,
                        ref_table: r.get::<Option<String>, _>(5).unwrap_or_default(),
                        ref_columns: r.get(4),
                        on_delete: fk_action(&r.get::<String, _>(7)),
                        on_update: fk_action(&r.get::<String, _>(8)),
                        ref_schema: ref_schema.filter(|s| *s != schema),
                        extra: (!extra.is_empty()).then(|| extra.join(" ")),
                    });
                }
                // Unique constraints come with their index below.
                "u" | "n" | "t" => {}
                _ => def.warnings.push(format!("constraint {name}: {text}")),
            }
        }

        // An index is "simple" when a list of columns says it all.
        let idx = sqlx::query(
            "SELECT ic.relname::text, i.indisunique, pg_get_indexdef(i.indexrelid), con.oid IS NOT NULL, \
                    COALESCE(con.condeferrable, false), COALESCE(con.condeferred, false), \
                    am.amname = 'btree' AND i.indpred IS NULL AND i.indexprs IS NULL \
                      AND ic.reloptions IS NULL \
                      AND i.indnatts = array_length(i.indclass::oid[], 1) \
                      AND 0 = ALL (i.indoption::int2[]) \
                      AND NOT EXISTS (SELECT 1 FROM pg_opclass oc WHERE oc.oid = ANY (i.indclass::oid[]) AND NOT oc.opcdefault), \
                    ARRAY(SELECT a.attname::text FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(n, pos) \
                          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n ORDER BY k.pos) \
             FROM pg_index i \
             JOIN pg_class ic ON ic.oid = i.indexrelid \
             JOIN pg_am am ON am.oid = ic.relam \
             LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid AND con.contype = 'u' \
             WHERE i.indrelid = $1::int8::oid AND NOT i.indisprimary AND NOT i.indisexclusion \
             ORDER BY ic.relname",
        )
        .bind(oid)
        .fetch_all(&self.pool)
        .await?;
        for r in &idx {
            let text: String = r.get(2);
            let constraint: bool = r.get(3);
            let simple: bool = r.get(6);
            let extra = match (r.get::<bool, _>(4), r.get::<bool, _>(5)) {
                (true, true) => Some("DEFERRABLE INITIALLY DEFERRED".to_string()),
                (true, false) => Some("DEFERRABLE".to_string()),
                _ => None,
            };
            let collated = text.contains(" COLLATE ") || text.contains(" NULLS NOT DISTINCT");
            def.indexes.push(IndexDef {
                name: r.get(0),
                columns: r.get(7),
                unique: r.get(1),
                constraint,
                definition: if (simple && !collated) || constraint {
                    None
                } else {
                    text.find(" USING ").map(|i| text[i + 1..].to_string())
                },
                extra,
                ..Default::default()
            });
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
                let init = opts
                    .namespace
                    .as_ref()
                    .and_then(|ns| ns.schema.as_ref())
                    .filter(|s| !s.is_empty())
                    .map(|s| format!("SET search_path TO {}", Self::q(s)));
                run_script(
                    &self.pool,
                    &self.txs,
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

    async fn transaction(
        &self,
        id: &str,
        action: TxAction,
        sessions: &SessionRegistry,
    ) -> Result<TxState, AppError> {
        self.txs.act(id, action, sessions).await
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

    async fn cancel_backend(&self, id: i64) -> Result<(), AppError> {
        use sqlx::{ConnectOptions, Connection as _, Executor};
        let mut conn = self.opts.connect().await?;
        let res = conn.execute(format!("SELECT pg_cancel_backend({id})").as_str()).await;
        let _ = conn.close().await;
        res.map(|_| ()).map_err(AppError::from)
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
                let mut table = self.table_def(entity).await?;
                pg_serial_to_identity(&mut table);
                let mut sql = String::from("-- Reconstructed from the catalog (not the original DDL)\n");
                for w in &table.warnings {
                    sql.push_str(&format!("-- Not included: {}\n", w.replace('\n', " ")));
                }
                sql.push_str(&pg_create(schema, &table)?.join(";\n"));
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
                pg_create(namespace.schema.as_deref().unwrap_or("public"), table)
            }
            DdlPlan::Drop { namespace, name } => {
                let schema = namespace.schema.as_deref().unwrap_or("public");
                Ok(vec![format!("DROP TABLE {}.{}", Self::q(schema), Self::q(name))])
            }
            DdlPlan::Alter { namespace, from, to } => {
                pg_alter(namespace.schema.as_deref().unwrap_or("public"), from, to)
            }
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
        on_dup: &OnDuplicate,
    ) -> Result<u64, AppError> {
        use sqlx::Executor;
        let cols = columns.iter().map(|c| Self::q(c)).collect::<Vec<_>>().join(", ");
        let target = Self::qualified(entity);
        let tail = on_duplicate_sql(Dialect::Postgres, columns, on_dup)?;
        let staged = *on_dup != OnDuplicate::Fail;
        let mut tx = self.pool.begin().await?;
        // COPY has no ON CONFLICT, so those rows go through a temporary table.
        if staged {
            (&mut *tx)
                .execute(
                    format!("CREATE TEMP TABLE __dbc_import ON COMMIT DROP AS SELECT {cols} FROM {target} WITH NO DATA")
                        .as_str(),
                )
                .await?;
            (&mut *tx).execute("ALTER TABLE pg_temp.__dbc_import ADD COLUMN __dbc_n bigserial").await?;
        }
        let into = if staged { "pg_temp.__dbc_import" } else { target.as_str() };
        let stmt = format!("COPY {into} ({cols}) FROM STDIN WITH (FORMAT csv, NULL '\\N')");
        let mut copy = tx.copy_in_raw(&stmt).await?;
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
        let copied = copy.finish().await?;
        if staged {
            // One statement cannot update a row twice: of rows with the same
            // key, the last one in the file wins.
            let select = match on_dup {
                OnDuplicate::Update(keys) => {
                    let k = keys.iter().map(|c| Self::q(c)).collect::<Vec<_>>().join(", ");
                    format!("SELECT DISTINCT ON ({k}) {cols} FROM pg_temp.__dbc_import ORDER BY {k}, __dbc_n DESC")
                }
                _ => format!("SELECT {cols} FROM pg_temp.__dbc_import ORDER BY __dbc_n"),
            };
            let sql = format!("INSERT INTO {target} ({cols}) OVERRIDING SYSTEM VALUE {select}{tail}");
            (&mut *tx).execute(sql.as_str()).await?;
        }
        tx.commit().await?;
        Ok(copied)
    }

    async fn close(&self) {
        self.txs.clear();
        self.pool.close().await;
    }
}

/// `CHECK ((a > 0)) NO INHERIT` → the expression and what follows it.
fn split_check(text: &str) -> (String, Option<String>) {
    let body = text.strip_prefix("CHECK (").unwrap_or(text);
    let (mut depth, mut in_str, mut in_ident) = (1i32, false, false);
    for (i, c) in body.char_indices() {
        match c {
            '\'' if !in_ident => in_str = !in_str,
            '"' if !in_str => in_ident = !in_ident,
            '(' if !in_str && !in_ident => depth += 1,
            ')' if !in_str && !in_ident => {
                depth -= 1;
                if depth == 0 {
                    let rest = body[i + 1..].trim();
                    return (body[..i].to_string(), (!rest.is_empty()).then(|| rest.to_string()));
                }
            }
            _ => {}
        }
    }
    (body.to_string(), None)
}

fn fk_action(code: &str) -> Option<String> {
    match code {
        "c" => Some("CASCADE".into()),
        "n" => Some("SET NULL".into()),
        "d" => Some("SET DEFAULT".into()),
        "r" => Some("RESTRICT".into()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_text_is_split_at_its_own_parenthesis() {
        assert_eq!(split_check("CHECK ((a > 0))"), ("(a > 0)".into(), None));
        assert_eq!(
            split_check("CHECK ((n <> ')'::text)) NO INHERIT"),
            ("(n <> ')'::text)".into(), Some("NO INHERIT".into()))
        );
    }
}
