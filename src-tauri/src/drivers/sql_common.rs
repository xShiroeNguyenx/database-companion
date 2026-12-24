use crate::core::query::{RowChange, TableDef};
use crate::core::value::DbValue;
use crate::error::AppError;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Dialect {
    Sqlite,
    Mysql,
    Postgres,
}

impl Dialect {
    pub fn quote_ident(&self, ident: &str) -> String {
        match self {
            Dialect::Mysql => format!("`{}`", ident.replace('`', "``")),
            _ => format!("\"{}\"", ident.replace('"', "\"\"")),
        }
    }

    /// Placeholder for the i-th bind parameter (1-based).
    pub fn placeholder(&self, i: usize) -> String {
        match self {
            Dialect::Postgres => format!("${i}"),
            _ => "?".into(),
        }
    }

    /// Literal used in the statement text that `build_row_change_sql` /
    /// `build_select_cell` return alongside the bound form.
    ///
    /// PostgreSQL *executes* that text (see `PostgresDriver::apply_row_changes`),
    /// so its binary literal is complete. MySQL/SQLite only show it in the
    /// review dialog while the bound form runs, so a long binary value is
    /// abbreviated there instead of putting megabytes of hex in the preview.
    pub fn statement_literal(&self, v: &DbValue) -> String {
        match v {
            DbValue::Bytes { base64, len } => {
                let bytes = decode_base64(base64).unwrap_or_default();
                match self {
                    Dialect::Postgres => format!("'\\x{}'::bytea", hex(&bytes)),
                    _ if bytes.len() > PREVIEW_BYTES => format!(
                        "X'{}…' /* {len} bytes */",
                        hex(&bytes[..PREVIEW_BYTES])
                    ),
                    _ => format!("X'{}'", hex(&bytes)),
                }
            }
            other => other.to_sql_literal(),
        }
    }

    /// A string literal that survives being executed by this engine. MySQL's
    /// default `sql_mode` treats `\` as an escape inside strings, so it is
    /// doubled there (a JSON value such as `{"a":"x\"y"}` would otherwise come
    /// back broken); the quote is doubled everywhere.
    pub fn string_literal(&self, s: &str) -> String {
        match self {
            Dialect::Mysql => {
                let mut out = String::with_capacity(s.len() + 2);
                out.push('\'');
                for ch in s.chars() {
                    match ch {
                        '\\' => out.push_str("\\\\"),
                        '\'' => out.push_str("''"),
                        '\0' => out.push_str("\\0"),
                        c => out.push(c),
                    }
                }
                out.push('\'');
                out
            }
            _ => format!("'{}'", s.replace('\'', "''")),
        }
    }

    /// Complete, executable literal for scripts written to disk (export,
    /// dump): binary values are never abbreviated and strings are escaped for
    /// the target engine.
    pub fn script_literal(&self, v: &DbValue) -> String {
        match v {
            DbValue::Null => "NULL".into(),
            DbValue::Bool(b) => match (self, b) {
                (Dialect::Postgres, true) => "TRUE".into(),
                (Dialect::Postgres, false) => "FALSE".into(),
                (_, true) => "1".into(),
                (_, false) => "0".into(),
            },
            DbValue::Int(i) => i.to_string(),
            DbValue::UInt(u) => u.to_string(),
            DbValue::Float(f) if f.is_finite() => f.to_string(),
            DbValue::Float(f) => match self {
                Dialect::Postgres if f.is_nan() => "'NaN'".into(),
                Dialect::Postgres if *f > 0.0 => "'Infinity'".into(),
                Dialect::Postgres => "'-Infinity'".into(),
                // MySQL/SQLite have no literal for these.
                _ => "NULL".into(),
            },
            DbValue::Decimal(d) => {
                let numeric = !d.is_empty()
                    && d.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | '-' | '+' | 'e' | 'E'));
                if numeric {
                    d.clone()
                } else {
                    // PG NUMERIC 'NaN' and the like.
                    self.string_literal(d)
                }
            }
            DbValue::Text(s)
            | DbValue::TextPreview(s, _)
            | DbValue::DateTime(s)
            | DbValue::ObjectId(s) => self.string_literal(s),
            DbValue::Json(j) => self.string_literal(&j.to_string()),
            DbValue::Bytes { base64, .. } => {
                let bytes = decode_base64(base64).unwrap_or_default();
                match self {
                    Dialect::Postgres => format!("'\\x{}'::bytea", hex(&bytes)),
                    _ => format!("X'{}'", hex(&bytes)),
                }
            }
        }
    }
}

/// Rows per multi-row INSERT for `bulk_insert_text`, kept under the engine's
/// bound-parameter limit (MySQL 65535, SQLite 32766).
pub fn bulk_rows_per_statement(columns: usize, max_params: usize) -> usize {
    (max_params / columns.max(1)).clamp(1, 1000)
}

