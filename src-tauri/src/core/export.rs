//! Row formatters for exporting a result set as text. Pure: each call returns
//! the text to append, so the same code writes to a file, a gzip stream or a
//! string for the clipboard. Excel is handled separately (binary workbook).

use serde::Deserialize;

use crate::core::value::DbValue;
use crate::drivers::sql_common::Dialect;
use crate::error::AppError;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Format {
    Csv,
    Json,
    Jsonl,
    Html,
    Markdown,
    Xml,
    Sql,
}

impl Format {
    pub fn parse(s: &str) -> Result<Self, AppError> {
        Ok(match s {
            "csv" => Format::Csv,
            "json" => Format::Json,
            "jsonl" => Format::Jsonl,
            "html" => Format::Html,
            "markdown" | "md" => Format::Markdown,
            "xml" => Format::Xml,
            "sql" => Format::Sql,
            other => return Err(AppError::Query(format!("unknown export format '{other}'"))),
        })
    }
}

/// How SQL export writes each row.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SqlMode {
    #[default]
    Insert,
    /// MySQL `INSERT IGNORE`, SQLite `INSERT OR IGNORE`, PG `ON CONFLICT DO NOTHING`.
    InsertIgnore,
    /// MySQL `REPLACE`, SQLite `INSERT OR REPLACE`, PG `ON CONFLICT (keys) DO UPDATE`.
    Replace,
    /// `UPDATE … SET non-keys WHERE keys`.
    Update,
    /// `DELETE … WHERE keys;` then `INSERT`.
    DeleteInsert,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default)]
pub struct ExportOptions {
    pub sql_mode: SqlMode,
    /// Columns identifying a row (UPDATE / DELETE+INSERT / PG REPLACE).
    pub key_columns: Vec<String>,
    /// Rows per INSERT statement (extended insert). 0 or 1 = one per row.
    pub rows_per_insert: usize,
    /// Upper bound for one extended INSERT, in bytes (0 = 1 MiB).
    pub max_insert_bytes: usize,
    /// CSV field separator; empty = ",".
    pub delimiter: String,
    /// Leave out the CSV header row.
    pub no_header: bool,
}

const DEFAULT_MAX_INSERT: usize = 1 << 20;

pub struct Exporter {
    format: Format,
    dialect: Dialect,
    title: String,
    table: String,
    cols: Vec<String>,
    opts: ExportOptions,
    key_idx: Vec<usize>,
    delim: char,
    first: bool,
    pending: Vec<String>,
    pending_bytes: usize,
}

impl Exporter {
    /// `title` is the plain table name (HTML/XML captions, SQL target);
    /// `cols` the result columns in order.
    pub fn new(
        format: Format,
        dialect: Dialect,
        title: &str,
        cols: Vec<String>,
        opts: ExportOptions,
    ) -> Result<Self, AppError> {
        let mut key_idx = Vec::new();
        for k in &opts.key_columns {
            match cols.iter().position(|c| c == k) {
                Some(i) => key_idx.push(i),
                None => {
                    return Err(AppError::Query(format!("key column '{k}' is not in the result")))
                }
            }
        }
        if format == Format::Sql {
            let needs_keys = match opts.sql_mode {
                SqlMode::Update | SqlMode::DeleteInsert => true,
                SqlMode::Replace => dialect == Dialect::Postgres,
                _ => false,
            };
            if needs_keys && key_idx.is_empty() {
                return Err(AppError::Query(
                    "this SQL mode needs key columns (the table has no primary key)".into(),
                ));
            }
            if opts.sql_mode == SqlMode::Update && key_idx.len() == cols.len() {
                return Err(AppError::Query("UPDATE needs at least one non-key column".into()));
            }
        }
        let delim = match opts.delimiter.as_str() {
            "" => ',',
            "\\t" | "\t" => '\t',
            d if d.chars().count() == 1 && !matches!(d, "\"" | "\n" | "\r") => {
                d.chars().next().unwrap_or(',')
            }
            d => return Err(AppError::Query(format!("CSV delimiter must be one character: '{d}'"))),
        };
        let table = dialect.quote_ident(if title.is_empty() { "my_table" } else { title });
        Ok(Self {
            format,
            dialect,
            title: title.to_string(),
            table,
            cols,
            opts,
            key_idx,
            delim,
            first: true,
            pending: Vec::new(),
            pending_bytes: 0,
        })
    }

