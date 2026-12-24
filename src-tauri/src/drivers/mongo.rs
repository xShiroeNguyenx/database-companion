use async_trait::async_trait;
use futures::TryStreamExt;
use mongodb::bson::{doc, Bson, Document};
use mongodb::Client;

use crate::core::driver::{Capabilities, Connection};
use crate::core::query::{
    AppliedChanges, ColumnInfo, ColumnMeta, Entity, EntityMeta, EntityPath, ExecOpts, IndexInfo,
    Namespace, NamespacePath, QueryInput, QueryResult, RowChange,
};
use crate::core::session::{row_channel, SessionRegistry};
use crate::core::value::DbValue;
use crate::error::AppError;

pub struct MongoDriver {
    client: Client,
}

pub struct MongoConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    /// "disabled" | "preferred" | "required" | "verify_ca".
    pub ssl_mode: String,
    pub ssl_ca_path: String,
}

impl MongoDriver {
    pub async fn connect(cfg: MongoConfig) -> Result<Self, AppError> {
        let mut params = String::from("directConnection=true");
        if cfg.ssl_mode != "disabled" && !cfg.ssl_mode.is_empty() {
            params.push_str("&tls=true");
            if !cfg.ssl_ca_path.is_empty() {
                params.push_str(&format!("&tlsCAFile={}", urlencode(&cfg.ssl_ca_path)));
            }
            // Anything below verify_ca accepts self-signed / hostname mismatch
            // (e.g. when tunnelled to 127.0.0.1).
            if cfg.ssl_mode != "verify_ca" {
                params.push_str("&tlsAllowInvalidCertificates=true&tlsAllowInvalidHostnames=true");
            }
        }
        let uri = if cfg.user.is_empty() {
            format!("mongodb://{}:{}/?{params}", cfg.host, cfg.port)
        } else {
            format!(
                "mongodb://{}:{}@{}:{}/?authSource=admin&{params}",
                urlencode(&cfg.user),
                urlencode(&cfg.password),
                cfg.host,
                cfg.port
            )
        };
        let client = Client::with_uri_str(&uri)
            .await
            .map_err(|e| AppError::Driver(e.to_string()))?;
        // with_uri_str is lazy — force a round-trip so bad credentials fail here.
        client
            .database("admin")
            .run_command(doc! { "ping": 1 })
            .await
            .map_err(|e| AppError::Driver(e.to_string()))?;
        Ok(Self { client })
    }

    fn db_of(&self, ns: &NamespacePath) -> Result<mongodb::Database, AppError> {
        let name = ns
            .database
            .as_deref()
            .filter(|d| !d.is_empty())
            .ok_or_else(|| AppError::Query("missing database".into()))?;
        Ok(self.client.database(name))
    }
}

fn urlencode(s: &str) -> String {
    s.replace('%', "%25").replace('@', "%40").replace(':', "%3A").replace('/', "%2F")
}

/// Parse a relaxed/canonical Extended JSON object string into a BSON document.
fn parse_doc(s: &str) -> Result<Document, AppError> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(doc! {});
    }
    let value: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|e| AppError::Query(format!("invalid JSON: {e}")))?;
    let bson = Bson::try_from(value).map_err(|e| AppError::Query(format!("invalid EJSON: {e}")))?;
    match bson {
        Bson::Document(d) => Ok(d),
        _ => Err(AppError::Query("expected a JSON object".into())),
    }
}

fn parse_pipeline(s: &str) -> Result<Vec<Document>, AppError> {
    let value: serde_json::Value = serde_json::from_str(s.trim())
        .map_err(|e| AppError::Query(format!("invalid JSON: {e}")))?;
    let arr = value.as_array().ok_or_else(|| AppError::Query("pipeline must be an array".into()))?;
    arr.iter()
        .map(|v| {
            let b = Bson::try_from(v.clone())
                .map_err(|e| AppError::Query(format!("invalid EJSON stage: {e}")))?;
            match b {
                Bson::Document(d) => Ok(d),
                _ => Err(AppError::Query("each pipeline stage must be an object".into())),
            }
        })
        .collect()
}

fn doc_to_row(doc: Document) -> Vec<DbValue> {
    vec![DbValue::Json(Bson::Document(doc).into_relaxed_extjson())]
}

/// Stream any Mongo cursor through the session registry. The first page is
/// pulled inline so the UI gets rows immediately.
async fn stream_cursor(
    mut cursor: mongodb::Cursor<Document>,
    batch: usize,
    sessions: &SessionRegistry,
    started: std::time::Instant,
) -> Result<QueryResult, AppError> {
    let (tx, rx) = row_channel(batch);
    let producer = tokio::spawn(async move {
        loop {
            match cursor.try_next().await {
                Ok(Some(doc)) => {
                    if tx.send(Ok(doc_to_row(doc))).await.is_err() {
                        return;
                    }
                }
                Ok(None) => return,
                Err(e) => {
                    let _ = tx.send(Err(AppError::from(e))).await;
                    return;
                }
            }
        }
    });
    let sid = sessions.register(rx, producer);
    let page = sessions.fetch(&sid, batch).await?;
    let session_id = if page.has_more { Some(sid) } else { None };
    Ok(QueryResult {
        session_id,
        columns: vec![ColumnMeta { name: "document".into(), type_name: "document".into() }],
        rows: page.rows,
        has_more: page.has_more,
        affected_rows: 0,
        elapsed_ms: started.elapsed().as_millis() as u64,
        messages: vec![],
        prior_results: vec![],
        errors: vec![],
    })
}

