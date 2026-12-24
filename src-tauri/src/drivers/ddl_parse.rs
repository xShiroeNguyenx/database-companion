//! Reads a `CREATE TABLE` statement back into a `TableDef`.
//!
//! MySQL/MariaDB (`SHOW CREATE TABLE`) and SQLite (`sqlite_master.sql`) report
//! a table's full definition only as SQL text. The catalogs leave things out
//! (a SQLite CHECK is in no PRAGMA) or change shape between versions, so the
//! designer works from the statement itself. Whatever the model has no field
//! for is kept verbatim or listed in `warnings`; nothing is dropped silently.

use std::collections::BTreeMap;

use crate::core::query::{CheckDef, ColumnDef, FkDef, IndexDef, TableDef};

use super::sql_common::Dialect;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Kind {
    Word,
    /// A quoted identifier.
    Ident,
    Str,
    /// Any other single character.
    Sym,
}

#[derive(Debug, Clone, Copy)]
struct Tok {
    kind: Kind,
    start: usize,
    end: usize,
}

struct Src<'a> {
    text: &'a str,
    mysql: bool,
}

impl<'a> Src<'a> {
    fn raw(&self, t: &Tok) -> &'a str {
        &self.text[t.start..t.end]
    }

    /// Source text spanning `toks`.
    fn span(&self, toks: &[Tok]) -> String {
        match (toks.first(), toks.last()) {
            (Some(a), Some(b)) => self.text[a.start..b.end].trim().to_string(),
            _ => String::new(),
        }
    }

    fn is(&self, t: Option<&Tok>, word: &str) -> bool {
        t.is_some_and(|t| t.kind == Kind::Word && self.raw(t).eq_ignore_ascii_case(word))
    }

    fn sym(&self, t: Option<&Tok>, c: char) -> bool {
        t.is_some_and(|t| t.kind == Kind::Sym && self.raw(t).starts_with(c))
    }

    fn unquote(&self, t: &Tok) -> String {
        let r = self.raw(t);
        match t.kind {
            Kind::Word | Kind::Sym => r.to_string(),
            Kind::Str => unquote_string(r, self.mysql),
            Kind::Ident => {
                let inner = &r[1..r.len().saturating_sub(1).max(1)];
                match r.as_bytes()[0] {
                    b'`' => inner.replace("``", "`"),
                    b'"' => inner.replace("\"\"", "\""),
                    _ => inner.to_string(),
                }
            }
        }
    }
}

fn unquote_string(raw: &str, backslash: bool) -> String {
    let inner = raw.get(1..raw.len().saturating_sub(1)).unwrap_or("");
    let mut out = String::with_capacity(inner.len());
    let mut it = inner.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\'' if it.peek() == Some(&'\'') => {
                it.next();
                out.push('\'');
            }
            '\\' if backslash => match it.next() {
                Some('n') => out.push('\n'),
                Some('r') => out.push('\r'),
                Some('t') => out.push('\t'),
                Some('0') => out.push('\0'),
                Some(o) => out.push(o),
                None => out.push('\\'),
            },
            _ => out.push(c),
        }
    }
    out
}

fn tokenize(src: &Src) -> Vec<Tok> {
    let b = src.text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if c.is_ascii_whitespace() {
            i += 1;
        } else if c == b'-' && b.get(i + 1) == Some(&b'-') {
            while i < b.len() && b[i] != b'\n' {
                i += 1;
            }
        } else if c == b'/' && b.get(i + 1) == Some(&b'*') {
            // `/*!80016 … */` is code to MySQL: skip only the markers.
            let bang = if b.get(i + 2) == Some(&b'!') {
                Some(i + 3)
            } else if b.get(i + 2) == Some(&b'M') && b.get(i + 3) == Some(&b'!') {
                Some(i + 4)
            } else {
                None
            };
            match bang {
                Some(mut j) if src.mysql => {
                    while b.get(j).is_some_and(u8::is_ascii_digit) {
                        j += 1;
                    }
                    i = j;
                }
                _ => {
                    i = src.text.get(i + 2..).unwrap_or("").find("*/").map_or(b.len(), |n| i + 2 + n + 2);
                }
            }
        } else if src.mysql && c == b'*' && b.get(i + 1) == Some(&b'/') {
            i += 2;
        } else if c == b'\'' || c == b'"' || c == b'`' || (c == b'[' && !src.mysql) {
            let start = i;
            let close = if c == b'[' { b']' } else { c };
            i += 1;
            while i < b.len() {
                if b[i] == b'\\' && src.mysql && c == b'\'' {
                    i += 2;
                } else if b[i] == close {
                    if close != b']' && b.get(i + 1) == Some(&close) {
                        i += 2;
                    } else {
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            i = (i + 1).min(b.len());
            let kind = if c == b'\'' { Kind::Str } else { Kind::Ident };
            out.push(Tok { kind, start, end: i });
        } else if c.is_ascii_alphanumeric() || c == b'_' || c == b'$' || c >= 0x80 {
            let start = i;
            while i < b.len()
                && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] == b'$' || b[i] >= 0x80)
            {
                i += 1;
            }
            // Keep `1.5` one token.
            if b[start].is_ascii_digit() && b.get(i) == Some(&b'.') {
                i += 1;
                while i < b.len() && b[i].is_ascii_alphanumeric() {
                    i += 1;
                }
            }
            out.push(Tok { kind: Kind::Word, start, end: i });
        } else {
            out.push(Tok { kind: Kind::Sym, start: i, end: i + 1 });
            i += 1;
        }
    }
    out
}

