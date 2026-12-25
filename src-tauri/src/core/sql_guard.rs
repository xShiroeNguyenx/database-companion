//! What a statement does, judged from its text: whether it only reads (for
//! read-only connections), whether it deserves a question first, and how it
//! affects a transaction.
//!
//! This protects against mistakes, it is not a security boundary: a function
//! called by a SELECT can do anything. Read-only connections are therefore
//! read-only on the server too (`read_only_statement`); an account without
//! write rights is the only real lock.

use serde::Serialize;

use crate::core::query::QueryInput;
use crate::drivers::sql_common::{split_statements, Dialect};

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    /// Unquoted word, lower case.
    Word(String),
    /// Quoted identifier, string or number: only its presence matters.
    Value,
    Op(char),
}

/// Tokens without comments. MySQL executes what is inside `/*! … */`, so that
/// counts as code.
fn lex(sql: &str, dialect: Dialect) -> Vec<Tok> {
    let mysql = dialect == Dialect::Mysql;
    let pg = dialect == Dialect::Postgres;
    let c: Vec<char> = sql.chars().collect();
    let at = |i: usize| c.get(i).copied();
    let quoted = |start: usize, close: char, backslash: bool| {
        let mut k = start + 1;
        while k < c.len() {
            if backslash && c[k] == '\\' {
                k += 2;
            } else if c[k] == close {
                if at(k + 1) != Some(close) {
                    return k + 1;
                }
                k += 2;
            } else {
                k += 1;
            }
        }
        c.len()
    };
    let word_char = |ch: char| ch.is_alphanumeric() || ch == '_' || ch == '$';
    let mut out = Vec::new();
    let mut i = 0;
    while i < c.len() {
        let ch = c[i];
        // MySQL wants whitespace after `--`: `5--1` is a subtraction there.
        let dashes = ch == '-'
            && at(i + 1) == Some('-')
            && (!mysql || at(i + 2).is_none_or(|n| n.is_whitespace() || n.is_control()));
        if ch.is_whitespace() {
            i += 1;
        } else if dashes || (mysql && ch == '#') {
            while i < c.len() && c[i] != '\n' {
                i += 1;
            }
        } else if ch == '/' && at(i + 1) == Some('*') {
            let code = mysql && (at(i + 2) == Some('!') || (at(i + 2) == Some('M') && at(i + 3) == Some('!')));
            i += 2;
            if code {
                // The marker and an optional version number.
                while i < c.len() && (c[i] == 'M' || c[i] == '!' || c[i].is_ascii_digit()) {
                    i += 1;
                }
                continue;
            }
            let mut depth = 1;
            while i < c.len() && depth > 0 {
                if c[i] == '*' && at(i + 1) == Some('/') {
                    depth -= 1;
                    i += 2;
                } else if pg && c[i] == '/' && at(i + 1) == Some('*') {
                    depth += 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
        } else if mysql && ch == '*' && at(i + 1) == Some('/') {
            i += 2; // end of an executable comment
        } else if ch == '\'' || ch == '"' || (ch == '`' && !pg) {
            i = quoted(i, ch, mysql && ch != '`');
            out.push(Tok::Value);
        } else if pg && (ch == 'e' || ch == 'E') && at(i + 1) == Some('\'') {
            i = quoted(i + 1, '\'', true);
            out.push(Tok::Value);
        } else if ch == '[' && dialect == Dialect::Sqlite {
            while i < c.len() && c[i] != ']' {
                i += 1;
            }
            i += 1;
            out.push(Tok::Value);
        } else if let Some(end) = pg.then(|| dollar_quote_end(&c, i)).flatten() {
            i = end;
            out.push(Tok::Value);
        } else if ch.is_ascii_digit() {
            while i < c.len() && (word_char(c[i]) || c[i] == '.') {
                i += 1;
            }
            out.push(Tok::Value);
        } else if word_char(ch) {
            let start = i;
            while i < c.len() && word_char(c[i]) {
                i += 1;
            }
            out.push(Tok::Word(c[start..i].iter().collect::<String>().to_lowercase()));
        } else {
            out.push(Tok::Op(ch));
            i += 1;
        }
    }
    out
}

/// Where the PostgreSQL `$tag$ … $tag$` string starting at `i` ends.
fn dollar_quote_end(c: &[char], i: usize) -> Option<usize> {
    if c[i] != '$' {
        return None;
    }
    let mut j = i + 1;
    while j < c.len() && (c[j].is_alphanumeric() || c[j] == '_') {
        j += 1;
    }
    if c.get(j) != Some(&'$') || c.get(i + 1).is_some_and(|d| d.is_ascii_digit()) {
        return None;
    }
    let tag = &c[i..=j];
    let body = j + 1;
    let close = c[body..].windows(tag.len()).position(|w| w == tag);
    Some(close.map_or(c.len(), |p| body + p + tag.len()))
}

fn word(t: Option<&Tok>) -> &str {
    match t {
        Some(Tok::Word(w)) => w,
        _ => "",
    }
}

fn has(toks: &[Tok], w: &str) -> bool {
    toks.iter().any(|t| matches!(t, Tok::Word(x) if x == w))
}

/// Without the parentheses around `(SELECT …) UNION (SELECT …)`.
fn strip_parens(toks: &[Tok]) -> &[Tok] {
    let n = toks.iter().take_while(|t| **t == Tok::Op('(')).count();
    &toks[n..]
}

const DML: [&str; 5] = ["insert", "update", "delete", "merge", "replace"];

/// Where the data-changing statements inside a `WITH` start: in the CTEs or
/// after them.
fn dml_heads(toks: &[Tok]) -> Vec<usize> {
    (1..toks.len())
        .filter(|&i| {
            matches!(toks[i - 1], Tok::Op('(') | Tok::Op(')'))
                && DML.contains(&word(toks.get(i)))
                && matches!(toks.get(i + 1), Some(Tok::Word(_) | Tok::Value))
        })
        .collect()
}

/// For `EXPLAIN ANALYZE …` / MariaDB `ANALYZE …`, which run the statement:
/// that statement. `None` when nothing is run.
fn explained(toks: &[Tok]) -> Option<&[Tok]> {
    const STARTS: [&str; 10] =
        ["select", "with", "insert", "update", "delete", "merge", "replace", "create", "execute", "refresh"];
    let at = toks.iter().position(|t| STARTS.contains(&word(Some(t))))?;
    has(&toks[..at], "analyze").then(|| &toks[at..])
}

/// Why this statement is not allowed on a read-only connection. Only what is
/// known to read is let through.
pub fn write_reason(stmt: &str, dialect: Dialect) -> Option<String> {
    let mut toks = lex(stmt, dialect);
    while toks.last() == Some(&Tok::Op(';')) {
        toks.pop();
    }
    if toks.contains(&Tok::Op(';')) {
        return Some("it holds more than one statement".into());
    }
    write_reason_of(&toks, dialect)
}

fn write_reason_of(toks: &[Tok], dialect: Dialect) -> Option<String> {
    let toks = strip_parens(toks);
    let first = word(toks.first());
    let second = word(toks.get(1));
    let no = |why: &str| Some(why.to_string());
    match first {
        "" if toks.is_empty() => None,
        "select" | "with" | "table" | "values" => {
            if has(toks, "into") {
                return no("SELECT … INTO writes a table or file");
            }
            if has(toks, "set_config") {
                return no("set_config can turn the read-only mode off");
            }
            if first == "with" && !dml_heads(toks).is_empty() {
                return no("the WITH statement changes data");
            }
            None
        }
        "show" | "use" | "help" | "checksum" | "savepoint" | "release" | "commit" | "rollback" | "end" => None,
        "explain" | "describe" | "desc" => explained(toks).and_then(|inner| write_reason_of(inner, dialect)),
        "analyze" => match second {
            "table" | "local" | "no_write_to_binlog" | "verbose" => no("ANALYZE writes statistics"),
            _ => match explained(toks) {
                Some(inner) => write_reason_of(inner, dialect),
                None => no("ANALYZE writes statistics"),
            },
        },
        "begin" | "start" => {
            if has(toks, "write") || !matches!(second, "" | "transaction" | "work" | "read" | "isolation" | "deferred") {
                return no("only a read-only transaction can be started");
            }
            None
        }
        "set" => {
            const NOT: [&str; 10] = [
                "global",
                "persist",
                "persist_only",
                "password",
                "write",
                "transaction_read_only",
                "default_transaction_read_only",
                "tx_read_only",
                "read_only",
                "super_read_only",
            ];
            if let Some(w) = NOT.iter().find(|w| has(toks, w)) {
                return Some(format!("SET … {} is not a setting of this session only", w.to_uppercase()));
            }
            if second == "default" {
                return no("SET DEFAULT ROLE changes accounts");
            }
            None
        }
        "pragma" if dialect == Dialect::Sqlite => pragma_write_reason(toks),
        "call" => no("a procedure can change data"),
        "" => no("the statement is not one that is known to read only"),
        w => Some(format!("{} is not a statement that only reads", w.to_uppercase())),
    }
}

fn pragma_write_reason(toks: &[Tok]) -> Option<String> {
    // These take a table or a limit; with others the argument is a new value.
    const READS: [&str; 9] = [
        "table_info",
        "table_xinfo",
        "table_list",
        "index_list",
        "index_info",
        "index_xinfo",
        "foreign_key_list",
        "foreign_key_check",
        "integrity_check",
    ];
    const ACTS: [&str; 4] = ["optimize", "incremental_vacuum", "wal_checkpoint", "shrink_memory"];
    // `PRAGMA schema.name` or `PRAGMA name`.
    let name = if toks.get(2) == Some(&Tok::Op('.')) { word(toks.get(3)) } else { word(toks.get(1)) };
    let sets = toks.iter().any(|t| matches!(t, Tok::Op('=') | Tok::Op('(')));
    if ACTS.contains(&name) || (sets && !READS.contains(&name) && name != "quick_check") {
        return Some(format!("PRAGMA {name} changes a setting or the file"));
    }
    None
}

/// Redis commands that read, by name or `NAME SUBCOMMAND`.
fn redis_reads(parts: &[String]) -> bool {
    const PLAIN: &str = " get mget getrange substr strlen getbit bitcount bitpos bitfield_ro exists type ttl pttl \
        expiretime pexpiretime keys scan randomkey dbsize dump hget hmget hgetall hkeys hvals hlen hexists hstrlen \
        hscan hrandfield httl hpttl lrange llen lindex lpos smembers scard sismember smismember srandmember sscan \
        sinter sintercard sunion sdiff zrange zrangebyscore zrangebylex zrevrange zrevrangebyscore zrevrangebylex \
        zcard zcount zlexcount zscore zmscore zrank zrevrank zscan zrandmember zinter zintercard zunion zdiff xrange \
        xrevrange xlen xread xpending xinfo geodist geohash geopos geosearch georadius_ro georadiusbymember_ro \
        pfcount sort_ro object ping echo info time lastsave role lolwut command pubsub eval_ro evalsha_ro fcall_ro \
        json.get json.mget json.type json.objkeys json.objlen json.arrlen json.strlen ft.search ft.info ft._list ts.range \
        ts.get ts.info bf.exists bf.info ";
    const SUB: &str = " config:get memory:usage memory:stats memory:doctor client:list client:info client:id \
        client:getname cluster:info cluster:nodes cluster:slots cluster:shards cluster:keyslot slowlog:get \
        slowlog:len latency:latest latency:history latency:doctor acl:whoami acl:list acl:cat acl:users acl:getuser \
        script:exists function:list function:stats module:list ";
    let name = parts.first().map(|s| s.to_lowercase()).unwrap_or_default();
    let sub = parts.get(1).map(|s| s.to_lowercase()).unwrap_or_default();
    PLAIN.contains(&format!(" {name} ")) || SUB.contains(&format!(" {name}:{sub} "))
}

fn mongo_writes(pipeline: &str) -> bool {
    // Anything unreadable fails in the driver, which parses it the same way.
    serde_json::from_str::<serde_json::Value>(pipeline.trim())
        .ok()
        .and_then(|v| v.as_array().map(|a| a.iter().any(|s| s.get("$out").is_some() || s.get("$merge").is_some())))
        .unwrap_or(false)
}

fn head(stmt: &str) -> String {
    stmt.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(120).collect()
}

/// The first part of `input` a read-only connection refuses, with the reason.
pub fn read_only_violation(input: &QueryInput, dialect: Dialect) -> Option<String> {
    match input {
        QueryInput::Sql { text } => split_statements(text, dialect)
            .iter()
            .find_map(|s| write_reason(s, dialect).map(|why| format!("{why}: {}", head(s)))),
        QueryInput::MongoFind { .. } => None,
        QueryInput::MongoAggregate { pipeline, .. } => {
            mongo_writes(pipeline).then(|| "$out and $merge write a collection".to_string())
        }
        QueryInput::RedisCmd { parts } => (!redis_reads(parts)).then(|| {
            format!("{} is not a command that only reads", parts.first().map(|p| p.to_uppercase()).unwrap_or_default())
        }),
    }
}

/// Makes the server refuse writes on a connection as well.
pub fn read_only_statement(engine: &str) -> Option<&'static str> {
    match engine {
        "mysql" | "mariadb" => Some("SET SESSION TRANSACTION READ ONLY"),
        "postgres" => Some("SET default_transaction_read_only = on"),
        "sqlite" => Some("PRAGMA query_only = ON"),
        _ => None,
    }
}

// ------------------------------------------------------------ questions first

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RiskKind {
    /// UPDATE or DELETE of every row.
    NoWhere,
    /// Removes objects, all rows, or settings of the whole server.
    Destructive,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Risk {
    pub kind: RiskKind,
    pub statement: String,
}

/// Whether the UPDATE/DELETE starting at `at` has a WHERE of its own.
fn has_where(toks: &[Tok], at: usize) -> bool {
    let mut depth = 0i32;
    for t in &toks[at..] {
        match t {
            Tok::Op('(') => depth += 1,
            Tok::Op(')') if depth == 0 => return false,
            Tok::Op(')') => depth -= 1,
            Tok::Word(w) if depth == 0 && w == "where" => return true,
            _ => {}
        }
    }
    false
}

fn risk_of(toks: &[Tok]) -> Option<RiskKind> {
    let every_row = |i: usize| matches!(word(toks.get(i)), "update" | "delete") && !has_where(toks, i);
    match word(toks.first()) {
        "update" | "delete" => every_row(0).then_some(RiskKind::NoWhere),
        "with" => dml_heads(toks).into_iter().any(every_row).then_some(RiskKind::NoWhere),
        "explain" | "describe" | "desc" | "analyze" => explained(toks).and_then(risk_of),
        "drop" => (word(toks.get(1)) != "temporary").then_some(RiskKind::Destructive),
        "truncate" => Some(RiskKind::Destructive),
        "alter" => has(toks, "drop").then_some(RiskKind::Destructive),
        _ => None,
    }
}

pub fn sql_risks(stmts: &[String], dialect: Dialect) -> Vec<Risk> {
    stmts
        .iter()
        .filter_map(|s| risk_of(&lex(s, dialect)).map(|kind| Risk { kind, statement: head(s) }))
        .collect()
}

pub fn risks(input: &QueryInput, dialect: Dialect) -> Vec<Risk> {
    let destructive = |statement: String| vec![Risk { kind: RiskKind::Destructive, statement }];
    match input {
        QueryInput::Sql { text } => sql_risks(&split_statements(text, dialect), dialect),
        QueryInput::MongoFind { .. } => vec![],
        QueryInput::MongoAggregate { pipeline, .. } if mongo_writes(pipeline) => destructive(head(pipeline)),
        QueryInput::MongoAggregate { .. } => vec![],
        QueryInput::RedisCmd { parts } => {
            let name = parts.first().map(|s| s.to_lowercase()).unwrap_or_default();
            let sub = parts.get(1).map(|s| s.to_lowercase()).unwrap_or_default();
            let risky = matches!(
                name.as_str(),
                "flushall" | "flushdb" | "shutdown" | "swapdb" | "debug" | "replicaof" | "slaveof" | "failover"
            ) || matches!(
                (name.as_str(), sub.as_str()),
                ("config", "set" | "rewrite") | ("script" | "function", "flush")
            );
            if risky {
                destructive(head(&parts.join(" ")))
            } else {
                vec![]
            }
        }
    }
}

// --------------------------------------------------------------- transactions

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum TxEffect {
    None,
    /// Starts a transaction (or takes table locks) that outlives the statement.
    Opens,
    /// COMMIT, ROLLBACK, END…
    Ends,
    /// MySQL commits before and after it, without being asked.
    ImplicitCommit,
}

pub fn tx_effect(stmt: &str, dialect: Dialect) -> TxEffect {
    let toks = lex(stmt, dialect);
    let mysql = dialect == Dialect::Mysql;
    let (first, second) = (word(toks.first()), word(toks.get(1)));
    match first {
        "begin" => TxEffect::Opens,
        "start" if second == "transaction" => TxEffect::Opens,
        "commit" | "end" | "abort" => TxEffect::Ends,
        "rollback" if !has(&toks, "to") => TxEffect::Ends,
        "prepare" if second == "transaction" => TxEffect::Ends,
        "xa" if mysql => TxEffect::Opens,
        "set" if mysql && has(&toks, "autocommit") => TxEffect::Opens,
        "lock" if mysql => TxEffect::Opens,
        "unlock" if mysql => TxEffect::Ends,
        "create" | "drop" if mysql && second == "temporary" => TxEffect::None,
        "analyze" if explained(&toks).is_some() => TxEffect::None,
        "create" | "drop" | "alter" | "truncate" | "rename" | "grant" | "revoke" | "analyze" | "optimize" | "repair"
        | "check" | "flush" | "reset" | "install" | "uninstall" | "cache"
            if mysql =>
        {
            TxEffect::ImplicitCommit
        }
        "set" if mysql && second == "password" => TxEffect::ImplicitCommit,
        _ => TxEffect::None,
    }
}

/// Whether a script leaves a transaction (or table locks) open at its end,
/// and whether it opens one at all.
pub fn script_transactions(stmts: &[String], dialect: Dialect) -> (bool, bool) {
    let mut opened = false;
    let mut open = false;
    for s in stmts {
        match tx_effect(s, dialect) {
            TxEffect::Opens => {
                opened = true;
                open = true;
            }
            TxEffect::Ends | TxEffect::ImplicitCommit => open = false,
            TxEffect::None => {}
        }
    }
    (opened, open)
}

#[cfg(test)]
mod tests {
    use super::*;
    use Dialect::{Mysql, Postgres, Sqlite};

    fn reads(sql: &str, d: Dialect) -> bool {
        write_reason(sql, d).is_none()
    }

    #[test]
    fn reading_statements_pass() {
        for sql in [
            "SELECT * FROM t WHERE note = 'DELETE FROM x; DROP TABLE y'",
            "-- drop\nselect 1 /* update */;",
            "(SELECT 1) UNION (SELECT 2)",
            "WITH a AS (SELECT replace(x, 'a', 'b') FROM t) SELECT count(*) FROM a",
            "SELECT * FROM t FOR UPDATE",
            "EXPLAIN DELETE FROM t",
            "EXPLAIN ANALYZE SELECT 1",
            "BEGIN",
            "START TRANSACTION READ ONLY",
            "ROLLBACK",
        ] {
            for d in [Mysql, Postgres, Sqlite] {
                assert_eq!(write_reason(sql, d), None, "{sql}");
            }
        }
        assert!(reads("SHOW CREATE TABLE `drop`", Mysql));
        assert!(reads("SET SESSION sql_mode = ''", Mysql));
        assert!(reads("ANALYZE FORMAT=JSON SELECT 1", Mysql));
        assert!(reads("SELECT $$ into $$", Postgres));
        assert!(reads("SELECT E'it\\' into '", Postgres));
        assert!(reads("PRAGMA table_info('t')", Sqlite));
        assert!(reads("PRAGMA \"aux\".index_list('t')", Sqlite));
        assert!(reads("PRAGMA database_list", Sqlite));
    }

    #[test]
    fn writing_statements_are_refused() {
        for sql in [
            "INSERT INTO t VALUES (1)",
            "update t set a = 1 where id = 1",
            "/* x */ DELETE FROM t WHERE id = 1",
            "DROP TABLE t",
            "TRUNCATE t",
            "CREATE TABLE t (a int)",
            "GRANT ALL ON t TO u",
            "SELECT * INTO copy FROM t",
            "WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a",
            "WITH a AS (SELECT 1) UPDATE t SET x = 1",
            "EXPLAIN ANALYZE DELETE FROM t",
            "CALL p()",
            "SET SESSION TRANSACTION READ WRITE",
            "BEGIN READ WRITE",
            "VACUUM",
        ] {
            for d in [Mysql, Postgres, Sqlite] {
                assert!(!reads(sql, d), "{sql}");
            }
        }
        // Executable comments and `--` without a space are code on MySQL.
        assert!(!reads("/*!40000 DROP TABLE t */", Mysql));
        assert!(!reads("SELECT 5--1; DELETE FROM t", Mysql));
        assert!(!reads("SELECT 1 INTO OUTFILE '/tmp/x'", Mysql));
        assert!(!reads("SET GLOBAL read_only = 0", Mysql));
        assert!(!reads("SET @@session.transaction_read_only = 0", Mysql));
        assert!(!reads("KILL 5", Mysql));
        assert!(!reads("ANALYZE TABLE t", Mysql));
        assert!(!reads("SET default_transaction_read_only = off", Postgres));
        assert!(!reads("SELECT set_config('default_transaction_read_only', 'off', false)", Postgres));
        assert!(!reads("RESET ALL", Postgres));
        assert!(!reads("COPY t TO PROGRAM 'x'", Postgres));
        assert!(!reads("PRAGMA query_only = OFF", Sqlite));
        assert!(!reads("PRAGMA query_only(0)", Sqlite));
        assert!(!reads("ATTACH 'x.db' AS x", Sqlite));
        assert!(!reads("BEGIN IMMEDIATE", Sqlite));
    }

    #[test]
    fn redis_and_mongo_read_only() {
        let redis = |s: &str| {
            let q = QueryInput::RedisCmd { parts: s.split(' ').map(String::from).collect() };
            read_only_violation(&q, Mysql).is_none()
        };
        assert!(redis("GET a") && redis("hgetall a") && redis("CONFIG GET databases") && redis("XINFO STREAM s"));
        assert!(!redis("SET a 1") && !redis("DEL a") && !redis("CONFIG SET x y") && !redis("GETDEL a"));
        assert!(!redis("EVAL x 0") && !redis("") && !redis("FLUSHALL"));
        let agg = |p: &str| {
            let q = QueryInput::MongoAggregate { collection: "c".into(), pipeline: p.into() };
            read_only_violation(&q, Mysql).is_none()
        };
        assert!(agg(r#"[{"$match":{"a":"$out"}}]"#));
        assert!(!agg(r#"[{"$match":{}},{"$out":"x"}]"#) && !agg(r#"[{"$merge":{"into":"x"}}]"#));
    }

    #[test]
    fn risks_name_what_is_lost() {
        let kinds = |sql: &str, d: Dialect| {
            risks(&QueryInput::Sql { text: sql.into() }, d).into_iter().map(|r| r.kind).collect::<Vec<_>>()
        };
        use RiskKind::*;
        assert_eq!(kinds("DELETE FROM t; SELECT 1; DELETE FROM t WHERE id = 1", Mysql), vec![NoWhere]);
        assert_eq!(kinds("UPDATE t SET a = (SELECT b FROM u WHERE u.id = 1)", Mysql), vec![NoWhere]);
        assert_eq!(kinds("UPDATE t SET a = 'where' -- where", Mysql), vec![NoWhere]);
        assert_eq!(kinds("UPDATE t SET a = 1 WHERE id IN (SELECT 1)", Mysql), vec![]);
        assert_eq!(kinds("WITH x AS (SELECT 1 WHERE true) DELETE FROM t", Postgres), vec![NoWhere]);
        assert_eq!(kinds("WITH x AS (DELETE FROM t) SELECT 1 WHERE true", Postgres), vec![NoWhere]);
        assert_eq!(kinds("WITH x AS (DELETE FROM t WHERE a) SELECT 1", Postgres), vec![]);
        assert_eq!(kinds("EXPLAIN DELETE FROM t", Postgres), vec![]);
        assert_eq!(kinds("EXPLAIN ANALYZE DELETE FROM t", Postgres), vec![NoWhere]);
        assert_eq!(kinds("DROP TABLE a; TRUNCATE b; ALTER TABLE c DROP COLUMN d", Mysql), vec![Destructive; 3]);
        assert_eq!(kinds("ALTER TABLE c ADD d int; DROP TEMPORARY TABLE x", Mysql), vec![]);
        // A routine body is not run by creating it.
        assert_eq!(kinds("DELIMITER $$\nCREATE PROCEDURE p() BEGIN DELETE FROM t; END$$", Mysql), vec![]);
        let redis = QueryInput::RedisCmd { parts: vec!["FLUSHDB".into()] };
        assert_eq!(risks(&redis, Mysql).len(), 1);
    }

    #[test]
    fn transaction_effects() {
        assert_eq!(tx_effect("begin", Postgres), TxEffect::Opens);
        assert_eq!(tx_effect("ROLLBACK TO SAVEPOINT a", Postgres), TxEffect::None);
        assert_eq!(tx_effect("ROLLBACK", Sqlite), TxEffect::Ends);
        assert_eq!(tx_effect("SET autocommit = 0", Mysql), TxEffect::Opens);
        assert_eq!(tx_effect("CREATE TABLE t (a int)", Mysql), TxEffect::ImplicitCommit);
        assert_eq!(tx_effect("CREATE TEMPORARY TABLE t (a int)", Mysql), TxEffect::None);
        assert_eq!(tx_effect("CREATE TABLE t (a int)", Postgres), TxEffect::None);
        assert_eq!(tx_effect("ANALYZE TABLE t", Mysql), TxEffect::ImplicitCommit);
        assert_eq!(tx_effect("ANALYZE FORMAT=JSON SELECT 1", Mysql), TxEffect::None);
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(script_transactions(&s(&["BEGIN", "SELECT 1", "COMMIT"]), Mysql), (true, false));
        assert_eq!(script_transactions(&s(&["BEGIN", "SELECT 1"]), Mysql), (true, true));
        assert_eq!(script_transactions(&s(&["SELECT 1"]), Mysql), (false, false));
    }
}
