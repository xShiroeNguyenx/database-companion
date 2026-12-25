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
    /// Lets the UI stop this query (`cancel_query`).
    #[serde(default)]
    pub query_id: Option<String>,
    /// Return long texts and binaries whole instead of as previews.
    #[serde(default)]
    pub full_values: bool,
    /// Scripts: end at the first statement that fails. When off, the failures
    /// are listed in `QueryResult::errors` and the rest still runs.
    #[serde(default = "default_true")]
    pub stop_on_error: bool,
    /// Run in the manual transaction of this id instead of committing each
    /// statement. Scripts then always end at the first error.
    #[serde(default)]
    pub tx_id: Option<String>,
    #[serde(skip)]
    pub token: Option<std::sync::Arc<super::session::QueryToken>>,
}

fn default_batch() -> usize {
    500
}

fn default_true() -> bool {
    true
}

impl Default for ExecOpts {
    fn default() -> Self {
        Self {
            namespace: None,
            batch_size: default_batch(),
            query_id: None,
            full_values: false,
            stop_on_error: true,
            tx_id: None,
            token: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ColumnMeta {
    pub name: String,
    pub type_name: String,
}

/// Session settings a stored program keeps from the moment it is created.
/// `None` = the server's global value.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ProgramSession {
    pub sql_mode: Option<String>,
    pub time_zone: Option<String>,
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
    /// Statements that failed while the script went on (`stop_on_error` off).
    #[serde(default)]
    pub errors: Vec<StatementError>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StatementError {
    /// Position in the script, from 1.
    pub index: usize,
    /// Start of the statement, to recognise it by.
    pub statement: String,
    pub message: String,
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

/// What an import does with a row whose key already exists.
#[derive(Debug, Clone, Default, PartialEq)]
pub enum OnDuplicate {
    #[default]
    Fail,
    /// Keep the row in the table.
    Skip,
    /// Overwrite the imported columns, matching on these key columns.
    Update(Vec<String>),
}

#[derive(Debug, Serialize)]
pub struct AppliedChanges {
    /// Human-readable statements (literals inlined) for the preview dialog.
    pub statements: Vec<String>,
    /// Total rows affected; 0 when `dry_run`.
    pub affected: u64,
}

// ---------- Table designer (DDL) ----------
//
// These carry everything the engines report about a table, not only what the
// designer can edit: an ALTER (or a SQLite rebuild) re-states whole clauses, so
// an attribute missing here would be dropped from the user's table.

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ColumnDef {
    pub name: String,
    /// Name before an in-designer rename; `None` for new columns.
    pub original_name: Option<String>,
    pub data_type: String,
    pub nullable: bool,
    /// SQL text of the default, quoted as the engine writes it.
    pub default: Option<String>,
    pub is_pk: bool,
    /// AUTO_INCREMENT, AUTOINCREMENT, or a PostgreSQL identity column.
    pub auto_increment: bool,
    pub comment: Option<String>,
    /// MySQL: only set when the column has a charset but no explicit collation.
    pub charset: Option<String>,
    pub collation: Option<String>,
    /// MySQL `ON UPDATE CURRENT_TIMESTAMP`: the expression.
    pub on_update: Option<String>,
    /// Expression of a generated column.
    pub generated: Option<String>,
    /// STORED rather than VIRTUAL.
    pub generated_stored: bool,
    /// Attributes with no field of their own (INVISIBLE, SRID, MariaDB's
    /// inline CHECK, PostgreSQL's identity ALWAYS), written back verbatim.
    pub extra: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct IndexDef {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
    /// MySQL "FULLTEXT" / "SPATIAL"; PostgreSQL access method for a new index.
    pub kind: Option<String>,
    /// MySQL prefix lengths by column.
    pub prefix: BTreeMap<String, u32>,
    /// Backed by a UNIQUE constraint (PostgreSQL, SQLite), so it is dropped
    /// and created as one.
    pub constraint: bool,
    /// Everything after the index and table name, for an index a column list
    /// cannot describe (expression, DESC, partial, operator class). Such an
    /// index is kept or dropped as a whole, never edited.
    pub definition: Option<String>,
    /// Trailing options (USING HASH, COMMENT, ON CONFLICT).
    pub extra: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct FkDef {
    pub name: String,
    pub columns: Vec<String>,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
    pub on_delete: Option<String>,
    pub on_update: Option<String>,
    /// Database/schema of `ref_table` when it is not the table's own.
    pub ref_schema: Option<String>,
    /// MATCH / DEFERRABLE clauses.
    pub extra: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct CheckDef {
    /// Empty = let the engine name it.
    pub name: String,
    pub expr: String,
    /// NOT ENFORCED, NO INHERIT, NOT VALID.
    pub extra: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TableOptions {
    pub engine: Option<String>,
    pub charset: Option<String>,
    pub collation: Option<String>,
    pub comment: Option<String>,
    /// MySQL next AUTO_INCREMENT value; only written when it was changed.
    pub auto_increment: Option<u64>,
    /// ROW_FORMAT=…, WITHOUT ROWID, STRICT….
    pub extra: Option<String>,
    /// `PARTITION BY …` clause.
    pub partition: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TableDef {
    pub name: String,
    pub columns: Vec<ColumnDef>,
    pub indexes: Vec<IndexDef>,
    pub foreign_keys: Vec<FkDef>,
    pub checks: Vec<CheckDef>,
    pub pk_name: Option<String>,
    /// Primary key columns in key order (may differ from column order).
    pub pk_columns: Vec<String>,
    pub options: TableOptions,
    /// SQLite: CREATE TRIGGER statements, re-created after a rebuild.
    pub triggers: Vec<String>,
    /// Parts of the table this model cannot hold. An engine that has to
    /// rebuild the table refuses to do so while there are any.
    pub warnings: Vec<String>,
}

impl TableDef {
    /// Primary key columns in key order, following renames and is_pk edits.
    pub fn pk_order(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for k in &self.pk_columns {
            let hit = self
                .columns
                .iter()
                .find(|c| c.is_pk && c.original_name.as_deref() == Some(k.as_str()))
                .or_else(|| self.columns.iter().find(|c| c.is_pk && c.name == *k));
            if let Some(c) = hit {
                if !out.contains(&c.name) {
                    out.push(c.name.clone());
                }
            }
        }
        for c in self.columns.iter().filter(|c| c.is_pk) {
            if !out.contains(&c.name) {
                out.push(c.name.clone());
            }
        }
        out
    }

    /// Keep only what another engine can understand (cross-engine transfer).
    /// Generated columns become plain ones holding the copied values.
    pub fn make_portable(&mut self) {
        for c in &mut self.columns {
            c.charset = None;
            c.collation = None;
            c.on_update = None;
            c.generated = None;
            c.generated_stored = false;
            c.extra = None;
        }
        self.indexes.retain(|i| i.definition.is_none() && i.kind.is_none());
        for i in &mut self.indexes {
            i.prefix.clear();
            i.extra = None;
            i.constraint = false;
        }
        for f in &mut self.foreign_keys {
            f.extra = None;
        }
        self.checks.clear();
        self.triggers.clear();
        self.warnings.clear();
        self.options = TableOptions { comment: self.options.comment.take(), ..Default::default() };
    }
}

/// Build a `TableDef` from `describe` alone. This is the fallback for engines
/// without their own `Connection::table_def`, and it only knows columns, keys
/// and foreign keys.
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
                ..Default::default()
            })
            .collect(),
        indexes: meta
            .indexes
            .iter()
            .filter(|i| !i.name.ends_with("_pkey"))
            .map(|i| IndexDef {
                name: i.name.clone(),
                columns: i.columns.clone(),
                unique: i.unique,
                ..Default::default()
            })
            .collect(),
        foreign_keys: meta
            .foreign_keys
            .iter()
            .map(|f| FkDef {
                name: f.name.clone(),
                columns: f.columns.clone(),
                ref_table: f.ref_table.clone(),
                ref_columns: f.ref_columns.clone(),
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind")]
pub enum DdlPlan {
    Create { namespace: NamespacePath, table: Box<TableDef> },
    Alter { namespace: NamespacePath, from: Box<TableDef>, to: Box<TableDef> },
    Drop { namespace: NamespacePath, name: String },
}