    /// Use an already-quoted (e.g. schema-qualified) target in SQL output
    /// instead of the quoted plain title.
    pub fn with_table_sql(mut self, table_sql: String) -> Self {
        self.table = table_sql;
        self
    }

    fn csv_drain(&mut self, rec: &[String]) -> String {
        csv_line(rec, self.delim)
    }

    pub fn header(&mut self) -> String {
        match self.format {
            Format::Csv if self.opts.no_header => String::new(),
            Format::Csv => {
                let cols = self.cols.clone();
                self.csv_drain(&cols)
            }
            Format::Json => "[\n".into(),
            Format::Jsonl | Format::Sql => String::new(),
            Format::Html => {
                let t = html_escape(&self.title);
                let mut s = format!(
                    "<!DOCTYPE html>\n<html>\n<head>\n<meta charset=\"utf-8\">\n<title>{t}</title>\n\
                     <style>\nbody{{font:13px sans-serif}}\ntable{{border-collapse:collapse}}\n\
                     th,td{{border:1px solid #ccc;padding:2px 6px;vertical-align:top;white-space:pre-wrap}}\n\
                     th{{background:#eee;text-align:left}}\ntd.null{{color:#999;font-style:italic}}\n\
                     </style>\n</head>\n<body>\n<table>\n<caption>{t}</caption>\n<thead>\n<tr>"
                );
                for c in &self.cols {
                    s.push_str(&format!("<th>{}</th>", html_escape(c)));
                }
                s.push_str("</tr>\n</thead>\n<tbody>\n");
                s
            }
            Format::Markdown => {
                if self.cols.is_empty() {
                    return String::new();
                }
                let head: Vec<String> = self.cols.iter().map(|c| md_escape(c)).collect();
                let rule = vec!["---"; self.cols.len()].join(" | ");
                format!("| {} |\n| {} |\n", head.join(" | "), rule)
            }
            Format::Xml => format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
                 <resultset table=\"{}\" xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\">\n",
                xml_escape(&self.title)
            ),
        }
    }

    pub fn row(&mut self, row: &[DbValue]) -> String {
        match self.format {
            Format::Csv => {
                let rec: Vec<String> = row.iter().map(plain_text).collect();
                self.csv_drain(&rec)
            }
            Format::Json => {
                let prefix = if self.first { "" } else { ",\n" };
                self.first = false;
                format!("{prefix}{}", self.json_object(row))
            }
            Format::Jsonl => format!("{}\n", self.json_object(row)),
            Format::Html => {
                let mut s = String::from("<tr>");
                for v in row {
                    match v {
                        DbValue::Null => s.push_str("<td class=\"null\">NULL</td>"),
                        v => s.push_str(&format!("<td>{}</td>", html_escape(&plain_text(v)))),
                    }
                }
                s.push_str("</tr>\n");
                s
            }
            Format::Markdown => {
                let cells: Vec<String> = row.iter().map(|v| md_escape(&plain_text(v))).collect();
                format!("| {} |\n", cells.join(" | "))
            }
            Format::Xml => {
                let mut s = String::from("  <row>\n");
                for (c, v) in self.cols.iter().zip(row) {
                    let name = xml_escape(c);
                    match v {
                        DbValue::Null => {
                            s.push_str(&format!("    <field name=\"{name}\" xsi:nil=\"true\"/>\n"))
                        }
                        v => s.push_str(&format!(
                            "    <field name=\"{name}\">{}</field>\n",
                            xml_escape(&plain_text(v))
                        )),
                    }
                }
                s.push_str("  </row>\n");
                s
            }
            Format::Sql => self.sql_row(row),
        }
    }

    pub fn finish(&mut self) -> String {
        match self.format {
            Format::Csv | Format::Jsonl | Format::Markdown => String::new(),
            Format::Json => {
                if self.first {
                    "]\n".into()
                } else {
                    "\n]\n".into()
                }
            }
            Format::Html => "</tbody>\n</table>\n</body>\n</html>\n".into(),
            Format::Xml => "</resultset>\n".into(),
            Format::Sql => self.flush_inserts(),
        }
    }

    fn json_object(&self, row: &[DbValue]) -> serde_json::Value {
        let obj: serde_json::Map<String, serde_json::Value> =
            self.cols.iter().cloned().zip(row.iter().map(value_to_json)).collect();
        serde_json::Value::Object(obj)
    }

    fn col_list(&self) -> String {
        self.cols.iter().map(|c| self.dialect.quote_ident(c)).collect::<Vec<_>>().join(", ")
    }

    fn tuple(&self, row: &[DbValue]) -> String {
        let vals: Vec<String> = row.iter().map(|v| self.dialect.script_literal(v)).collect();
        format!("({})", vals.join(", "))
    }

    fn key_where(&self, row: &[DbValue]) -> String {
        self.key_idx
            .iter()
            .map(|&i| {
                let col = self.dialect.quote_ident(&self.cols[i]);
                match row.get(i).unwrap_or(&DbValue::Null) {
                    DbValue::Null => format!("{col} IS NULL"),
                    v => format!("{col} = {}", self.dialect.script_literal(v)),
                }
            })
            .collect::<Vec<_>>()
            .join(" AND ")
    }

    /// Statement prefix/suffix for the INSERT-like modes.
    fn insert_parts(&self) -> (String, String) {
        let d = self.dialect;
        let mode = if self.opts.sql_mode == SqlMode::DeleteInsert {
            SqlMode::Insert
        } else {
            self.opts.sql_mode
        };
        let prefix = match (mode, d) {
            (SqlMode::InsertIgnore, Dialect::Mysql) => "INSERT IGNORE INTO",
            (SqlMode::InsertIgnore, Dialect::Sqlite) => "INSERT OR IGNORE INTO",
            (SqlMode::Replace, Dialect::Mysql) => "REPLACE INTO",
            (SqlMode::Replace, Dialect::Sqlite) => "INSERT OR REPLACE INTO",
            _ => "INSERT INTO",
        };
        let suffix = match (mode, d) {
            (SqlMode::InsertIgnore, Dialect::Postgres) => " ON CONFLICT DO NOTHING".to_string(),
            (SqlMode::Replace, Dialect::Postgres) => {
                let keys: Vec<String> =
                    self.key_idx.iter().map(|&i| d.quote_ident(&self.cols[i])).collect();
                let sets: Vec<String> = self
                    .cols
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| !self.key_idx.contains(i))
                    .map(|(_, c)| {
                        let q = d.quote_ident(c);
                        format!("{q} = EXCLUDED.{q}")
                    })
                    .collect();
                if sets.is_empty() {
                    format!(" ON CONFLICT ({}) DO NOTHING", keys.join(", "))
                } else {
                    format!(" ON CONFLICT ({}) DO UPDATE SET {}", keys.join(", "), sets.join(", "))
                }
            }
            _ => String::new(),
        };
        (format!("{prefix} {} ({})", self.table, self.col_list()), suffix)
    }

    fn sql_row(&mut self, row: &[DbValue]) -> String {
        match self.opts.sql_mode {
            SqlMode::Update => {
                let sets: Vec<String> = self
                    .cols
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| !self.key_idx.contains(i))
                    .map(|(i, c)| {
                        format!(
                            "{} = {}",
                            self.dialect.quote_ident(c),
                            self.dialect.script_literal(row.get(i).unwrap_or(&DbValue::Null))
                        )
                    })
                    .collect();
                format!(
                    "UPDATE {} SET {} WHERE {};\n",
                    self.table,
                    sets.join(", "),
                    self.key_where(row)
                )
            }
            SqlMode::DeleteInsert => {
                let (head, suffix) = self.insert_parts();
                format!(
                    "DELETE FROM {} WHERE {};\n{head} VALUES {}{suffix};\n",
                    self.table,
                    self.key_where(row),
                    self.tuple(row)
                )
            }
            _ => {
                let per = self.opts.rows_per_insert.max(1);
                let cap = if self.opts.max_insert_bytes == 0 {
                    DEFAULT_MAX_INSERT
                } else {
                    self.opts.max_insert_bytes
                };
                let t = self.tuple(row);
                let mut out = String::new();
                // Flush first if this tuple would push the statement over the cap.
                if !self.pending.is_empty() && self.pending_bytes + t.len() + 2 > cap {
                    out = self.flush_inserts();
                }
                self.pending_bytes += t.len() + 2;
                self.pending.push(t);
                if self.pending.len() >= per {
                    out.push_str(&self.flush_inserts());
                }
                out
            }
        }
    }

    fn flush_inserts(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let (head, suffix) = self.insert_parts();
        let body = if self.pending.len() == 1 {
            format!("{head} VALUES {}{suffix};\n", self.pending[0])
        } else {
            format!("{head} VALUES\n{}{suffix};\n", self.pending.join(",\n"))
        };
        self.pending.clear();
        self.pending_bytes = 0;
        body
    }
}