/// Index just past the group opened by the `(` at `at`.
fn group_end(src: &Src, toks: &[Tok], at: usize) -> usize {
    let mut depth = 0i32;
    for (i, t) in toks.iter().enumerate().skip(at) {
        if src.sym(Some(t), '(') {
            depth += 1;
        } else if src.sym(Some(t), ')') {
            depth -= 1;
            if depth == 0 {
                return i + 1;
            }
        }
    }
    toks.len()
}

/// `toks[a..b]`, clamped: truncated input must not panic.
fn cut(toks: &[Tok], a: usize, b: usize) -> &[Tok] {
    let b = b.min(toks.len());
    &toks[a.min(b)..b]
}

fn split_commas<'t>(src: &Src, toks: &'t [Tok]) -> Vec<&'t [Tok]> {
    let mut out = Vec::new();
    let (mut depth, mut from) = (0i32, 0usize);
    for (i, t) in toks.iter().enumerate() {
        if src.sym(Some(t), '(') {
            depth += 1;
        } else if src.sym(Some(t), ')') {
            depth -= 1;
        } else if depth == 0 && src.sym(Some(t), ',') {
            out.push(&toks[from..i]);
            from = i + 1;
        }
    }
    out.push(&toks[from..]);
    out.retain(|s| !s.is_empty());
    out
}

/// Parse `CREATE TABLE …`. `None` when it is not one with a column list
/// (a virtual table, for instance).
pub fn parse_create_table(sql: &str, dialect: Dialect) -> Option<TableDef> {
    let src = Src { text: sql, mysql: dialect == Dialect::Mysql };
    let toks = tokenize(&src);
    let mut i = 0;
    if !src.is(toks.first(), "CREATE") {
        return None;
    }
    i += 1;
    while src.is(toks.get(i), "TEMPORARY") || src.is(toks.get(i), "TEMP") || src.is(toks.get(i), "OR")
        || src.is(toks.get(i), "REPLACE")
    {
        i += 1;
    }
    if !src.is(toks.get(i), "TABLE") {
        return None;
    }
    i += 1;
    if src.is(toks.get(i), "IF") {
        i += 3;
    }
    let mut def = TableDef { name: src.unquote(toks.get(i)?), ..Default::default() };
    i += 1;
    if src.sym(toks.get(i), '.') {
        def.name = src.unquote(toks.get(i + 1)?);
        i += 2;
    }
    if !src.sym(toks.get(i), '(') {
        return None;
    }
    let end = group_end(&src, &toks, i);
    if end < i + 2 {
        return None;
    }
    let mut p = Parser { src: &src, def };
    for item in split_commas(&src, &toks[i + 1..end - 1]) {
        p.item(item);
    }
    p.options(&toks[end..]);
    let mut def = p.def;
    for c in &mut def.columns {
        if def.pk_columns.iter().any(|k| k.eq_ignore_ascii_case(&c.name)) {
            c.is_pk = true;
        }
    }
    Some(def)
}

const TABLE_ITEM: &[&str] =
    &["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN", "KEY", "INDEX", "FULLTEXT", "SPATIAL", "PERIOD"];