fn dbvalue_to_bson(v: &DbValue) -> Result<Bson, AppError> {
    Ok(match v {
        DbValue::Null => Bson::Null,
        DbValue::Bool(b) => Bson::Boolean(*b),
        DbValue::Int(i) => Bson::Int64(*i),
        DbValue::UInt(u) => Bson::Int64(*u as i64),
        DbValue::Float(f) => Bson::Double(*f),
        DbValue::Decimal(s) | DbValue::Text(s) | DbValue::DateTime(s) => {
            Bson::String(s.clone())
        }
        DbValue::ObjectId(s) => Bson::ObjectId(
            mongodb::bson::oid::ObjectId::parse_str(s)
                .map_err(|e| AppError::Query(format!("bad ObjectId: {e}")))?,
        ),
        DbValue::Json(j) => Bson::try_from(j.clone())
            .map_err(|e| AppError::Query(format!("invalid EJSON: {e}")))?,
        DbValue::TextPreview(..) | DbValue::Bytes { .. } => {
            return Err(AppError::Query("cannot use truncated/binary value as key".into()))
        }
    })
}

#[async_trait]
impl Connection for MongoDriver {
    fn capabilities(&self) -> Capabilities {
        Capabilities { mongo: true, edit_rows: true, ..Default::default() }
    }

    async fn ping(&self) -> Result<(), AppError> {
        self.client.database("admin").run_command(doc! { "ping": 1 }).await?;
        Ok(())
    }

    async fn namespaces(&self) -> Result<Vec<Namespace>, AppError> {
        let names = self.client.list_database_names().await?;
        Ok(names
            .into_iter()
            .map(|name| Namespace { name, kind: "database".into(), children: None })
            .collect())
    }

    async fn entities(&self, ns: &NamespacePath) -> Result<Vec<Entity>, AppError> {
        let db = self.db_of(ns)?;
        let mut names = db.list_collection_names().await?;
        names.sort();
        Ok(names
            .into_iter()
            .map(|name| Entity { name, kind: "collection".into(), info: None })
            .collect())
    }

    /// Fields are *inferred* from a 50-document sample — clearly labeled so
    /// in `info`. Mongo has no schema to introspect.
    async fn describe(&self, entity: &EntityPath) -> Result<EntityMeta, AppError> {
        let db = self.db_of(&entity.namespace)?;
        let coll = db.collection::<Document>(&entity.name);

        let mut cursor = coll.find(doc! {}).limit(50).await?;
        let mut field_types: std::collections::BTreeMap<String, std::collections::BTreeSet<&str>> =
            Default::default();
        let mut field_counts: std::collections::BTreeMap<String, usize> = Default::default();
        let mut total = 0usize;
        while let Some(d) = cursor.try_next().await? {
            total += 1;
            for (k, v) in d.iter() {
                field_types.entry(k.clone()).or_default().insert(bson_type_name(v));
                *field_counts.entry(k.clone()).or_default() += 1;
            }
        }
        let columns = field_types
            .iter()
            .map(|(name, types)| ColumnInfo {
                name: name.clone(),
                data_type: types.iter().copied().collect::<Vec<_>>().join(" | "),
                nullable: field_counts.get(name).copied().unwrap_or(0) < total,
                default: None,
                is_pk: name == "_id",
                extra: None,
                enum_values: None,
            })
            .collect();

        let mut indexes = Vec::new();
        let mut ix_cursor = coll.list_indexes().await?;
        while let Some(model) = ix_cursor.try_next().await? {
            let name = model
                .options
                .as_ref()
                .and_then(|o| o.name.clone())
                .unwrap_or_else(|| "index".into());
            let unique =
                model.options.as_ref().and_then(|o| o.unique).unwrap_or(false);
            indexes.push(IndexInfo {
                name,
                columns: model.keys.keys().cloned().collect(),
                unique,
            });
        }

        Ok(EntityMeta {
            columns,
            indexes,
            foreign_keys: vec![],
            info: Some(serde_json::json!({ "inferred": true, "sampled": total })),
        })
    }

