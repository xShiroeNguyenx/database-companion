use async_trait::async_trait;
use dashmap::DashMap;
use redis::aio::ConnectionManager;
use redis::{ConnectionAddr, ConnectionInfo, RedisConnectionInfo};

use crate::core::driver::{Capabilities, Connection, KeyEntry, KeyScanPage};
use crate::core::query::{
    ColumnMeta, Entity, EntityMeta, EntityPath, ExecOpts, Namespace, NamespacePath, QueryInput,
    QueryResult,
};
use crate::core::session::SessionRegistry;
use crate::core::value::DbValue;
use crate::error::AppError;

pub struct RedisDriver {
    cfg: RedisConfig,
    /// One multiplexed manager per logical db index — SELECT on a shared
    /// connection would race between tabs.
    managers: DashMap<i64, ConnectionManager>,
}

#[derive(Clone)]
pub struct RedisConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    /// "disabled" | "preferred" | "required" | "verify_ca".
    pub ssl_mode: String,
    pub ssl_ca_path: String,
}

impl RedisDriver {
    pub async fn connect(cfg: RedisConfig) -> Result<Self, AppError> {
        let driver = Self { cfg, managers: DashMap::new() };
        // Force an immediate round-trip so bad config fails at connect time.
        let mut mgr = driver.manager(0).await?;
        redis::cmd("PING")
            .query_async::<String>(&mut mgr)
            .await
            .map_err(|e| AppError::Driver(e.to_string()))?;
        Ok(driver)
    }

    async fn manager(&self, db: i64) -> Result<ConnectionManager, AppError> {
        if let Some(m) = self.managers.get(&db) {
            return Ok(m.clone());
        }
        let tls = self.cfg.ssl_mode != "disabled" && !self.cfg.ssl_mode.is_empty();
        let addr = if tls {
            // Custom CA bundles aren't wired for Redis v1; verify_ca uses the
            // system roots, weaker modes skip verification.
            ConnectionAddr::TcpTls {
                host: self.cfg.host.clone(),
                port: self.cfg.port,
                insecure: self.cfg.ssl_mode != "verify_ca",
                tls_params: None,
            }
        } else {
            ConnectionAddr::Tcp(self.cfg.host.clone(), self.cfg.port)
        };
        let info = ConnectionInfo {
            addr,
            redis: RedisConnectionInfo {
                db,
                username: (!self.cfg.user.is_empty()).then(|| self.cfg.user.clone()),
                password: (!self.cfg.password.is_empty()).then(|| self.cfg.password.clone()),
                ..Default::default()
            },
        };
        let client =
            redis::Client::open(info).map_err(|e| AppError::Driver(e.to_string()))?;
        let mgr = ConnectionManager::new(client)
            .await
            .map_err(|e| AppError::Driver(e.to_string()))?;
        self.managers.insert(db, mgr.clone());
        Ok(mgr)
    }

    fn db_index(ns: Option<&NamespacePath>) -> i64 {
        ns.and_then(|n| n.database.as_deref())
            .and_then(|d| d.parse::<i64>().ok())
            .unwrap_or(0)
    }
}

/// RESP value → JSON for uniform display.
fn redis_value_to_json(v: &redis::Value) -> serde_json::Value {
    use redis::Value as V;
    use serde_json::Value as J;
    match v {
        V::Nil => J::Null,
        V::Int(i) => J::from(*i),
        V::BulkString(b) => J::String(String::from_utf8_lossy(b).into_owned()),
        V::SimpleString(s) => J::String(s.clone()),
        V::Okay => J::String("OK".into()),
        V::Array(items) | V::Set(items) => {
            J::Array(items.iter().map(redis_value_to_json).collect())
        }
        V::Map(pairs) => {
            let mut m = serde_json::Map::new();
            for (k, val) in pairs {
                let key = match redis_value_to_json(k) {
                    J::String(s) => s,
                    other => other.to_string(),
                };
                m.insert(key, redis_value_to_json(val));
            }
            J::Object(m)
        }
        V::Double(d) => serde_json::json!(d),
        V::Boolean(b) => J::Bool(*b),
        V::BigNumber(n) => J::String(n.to_string()),
        V::VerbatimString { text, .. } => J::String(text.clone()),
        other => J::String(format!("{other:?}")),
    }
}

#[async_trait]
impl Connection for RedisDriver {
    fn capabilities(&self) -> Capabilities {
        Capabilities { redis: true, ..Default::default() }
    }

    async fn ping(&self) -> Result<(), AppError> {
        let mut mgr = self.manager(0).await?;
        redis::cmd("PING").query_async::<String>(&mut mgr).await?;
        Ok(())
    }

    async fn namespaces(&self) -> Result<Vec<Namespace>, AppError> {
        let mut mgr = self.manager(0).await?;
        // CONFIG may be disabled on managed Redis — fall back to 16.
        let count: i64 = redis::cmd("CONFIG")
            .arg("GET")
            .arg("databases")
            .query_async::<Vec<String>>(&mut mgr)
            .await
            .ok()
            .and_then(|v| v.get(1).and_then(|s| s.parse().ok()))
            .unwrap_or(16);
        Ok((0..count)
            .map(|i| Namespace { name: i.to_string(), kind: "redis-db".into(), children: None })
            .collect())
    }

