use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use super::value::DbValue;

/// Where an entity lives. SQL: database (+ schema for PG). Mongo: database.
/// Redis: numeric db index carried in `database` as a string ("0".."15").
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NamespacePath {
    pub database: Option<String>,
    pub schema: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntityPath {
    #[serde(default)]
    pub namespace: NamespacePath,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Namespace {
    pub name: String,
    /// "database" | "schema" | "redis-db"
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<Namespace>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Entity {
    pub name: String,
    /// "table" | "view" | "collection" | "key"
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub info: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub is_pk: bool,
    /// auto_increment, generated, collation… engine-specific extras.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra: Option<String>,
    /// Allowed values of an ENUM/SET column (MySQL `enum(..)`/`set(..)`,
    /// PostgreSQL enum types), in declaration order. Drives the grid's
    /// dropdown editor.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_values: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct IndexInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct FkInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
    /// Database (MySQL) or schema (PostgreSQL) holding `ref_table`, when the
    /// engine reports it. `None` means "same namespace as the table".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ref_schema: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct EntityMeta {
    pub columns: Vec<ColumnInfo>,
    pub indexes: Vec<IndexInfo>,
    pub foreign_keys: Vec<FkInfo>,
    /// Engine-specific info (Redis: key type/TTL; Mongo: "fields inferred").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub info: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind")]
pub enum QueryInput {
    Sql {
        text: String,
    },
    MongoFind {
        collection: String,
        /// Extended JSON strings.
        filter: String,
        projection: Option<String>,
        sort: Option<String>,
        limit: i64,
        skip: u64,
    },
    MongoAggregate {
        collection: String,
        pipeline: String,
    },
    RedisCmd {
        parts: Vec<String>,
    },
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExecOpts {
    #[serde(default)]
    pub namespace: Option<NamespacePath>,
    #[serde(default = "default_batch")]
    pub batch_size: usize,
}

fn default_batch() -> usize {
    500
}

impl Default for ExecOpts {
    fn default() -> Self {
        Self { namespace: None, batch_size: default_batch() }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ColumnMeta {
    pub name: String,
    pub type_name: String,
}

/// A fully-materialized result for a non-final statement in a multi-statement
/// script (capped at `batch_size` rows — no open cursor).
#[derive(Debug, Serialize)]
pub struct StaticResult {
    pub statement: String,
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<DbValue>>,
    pub affected: u64,
    /// More rows existed than were captured.
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
pub struct QueryResult {
    /// Present when an open cursor allows `fetch_more`.
    pub session_id: Option<String>,
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<DbValue>>,
    pub has_more: bool,
    pub affected_rows: u64,
    pub elapsed_ms: u64,
    /// Per-statement notices ("statement 1: 5 rows affected").
    pub messages: Vec<String>,
    /// Earlier statements' result sets (multi-statement scripts). The final
    /// statement stays in `columns`/`rows`/`session_id` above.
    #[serde(default)]
    pub prior_results: Vec<StaticResult>,
}

#[derive(Debug, Serialize)]
pub struct Page {
    pub rows: Vec<Vec<DbValue>>,
    pub has_more: bool,
}

/// One pending grid mutation. `pk` identifies the row (column → value as
/// originally read); `values` carries the new cell values.
#[derive(Debug, Clone, Deserialize)]
pub struct RowChange {
    /// "update" | "insert" | "delete"
    pub op: String,
    #[serde(default)]
    pub pk: BTreeMap<String, DbValue>,
    #[serde(default)]
    pub values: BTreeMap<String, DbValue>,
}

#[derive(Debug, Serialize)]
pub struct AppliedChanges {
    /// Human-readable statements (literals inlined) for the preview dialog.
    pub statements: Vec<String>,
    /// Total rows affected; 0 when `dry_run`.
    pub affected: u64,
}

// ---------- Table designer (DDL) ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColumnDef {
    pub name: String,
    /// Name before an in-designer rename; `None` for new columns.
    #[serde(default)]
    pub original_name: Option<String>,
    pub data_type: String,
    pub nullable: bool,
    #[serde(default)]
    pub default: Option<String>,
    #[serde(default)]
    pub is_pk: bool,
    #[serde(default)]
    pub auto_increment: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IndexDef {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FkDef {
    pub name: String,
    pub columns: Vec<String>,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
    #[serde(default)]
    pub on_delete: Option<String>,
    #[serde(default)]
    pub on_update: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableDef {
    pub name: String,
    pub columns: Vec<ColumnDef>,
    #[serde(default)]
    pub indexes: Vec<IndexDef>,
    #[serde(default)]
    pub foreign_keys: Vec<FkDef>,
}

/// Build a `TableDef` from introspected metadata (for DDL regeneration during
/// data transfer / structure sync). Auto-increment can't be inferred here.
pub fn table_def_from_meta(name: &str, meta: &EntityMeta) -> TableDef {
    TableDef {
        name: name.to_string(),
        columns: meta
            .columns
            .iter()
            .map(|c| ColumnDef {
                name: c.name.clone(),
                original_name: None,
                data_type: c.data_type.clone(),
                nullable: c.nullable,
                default: c.default.clone(),
                is_pk: c.is_pk,
                auto_increment: c.extra.as_deref().is_some_and(|e| {
                    e.to_lowercase().contains("auto_increment")
                }),
            })
            .collect(),
        indexes: meta
            .indexes
            .iter()
            .filter(|i| !i.name.ends_with("_pkey"))
            .map(|i| IndexDef { name: i.name.clone(), columns: i.columns.clone(), unique: i.unique })
            .collect(),
        foreign_keys: meta
            .foreign_keys
            .iter()
            .map(|f| FkDef {
                name: f.name.clone(),
                columns: f.columns.clone(),
                ref_table: f.ref_table.clone(),
                ref_columns: f.ref_columns.clone(),
                on_delete: None,
                on_update: None,
            })
            .collect(),
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind")]
pub enum DdlPlan {
    Create { namespace: NamespacePath, table: TableDef },
    Alter { namespace: NamespacePath, from: TableDef, to: TableDef },
    Drop { namespace: NamespacePath, name: String },
}