    async fn execute(
        &self,
        q: QueryInput,
        opts: ExecOpts,
        sessions: &SessionRegistry,
    ) -> Result<QueryResult, AppError> {
        let started = std::time::Instant::now();
        let ns = opts.namespace.clone().unwrap_or_default();
        match q {
            QueryInput::MongoFind { collection, filter, projection, sort, limit, skip } => {
                let db = self.db_of(&ns)?;
                let coll = db.collection::<Document>(&collection);
                let mut find = coll.find(parse_doc(&filter)?);
                if let Some(p) = projection.as_deref().filter(|s| !s.trim().is_empty()) {
                    find = find.projection(parse_doc(p)?);
                }
                if let Some(s) = sort.as_deref().filter(|s| !s.trim().is_empty()) {
                    find = find.sort(parse_doc(s)?);
                }
                if limit > 0 {
                    find = find.limit(limit);
                }
                if skip > 0 {
                    find = find.skip(skip);
                }
                let cursor = find.await?;
                stream_cursor(cursor, opts.batch_size, sessions, started).await
            }
            QueryInput::MongoAggregate { collection, pipeline } => {
                let db = self.db_of(&ns)?;
                let coll = db.collection::<Document>(&collection);
                let cursor = coll.aggregate(parse_pipeline(&pipeline)?).await?;
                stream_cursor(cursor, opts.batch_size, sessions, started).await
            }
            _ => Err(AppError::Unsupported("use Mongo find/aggregate on MongoDB".into())),
        }
    }

    /// Document edits: `update` replaces the whole document (the editor works
    /// on full EJSON), `insert` inserts one, `delete` removes by `_id`.
    async fn apply_row_changes(
        &self,
        entity: &EntityPath,
        changes: Vec<RowChange>,
        dry_run: bool,
    ) -> Result<AppliedChanges, AppError> {
        let db = self.db_of(&entity.namespace)?;
        let coll = db.collection::<Document>(&entity.name);
        let mut statements = Vec::new();
        let mut ops: Vec<(String, Option<Bson>, Option<Document>)> = Vec::new();

        for ch in &changes {
            match ch.op.as_str() {
                "update" | "insert" => {
                    let doc_val = ch
                        .values
                        .get("$doc")
                        .ok_or_else(|| AppError::Query("missing $doc value".into()))?;
                    let bson = dbvalue_to_bson(doc_val)?;
                    let doc = match bson {
                        Bson::Document(d) => d,
                        _ => return Err(AppError::Query("$doc must be an object".into())),
                    };
                    if ch.op == "insert" {
                        statements.push(format!(
                            "db.{}.insertOne({})",
                            entity.name,
                            Bson::Document(doc.clone()).into_relaxed_extjson()
                        ));
                        ops.push(("insert".into(), None, Some(doc)));
                    } else {
                        let id = ch
                            .pk
                            .get("_id")
                            .ok_or_else(|| AppError::Query("missing _id".into()))?;
                        let id_bson = dbvalue_to_bson(id)?;
                        statements.push(format!(
                            "db.{}.replaceOne({{_id: {}}}, {})",
                            entity.name,
                            id_bson.clone().into_relaxed_extjson(),
                            Bson::Document(doc.clone()).into_relaxed_extjson()
                        ));
                        ops.push(("replace".into(), Some(id_bson), Some(doc)));
                    }
                }
                "delete" => {
                    let id =
                        ch.pk.get("_id").ok_or_else(|| AppError::Query("missing _id".into()))?;
                    let id_bson = dbvalue_to_bson(id)?;
                    statements.push(format!(
                        "db.{}.deleteOne({{_id: {}}})",
                        entity.name,
                        id_bson.clone().into_relaxed_extjson()
                    ));
                    ops.push(("delete".into(), Some(id_bson), None));
                }
                other => return Err(AppError::Query(format!("unknown op '{other}'"))),
            }
        }

        if dry_run {
            return Ok(AppliedChanges { statements, affected: 0 });
        }
        let mut affected = 0u64;
        for (op, id, doc) in ops {
            match op.as_str() {
                "insert" => {
                    coll.insert_one(doc.unwrap()).await?;
                    affected += 1;
                }
                "replace" => {
                    let r = coll.replace_one(doc! { "_id": id.unwrap() }, doc.unwrap()).await?;
                    affected += r.modified_count;
                }
                "delete" => {
                    let r = coll.delete_one(doc! { "_id": id.unwrap() }).await?;
                    affected += r.deleted_count;
                }
                _ => unreachable!(),
            }
        }
        Ok(AppliedChanges { statements, affected })
    }
}

fn bson_type_name(b: &Bson) -> &'static str {
    match b {
        Bson::Double(_) => "double",
        Bson::String(_) => "string",
        Bson::Array(_) => "array",
        Bson::Document(_) => "object",
        Bson::Boolean(_) => "bool",
        Bson::Null => "null",
        Bson::Int32(_) => "int",
        Bson::Int64(_) => "long",
        Bson::Timestamp(_) => "timestamp",
        Bson::Binary(_) => "binary",
        Bson::ObjectId(_) => "objectId",
        Bson::DateTime(_) => "date",
        Bson::Decimal128(_) => "decimal128",
        Bson::RegularExpression(_) => "regex",
        _ => "other",
    }
}