/// `INSERT INTO table (cols) VALUES (?, ?), (?, ?)` for `rows` rows.
pub fn multi_insert_sql(dialect: Dialect, table: &str, columns: &[String], rows: usize) -> String {
    let cols: Vec<String> = columns.iter().map(|c| dialect.quote_ident(c)).collect();
    let mut k = 0;
    let tuples: Vec<String> = (0..rows)
        .map(|_| {
            let ph: Vec<String> = columns
                .iter()
                .map(|_| {
                    k += 1;
                    dialect.placeholder(k)
                })
                .collect();
            format!("({})", ph.join(", "))
        })
        .collect();
    format!("INSERT INTO {table} ({}) VALUES {}", cols.join(", "), tuples.join(", "))
}

/// Binary values longer than this are abbreviated in MySQL/SQLite previews.
const PREVIEW_BYTES: usize = 32;

fn decode_base64(s: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(s.as_bytes()).ok()
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(out, "{b:02x}");
    }
    out
}

/// The complete bytes of a binary cell, or an error when the grid only holds
/// a clipped preview of it: writing that back would silently cut the value.
pub fn complete_bytes(v: &DbValue) -> Result<Option<Vec<u8>>, AppError> {
    let DbValue::Bytes { base64, len } = v else { return Ok(None) };
    let bytes = decode_base64(base64)
        .ok_or_else(|| AppError::Query("binary cell holds invalid base64".into()))?;
    if bytes.len() != *len {
        return Err(AppError::Query(format!(
            "binary cell shows only {} of {len} bytes — load the full value in the cell inspector first",
            bytes.len()
        )));
    }
    Ok(Some(bytes))
}

/// Allowed values of a MySQL `enum('a','b')` / `set('a','b')` column type, in
/// declaration order. `None` for any other type. Quotes inside a value are
/// doubled (`'it''s'`) and backslash escapes are honoured.
pub fn parse_enum_values(column_type: &str) -> Option<Vec<String>> {
    let t = column_type.trim();
    let lower = t.to_ascii_lowercase();
    let body = if lower.starts_with("enum(") {
        &t[5..]
    } else if lower.starts_with("set(") {
        &t[4..]
    } else {
        return None;
    };
    let body = body.strip_suffix(')')?;
    let chars: Vec<char> = body.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '\'' => {
                let mut val = String::new();
                i += 1;
                loop {
                    match chars.get(i) {
                        None => return None,
                        Some('\'') if chars.get(i + 1) == Some(&'\'') => {
                            val.push('\'');
                            i += 2;
                        }
                        Some('\'') => {
                            i += 1;
                            break;
                        }
                        Some('\\') if i + 1 < chars.len() => {
                            val.push(chars[i + 1]);
                            i += 2;
                        }
                        Some(c) => {
                            val.push(*c);
                            i += 1;
                        }
                    }
                }
                out.push(val);
            }
            ',' | ' ' => i += 1,
            _ => return None,
        }
    }
    Some(out)
}

/// A MySQL client `DELIMITER <token>` command starting at `i`: the new
/// delimiter and the index just past the command's line. Only recognised at
/// the start of a line, like the `mysql` command-line client does.
fn delimiter_command(chars: &[char], i: usize) -> Option<(String, usize)> {
    const KW: &str = "delimiter";
    let kw_len = KW.len();
    if i + kw_len >= chars.len() {
        return None;
    }
    let word: String = chars[i..i + kw_len].iter().collect();
    if !word.eq_ignore_ascii_case(KW) || !matches!(chars[i + kw_len], ' ' | '\t') {
        return None;
    }
    let mut end = i + kw_len;
    while end < chars.len() && chars[end] != '\n' {
        end += 1;
    }
    let rest: String = chars[i + kw_len..end].iter().collect();
    let token = rest.split_whitespace().next()?.to_string();
    Some((token, (end + 1).min(chars.len())))
}

/// Whether a chunk holds anything besides whitespace and comments.
fn has_code(s: &str) -> bool {
    let mut rest = s;
    loop {
        rest = rest.trim_start();
        if rest.starts_with("--") || rest.starts_with('#') {
            match rest.find('\n') {
                Some(nl) => rest = &rest[nl + 1..],
                None => return false,
            }
        } else if let Some(body) = rest.strip_prefix("/*") {
            match body.find("*/") {
                Some(end) => rest = &body[end + 2..],
                None => return false,
            }
        } else {
            return !rest.is_empty();
        }
    }
}