/// One CSV record (RFC 4180): a field is quoted when it holds the separator,
/// a quote or a line break; a lone empty field is quoted so the line is not
/// mistaken for a blank one.
pub fn csv_line(fields: &[String], delim: char) -> String {
    let mut out = String::new();
    for (i, f) in fields.iter().enumerate() {
        if i > 0 {
            out.push(delim);
        }
        let quote = f.contains(delim)
            || f.contains(['"', '\n', '\r'])
            || (fields.len() == 1 && f.is_empty());
        if quote {
            out.push('"');
            out.push_str(&f.replace('"', "\"\""));
            out.push('"');
        } else {
            out.push_str(f);
        }
    }
    out.push('\n');
    out
}

/// Text of a value for the human-readable formats (CSV, HTML, Markdown, XML).
/// NULL is empty; binary is base64, as in the CSV export so far.
pub fn plain_text(v: &DbValue) -> String {
    match v {
        DbValue::Null => String::new(),
        DbValue::Bool(b) => b.to_string(),
        DbValue::Int(i) => i.to_string(),
        DbValue::UInt(u) => u.to_string(),
        DbValue::Float(f) => f.to_string(),
        DbValue::Decimal(s)
        | DbValue::Text(s)
        | DbValue::DateTime(s)
        | DbValue::ObjectId(s)
        | DbValue::TextPreview(s, _) => s.clone(),
        DbValue::Bytes { base64, .. } => base64.clone(),
        DbValue::Json(j) => j.to_string(),
    }
}