/// Words that end a column's type. CHARACTER only does before SET.
const COLUMN_ATTR: &[&str] = &[
    "NOT", "NULL", "DEFAULT", "AUTO_INCREMENT", "AUTOINCREMENT", "PRIMARY", "UNIQUE", "CHECK",
    "REFERENCES", "COLLATE", "CHARSET", "GENERATED", "AS", "ON", "COMMENT", "CONSTRAINT", "KEY",
    "INVISIBLE", "VISIBLE", "VIRTUAL", "STORED", "PERSISTENT", "COLUMN_FORMAT", "STORAGE", "SRID",
    "REF_SYSTEM_ID", "WITH", "WITHOUT", "COMPRESSED",
];

struct Parser<'a, 's> {
    src: &'a Src<'s>,
    def: TableDef,
}

impl Parser<'_, '_> {
    fn warn(&mut self, toks: &[Tok]) {
        let text = self.src.span(toks);
        self.def.warnings.push(text);
    }

    fn item(&mut self, t: &[Tok]) {
        let first_word = t[0].kind == Kind::Word;
        let upper = self.src.raw(&t[0]).to_ascii_uppercase();
        if first_word && TABLE_ITEM.contains(&upper.as_str()) {
            self.table_item(t);
        } else {
            self.column(t);
        }
    }

    /// `(a, b(10))` starting at `at` → names, prefix lengths, index past `)`.
    /// `None` when an element is more than a plain column.
    fn name_list(&self, t: &[Tok], at: usize) -> Option<(Vec<String>, BTreeMap<String, u32>, usize)> {
        if !self.src.sym(t.get(at), '(') {
            return None;
        }
        let end = group_end(self.src, t, at);
        let mut names = Vec::new();
        let mut prefix = BTreeMap::new();
        for el in split_commas(self.src, cut(t, at + 1, end.checked_sub(1)?)) {
            let name = match el[0].kind {
                Kind::Sym => return None,
                _ => self.src.unquote(&el[0]),
            };
            match el.len() {
                1 => {}
                4 if self.src.mysql && self.src.sym(el.get(1), '(') => {
                    prefix.insert(name.clone(), self.src.raw(&el[2]).parse().ok()?);
                }
                _ => return None,
            }
            names.push(name);
        }
        Some((names, prefix, end))
    }

    fn table_item(&mut self, t: &[Tok]) {
        let src = self.src;
        let mut i = 0;
        let mut name = String::new();
        if src.is(t.first(), "CONSTRAINT") {
            i = 1;
            // MySQL allows an unnamed `CONSTRAINT FOREIGN KEY`.
            let bare = t.get(1).is_some_and(|x| {
                x.kind == Kind::Word
                    && ["PRIMARY", "UNIQUE", "CHECK", "FOREIGN"]
                        .contains(&src.raw(x).to_ascii_uppercase().as_str())
            });
            if !bare {
                if let Some(n) = t.get(1) {
                    name = src.unquote(n);
                }
                i = 2;
            }
        }
        if src.is(t.get(i), "PRIMARY") {
            match self.name_list(t, i + 2) {
                Some((cols, prefix, end)) if prefix.is_empty() => {
                    self.def.pk_columns = cols;
                    self.def.pk_name = (!name.is_empty()).then_some(name);
                    // `USING BTREE` is the default; ON CONFLICT is not.
                    if end < t.len() && !src.is(t.get(end), "USING") {
                        self.warn(t);
                    }
                }
                _ => self.warn(t),
            }
        } else if src.is(t.get(i), "FOREIGN") {
            self.foreign_key(t, i + 2, name, None);
        } else if src.is(t.get(i), "CHECK") {
            let end = group_end(src, t, i + 1);
            let extra = src.span(&t[end..]);
            // SQLite lets table constraints follow each other without a comma.
            if !src.mysql && !extra.is_empty() {
                self.warn(t);
                return;
            }
            self.def.checks.push(CheckDef {
                name,
                expr: src.span(cut(t, i + 2, end.saturating_sub(1))),
                extra: (!extra.is_empty()).then_some(extra),
            });
        } else if src.is(t.get(i), "PERIOD") {
            self.warn(t);
        } else {
            self.index_item(t, i, name);
        }
    }