/// Whether `stmt` is a SQLite `CREATE [TEMP] TRIGGER` whose `BEGIN … END`
/// block is still open. Words are counted outside strings and comments;
/// `CASE … END` inside the body nests like `BEGIN … END`.
fn sqlite_trigger_open(stmt: &str) -> bool {
    let chars: Vec<char> = stmt.chars().collect();
    let mut words: Vec<String> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '-' && chars.get(i + 1) == Some(&'-') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i < chars.len() && !(chars[i] == '*' && chars.get(i + 1) == Some(&'/')) {
                i += 1;
            }
            i += 2;
        } else if matches!(c, '\'' | '"' | '`' | '[') {
            let close = if c == '[' { ']' } else { c };
            i += 1;
            while i < chars.len() && chars[i] != close {
                i += 1;
            }
            i += 1;
            // A quoted name still counts as a word (keeps positions right).
            words.push(String::new());
        } else if c.is_alphanumeric() || c == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            words.push(chars[start..i].iter().collect::<String>().to_ascii_uppercase());
        } else {
            i += 1;
        }
    }
    let is_trigger = words.first().is_some_and(|w| w == "CREATE")
        && match words.get(1).map(String::as_str) {
            Some("TRIGGER") => true,
            Some("TEMP") | Some("TEMPORARY") => words.get(2).is_some_and(|w| w == "TRIGGER"),
            _ => false,
        };
    if !is_trigger {
        return false;
    }
    let mut depth = 0i32;
    let mut begun = false;
    for w in &words {
        match w.as_str() {
            "BEGIN" | "CASE" => {
                depth += 1;
                begun = true;
            }
            "END" => depth -= 1,
            _ => {}
        }
    }
    begun && depth > 0
}

