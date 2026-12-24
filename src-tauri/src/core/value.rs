use serde::{Deserialize, Serialize};

/// Wire format for every cell/field value crossing IPC.
///
/// Tagged as `{ "t": "Int", "v": 42 }` so the grid renders typed values
/// without lossy stringification. Values larger than [`TRUNCATE_AT`] are sent
/// as previews with `truncated: true`; the cell inspector refetches in full.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "t", content = "v")]
pub enum DbValue {
    Null,
    Bool(bool),
    Int(i64),
    UInt(u64),
    Float(f64),
    /// Exact decimals (MySQL DECIMAL, PG NUMERIC) as strings.
    Decimal(String),
    Text(String),
    /// Truncated text preview: (preview, full_length_chars).
    TextPreview(String, usize),
    Bytes {
        base64: String,
        len: usize,
    },
    /// RFC3339 / engine-native textual timestamps.
    DateTime(String),
    /// PG json/jsonb, MySQL JSON, Mongo (sub)documents — relaxed EJSON for Mongo.
    Json(serde_json::Value),
    ObjectId(String),
}

/// Text longer than this is sent as `TextPreview`; bytes are capped likewise.
pub const TRUNCATE_AT: usize = 4096;

tokio::task_local! {
    /// When a task is entered via [`with_full_values`], cell decoding skips the
    /// `TextPreview`/`Bytes` clipping so exports, dumps and transfers carry the
    /// complete value. The interactive grid never enters this scope, so its
    /// IPC-friendly truncation is unchanged.
    static FULL_VALUES: bool;
}

/// Whether the current task decodes cells at full fidelity.
pub fn full_values_enabled() -> bool {
    FULL_VALUES.try_with(|v| *v).unwrap_or(false)
}

/// Run `fut` with full-fidelity cell decoding (no preview truncation).
pub async fn with_full_values<F: std::future::Future>(fut: F) -> F::Output {
    FULL_VALUES.scope(true, fut).await
}

/// Run `fut` under an explicit full-fidelity flag. Row decoding happens in a
/// spawned producer task that does not inherit the caller's task-local, so
/// drivers capture [`full_values_enabled`] before spawning and re-establish it
/// inside the producer with this helper.
pub async fn full_values_scope<F: std::future::Future>(full: bool, fut: F) -> F::Output {
    FULL_VALUES.scope(full, fut).await
}

impl DbValue {
    pub fn text(s: String) -> Self {
        if !full_values_enabled() && s.chars().count() > TRUNCATE_AT {
            let preview: String = s.chars().take(TRUNCATE_AT).collect();
            let len = s.chars().count();
            DbValue::TextPreview(preview, len)
        } else {
            DbValue::Text(s)
        }
    }

    pub fn bytes(b: &[u8]) -> Self {
        use base64::Engine;
        let capped = if full_values_enabled() { b } else { &b[..b.len().min(TRUNCATE_AT)] };
        DbValue::Bytes {
            base64: base64::engine::general_purpose::STANDARD.encode(capped),
            len: b.len(),
        }
    }

    /// SQL literal rendering, only for human-readable previews of generated
    /// statements. Execution always uses bound parameters instead.
    pub fn to_sql_literal(&self) -> String {
        match self {
            DbValue::Null => "NULL".into(),
            DbValue::Bool(b) => if *b { "TRUE" } else { "FALSE" }.into(),
            DbValue::Int(i) => i.to_string(),
            DbValue::UInt(u) => u.to_string(),
            DbValue::Float(f) => f.to_string(),
            DbValue::Decimal(d) => d.clone(),
            DbValue::Text(s) | DbValue::TextPreview(s, _) => {
                format!("'{}'", s.replace('\'', "''"))
            }
            DbValue::Bytes { len, .. } => format!("/* {len} bytes */"),
            DbValue::DateTime(s) => format!("'{s}'"),
            DbValue::Json(v) => format!("'{}'", v.to_string().replace('\'', "''")),
            DbValue::ObjectId(s) => format!("'{s}'"),
        }
    }
}