    fn index_item(&mut self, t: &[Tok], mut i: usize, mut name: String) {
        let src = self.src;
        let mut ix = IndexDef { constraint: !src.mysql, ..Default::default() };
        if src.is(t.get(i), "UNIQUE") {
            ix.unique = true;
            i += 1;
        } else if src.is(t.get(i), "FULLTEXT") || src.is(t.get(i), "SPATIAL") {
            ix.kind = Some(src.raw(&t[i]).to_ascii_uppercase());
            i += 1;
        }
        if src.is(t.get(i), "KEY") || src.is(t.get(i), "INDEX") {
            i += 1;
        }
        if src.mysql && !src.sym(t.get(i), '(') {
            if let Some(n) = t.get(i) {
                name = src.unquote(n);
            }
            i += 1;
        }
        match self.name_list(t, i) {
            Some((cols, prefix, end)) => {
                if name.is_empty() {
                    name = format!("unique_{}", cols.join("_"));
                }
                ix.columns = cols;
                ix.prefix = prefix;
                let extra = src.span(&t[end..]);
                ix.extra = (!extra.is_empty()).then_some(extra);
            }
            None if src.mysql => ix.definition = Some(src.span(cut(t, i, t.len()))),
            None => {
                self.warn(t);
                return;
            }
        }
        ix.name = name;
        self.def.indexes.push(ix);
    }

    /// `t[i]` is the local column list, or (for an inline `REFERENCES`)
    /// `inline` names the column and `t[i]` is the word REFERENCES.
    /// Returns the index past the clause.
    fn foreign_key(&mut self, t: &[Tok], i: usize, name: String, inline: Option<&str>) -> usize {
        let src = self.src;
        let (columns, mut j) = match inline {
            Some(c) => (vec![c.to_string()], i),
            None => match self.name_list(t, i) {
                Some((c, _, end)) => (c, end),
                None => {
                    self.warn(t);
                    return t.len();
                }
            },
        };
        if !src.is(t.get(j), "REFERENCES") || t.get(j + 1).is_none() {
            self.warn(t);
            return t.len();
        }
        let mut fk = FkDef { name, columns, ref_table: src.unquote(&t[j + 1]), ..Default::default() };
        j += 2;
        if src.sym(t.get(j), '.') && t.get(j + 1).is_some() {
            fk.ref_schema = Some(std::mem::replace(&mut fk.ref_table, src.unquote(&t[j + 1])));
            j += 2;
        }
        if let Some((cols, _, end)) = self.name_list(t, j) {
            fk.ref_columns = cols;
            j = end;
        }
        let mut extra: Vec<String> = Vec::new();
        loop {
            if src.is(t.get(j), "ON") && (src.is(t.get(j + 1), "DELETE") || src.is(t.get(j + 1), "UPDATE")) {
                let del = src.is(t.get(j + 1), "DELETE");
                j += 2;
                let two = src.is(t.get(j), "SET") || src.is(t.get(j), "NO");
                let n = if two { 2 } else { 1 };
                let act = cut(t, j, j + n)
                    .iter()
                    .map(|x| src.raw(x).to_ascii_uppercase())
                    .collect::<Vec<_>>()
                    .join(" ");
                j += n;
                if del {
                    fk.on_delete = Some(act);
                } else {
                    fk.on_update = Some(act);
                }
            } else if src.is(t.get(j), "MATCH") || src.is(t.get(j), "INITIALLY") {
                extra.push(src.span(cut(t, j, j + 2)));
                j += 2;
            } else if src.is(t.get(j), "DEFERRABLE") {
                extra.push("DEFERRABLE".into());
                j += 1;
            } else if src.is(t.get(j), "NOT") && src.is(t.get(j + 1), "DEFERRABLE") {
                extra.push("NOT DEFERRABLE".into());
                j += 2;
            } else {
                break;
            }
        }
        fk.extra = (!extra.is_empty()).then(|| extra.join(" "));
        if fk.name.is_empty() {
            fk.name = format!("fk_{}", fk.columns.join("_"));
        }
        self.def.foreign_keys.push(fk);
        if inline.is_none() && j < t.len() {
            self.warn(&t[j..]);
        }
        j
    }