pub fn value_to_json(v: &DbValue) -> serde_json::Value {
    match v {
        DbValue::Null => serde_json::Value::Null,
        DbValue::Bool(b) => (*b).into(),
        DbValue::Int(i) => (*i).into(),
        DbValue::UInt(u) => (*u).into(),
        DbValue::Float(f) => serde_json::json!(f),
        DbValue::Decimal(s)
        | DbValue::Text(s)
        | DbValue::DateTime(s)
        | DbValue::ObjectId(s)
        | DbValue::TextPreview(s, _) => s.clone().into(),
        DbValue::Bytes { base64, .. } => base64.clone().into(),
        DbValue::Json(j) => j.clone(),
    }
}

pub fn html_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
    out
}

/// XML 1.0 text/attribute escaping. Characters XML 1.0 cannot carry at all
/// (most C0 controls) become U+FFFD rather than producing an unreadable file.
pub fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\t' | '\n' => out.push(ch),
            '\r' => out.push_str("&#13;"),
            c if (c as u32) < 0x20 || c == '\u{FFFE}' || c == '\u{FFFF}' => out.push('\u{FFFD}'),
            c => out.push(c),
        }
    }
    out
}

/// One Markdown table cell: pipes escaped, line breaks as `<br>`.
pub fn md_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('|', "\\|").replace("\r\n", "<br>").replace(['\n', '\r'], "<br>")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cols() -> Vec<String> {
        vec!["id".into(), "name".into()]
    }

    fn rows() -> Vec<Vec<DbValue>> {
        vec![
            vec![DbValue::Int(1), DbValue::Text("a|b <x> & \"q\"".into())],
            vec![DbValue::Int(2), DbValue::Null],
        ]
    }

    fn run(format: Format, dialect: Dialect, opts: ExportOptions) -> String {
        let mut e = Exporter::new(format, dialect, "t", cols(), opts).unwrap();
        let mut s = e.header();
        for r in rows() {
            s.push_str(&e.row(&r));
        }
        s.push_str(&e.finish());
        s
    }

    fn keyed(mode: SqlMode) -> ExportOptions {
        ExportOptions { sql_mode: mode, key_columns: vec!["id".into()], ..Default::default() }
    }

    #[test]
    fn csv_streams_rows_with_custom_delimiter() {
        let out = run(
            Format::Csv,
            Dialect::Mysql,
            ExportOptions { delimiter: ";".into(), ..Default::default() },
        );
        assert_eq!(out, "id;name\n1;\"a|b <x> & \"\"q\"\"\"\n2;\n");
        let out = run(Format::Csv, Dialect::Mysql, ExportOptions { no_header: true, ..Default::default() });
        assert!(out.starts_with("1,"));
        assert_eq!(csv_line(&[String::new()], ','), "\"\"\n");
        assert_eq!(csv_line(&["a\nb".into(), "c\td".into()], '\t'), "\"a\nb\"\t\"c\td\"\n");
        assert!(Exporter::new(Format::Csv, Dialect::Mysql, "t", cols(), ExportOptions { delimiter: "\"".into(), ..Default::default() }).is_err());
    }

    #[test]
    fn json_and_jsonl() {
        let j = run(Format::Json, Dialect::Mysql, ExportOptions::default());
        let parsed: serde_json::Value = serde_json::from_str(&j).unwrap();
        assert_eq!(parsed[1]["name"], serde_json::Value::Null);
        let l = run(Format::Jsonl, Dialect::Mysql, ExportOptions::default());
        assert_eq!(l.lines().count(), 2);
        assert_eq!(serde_json::from_str::<serde_json::Value>(l.lines().next().unwrap()).unwrap()["id"], 1);
        // Empty result is still valid JSON.
        let mut e = Exporter::new(Format::Json, Dialect::Mysql, "t", cols(), ExportOptions::default()).unwrap();
        let empty = format!("{}{}", e.header(), e.finish());
        assert!(serde_json::from_str::<serde_json::Value>(&empty).unwrap().as_array().unwrap().is_empty());
    }

    #[test]
    fn html_markdown_xml_escape_cells() {
        let h = run(Format::Html, Dialect::Mysql, ExportOptions::default());
        assert!(h.contains("<td>a|b &lt;x&gt; &amp; &quot;q&quot;</td>"));
        assert!(h.contains("<td class=\"null\">NULL</td>"));
        assert!(h.trim_end().ends_with("</html>"));

        let m = run(Format::Markdown, Dialect::Mysql, ExportOptions::default());
        assert_eq!(m.lines().next().unwrap(), "| id | name |");
        assert_eq!(m.lines().nth(1).unwrap(), "| --- | --- |");
        assert!(m.contains("| 1 | a\\|b <x> & \"q\" |"));
        assert_eq!(md_escape("x\ny"), "x<br>y");

        let x = run(Format::Xml, Dialect::Mysql, ExportOptions::default());
        assert!(x.contains("<field name=\"name\">a|b &lt;x&gt; &amp; &quot;q&quot;</field>"));
        assert!(x.contains("<field name=\"name\" xsi:nil=\"true\"/>"));
        assert_eq!(xml_escape("a\u{1}b"), "a\u{FFFD}b");
    }

    #[test]
    fn sql_extended_insert_batches_rows() {
        let out = run(
            Format::Sql,
            Dialect::Mysql,
            ExportOptions { rows_per_insert: 100, ..Default::default() },
        );
        assert_eq!(
            out,
            "INSERT INTO `t` (`id`, `name`) VALUES\n(1, 'a|b <x> & \"q\"'),\n(2, NULL);\n"
        );
        let single = run(Format::Sql, Dialect::Mysql, ExportOptions::default());
        assert_eq!(single.lines().count(), 2);
    }

    #[test]
    fn sql_extended_insert_respects_byte_cap() {
        let out = run(
            Format::Sql,
            Dialect::Mysql,
            ExportOptions { rows_per_insert: 100, max_insert_bytes: 10, ..Default::default() },
        );
        assert_eq!(out.matches("INSERT INTO").count(), 2);
    }

    #[test]
    fn sql_modes_per_dialect() {
        let ig = run(Format::Sql, Dialect::Mysql, ExportOptions { sql_mode: SqlMode::InsertIgnore, ..Default::default() });
        assert!(ig.starts_with("INSERT IGNORE INTO `t`"));
        let ig = run(Format::Sql, Dialect::Sqlite, ExportOptions { sql_mode: SqlMode::InsertIgnore, ..Default::default() });
        assert!(ig.starts_with("INSERT OR IGNORE INTO \"t\""));
        let ig = run(Format::Sql, Dialect::Postgres, ExportOptions { sql_mode: SqlMode::InsertIgnore, ..Default::default() });
        assert!(ig.lines().next().unwrap().ends_with(" ON CONFLICT DO NOTHING;"));

        let rep = run(Format::Sql, Dialect::Mysql, ExportOptions { sql_mode: SqlMode::Replace, ..Default::default() });
        assert!(rep.starts_with("REPLACE INTO `t`"));
        let rep = run(Format::Sql, Dialect::Postgres, keyed(SqlMode::Replace));
        assert!(rep.contains("ON CONFLICT (\"id\") DO UPDATE SET \"name\" = EXCLUDED.\"name\";"));

        let up = run(Format::Sql, Dialect::Mysql, keyed(SqlMode::Update));
        assert_eq!(up.lines().nth(1).unwrap(), "UPDATE `t` SET `name` = NULL WHERE `id` = 2;");

        let di = run(Format::Sql, Dialect::Postgres, keyed(SqlMode::DeleteInsert));
        let lines: Vec<&str> = di.lines().collect();
        assert_eq!(lines[0], "DELETE FROM \"t\" WHERE \"id\" = 1;");
        assert!(lines[1].starts_with("INSERT INTO \"t\" (\"id\", \"name\") VALUES (1, "));
    }

    #[test]
    fn sql_modes_validate_keys() {
        let e = |mode, d, keys: Vec<&str>| {
            Exporter::new(
                Format::Sql,
                d,
                "t",
                cols(),
                ExportOptions {
                    sql_mode: mode,
                    key_columns: keys.into_iter().map(String::from).collect(),
                    ..Default::default()
                },
            )
            .is_ok()
        };
        assert!(!e(SqlMode::Update, Dialect::Mysql, vec![]));
        assert!(!e(SqlMode::Update, Dialect::Mysql, vec!["id", "name"]));
        assert!(!e(SqlMode::Replace, Dialect::Postgres, vec![]));
        assert!(e(SqlMode::Replace, Dialect::Mysql, vec![]));
        assert!(!e(SqlMode::Insert, Dialect::Mysql, vec!["nope"]));
    }

    #[test]
    fn script_literals_are_complete_and_escaped() {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode([0u8; 40]);
        let bytes = DbValue::Bytes { base64: b64, len: 40 };
        assert_eq!(Dialect::Mysql.script_literal(&bytes), format!("X'{}'", "00".repeat(40)));
        assert!(Dialect::Postgres.script_literal(&bytes).ends_with("'::bytea"));
        assert_eq!(Dialect::Mysql.script_literal(&DbValue::Text("a\\'b".into())), "'a\\\\''b'");
        assert_eq!(Dialect::Postgres.script_literal(&DbValue::Text("a\\'b".into())), "'a\\''b'");
        let j = DbValue::Json(serde_json::json!({"a": "x\"y"}));
        assert_eq!(Dialect::Mysql.script_literal(&j), "'{\"a\":\"x\\\\\"y\"}'");
        assert_eq!(Dialect::Mysql.script_literal(&DbValue::Bool(true)), "1");
        assert_eq!(Dialect::Postgres.script_literal(&DbValue::Bool(false)), "FALSE");
        assert_eq!(Dialect::Mysql.script_literal(&DbValue::Float(f64::NAN)), "NULL");
        assert_eq!(Dialect::Postgres.script_literal(&DbValue::Decimal("NaN".into())), "'NaN'");
        assert_eq!(Dialect::Postgres.script_literal(&DbValue::Decimal("-1.50".into())), "-1.50");
    }
}