    /// Key listing goes through `scan_keys` (cursor-paged); the tree calls
    /// that directly.
    async fn entities(&self, _ns: &NamespacePath) -> Result<Vec<Entity>, AppError> {
        Ok(vec![])
    }

    async fn describe(&self, entity: &EntityPath) -> Result<EntityMeta, AppError> {
        let db = Self::db_index(Some(&entity.namespace));
        let mut mgr = self.manager(db).await?;
        let kind: String =
            redis::cmd("TYPE").arg(&entity.name).query_async(&mut mgr).await?;
        let ttl: i64 = redis::cmd("TTL").arg(&entity.name).query_async(&mut mgr).await?;
        let encoding: Option<String> = redis::cmd("OBJECT")
            .arg("ENCODING")
            .arg(&entity.name)
            .query_async(&mut mgr)
            .await
            .ok();
        Ok(EntityMeta {
            columns: vec![],
            indexes: vec![],
            foreign_keys: vec![],
            info: Some(serde_json::json!({ "type": kind, "ttl": ttl, "encoding": encoding })),
        })
    }

    async fn execute(
        &self,
        q: QueryInput,
        opts: ExecOpts,
        _sessions: &SessionRegistry,
    ) -> Result<QueryResult, AppError> {
        let started = std::time::Instant::now();
        match q {
            QueryInput::RedisCmd { parts } => {
                if parts.is_empty() {
                    return Err(AppError::Query("empty command".into()));
                }
                let db = Self::db_index(opts.namespace.as_ref());
                let mut mgr = self.manager(db).await?;
                let mut cmd = redis::cmd(&parts[0]);
                for arg in &parts[1..] {
                    cmd.arg(arg);
                }
                let value: redis::Value = cmd.query_async(&mut mgr).await?;

                // Arrays/maps become one row per element; scalars one row.
                let (columns, rows) = match &value {
                    redis::Value::Array(items) | redis::Value::Set(items) => (
                        vec![
                            ColumnMeta { name: "#".into(), type_name: "int".into() },
                            ColumnMeta { name: "value".into(), type_name: "any".into() },
                        ],
                        items
                            .iter()
                            .enumerate()
                            .map(|(i, v)| {
                                vec![
                                    DbValue::Int(i as i64 + 1),
                                    DbValue::Json(redis_value_to_json(v)),
                                ]
                            })
                            .collect(),
                    ),
                    redis::Value::Map(pairs) => (
                        vec![
                            ColumnMeta { name: "field".into(), type_name: "string".into() },
                            ColumnMeta { name: "value".into(), type_name: "any".into() },
                        ],
                        pairs
                            .iter()
                            .map(|(k, v)| {
                                vec![
                                    DbValue::Json(redis_value_to_json(k)),
                                    DbValue::Json(redis_value_to_json(v)),
                                ]
                            })
                            .collect(),
                    ),
                    single => (
                        vec![ColumnMeta { name: "reply".into(), type_name: "any".into() }],
                        vec![vec![DbValue::Json(redis_value_to_json(single))]],
                    ),
                };
                Ok(QueryResult {
                    session_id: None,
                    columns,
                    rows,
                    has_more: false,
                    affected_rows: 0,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    messages: vec![],
                    prior_results: vec![],
                    errors: vec![],
                })
            }
            _ => Err(AppError::Unsupported("use Redis commands on Redis".into())),
        }
    }

    async fn scan_keys(
        &self,
        db: i64,
        pattern: &str,
        cursor: &str,
        count: u64,
    ) -> Result<KeyScanPage, AppError> {
        let mut mgr = self.manager(db).await?;
        let pat = if pattern.is_empty() { "*" } else { pattern };
        let (next, keys): (String, Vec<String>) = redis::cmd("SCAN")
            .arg(cursor)
            .arg("MATCH")
            .arg(pat)
            .arg("COUNT")
            .arg(count.clamp(10, 1000))
            .query_async(&mut mgr)
            .await?;

        // Pipeline TYPE + TTL for the visible page only.
        let mut entries = Vec::with_capacity(keys.len());
        if !keys.is_empty() {
            let mut pipe = redis::pipe();
            for k in &keys {
                pipe.cmd("TYPE").arg(k);
                pipe.cmd("TTL").arg(k);
            }
            let flat: Vec<redis::Value> = pipe.query_async(&mut mgr).await?;
            for (i, k) in keys.iter().enumerate() {
                let kind = flat
                    .get(i * 2)
                    .map(|v| match redis_value_to_json(v) {
                        serde_json::Value::String(s) => s,
                        other => other.to_string(),
                    })
                    .unwrap_or_default();
                let ttl = flat
                    .get(i * 2 + 1)
                    .and_then(|v| redis_value_to_json(v).as_i64())
                    .unwrap_or(-1);
                entries.push(KeyEntry { key: k.clone(), kind, ttl });
            }
        }
        Ok(KeyScanPage { keys: entries, cursor: next })
    }
}