    /// End of the value after DEFAULT (or ON UPDATE) starting at `i`.
    fn value_end(&self, t: &[Tok], i: usize) -> usize {
        let src = self.src;
        if src.sym(t.get(i), '(') {
            return group_end(src, t, i);
        }
        if src.sym(t.get(i), '-') || src.sym(t.get(i), '+') {
            return i + 2;
        }
        let mut j = i + 1;
        if t.get(i).is_some_and(|x| x.kind == Kind::Word) {
            // b'0', _utf8mb4'x'
            if t.get(j).is_some_and(|x| x.kind == Kind::Str && x.start == t[i].end) {
                return j + 1;
            }
            if src.sym(t.get(j), '(') {
                j = group_end(src, t, j);
            }
        }
        j
    }

    fn column(&mut self, t: &[Tok]) {
        let src = self.src;
        let mut c = ColumnDef { name: src.unquote(&t[0]), nullable: true, ..Default::default() };
        c.original_name = Some(c.name.clone());
        let mut i = 1;
        while i < t.len() {
            let w = src.raw(&t[i]).to_ascii_uppercase();
            let charset = w == "CHARACTER" && src.is(t.get(i + 1), "SET");
            if t[i].kind == Kind::Word && (charset || COLUMN_ATTR.contains(&w.as_str())) {
                break;
            }
            i = if src.sym(t.get(i), '(') { group_end(src, t, i) } else { i + 1 };
        }
        c.data_type = src.span(&t[1..i]);

        let mut extra: Vec<String> = Vec::new();
        let mut constraint = String::new();
        while i < t.len() {
            let from = i;
            let w = src.raw(&t[i]).to_ascii_uppercase();
            let next = |s: &str| src.is(t.get(from + 1), s);
            match w.as_str() {
                "NOT" if next("NULL") => {
                    c.nullable = false;
                    i += 2;
                }
                "NULL" => {
                    c.nullable = true;
                    i += 1;
                }
                "DEFAULT" => {
                    i = self.value_end(t, i + 1).min(t.len());
                    let v = src.span(cut(t, from + 1, i));
                    c.default = (!v.eq_ignore_ascii_case("NULL")).then_some(v);
                }
                "AUTO_INCREMENT" | "AUTOINCREMENT" => {
                    c.auto_increment = true;
                    i += 1;
                }
                "ON" if next("UPDATE") => {
                    i = self.value_end(t, i + 2).min(t.len());
                    c.on_update = Some(src.span(cut(t, from + 2, i)));
                }
                "COMMENT" if t.get(i + 1).is_some_and(|x| x.kind == Kind::Str) => {
                    let v = src.unquote(&t[i + 1]);
                    c.comment = (!v.is_empty()).then_some(v);
                    i += 2;
                }
                "CHARACTER" if next("SET") && t.len() > i + 2 => {
                    c.charset = Some(src.unquote(&t[i + 2]));
                    i += 3;
                }
                "CHARSET" if t.len() > i + 1 => {
                    c.charset = Some(src.unquote(&t[i + 1]));
                    i += 2;
                }
                "COLLATE" if t.len() > i + 1 => {
                    c.collation = Some(src.unquote(&t[i + 1]));
                    i += 2;
                }
                "GENERATED" if next("ALWAYS") => i += 2,
                "AS" if src.sym(t.get(i + 1), '(') => {
                    let end = group_end(src, t, i + 1);
                    c.generated = Some(src.span(cut(t, i + 2, end.saturating_sub(1))));
                    i = end;
                }
                "VIRTUAL" => i += 1,
                "STORED" | "PERSISTENT" => {
                    c.generated_stored = true;
                    i += 1;
                }
                "CONSTRAINT" if t.len() > i + 1 => {
                    constraint = src.unquote(&t[i + 1]);
                    i += 2;
                    continue;
                }
                "PRIMARY" if next("KEY") => {
                    c.is_pk = true;
                    self.def.pk_columns = vec![c.name.clone()];
                    i += 2;
                    if src.is(t.get(i), "ASC") {
                        i += 1;
                    }
                }
                "UNIQUE" => {
                    i += 1;
                    if src.is(t.get(i), "KEY") {
                        i += 1;
                    }
                    let mut ix = IndexDef {
                        name: std::mem::take(&mut constraint),
                        columns: vec![c.name.clone()],
                        unique: true,
                        constraint: true,
                        ..Default::default()
                    };
                    if ix.name.is_empty() {
                        ix.name = format!("unique_{}", c.name);
                    }
                    if src.is(t.get(i), "ON") && src.is(t.get(i + 1), "CONFLICT") {
                        ix.extra = Some(src.span(cut(t, i, i + 3)));
                        i += 3;
                    }
                    self.def.indexes.push(ix);
                }
                "CHECK" => {
                    i = group_end(src, t, i + 1);
                    if src.mysql {
                        // MariaDB ties an inline check to its column: MODIFY
                        // without it removes it.
                        extra.push(src.span(&t[from..i]));
                    } else {
                        self.def.checks.push(CheckDef {
                            name: std::mem::take(&mut constraint),
                            expr: src.span(cut(t, from + 2, i.saturating_sub(1))),
                            extra: None,
                        });
                    }
                }
                "REFERENCES" if !src.mysql => {
                    let n = std::mem::take(&mut constraint);
                    let name = c.name.clone();
                    i = self.foreign_key(t, i, n, Some(&name));
                }
                _ => {
                    i += 1;
                    if src.mysql {
                        extra.push(src.raw(&t[from]).to_string());
                    } else {
                        self.def.warnings.push(format!("{}: {}", c.name, src.span(&t[from..])));
                        i = t.len();
                    }
                }
            }
            if i <= from {
                i = from + 1; // malformed input must not loop forever
            }
            constraint.clear();
        }
        // The collation names its charset, and the two may not contradict.
        if c.collation.is_some() {
            c.charset = None;
        }
        c.extra = (!extra.is_empty()).then(|| extra.join(" "));
        self.def.columns.push(c);
    }