/// Split a script into individual statements, honoring strings, quoted
/// identifiers, line/block comments, and PG dollar-quoting. sqlx's MySQL
/// driver chokes on multi-statement text, so we always run them one by one.
///
/// MySQL scripts may switch the terminator with `DELIMITER $$` (needed for
/// procedure/trigger bodies that contain `;`); the command lines themselves
/// are client syntax and are never sent to the server.
pub fn split_statements(script: &str, dialect: Dialect) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let chars: Vec<char> = script.chars().collect();
    let n = chars.len();
    let mut i = 0;
    let mut delim: Vec<char> = vec![';'];

    while i < n {
        let c = chars[i];
        let next = chars.get(i + 1).copied();

        // `DELIMITER x` at the start of a line (MySQL client command).
        if dialect == Dialect::Mysql
            && (c == 'd' || c == 'D')
            && cur.rsplit('\n').next().is_none_or(|line| line.trim().is_empty())
        {
            if let Some((token, after)) = delimiter_command(&chars, i) {
                if has_code(&cur) {
                    out.push(cur.trim().to_string());
                }
                cur.clear();
                delim = token.chars().collect();
                i = after;
                continue;
            }
        }

        // Line comments: -- everywhere, # for MySQL.
        if (c == '-' && next == Some('-')) || (c == '#' && dialect == Dialect::Mysql) {
            while i < n && chars[i] != '\n' {
                cur.push(chars[i]);
                i += 1;
            }
            continue;
        }
        // Block comment.
        if c == '/' && next == Some('*') {
            cur.push_str("/*");
            i += 2;
            while i < n {
                if chars[i] == '*' && chars.get(i + 1) == Some(&'/') {
                    cur.push_str("*/");
                    i += 2;
                    break;
                }
                cur.push(chars[i]);
                i += 1;
            }
            continue;
        }
        // String / quoted-identifier literals.
        if c == '\'' || c == '"' || (c == '`' && dialect == Dialect::Mysql) {
            let quote = c;
            cur.push(c);
            i += 1;
            while i < n {
                cur.push(chars[i]);
                if chars[i] == quote {
                    // Doubled quote = escaped quote inside the literal.
                    if chars.get(i + 1) == Some(&quote) {
                        cur.push(quote);
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                // Backslash escape (MySQL strings).
                if chars[i] == '\\' && dialect == Dialect::Mysql && i + 1 < n {
                    i += 1;
                    cur.push(chars[i]);
                }
                i += 1;
            }
            continue;
        }
        // PG dollar-quoting: $tag$ ... $tag$
        if c == '$' && dialect == Dialect::Postgres {
            let mut j = i + 1;
            while j < n && (chars[j].is_alphanumeric() || chars[j] == '_') {
                j += 1;
            }
            if j < n && chars[j] == '$' {
                let tag: String = chars[i..=j].iter().collect();
                cur.push_str(&tag);
                i = j + 1;
                // Scan for the closing tag.
                let hay: String = chars[i..].iter().collect();
                if let Some(pos) = hay.find(&tag) {
                    let body: String = hay[..pos + tag.len()].to_string();
                    cur.push_str(&body);
                    i += body.chars().count();
                } else {
                    cur.push_str(&hay);
                    i = n;
                }
                continue;
            }
        }
        // Statement boundary.
        if c == delim[0] && chars[i..].starts_with(&delim) {
            // A SQLite trigger body (`BEGIN …; …; END`) has no DELIMITER
            // command to protect it: keep going until its END.
            if dialect == Dialect::Sqlite && sqlite_trigger_open(&cur) {
                cur.push(c);
                i += 1;
                continue;
            }
            let stmt = cur.trim();
            if !stmt.is_empty() {
                out.push(stmt.to_string());
            }
            cur.clear();
            i += delim.len();
            continue;
        }
        cur.push(c);
        i += 1;
    }
    let stmt = cur.trim();
    if !stmt.is_empty() {
        out.push(stmt.to_string());
    }
    out
}

/// True when a statement plausibly returns rows (drives "stream vs execute").
pub fn returns_rows(stmt: &str) -> bool {
    let s = stmt.trim_start();
    // Strip leading comments cheaply.
    let lowered = s.to_lowercase();
    ["select", "with", "show", "pragma", "explain", "describe", "desc ", "values", "table "]
        .iter()
        .any(|kw| lowered.starts_with(kw))
        || lowered.contains("returning")
}

/// Build `UPDATE/INSERT/DELETE` for one grid change. Returns
/// `(sql_with_placeholders, ordered_bind_values, preview_with_literals)`.
///
/// NULLs are inlined (never bound — PG cannot infer a type for them) and
/// truncated previews (`TextPreview`, clipped `Bytes`) are rejected: writing a
/// truncated value back would silently corrupt data. Complete binary values
/// (e.g. loaded from a file) are accepted.
pub fn build_row_change_sql(
    dialect: Dialect,
    table: &str,
    change: &RowChange,
) -> Result<(String, Vec<DbValue>, String), AppError> {
    for v in change.pk.values().chain(change.values.values()) {
        if let DbValue::TextPreview(..) = v {
            return Err(AppError::Query(
                "cell holds a truncated preview — open the cell inspector to edit the full value".into(),
            ));
        }
        complete_bytes(v)?;
    }
    let q = |s: &str| dialect.quote_ident(s);
    let lit = |v: &DbValue| dialect.statement_literal(v);
    match change.op.as_str() {
        "update" => {
            if change.pk.is_empty() {
                return Err(AppError::Query("no key columns — row is read-only".into()));
            }
            if change.values.is_empty() {
                return Err(AppError::Query("empty update".into()));
            }
            let mut binds = Vec::new();
            let mut idx = 0;
            let set: Vec<String> = change
                .values
                .iter()
                .map(|(k, v)| {
                    if matches!(v, DbValue::Null) {
                        format!("{} = NULL", q(k))
                    } else {
                        idx += 1;
                        binds.push(v.clone());
                        format!("{} = {}", q(k), dialect.placeholder(idx))
                    }
                })
                .collect();
            let wher: Vec<String> = change
                .pk
                .iter()
                .map(|(k, v)| {
                    if matches!(v, DbValue::Null) {
                        format!("{} IS NULL", q(k))
                    } else {
                        idx += 1;
                        binds.push(v.clone());
                        format!("{} = {}", q(k), dialect.placeholder(idx))
                    }
                })
                .collect();
            let sql = format!("UPDATE {} SET {} WHERE {}", table, set.join(", "), wher.join(" AND "));
            let preview = format!(
                "UPDATE {} SET {} WHERE {}",
                table,
                change
                    .values
                    .iter()
                    .map(|(k, v)| format!("{} = {}", q(k), lit(v)))
                    .collect::<Vec<_>>()
                    .join(", "),
                change
                    .pk
                    .iter()
                    .map(|(k, v)| match v {
                        DbValue::Null => format!("{} IS NULL", q(k)),
                        _ => format!("{} = {}", q(k), lit(v)),
                    })
                    .collect::<Vec<_>>()
                    .join(" AND ")
            );
            Ok((sql, binds, preview))
        }
        "insert" => {
            if change.values.is_empty() {
                return Err(AppError::Query("empty insert".into()));
            }
            let cols: Vec<String> = change.values.keys().map(|k| q(k)).collect();
            let mut binds = Vec::new();
            let mut idx = 0;
            let placeholders: Vec<String> = change
                .values
                .values()
                .map(|v| {
                    if matches!(v, DbValue::Null) {
                        "NULL".to_string()
                    } else {
                        idx += 1;
                        binds.push(v.clone());
                        dialect.placeholder(idx)
                    }
                })
                .collect();
            let sql = format!(
                "INSERT INTO {} ({}) VALUES ({})",
                table,
                cols.join(", "),
                placeholders.join(", ")
            );
            let preview = format!(
                "INSERT INTO {} ({}) VALUES ({})",
                table,
                cols.join(", "),
                change.values.values().map(lit).collect::<Vec<_>>().join(", ")
            );
            Ok((sql, binds, preview))
        }
        "delete" => {
            if change.pk.is_empty() {
                return Err(AppError::Query("no key columns — row is read-only".into()));
            }
            let mut binds = Vec::new();
            let mut idx = 0;
            let wher: Vec<String> = change
                .pk
                .iter()
                .map(|(k, v)| {
                    if matches!(v, DbValue::Null) {
                        format!("{} IS NULL", q(k))
                    } else {
                        idx += 1;
                        binds.push(v.clone());
                        format!("{} = {}", q(k), dialect.placeholder(idx))
                    }
                })
                .collect();
            let sql = format!("DELETE FROM {} WHERE {}", table, wher.join(" AND "));
            let preview = format!(
                "DELETE FROM {} WHERE {}",
                table,
                change
                    .pk
                    .iter()
                    .map(|(k, v)| match v {
                        DbValue::Null => format!("{} IS NULL", q(k)),
                        _ => format!("{} = {}", q(k), lit(v)),
                    })
                    .collect::<Vec<_>>()
                    .join(" AND ")
            );
            Ok((sql, binds, preview))
        }
        other => Err(AppError::Query(format!("unknown row op '{other}'"))),
    }
}

/// `SELECT col FROM table WHERE pk…` for fetching ONE full cell value
/// (cell inspector "load full"). Returns `(sql_with_placeholders, binds,
/// literal_sql)` — same convention as `build_row_change_sql`.
pub fn build_select_cell(
    dialect: Dialect,
    table: &str,
    column: &str,
    pk: &std::collections::BTreeMap<String, DbValue>,
) -> Result<(String, Vec<DbValue>, String), AppError> {
    if pk.is_empty() {
        return Err(AppError::Query("no key columns — cannot address the row".into()));
    }
    for v in pk.values() {
        complete_bytes(v)?;
    }
    let q = |s: &str| dialect.quote_ident(s);
    let lit = |v: &DbValue| dialect.statement_literal(v);
    let mut binds = Vec::new();
    let mut idx = 0;
    let wher: Vec<String> = pk
        .iter()
        .map(|(k, v)| {
            if matches!(v, DbValue::Null) {
                format!("{} IS NULL", q(k))
            } else {
                idx += 1;
                binds.push(v.clone());
                format!("{} = {}", q(k), dialect.placeholder(idx))
            }
        })
        .collect();
    let sql = format!("SELECT {} FROM {} WHERE {}", q(column), table, wher.join(" AND "));
    let literal = format!(
        "SELECT {} FROM {} WHERE {}",
        q(column),
        table,
        pk.iter()
            .map(|(k, v)| match v {
                DbValue::Null => format!("{} IS NULL", q(k)),
                _ => format!("{} = {}", q(k), lit(v)),
            })
            .collect::<Vec<_>>()
            .join(" AND ")
    );
    Ok((sql, binds, literal))
}

/// Max size a single full cell may be before we refuse to ship it over IPC.
pub const MAX_CELL_BYTES: usize = 50 * 1024 * 1024;

/// Canonical type families for cross-engine transfer.
enum TyCat {
    Bool,
    SmallInt,
    Int,
    BigInt,
    Float,
    Double,
    Decimal,
    Varchar,
    Char,
    Text,
    Blob,
    Date,
    Time,
    Timestamp,
    Json,
    Uuid,
}

fn categorize(base: &str, args: Option<&str>) -> Option<TyCat> {
    Some(match base {
        "bool" | "boolean" => TyCat::Bool,
        "tinyint" if args == Some("1") => TyCat::Bool,
        "tinyint" | "smallint" | "int2" => TyCat::SmallInt,
        "mediumint" | "int" | "integer" | "int4" | "serial" => TyCat::Int,
        "bigint" | "int8" | "bigserial" => TyCat::BigInt,
        "real" | "float4" => TyCat::Float,
        "float" => TyCat::Float,
        "double" | "double precision" | "float8" => TyCat::Double,
        "decimal" | "numeric" | "dec" => TyCat::Decimal,
        "varchar" | "character varying" | "nvarchar" | "varchar2" => TyCat::Varchar,
        "char" | "character" | "nchar" | "bpchar" => TyCat::Char,
        "text" | "tinytext" | "mediumtext" | "longtext" | "clob" => TyCat::Text,
        "blob" | "tinyblob" | "mediumblob" | "longblob" | "bytea" | "binary" | "varbinary" => {
            TyCat::Blob
        }
        "date" => TyCat::Date,
        "time" => TyCat::Time,
        "datetime" | "timestamp" | "timestamptz" | "timestamp without time zone"
        | "timestamp with time zone" => TyCat::Timestamp,
        "json" | "jsonb" => TyCat::Json,
        "uuid" => TyCat::Uuid,
        _ => return None,
    })
}

fn render_type(dst: &str, cat: TyCat, args: Option<&str>) -> String {
    let with = |base: &str| match args {
        Some(a) => format!("{base}({a})"),
        None => base.to_string(),
    };
    match dst {
        "mysql" => match cat {
            TyCat::Bool => "TINYINT(1)".into(),
            TyCat::SmallInt => "SMALLINT".into(),
            TyCat::Int => "INT".into(),
            TyCat::BigInt => "BIGINT".into(),
            TyCat::Float => "FLOAT".into(),
            TyCat::Double => "DOUBLE".into(),
            TyCat::Decimal => with("DECIMAL"),
            TyCat::Varchar => with(if args.is_some() { "VARCHAR" } else { "VARCHAR(255)" }),
            TyCat::Char => with("CHAR"),
            TyCat::Text => "TEXT".into(),
            TyCat::Blob => "LONGBLOB".into(),
            TyCat::Date => "DATE".into(),
            TyCat::Time => "TIME".into(),
            TyCat::Timestamp => "DATETIME".into(),
            TyCat::Json => "JSON".into(),
            TyCat::Uuid => "CHAR(36)".into(),
        },
        "postgres" => match cat {
            TyCat::Bool => "BOOLEAN".into(),
            TyCat::SmallInt => "SMALLINT".into(),
            TyCat::Int => "INTEGER".into(),
            TyCat::BigInt => "BIGINT".into(),
            TyCat::Float => "REAL".into(),
            TyCat::Double => "DOUBLE PRECISION".into(),
            TyCat::Decimal => with("NUMERIC"),
            TyCat::Varchar => match args {
                Some(a) => format!("VARCHAR({a})"),
                None => "TEXT".into(),
            },
            TyCat::Char => with("CHAR"),
            TyCat::Text => "TEXT".into(),
            TyCat::Blob => "BYTEA".into(),
            TyCat::Date => "DATE".into(),
            TyCat::Time => "TIME".into(),
            TyCat::Timestamp => "TIMESTAMP".into(),
            TyCat::Json => "JSONB".into(),
            TyCat::Uuid => "UUID".into(),
        },
        // sqlite (and any unknown dest) → storage-class affinities.
        _ => match cat {
            TyCat::Bool | TyCat::SmallInt | TyCat::Int | TyCat::BigInt => "INTEGER".into(),
            TyCat::Float | TyCat::Double => "REAL".into(),
            TyCat::Decimal => "NUMERIC".into(),
            TyCat::Varchar | TyCat::Char | TyCat::Text | TyCat::Date | TyCat::Time
            | TyCat::Timestamp | TyCat::Json | TyCat::Uuid => "TEXT".into(),
            TyCat::Blob => "BLOB".into(),
        },
    }
}

fn norm_engine(e: &str) -> &str {
    if e == "mariadb" {
        "mysql"
    } else {
        e
    }
}

/// Map a column type from one SQL engine to another for cross-engine transfer.
/// Best-effort over the common families; unrecognised types pass through so an
/// engine-specific type at least reaches the destination verbatim.
pub fn map_data_type(src_engine: &str, dst_engine: &str, ty: &str) -> String {
    let (src, dst) = (norm_engine(src_engine), norm_engine(dst_engine));
    if src == dst {
        return ty.to_string();
    }
    let lower = ty.trim().to_lowercase();
    let paren = lower.find('(');
    let base = lower[..paren.unwrap_or(lower.len())].trim();
    let args = paren.and_then(|p| lower[p + 1..].split_once(')').map(|(a, _)| a.trim()));
    match categorize(base, args) {
        Some(cat) => render_type(dst, cat, args),
        None => ty.to_string(),
    }
}

/// CREATE TABLE for any SQL dialect (column types passed through verbatim).
pub fn create_table_sql(dialect: Dialect, qualified_name: &str, def: &TableDef) -> Vec<String> {
    let q = |s: &str| dialect.quote_ident(s);
    let mut lines: Vec<String> = Vec::new();
    let pk_cols: Vec<&str> =
        def.columns.iter().filter(|c| c.is_pk).map(|c| c.name.as_str()).collect();
    let single_pk = pk_cols.len() == 1;

    for col in &def.columns {
        let mut line = format!("  {} {}", q(&col.name), col.data_type);
        if col.is_pk && single_pk {
            match dialect {
                Dialect::Sqlite if col.auto_increment => {
                    line = format!("  {} INTEGER PRIMARY KEY AUTOINCREMENT", q(&col.name));
                }
                Dialect::Mysql => {
                    line.push_str(" PRIMARY KEY");
                    if col.auto_increment {
                        line.push_str(" AUTO_INCREMENT");
                    }
                }
                Dialect::Postgres if col.auto_increment => {
                    line = format!("  {} BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY", q(&col.name));
                }
                _ => line.push_str(" PRIMARY KEY"),
            }
        } else {
            if !col.nullable {
                line.push_str(" NOT NULL");
            }
            if let Some(d) = &col.default {
                if !d.is_empty() {
                    line.push_str(&format!(" DEFAULT {d}"));
                }
            }
        }
        lines.push(line);
    }
    if pk_cols.len() > 1 {
        lines.push(format!(
            "  PRIMARY KEY ({})",
            pk_cols.iter().map(|c| q(c)).collect::<Vec<_>>().join(", ")
        ));
    }
    for fk in &def.foreign_keys {
        let mut line = format!(
            "  CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {} ({})",
            q(&fk.name),
            fk.columns.iter().map(|c| q(c)).collect::<Vec<_>>().join(", "),
            q(&fk.ref_table),
            fk.ref_columns.iter().map(|c| q(c)).collect::<Vec<_>>().join(", ")
        );
        if let Some(od) = &fk.on_delete {
            line.push_str(&format!(" ON DELETE {od}"));
        }
        if let Some(ou) = &fk.on_update {
            line.push_str(&format!(" ON UPDATE {ou}"));
        }
        lines.push(line);
    }

    let mut stmts = vec![format!("CREATE TABLE {} (\n{}\n)", qualified_name, lines.join(",\n"))];
    for ix in &def.indexes {
        stmts.push(format!(
            "CREATE {}INDEX {} ON {} ({})",
            if ix.unique { "UNIQUE " } else { "" },
            q(&ix.name),
            qualified_name,
            ix.columns.iter().map(|c| q(c)).collect::<Vec<_>>().join(", ")
        ));
    }
    stmts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_basic_statements() {
        let stmts = split_statements("SELECT 1; SELECT 2;", Dialect::Sqlite);
        assert_eq!(stmts, vec!["SELECT 1", "SELECT 2"]);
    }

    #[test]
    fn cross_engine_type_mapping() {
        // MySQL → Postgres
        assert_eq!(map_data_type("mysql", "postgres", "int"), "INTEGER");
        assert_eq!(map_data_type("mysql", "postgres", "tinyint(1)"), "BOOLEAN");
        assert_eq!(map_data_type("mysql", "postgres", "varchar(255)"), "VARCHAR(255)");
        assert_eq!(map_data_type("mysql", "postgres", "datetime"), "TIMESTAMP");
        assert_eq!(map_data_type("mysql", "postgres", "longblob"), "BYTEA");
        // Postgres → MySQL
        assert_eq!(map_data_type("postgres", "mysql", "boolean"), "TINYINT(1)");
        assert_eq!(map_data_type("postgres", "mysql", "numeric(10,2)"), "DECIMAL(10,2)");
        assert_eq!(map_data_type("postgres", "mysql", "jsonb"), "JSON");
        // → SQLite affinities
        assert_eq!(map_data_type("mysql", "sqlite", "bigint"), "INTEGER");
        assert_eq!(map_data_type("postgres", "sqlite", "double precision"), "REAL");
        // Same engine and unknown types pass through.
        assert_eq!(map_data_type("mysql", "mysql", "SET('a','b')"), "SET('a','b')");
        assert_eq!(map_data_type("mysql", "postgres", "geometry"), "geometry");
    }

    #[test]
    fn semicolon_inside_string_is_not_a_boundary() {
        let stmts = split_statements("SELECT 'a;b'; SELECT \"x;y\"", Dialect::Postgres);
        assert_eq!(stmts.len(), 2);
        assert_eq!(stmts[0], "SELECT 'a;b'");
    }

    #[test]
    fn line_comments_hide_semicolons() {
        let stmts = split_statements("SELECT 1 -- trailing; comment\n, 2; SELECT 3", Dialect::Sqlite);
        assert_eq!(stmts.len(), 2);
    }

    #[test]
    fn dollar_quoting_pg() {
        let script = "CREATE FUNCTION f() RETURNS void AS $body$ BEGIN; END; $body$ LANGUAGE plpgsql; SELECT 1";
        let stmts = split_statements(script, Dialect::Postgres);
        assert_eq!(stmts.len(), 2);
        assert!(stmts[0].contains("$body$ BEGIN; END; $body$"));
    }

    #[test]
    fn mysql_delimiter_command_switches_terminator() {
        let script = "SELECT 1;\n-- body below\nDELIMITER $$\n\
            CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END$$\n\
            delimiter ;\nSELECT 3;";
        let stmts = split_statements(script, Dialect::Mysql);
        assert_eq!(
            stmts,
            vec!["SELECT 1", "CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END", "SELECT 3"]
        );
    }

    #[test]
    fn delimiter_is_only_a_command_at_line_start() {
        let stmts = split_statements("SELECT 'x' AS delimiter; SELECT 2", Dialect::Mysql);
        assert_eq!(stmts, vec!["SELECT 'x' AS delimiter", "SELECT 2"]);
        // Other engines have no such command.
        let pg = split_statements("DELIMITER $$\nSELECT 1;", Dialect::Postgres);
        assert_eq!(pg.len(), 1);
    }

    #[test]
    fn statement_without_terminator_before_delimiter_is_kept() {
        let stmts = split_statements("SELECT 1\nDELIMITER //\nSELECT 2//", Dialect::Mysql);
        assert_eq!(stmts, vec!["SELECT 1", "SELECT 2"]);
    }

    #[test]
    fn escaped_quotes() {
        let stmts = split_statements("SELECT 'it''s; fine'; SELECT 2", Dialect::Sqlite);
        assert_eq!(stmts.len(), 2);
    }

    #[test]
    fn detects_row_returning() {
        assert!(returns_rows("SELECT * FROM t"));
        assert!(returns_rows("  WITH x AS (SELECT 1) SELECT * FROM x"));
        assert!(returns_rows("PRAGMA table_info('t')"));
        assert!(!returns_rows("UPDATE t SET a=1"));
        assert!(returns_rows("INSERT INTO t (a) VALUES (1) RETURNING id"));
    }

    #[test]
    fn update_with_null_pk_uses_is_null() {
        use std::collections::BTreeMap;
        let mut pk = BTreeMap::new();
        pk.insert("id".to_string(), crate::core::value::DbValue::Null);
        let mut values = BTreeMap::new();
        values.insert("name".to_string(), crate::core::value::DbValue::Text("x".into()));
        let change = RowChange { op: "update".into(), pk, values };
        let (sql, binds, _) = build_row_change_sql(Dialect::Sqlite, "\"t\"", &change).unwrap();
        assert!(sql.contains("\"id\" IS NULL"));
        assert_eq!(binds.len(), 1);
    }

    #[test]
    fn parses_mysql_enum_and_set_values() {
        assert_eq!(
            parse_enum_values("enum('a','b','c')"),
            Some(vec!["a".into(), "b".into(), "c".into()])
        );
        assert_eq!(
            parse_enum_values("SET('x', 'it''s', 'back\\\\slash')"),
            Some(vec!["x".into(), "it's".into(), "back\\slash".into()])
        );
        assert_eq!(parse_enum_values("enum('a,b','')"), Some(vec!["a,b".into(), "".into()]));
        assert_eq!(parse_enum_values("varchar(255)"), None);
        assert_eq!(parse_enum_values("enum('unterminated"), None);
    }

    fn bytes_value(data: &[u8], len: usize) -> DbValue {
        use base64::Engine;
        DbValue::Bytes { base64: base64::engine::general_purpose::STANDARD.encode(data), len }
    }

    fn blob_update(v: DbValue) -> RowChange {
        use std::collections::BTreeMap;
        let mut pk = BTreeMap::new();
        pk.insert("id".to_string(), DbValue::Int(1));
        let mut values = BTreeMap::new();
        values.insert("data".to_string(), v);
        RowChange { op: "update".into(), pk, values }
    }

    #[test]
    fn complete_binary_values_can_be_written() {
        let change = blob_update(bytes_value(&[0xde, 0xad], 2));
        let (sql, binds, preview) = build_row_change_sql(Dialect::Mysql, "`t`", &change).unwrap();
        assert_eq!(sql, "UPDATE `t` SET `data` = ? WHERE `id` = ?");
        assert_eq!(binds.len(), 2);
        assert!(preview.contains("X'dead'"));
        // PG executes its literal form, so it must be a real bytea literal.
        let (_, _, pg) = build_row_change_sql(Dialect::Postgres, "\"t\"", &change).unwrap();
        assert!(pg.contains("\"data\" = '\\xdead'::bytea"), "{pg}");
    }

    #[test]
    fn clipped_binary_values_are_rejected() {
        // The grid holds 2 of 10 bytes: writing it back would cut the value.
        let change = blob_update(bytes_value(&[1, 2], 10));
        let err = build_row_change_sql(Dialect::Sqlite, "\"t\"", &change).unwrap_err();
        assert!(err.to_string().contains("only 2 of 10 bytes"), "{err}");
    }

    #[test]
    fn long_binary_preview_is_abbreviated_except_on_postgres() {
        let data = vec![0xabu8; 100];
        let v = bytes_value(&data, 100);
        let short = Dialect::Sqlite.statement_literal(&v);
        assert!(short.ends_with("/* 100 bytes */"), "{short}");
        assert!(short.len() < 120);
        let full = Dialect::Postgres.statement_literal(&v);
        assert_eq!(full.len(), "'\\x'::bytea".len() + 200);
    }

    #[test]
    fn sqlite_trigger_bodies_stay_whole() {
        let script = "CREATE TABLE t (a, b);\n\
            CREATE TRIGGER trg AFTER INSERT ON t BEGIN\n  UPDATE t SET b = CASE WHEN a > 0 THEN 'end;' ELSE 0 END;\n  -- END;\n  DELETE FROM t WHERE a IS NULL;\nEND;\n\
            CREATE TEMP TRIGGER t2 BEFORE DELETE ON t BEGIN SELECT 1; END;\n\
            INSERT INTO t VALUES (1, 2);";
        let stmts = split_statements(script, Dialect::Sqlite);
        assert_eq!(stmts.len(), 4, "{stmts:#?}");
        assert!(stmts[1].starts_with("CREATE TRIGGER trg") && stmts[1].ends_with("END"));
        assert_eq!(stmts[2], "CREATE TEMP TRIGGER t2 BEFORE DELETE ON t BEGIN SELECT 1; END");
        // Other engines are unaffected (MySQL uses DELIMITER instead).
        assert_eq!(split_statements("BEGIN; SELECT 1; END;", Dialect::Sqlite).len(), 3);
    }

    #[test]
    fn multi_row_insert_uses_dialect_placeholders() {
        let cols = vec!["a".to_string(), "b".to_string()];
        assert_eq!(
            multi_insert_sql(Dialect::Mysql, "`t`", &cols, 2),
            "INSERT INTO `t` (`a`, `b`) VALUES (?, ?), (?, ?)"
        );
        assert_eq!(
            multi_insert_sql(Dialect::Postgres, "\"t\"", &cols, 2),
            "INSERT INTO \"t\" (\"a\", \"b\") VALUES ($1, $2), ($3, $4)"
        );
        assert_eq!(bulk_rows_per_statement(100, 65_535), 655);
        assert_eq!(bulk_rows_per_statement(2, 65_535), 1000);
        assert_eq!(bulk_rows_per_statement(70_000, 65_535), 1);
    }
}