    fn options(&mut self, t: &[Tok]) {
        let src = self.src;
        if !src.mysql {
            let rest = src.span(t).trim_end_matches(';').trim().to_string();
            self.def.options.extra = (!rest.is_empty()).then_some(rest);
            return;
        }
        let mut extra: Vec<String> = Vec::new();
        let mut i = 0;
        while i < t.len() {
            if src.is(t.get(i), "PARTITION") {
                let part = src.span(&t[i..]);
                self.def.options.partition = Some(part.trim_end_matches(';').trim().to_string());
                break;
            }
            if src.sym(t.get(i), ',') || src.sym(t.get(i), ';') || src.is(t.get(i), "DEFAULT") {
                i += 1;
                continue;
            }
            let key = src.raw(&t[i]).to_ascii_uppercase();
            i += 1;
            if key == "CHARACTER" && src.is(t.get(i), "SET") {
                i += 1;
            }
            // `WITH SYSTEM VERSIONING` and other valueless options.
            if !src.sym(t.get(i), '=') {
                extra.push(key);
                continue;
            }
            i += 1;
            let Some(v) = t.get(i) else { break };
            let end = if src.sym(Some(v), '(') { group_end(src, t, i) } else { i + 1 };
            match key.as_str() {
                "ENGINE" => self.def.options.engine = Some(src.unquote(v)),
                "CHARSET" | "CHARACTER" => self.def.options.charset = Some(src.unquote(v)),
                "COLLATE" => self.def.options.collation = Some(src.unquote(v)),
                "COMMENT" => self.def.options.comment = Some(src.unquote(v)),
                "AUTO_INCREMENT" => self.def.options.auto_increment = src.raw(v).parse().ok(),
                _ => extra.push(format!("{key}={}", src.span(cut(t, i, end)))),
            }
            i = end;
        }
        self.def.options.extra = (!extra.is_empty()).then(|| extra.join(" "));
    }
}

/// Read an index from its SQLite `CREATE INDEX` text: plain columns when it is
/// a simple list, otherwise the tail after the table name.
pub fn parse_sqlite_index(sql: &str) -> Option<IndexDef> {
    let src = Src { text: sql, mysql: false };
    let toks = tokenize(&src);
    let unique = src.is(toks.get(1), "UNIQUE");
    let on = toks.iter().position(|t| src.is(Some(t), "ON"))?;
    let mut name = src.unquote(toks.get(on.checked_sub(1)?)?);
    let open = (on..toks.len()).find(|&i| src.sym(toks.get(i), '('))?;
    let end = group_end(&src, &toks, open);
    let mut ix = IndexDef { unique, ..Default::default() };
    let p = Parser { src: &src, def: TableDef::default() };
    match p.name_list(&toks, open) {
        Some((cols, _, _)) if end == toks.len() => ix.columns = cols,
        _ => ix.definition = Some(src.span(&toks[open..])),
    }
    std::mem::swap(&mut ix.name, &mut name);
    Some(ix)
}

/// Whether `word` occurs in `sql` as an identifier or bare word.
pub fn mentions(sql: &str, word: &str) -> bool {
    let src = Src { text: sql, mysql: false };
    tokenize(&src)
        .iter()
        .any(|t| matches!(t.kind, Kind::Word | Kind::Ident) && src.unquote(t).eq_ignore_ascii_case(word))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MYSQL: &str = "CREATE TABLE `orders` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT COMMENT 'it''s; the \\\\ key, (pk)',
  `code` varchar(20) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL DEFAULT 'a,b',
  `flag` bit(1) NOT NULL DEFAULT b'0',
  `price` decimal(10,2) DEFAULT -1.50,
  `kind` enum('x','y,z') DEFAULT NULL,
  `updated` timestamp(3) NULL DEFAULT current_timestamp(3) ON UPDATE current_timestamp(3),
  `total` decimal(12,2) GENERATED ALWAYS AS (`price` * 2) STORED,
  `doc` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(`doc`)),
  `ghost` int(11) DEFAULT NULL /*!80023 INVISIBLE */,
  PRIMARY KEY (`code`,`id`) USING BTREE,
  UNIQUE KEY `uq` (`code`(5),`kind`),
  FULLTEXT KEY `ft` (`doc`),
  KEY `expr` ((lower(`code`)),`id` DESC),
  CONSTRAINT `fk_a` FOREIGN KEY (`id`) REFERENCES `other`.`people` (`pid`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `chk` CHECK ((`price` > 0)) /*!80016 NOT ENFORCED */
) ENGINE=InnoDB AUTO_INCREMENT=42 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci ROW_FORMAT=DYNAMIC COMMENT='orders; all'
/*!50100 PARTITION BY RANGE (`id`)
(PARTITION p0 VALUES LESS THAN (10) ENGINE = InnoDB,
 PARTITION p1 VALUES LESS THAN MAXVALUE ENGINE = InnoDB) */";

    #[test]
    fn mysql_table_reads_back_completely() {
        let d = parse_create_table(MYSQL, Dialect::Mysql).unwrap();
        assert!(d.warnings.is_empty(), "{:?}", d.warnings);
        assert_eq!(d.name, "orders");
        let c = |n: &str| d.columns.iter().find(|c| c.name == n).unwrap().clone();
        assert_eq!(d.columns.len(), 9);
        assert_eq!(c("id").data_type, "int(10) unsigned");
        assert_eq!(c("id").comment.as_deref(), Some("it's; the \\ key, (pk)"));
        assert!(c("id").auto_increment && c("id").is_pk && !c("id").nullable);
        assert_eq!(c("code").collation.as_deref(), Some("latin1_bin"));
        assert_eq!(c("code").charset, None);
        assert_eq!(c("code").default.as_deref(), Some("'a,b'"));
        assert_eq!(c("flag").default.as_deref(), Some("b'0'"));
        assert_eq!(c("price").default.as_deref(), Some("-1.50"));
        assert_eq!(c("kind").data_type, "enum('x','y,z')");
        assert_eq!(c("kind").default, None);
        assert_eq!(c("updated").on_update.as_deref(), Some("current_timestamp(3)"));
        assert_eq!(c("total").generated.as_deref(), Some("`price` * 2"));
        assert!(c("total").generated_stored);
        assert_eq!(c("doc").extra.as_deref(), Some("CHECK (json_valid(`doc`))"));
        assert_eq!(c("ghost").extra.as_deref(), Some("INVISIBLE"));

        assert_eq!(d.pk_order(), ["code", "id"]);
        let ix = |n: &str| d.indexes.iter().find(|i| i.name == n).unwrap().clone();
        assert_eq!(ix("uq").prefix.get("code"), Some(&5));
        assert_eq!(ix("uq").columns, ["code", "kind"]);
        assert_eq!(ix("ft").kind.as_deref(), Some("FULLTEXT"));
        assert_eq!(ix("expr").definition.as_deref(), Some("((lower(`code`)),`id` DESC)"));

        let fk = &d.foreign_keys[0];
        assert_eq!((fk.ref_schema.as_deref(), fk.ref_table.as_str()), (Some("other"), "people"));
        assert_eq!(fk.on_delete.as_deref(), Some("SET NULL"));
        assert_eq!(fk.on_update.as_deref(), Some("CASCADE"));
        assert_eq!(d.checks[0].expr, "(`price` > 0)");
        assert_eq!(d.checks[0].extra.as_deref(), Some("NOT ENFORCED"));

        assert_eq!(d.options.engine.as_deref(), Some("InnoDB"));
        assert_eq!(d.options.auto_increment, Some(42));
        assert_eq!(d.options.collation.as_deref(), Some("utf8mb4_unicode_ci"));
        assert_eq!(d.options.comment.as_deref(), Some("orders; all"));
        assert_eq!(d.options.extra.as_deref(), Some("ROW_FORMAT=DYNAMIC"));
        let part = d.options.partition.unwrap();
        assert!(part.starts_with("PARTITION BY RANGE") && part.ends_with("ENGINE = InnoDB)"), "{part}");
    }

    #[test]
    fn sqlite_table_reads_back_completely() {
        let d = parse_create_table(
            "CREATE TABLE IF NOT EXISTS \"main\".[my t] (
               id INTEGER PRIMARY KEY AUTOINCREMENT, -- the key, really
               name character varying(20) NOT NULL COLLATE NOCASE UNIQUE ON CONFLICT IGNORE,
               owner INT CONSTRAINT own REFERENCES people(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
               qty INT DEFAULT (1+2) CONSTRAINT pos CHECK (qty > 0 /* , */),
               twice INT GENERATED ALWAYS AS (qty*2) STORED,
               CONSTRAINT pair UNIQUE (name, owner),
               CHECK (length(name) < 99),
               FOREIGN KEY (qty) REFERENCES lots
             ) STRICT, WITHOUT ROWID",
            Dialect::Sqlite,
        )
        .unwrap();
        assert!(d.warnings.is_empty(), "{:?}", d.warnings);
        assert_eq!(d.name, "my t");
        assert_eq!(d.columns.len(), 5);
        assert!(d.columns[0].is_pk && d.columns[0].auto_increment);
        assert_eq!(d.columns[1].data_type, "character varying(20)");
        assert_eq!(d.columns[1].collation.as_deref(), Some("NOCASE"));
        assert_eq!(d.columns[3].default.as_deref(), Some("(1+2)"));
        assert_eq!(d.columns[4].generated.as_deref(), Some("qty*2"));
        assert_eq!(d.indexes[0].extra.as_deref(), Some("ON CONFLICT IGNORE"));
        assert_eq!(d.indexes[1].name, "pair");
        assert_eq!(d.checks[0].name, "pos");
        assert_eq!(d.checks[1].expr, "length(name) < 99");
        assert_eq!(d.foreign_keys[0].name, "own");
        assert_eq!(d.foreign_keys[0].extra.as_deref(), Some("DEFERRABLE INITIALLY DEFERRED"));
        assert!(d.foreign_keys[1].ref_columns.is_empty());
        assert_eq!(d.options.extra.as_deref(), Some("STRICT, WITHOUT ROWID"));
    }

    #[test]
    fn what_the_model_cannot_hold_is_reported() {
        let d = parse_create_table(
            "CREATE TABLE t (a INT NOT NULL ON CONFLICT REPLACE, PRIMARY KEY (a DESC))",
            Dialect::Sqlite,
        )
        .unwrap();
        assert_eq!(d.warnings.len(), 2);
        assert!(parse_create_table("CREATE VIRTUAL TABLE f USING fts5(a)", Dialect::Sqlite).is_none());
    }

    #[test]
    fn malformed_text_never_hangs_or_panics() {
        for len in 0..MYSQL.len() {
            if MYSQL.is_char_boundary(len) {
                let _ = parse_create_table(&MYSQL[..len], Dialect::Mysql);
                let _ = parse_create_table(&MYSQL[..len], Dialect::Sqlite);
            }
        }
    }

    #[test]
    fn sqlite_index_text() {
        let ix = parse_sqlite_index("CREATE UNIQUE INDEX \"i 1\" ON t (a, \"b\")").unwrap();
        assert_eq!((ix.name.as_str(), ix.unique, ix.columns.len()), ("i 1", true, 2));
        let ix = parse_sqlite_index("CREATE INDEX i ON t(lower(a)) WHERE a IS NOT NULL").unwrap();
        assert_eq!(ix.definition.as_deref(), Some("(lower(a)) WHERE a IS NOT NULL"));
    }
}
