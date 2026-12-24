//! CREATE / ALTER TABLE for the three SQL engines, from a complete `TableDef`.
//!
//! Engines differ in what an ALTER touches: PostgreSQL changes one property
//! at a time, MySQL re-states the whole column, SQLite can do little more than
//! add or rename and otherwise needs a new table. Each function therefore
//! writes every attribute it was given, and returns an error (never a silent
//! omission) for a change the engine cannot make.

use std::collections::{HashMap, HashSet};

use crate::core::query::{CheckDef, ColumnDef, FkDef, IndexDef, NamespacePath, TableDef};
use crate::error::AppError;

use super::ddl_parse::mentions;
use super::sql_common::Dialect;

type Sql = Result<Vec<String>, AppError>;

fn my(s: &str) -> String {
    Dialect::Mysql.quote_ident(s)
}
fn pg(s: &str) -> String {
    Dialect::Postgres.quote_ident(s)
}
fn lite(s: &str) -> String {
    Dialect::Sqlite.quote_ident(s)
}

/// A keyword-like value (engine, collation, ON DELETE action…) that cannot be
/// quoted or bound: letters, digits and a few separators only.
pub fn safe_word<'a>(what: &str, s: &'a str) -> Result<&'a str, AppError> {
    let s = s.trim();
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ' ' | '-' | '.')) && !s.contains("--") {
        Ok(s)
    } else {
        Err(AppError::Query(format!("invalid {what}: '{s}'")))
    }
}

fn my_str(s: &str) -> String {
    format!("'{}'", s.replace('\\', "\\\\").replace('\'', "''"))
}
fn std_str(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn some(s: &Option<String>) -> Option<&str> {
    s.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

fn list(cols: &[String], q: fn(&str) -> String) -> String {
    cols.iter().map(|c| q(c)).collect::<Vec<_>>().join(", ")
}

/// The part of an index after its name (and table).
fn index_tail(ix: &IndexDef, q: fn(&str) -> String) -> String {
    let mut s = match some(&ix.definition) {
        Some(d) => return d.to_string(),
        None => {
            let cols: Vec<String> = ix
                .columns
                .iter()
                .map(|c| match ix.prefix.get(c) {
                    Some(n) => format!("{}({n})", q(c)),
                    None => q(c),
                })
                .collect();
            format!("({})", cols.join(", "))
        }
    };
    if let Some(e) = some(&ix.extra) {
        s.push(' ');
        s.push_str(e);
    }
    s
}

fn same_index(a: &IndexDef, b: &IndexDef, q: fn(&str) -> String) -> bool {
    a.unique == b.unique
        && a.constraint == b.constraint
        && some(&a.kind) == some(&b.kind)
        && index_tail(a, q) == index_tail(b, q)
}

fn fk_clause(fk: &FkDef, q: fn(&str) -> String, home: Option<&str>) -> Result<String, AppError> {
    let target = match some(&fk.ref_schema).or(home) {
        Some(s) => format!("{}.{}", q(s), q(&fk.ref_table)),
        None => q(&fk.ref_table),
    };
    let mut s = String::new();
    if !fk.name.trim().is_empty() {
        s.push_str(&format!("CONSTRAINT {} ", q(&fk.name)));
    }
    s.push_str(&format!("FOREIGN KEY ({}) REFERENCES {target}", list(&fk.columns, q)));
    if !fk.ref_columns.is_empty() {
        s.push_str(&format!(" ({})", list(&fk.ref_columns, q)));
    }
    if let Some(a) = some(&fk.on_delete) {
        s.push_str(&format!(" ON DELETE {}", safe_word("ON DELETE action", a)?));
    }
    if let Some(a) = some(&fk.on_update) {
        s.push_str(&format!(" ON UPDATE {}", safe_word("ON UPDATE action", a)?));
    }
    if let Some(e) = some(&fk.extra) {
        s.push_str(&format!(" {e}"));
    }
    Ok(s)
}

/// NO ACTION is the default and engines disagree on reporting it; RESTRICT is
/// the same thing in MySQL only.
fn same_fk(a: &FkDef, b: &FkDef, mysql: bool) -> bool {
    let act = |x: &Option<String>| {
        let v = some(x).unwrap_or("NO ACTION").to_uppercase();
        if mysql && v == "RESTRICT" { "NO ACTION".to_string() } else { v }
    };
    a.columns == b.columns
        && a.ref_table == b.ref_table
        && a.ref_columns == b.ref_columns
        && some(&a.ref_schema) == some(&b.ref_schema)
        && act(&a.on_delete) == act(&b.on_delete)
        && act(&a.on_update) == act(&b.on_update)
        && some(&a.extra) == some(&b.extra)
}

fn check_clause(c: &CheckDef, q: fn(&str) -> String) -> String {
    let mut s = String::new();
    if !c.name.trim().is_empty() {
        s.push_str(&format!("CONSTRAINT {} ", q(&c.name)));
    }
    s.push_str(&format!("CHECK ({})", c.expr));
    if let Some(e) = some(&c.extra) {
        s.push_str(&format!(" {e}"));
    }
    s
}

/// Pair the two sides up. Afterwards every column of `to` that exists in
/// `from` has `original_name` set (Structure Sync sends definitions without
/// it), and keys on both sides use the NEW column names, so a rename alone
/// does not look like a changed index.
fn align(from: &TableDef, to: &TableDef) -> (TableDef, TableDef) {
    let (mut from, mut to) = (from.clone(), to.clone());
    let known: HashSet<String> = from.columns.iter().map(|c| c.name.clone()).collect();
    let mut claimed: HashSet<String> = to
        .columns
        .iter()
        .filter_map(|c| c.original_name.clone())
        .filter(|o| known.contains(o))
        .collect();
    let pk = to.pk_order();
    for c in &mut to.columns {
        match &c.original_name {
            Some(o) if known.contains(o) => {}
            _ if known.contains(&c.name) && claimed.insert(c.name.clone()) => {
                c.original_name = Some(c.name.clone());
            }
            _ => c.original_name = None,
        }
    }
    let renames: HashMap<String, String> = to
        .columns
        .iter()
        .filter_map(|c| c.original_name.clone().filter(|o| *o != c.name).map(|o| (o, c.name.clone())))
        .collect();
    let new_names: HashSet<String> = to.columns.iter().map(|c| c.name.clone()).collect();
    let rename = |c: &mut String, only_missing: bool| {
        if let Some(n) = renames.get(c) {
            if !only_missing || !new_names.contains(c) {
                *c = n.clone();
            }
        }
    };
    let fix = |d: &mut TableDef, only_missing: bool| {
        for ix in &mut d.indexes {
            ix.columns.iter_mut().for_each(|c| rename(c, only_missing));
            ix.prefix = std::mem::take(&mut ix.prefix)
                .into_iter()
                .map(|(mut c, n)| {
                    rename(&mut c, only_missing);
                    (c, n)
                })
                .collect();
            // A length for a column no longer in the index means nothing.
            let cols = ix.columns.clone();
            ix.prefix.retain(|c, _| cols.contains(c));
        }
        for fk in &mut d.foreign_keys {
            fk.columns.iter_mut().for_each(|c| rename(c, only_missing));
        }
    };
    fix(&mut from, false);
    fix(&mut to, true);
    from.pk_columns = from.pk_order();
    from.pk_columns.iter_mut().for_each(|c| rename(c, false));
    to.pk_columns = pk;
    (from, to)
}

fn dropped<'a>(from: &'a TableDef, to: &TableDef) -> Vec<&'a ColumnDef> {
    let kept: HashSet<&str> = to.columns.iter().filter_map(|c| c.original_name.as_deref()).collect();
    from.columns.iter().filter(|c| !kept.contains(c.name.as_str())).collect()
}

fn old_of<'a>(from: &'a TableDef, c: &ColumnDef) -> Option<&'a ColumnDef> {
    let o = c.original_name.as_deref()?;
    from.columns.iter().find(|f| f.name == o)
}

/// Of the surviving columns, those that can stay put while the others move
/// around them (a longest increasing run of old positions).
fn unmoved(from: &TableDef, to: &TableDef) -> HashSet<String> {
    let seq: Vec<(usize, &str)> = to
        .columns
        .iter()
        .filter_map(|c| {
            let o = c.original_name.as_deref()?;
            Some((from.columns.iter().position(|f| f.name == o)?, c.name.as_str()))
        })
        .collect();
    let mut best: Vec<(usize, Option<usize>)> = Vec::with_capacity(seq.len());
    for i in 0..seq.len() {
        let prev = (0..i).filter(|&j| seq[j].0 < seq[i].0).max_by_key(|&j| best[j].0);
        best.push((prev.map_or(1, |j| best[j].0 + 1), prev));
    }
    let mut at = (0..seq.len()).max_by_key(|&i| best[i].0);
    let mut out = HashSet::new();
    while let Some(i) = at {
        out.insert(seq[i].1.to_string());
        at = best[i].1;
    }
    out
}

struct Diff<'a, T> {
    /// In `from`, gone or changed.
    drop: Vec<&'a T>,
    /// In `to`, new or changed.
    add: Vec<&'a T>,
}

fn diff<'a, T>(from: &'a [T], to: &'a [T], name: fn(&T) -> &str, same: impl Fn(&T, &T) -> bool) -> Diff<'a, T> {
    let hit = |xs: &'a [T], x: &T| xs.iter().find(|y| name(y) == name(x) && same(y, x)).is_some();
    Diff {
        drop: from.iter().filter(|x| !hit(to, x)).collect(),
        add: to.iter().filter(|x| !hit(from, x)).collect(),
    }
}

fn same_check(a: &CheckDef, b: &CheckDef) -> bool {
    a.expr == b.expr && some(&a.extra) == some(&b.extra)
}

fn require_names(def: &TableDef) -> Result<(), AppError> {
    let mut seen = HashSet::new();
    for c in &def.columns {
        if c.name.trim().is_empty() || c.data_type.trim().is_empty() && c.generated.is_none() {
            return Err(AppError::Query(format!("column '{}' needs a name and a type", c.name)));
        }
        if !seen.insert(c.name.to_lowercase()) {
            return Err(AppError::Query(format!("column '{}' is defined twice", c.name)));
        }
    }
    for ix in &def.indexes {
        if ix.definition.is_none() && ix.columns.is_empty() {
            return Err(AppError::Query(format!("index '{}' has no columns", ix.name)));
        }
    }
    for fk in &def.foreign_keys {
        if fk.columns.is_empty() || fk.ref_table.trim().is_empty() {
            return Err(AppError::Query(format!("foreign key '{}' needs columns and a referenced table", fk.name)));
        }
    }
    for c in &def.checks {
        if c.expr.trim().is_empty() {
            return Err(AppError::Query(format!("check '{}' has no condition", c.name)));
        }
    }
    Ok(())
}

// ---------- MySQL / MariaDB ----------

fn my_column(c: &ColumnDef) -> Result<String, AppError> {
    let mut s = format!("{} {}", my(&c.name), c.data_type.trim());
    if let Some(x) = some(&c.collation) {
        s.push_str(&format!(" COLLATE {}", safe_word("collation", x)?));
    } else if let Some(x) = some(&c.charset) {
        s.push_str(&format!(" CHARACTER SET {}", safe_word("character set", x)?));
    }
    if let Some(e) = some(&c.generated) {
        s.push_str(&format!(" GENERATED ALWAYS AS ({e}) {}", if c.generated_stored { "STORED" } else { "VIRTUAL" }));
        if !c.nullable {
            s.push_str(" NOT NULL");
        }
    } else {
        if !c.nullable || c.is_pk {
            s.push_str(" NOT NULL");
        } else if c.data_type.trim().to_lowercase().starts_with("timestamp") {
            // Without this, older servers make a TIMESTAMP column NOT NULL.
            s.push_str(" NULL");
        }
        if let Some(d) = some(&c.default) {
            s.push_str(&format!(" DEFAULT {d}"));
        }
        if let Some(u) = some(&c.on_update) {
            s.push_str(&format!(" ON UPDATE {u}"));
        }
        if c.auto_increment {
            s.push_str(" AUTO_INCREMENT");
        }
    }
    if let Some(x) = some(&c.comment) {
        s.push_str(&format!(" COMMENT {}", my_str(x)));
    }
    if let Some(x) = some(&c.extra) {
        s.push_str(&format!(" {x}"));
    }
    Ok(s)
}

fn my_index(ix: &IndexDef) -> Result<String, AppError> {
    let kind = match some(&ix.kind) {
        Some(k) => format!("{} ", safe_word("index type", k)?),
        None if ix.unique => "UNIQUE ".into(),
        None => String::new(),
    };
    Ok(format!("{kind}INDEX {} {}", my(&ix.name), index_tail(ix, my)))
}

fn my_options(o: &crate::core::query::TableOptions, old: Option<&crate::core::query::TableOptions>) -> Result<Vec<String>, AppError> {
    let mut out = Vec::new();
    let changed = |f: fn(&crate::core::query::TableOptions) -> Option<&str>| {
        let v = f(o);
        (v != old.and_then(f)).then_some(v).flatten()
    };
    if let Some(e) = changed(|o| some(&o.engine)) {
        out.push(format!("ENGINE={}", safe_word("engine", e)?));
    }
    let collation = changed(|o| some(&o.collation));
    let charset = changed(|o| some(&o.charset));
    if charset.is_some() && some(&o.collation).is_none() {
        out.push(format!("DEFAULT CHARACTER SET={}", safe_word("character set", charset.unwrap_or_default())?));
    } else if let Some(c) = collation {
        out.push(format!("DEFAULT COLLATE={}", safe_word("collation", c)?));
    }
    let comment = some(&o.comment).unwrap_or("");
    if comment != old.map_or("", |x| some(&x.comment).unwrap_or("")) {
        out.push(format!("COMMENT={}", my_str(comment)));
    }
    if let (Some(n), Some(old)) = (o.auto_increment, old) {
        if old.auto_increment != Some(n) {
            out.push(format!("AUTO_INCREMENT={n}"));
        }
    }
    if let Some(e) = changed(|o| some(&o.extra)) {
        out.push(e.to_string());
    }
    Ok(out)
}

fn my_name(ns: &NamespacePath, name: &str) -> String {
    match some(&ns.database) {
        Some(db) => format!("{}.{}", my(db), my(name)),
        None => my(name),
    }
}

pub fn mysql_create(ns: &NamespacePath, def: &TableDef) -> Sql {
    require_names(def)?;
    let mut lines = Vec::new();
    for c in &def.columns {
        lines.push(my_column(c)?);
    }
    let pk = def.pk_order();
    if !pk.is_empty() {
        lines.push(format!("PRIMARY KEY ({})", list(&pk, my)));
    }
    for ix in &def.indexes {
        lines.push(my_index(ix)?);
    }
    for fk in &def.foreign_keys {
        lines.push(fk_clause(fk, my, None)?);
    }
    for c in &def.checks {
        lines.push(check_clause(c, my));
    }
    let mut s = format!("CREATE TABLE {} (\n  {}\n)", my_name(ns, &def.name), lines.join(",\n  "));
    for o in my_options(&def.options, None)? {
        s.push(' ');
        s.push_str(&o);
    }
    if let Some(p) = some(&def.options.partition) {
        s.push_str(&format!("\n{p}"));
    }
    Ok(vec![s])
}

pub fn mysql_alter(ns: &NamespacePath, from: &TableDef, to: &TableDef) -> Sql {
    require_names(to)?;
    let table = my_name(ns, &from.name);
    let table_new = my_name(ns, &to.name);
    let (from, to) = (&align(from, to).0, &align(from, to).1);
    let mut stmts = Vec::new();

    // One ALTER: a single table rebuild, all or nothing, and AUTO_INCREMENT
    // can arrive together with the key it requires. The exception is a changed
    // foreign key, which MySQL cannot drop and re-add under the same name in
    // one statement; that comes last, when everything else has succeeded.
    let fks = diff(&from.foreign_keys, &to.foreign_keys, |f| &f.name, |a, b| same_fk(a, b, true));
    let changed_fk = |f: &FkDef| {
        let named = |xs: &[&FkDef]| xs.iter().any(|x| x.name.eq_ignore_ascii_case(&f.name));
        named(&fks.drop) && named(&fks.add)
    };
    let mut cl: Vec<String> = Vec::new();
    for f in fks.drop.iter().filter(|f| !changed_fk(f)) {
        cl.push(format!("DROP FOREIGN KEY {}", my(&f.name)));
    }
    let checks = diff(&from.checks, &to.checks, |c| &c.name, same_check);
    for c in &checks.drop {
        cl.push(format!("DROP CONSTRAINT {}", my(&c.name)));
    }
    let ixs = diff(&from.indexes, &to.indexes, |i| &i.name, |a, b| same_index(a, b, my));
    for ix in &ixs.drop {
        cl.push(format!("DROP INDEX {}", my(&ix.name)));
    }
    let pk_changed = from.pk_columns != to.pk_columns;
    if pk_changed && !from.pk_columns.is_empty() {
        cl.push("DROP PRIMARY KEY".into());
    }
    for c in dropped(from, to) {
        cl.push(format!("DROP COLUMN {}", my(&c.name)));
    }
    let stay = unmoved(from, to);
    for (i, c) in to.columns.iter().enumerate() {
        let place = match i {
            0 => " FIRST".to_string(),
            _ => format!(" AFTER {}", my(&to.columns[i - 1].name)),
        };
        let clause = my_column(c)?;
        match old_of(from, c) {
            None => {
                let last = i + 1 == to.columns.len();
                cl.push(format!("ADD COLUMN {clause}{}", if last { "" } else { &place }));
            }
            Some(old) => {
                let moved = !stay.contains(&c.name);
                let place = if moved { &place } else { "" };
                if old.name != c.name {
                    cl.push(format!("CHANGE COLUMN {} {clause}{place}", my(&old.name)));
                } else if moved || my_column(old)? != clause {
                    cl.push(format!("MODIFY COLUMN {clause}{place}"));
                }
            }
        }
    }
    if pk_changed && !to.pk_columns.is_empty() {
        cl.push(format!("ADD PRIMARY KEY ({})", list(&to.pk_columns, my)));
    }
    for ix in &ixs.add {
        cl.push(format!("ADD {}", my_index(ix)?));
    }
    for fk in fks.add.iter().filter(|f| !changed_fk(f)) {
        cl.push(format!("ADD {}", fk_clause(fk, my, None)?));
    }
    for c in &checks.add {
        cl.push(format!("ADD {}", check_clause(c, my)));
    }
    cl.extend(my_options(&to.options, Some(&from.options))?);
    if !cl.is_empty() {
        stmts.push(format!("ALTER TABLE {table}\n  {}", cl.join(",\n  ")));
    }
    if some(&from.options.partition) != some(&to.options.partition) {
        stmts.push(format!(
            "ALTER TABLE {table} {}",
            some(&to.options.partition).unwrap_or("REMOVE PARTITIONING")
        ));
    }
    for fk in fks.add.iter().filter(|f| changed_fk(f)) {
        stmts.push(format!("ALTER TABLE {table} DROP FOREIGN KEY {}", my(&fk.name)));
        stmts.push(format!("ALTER TABLE {table} ADD {}", fk_clause(fk, my, None)?));
    }
    if table != table_new {
        stmts.push(format!("RENAME TABLE {table} TO {table_new}"));
    }
    Ok(stmts)
}

// ---------- PostgreSQL ----------

fn pg_identity_type(ty: &str) -> &str {
    match ty.trim().to_lowercase().as_str() {
        "smallint" | "integer" | "int" | "bigint" | "int2" | "int4" | "int8" => ty.trim(),
        _ => "bigint",
    }
}

fn pg_identity(c: &ColumnDef) -> &'static str {
    match some(&c.extra) {
        Some("ALWAYS") => "GENERATED ALWAYS AS IDENTITY",
        _ => "GENERATED BY DEFAULT AS IDENTITY",
    }
}

fn pg_column(c: &ColumnDef) -> String {
    let ty = if c.auto_increment { pg_identity_type(&c.data_type) } else { c.data_type.trim() };
    let mut s = format!("{} {ty}", pg(&c.name));
    if let Some(x) = some(&c.collation) {
        s.push_str(&format!(" COLLATE {}", pg(x)));
    }
    if let Some(e) = some(&c.generated) {
        s.push_str(&format!(" GENERATED ALWAYS AS ({e}) STORED"));
    } else if c.auto_increment {
        s.push_str(&format!(" {}", pg_identity(c)));
    } else if let Some(d) = some(&c.default) {
        s.push_str(&format!(" DEFAULT {d}"));
    }
    if !c.nullable {
        s.push_str(" NOT NULL");
    }
    s
}

/// `serial` columns read a sequence that a copy of the table does not have.
/// Outside the original table they become identity columns.
pub fn pg_serial_to_identity(def: &mut TableDef) {
    for c in &mut def.columns {
        if c.default.as_deref().is_some_and(|d| d.trim_start().starts_with("nextval(")) {
            c.default = None;
            c.auto_increment = true;
        }
    }
}

fn pg_create_index(ix: &IndexDef, table: &str) -> Result<String, AppError> {
    let using = match some(&ix.kind) {
        Some(k) if ix.definition.is_none() => format!("USING {} ", safe_word("index method", k)?),
        _ => String::new(),
    };
    Ok(format!(
        "CREATE {}INDEX {} ON {table} {using}{}",
        if ix.unique { "UNIQUE " } else { "" },
        pg(&ix.name),
        index_tail(ix, pg)
    ))
}

pub fn pg_create(schema: &str, def: &TableDef) -> Sql {
    require_names(def)?;
    let table = format!("{}.{}", pg(schema), pg(&def.name));
    let mut lines: Vec<String> = def.columns.iter().map(pg_column).collect();
    let pk = def.pk_order();
    if !pk.is_empty() {
        let name = some(&def.pk_name).map(|n| format!("CONSTRAINT {} ", pg(n))).unwrap_or_default();
        lines.push(format!("{name}PRIMARY KEY ({})", list(&pk, pg)));
    }
    for ix in def.indexes.iter().filter(|i| i.constraint) {
        lines.push(format!("CONSTRAINT {} UNIQUE {}", pg(&ix.name), index_tail(ix, pg)));
    }
    for fk in &def.foreign_keys {
        lines.push(fk_clause(fk, pg, Some(schema))?);
    }
    for c in &def.checks {
        lines.push(check_clause(c, pg));
    }
    let part = some(&def.options.partition).map(|p| format!(" {p}")).unwrap_or_default();
    let mut out = vec![format!("CREATE TABLE {table} (\n  {}\n){part}", lines.join(",\n  "))];
    for ix in def.indexes.iter().filter(|i| !i.constraint) {
        out.push(pg_create_index(ix, &table)?);
    }
    if let Some(c) = some(&def.options.comment) {
        out.push(format!("COMMENT ON TABLE {table} IS {}", std_str(c)));
    }
    for c in &def.columns {
        if let Some(t) = some(&c.comment) {
            out.push(format!("COMMENT ON COLUMN {table}.{} IS {}", pg(&c.name), std_str(t)));
        }
    }
    Ok(out)
}

pub fn pg_alter(schema: &str, from: &TableDef, to: &TableDef) -> Sql {
    require_names(to)?;
    let table = format!("{}.{}", pg(schema), pg(&from.name));
    let new_name = to.name.clone();
    let renamed = from.name != to.name;
    let (from, to) = align(from, to);
    let (from, to) = (&from, &to);
    let alter = |s: String| format!("ALTER TABLE {table} {s}");
    let mut out = Vec::new();

    if some(&from.options.partition) != some(&to.options.partition) {
        return Err(AppError::Unsupported("changing the partitioning of an existing PostgreSQL table".into()));
    }

    let fks = diff(&from.foreign_keys, &to.foreign_keys, |f| &f.name, |a, b| same_fk(a, b, false));
    let checks = diff(&from.checks, &to.checks, |c| &c.name, same_check);
    let ixs = diff(&from.indexes, &to.indexes, |i| &i.name, |a, b| same_index(a, b, pg));
    for f in &fks.drop {
        out.push(alter(format!("DROP CONSTRAINT {}", pg(&f.name))));
    }
    for c in &checks.drop {
        out.push(alter(format!("DROP CONSTRAINT {}", pg(&c.name))));
    }
    for ix in &ixs.drop {
        out.push(if ix.constraint {
            alter(format!("DROP CONSTRAINT {}", pg(&ix.name)))
        } else {
            format!("DROP INDEX {}.{}", pg(schema), pg(&ix.name))
        });
    }
    let pk_changed = from.pk_columns != to.pk_columns;
    if pk_changed && !from.pk_columns.is_empty() {
        let name = some(&from.pk_name).map(str::to_string).unwrap_or(format!("{}_pkey", from.name));
        out.push(alter(format!("DROP CONSTRAINT {}", pg(&name))));
    }
    for c in dropped(from, to) {
        out.push(alter(format!("DROP COLUMN {}", pg(&c.name))));
    }
    // Renames through a temporary name when two columns swap theirs.
    let renames: Vec<(&str, &str)> = to
        .columns
        .iter()
        .filter_map(|c| old_of(from, c).filter(|o| o.name != c.name).map(|o| (o.name.as_str(), c.name.as_str())))
        .collect();
    let mut late = Vec::new();
    for (o, n) in &renames {
        if renames.iter().any(|(o2, _)| o2 == n) {
            let tmp = format!("__tmp_{n}");
            out.push(alter(format!("RENAME COLUMN {} TO {}", pg(o), pg(&tmp))));
            late.push(alter(format!("RENAME COLUMN {} TO {}", pg(&tmp), pg(n))));
        } else {
            late.push(alter(format!("RENAME COLUMN {} TO {}", pg(o), pg(n))));
        }
    }
    out.append(&mut late);

    for c in &to.columns {
        let Some(old) = old_of(from, c) else {
            out.push(alter(format!("ADD COLUMN {}", pg_column(c))));
            if let Some(t) = some(&c.comment) {
                out.push(format!("COMMENT ON COLUMN {table}.{} IS {}", pg(&c.name), std_str(t)));
            }
            continue;
        };
        let col = |s: String| alter(format!("ALTER COLUMN {} {s}", pg(&c.name)));
        if some(&old.generated) != some(&c.generated) {
            if some(&c.generated).is_some() {
                return Err(AppError::Unsupported(format!(
                    "PostgreSQL cannot change the generated expression of column '{}' in place; drop the column and add it again",
                    c.name
                )));
            }
            out.push(col("DROP EXPRESSION".into()));
        }
        if old.auto_increment && !c.auto_increment {
            out.push(col("DROP IDENTITY".into()));
        }
        let retyped = old.data_type.trim() != c.data_type.trim() || some(&old.collation) != some(&c.collation);
        // A default is not converted with its column; take it off meanwhile.
        let had_default = some(&old.default).is_some();
        if retyped {
            if had_default {
                out.push(col("DROP DEFAULT".into()));
            }
            let ty = c.data_type.trim();
            let coll = some(&c.collation).map(|x| format!(" COLLATE {}", pg(x))).unwrap_or_default();
            out.push(col(format!("TYPE {ty}{coll} USING {}::{ty}", pg(&c.name))));
        }
        if some(&old.default) != some(&c.default) || (retyped && had_default) {
            match some(&c.default) {
                Some(d) => out.push(col(format!("SET DEFAULT {d}"))),
                None if !retyped => out.push(col("DROP DEFAULT".into())),
                None => {}
            }
        }
        if old.nullable != c.nullable {
            out.push(col(format!("{} NOT NULL", if c.nullable { "DROP" } else { "SET" })));
        }
        if c.auto_increment && !old.auto_increment {
            if c.nullable {
                out.push(col("SET NOT NULL".into()));
            }
            out.push(col(format!("ADD {}", pg_identity(c))));
        }
        if some(&old.comment) != some(&c.comment) {
            let v = some(&c.comment).map(std_str).unwrap_or("NULL".into());
            out.push(format!("COMMENT ON COLUMN {table}.{} IS {v}", pg(&c.name)));
        }
    }
    if pk_changed && !to.pk_columns.is_empty() {
        out.push(alter(format!("ADD PRIMARY KEY ({})", list(&to.pk_columns, pg))));
    }
    for ix in &ixs.add {
        out.push(if ix.constraint {
            alter(format!("ADD CONSTRAINT {} UNIQUE {}", pg(&ix.name), index_tail(ix, pg)))
        } else {
            pg_create_index(ix, &table)?
        });
    }
    for fk in &fks.add {
        out.push(alter(format!("ADD {}", fk_clause(fk, pg, Some(schema))?)));
    }
    for c in &checks.add {
        out.push(alter(format!("ADD {}", check_clause(c, pg))));
    }
    if some(&from.options.comment) != some(&to.options.comment) {
        let v = some(&to.options.comment).map(std_str).unwrap_or("NULL".into());
        out.push(format!("COMMENT ON TABLE {table} IS {v}"));
    }
    if renamed {
        out.push(alter(format!("RENAME TO {}", pg(&new_name))));
    }
    Ok(out)
}

// ---------- SQLite ----------

/// `inline_pk`: this column alone is the primary key.
fn lite_column(c: &ColumnDef, inline_pk: bool) -> String {
    let mut s = lite(&c.name);
    if inline_pk && c.auto_increment {
        // Only this exact spelling makes the column AUTOINCREMENT.
        s.push_str(" INTEGER PRIMARY KEY AUTOINCREMENT");
    } else {
        if !c.data_type.trim().is_empty() {
            s.push_str(&format!(" {}", c.data_type.trim()));
        }
        if inline_pk {
            s.push_str(" PRIMARY KEY");
        }
    }
    if !c.nullable {
        s.push_str(" NOT NULL");
    }
    if let Some(d) = some(&c.default) {
        s.push_str(&format!(" DEFAULT {d}"));
    }
    if let Some(x) = some(&c.collation) {
        s.push_str(&format!(" COLLATE {}", lite(x)));
    }
    if let Some(e) = some(&c.generated) {
        s.push_str(&format!(" GENERATED ALWAYS AS ({e}) {}", if c.generated_stored { "STORED" } else { "VIRTUAL" }));
    }
    s
}

pub fn sqlite_create(schema: Option<&str>, def: &TableDef) -> Sql {
    // SQLite allows a column without a type.
    let mut named = def.clone();
    named.columns.iter_mut().filter(|c| c.data_type.trim().is_empty()).for_each(|c| c.data_type = "ANY".into());
    require_names(&named)?;
    let q = lite;
    let pre = schema.map(|s| format!("{}.", q(s))).unwrap_or_default();
    let pk = def.pk_order();
    let single = pk.len() == 1;
    let mut lines: Vec<String> = def.columns.iter().map(|c| lite_column(c, single && c.is_pk)).collect();
    if pk.len() > 1 {
        lines.push(format!("PRIMARY KEY ({})", list(&pk, q)));
    }
    for ix in def.indexes.iter().filter(|i| i.constraint) {
        lines.push(format!("CONSTRAINT {} UNIQUE {}", q(&ix.name), index_tail(ix, q)));
    }
    for c in &def.checks {
        lines.push(check_clause(c, q));
    }
    for fk in &def.foreign_keys {
        lines.push(fk_clause(&FkDef { ref_schema: None, ..fk.clone() }, q, None)?);
    }
    let tail = some(&def.options.extra).map(|e| format!(" {e}")).unwrap_or_default();
    let mut out = vec![format!("CREATE TABLE {pre}{} (\n  {}\n){tail}", q(&def.name), lines.join(",\n  "))];
    // An index names its schema; its table must stay unqualified.
    for ix in def.indexes.iter().filter(|i| !i.constraint) {
        out.push(lite_index(ix, &pre, &def.name));
    }
    Ok(out)
}

fn lite_index(ix: &IndexDef, pre: &str, table: &str) -> String {
    format!(
        "CREATE {}INDEX {pre}{} ON {} {}",
        if ix.unique { "UNIQUE " } else { "" },
        lite(&ix.name),
        lite(table),
        index_tail(ix, lite)
    )
}

/// Whether `ALTER TABLE … ADD COLUMN` accepts the column.
fn lite_can_add(c: &ColumnDef) -> bool {
    let d = some(&c.default);
    let constant = d.is_none_or(|d| !d.starts_with('(') && !d.to_uppercase().starts_with("CURRENT_"));
    !c.is_pk && constant && (c.nullable || d.is_some()) && !(c.generated.is_some() && c.generated_stored)
}

pub fn sqlite_alter(from: &TableDef, to: &TableDef) -> Sql {
    let (old_table, new_table) = (from.name.clone(), to.name.clone());
    let (from, to) = align(from, to);
    let (from, to) = (&from, &to);
    let q = lite;
    let gone = dropped(from, to);
    let plain = |xs: &[IndexDef]| xs.iter().filter(|i| !i.constraint).cloned().collect::<Vec<_>>();
    let uniques = |xs: &[IndexDef]| xs.iter().filter(|i| i.constraint).cloned().collect::<Vec<_>>();
    let clause = |c: &ColumnDef| lite_column(&ColumnDef { name: "c".into(), ..c.clone() }, c.is_pk);

    // Native ALTERs only append columns and never change one.
    let mut survivors = 0usize;
    let mut seen_new = false;
    let mut order_kept = true;
    let mut changed = false;
    let mut addable = true;
    let mut last = None;
    for c in &to.columns {
        match old_of(from, c) {
            Some(o) => {
                let pos = from.columns.iter().position(|f| f.name == o.name);
                order_kept &= !seen_new && pos > last;
                last = pos;
                survivors += 1;
                changed |= clause(o) != clause(c);
            }
            None => {
                seen_new = true;
                addable &= lite_can_add(c);
            }
        }
    }
    if survivors == 0 {
        return Err(AppError::Query("the table would keep none of its columns; drop it and create a new one".into()));
    }
    let (fu, tu) = (uniques(&from.indexes), uniques(&to.indexes));
    let u = diff(&fu, &tu, |i| &i.name, |a, b| same_index(a, b, q));
    let f = diff(&from.foreign_keys, &to.foreign_keys, |f| &f.name, |a, b| same_fk(a, b, false));
    let k = diff(&from.checks, &to.checks, |c| &c.name, same_check);
    let gone_in_constraint = gone.iter().any(|g| {
        from.pk_columns.contains(&g.name)
            || from.foreign_keys.iter().any(|f| f.columns.contains(&g.name))
            || fu.iter().any(|i| i.columns.contains(&g.name))
            || from.checks.iter().any(|c| mentions(&c.expr, &g.name))
    });
    let rebuild = changed
        || !order_kept
        || !addable
        || gone_in_constraint
        || from.pk_columns != to.pk_columns
        || !(u.drop.is_empty() && u.add.is_empty())
        || !(f.drop.is_empty() && f.add.is_empty())
        || !(k.drop.is_empty() && k.add.is_empty())
        || some(&from.options.extra) != some(&to.options.extra);

    let renames: Vec<(&str, &str)> = to
        .columns
        .iter()
        .filter_map(|c| old_of(from, c).filter(|o| o.name != c.name).map(|o| (o.name.as_str(), c.name.as_str())))
        .collect();
    let mut head = Vec::new();
    if old_table != new_table {
        head.push(format!("ALTER TABLE {} RENAME TO {}", q(&old_table), q(&new_table)));
    }
    let table = q(&new_table);
    let mut late = Vec::new();
    for (o, n) in &renames {
        let swap = renames.iter().any(|(o2, _)| o2.eq_ignore_ascii_case(n) && o2 != o);
        let first = if swap { format!("__tmp_{n}") } else { n.to_string() };
        let rn = |a: &str, b: &str| format!("ALTER TABLE {table} RENAME COLUMN {} TO {}", q(a), q(b));
        if swap {
            head.push(rn(o, &first));
            late.push(rn(&first, n));
        } else {
            late.push(rn(o, n));
        }
    }

    let (fp, tp) = (plain(&from.indexes), plain(&to.indexes));
    if !rebuild {
        let ixs = diff(&fp, &tp, |i| &i.name, |a, b| same_index(a, b, q));
        let mut out: Vec<String> = ixs.drop.iter().map(|ix| format!("DROP INDEX {}", q(&ix.name))).collect();
        out.extend(gone.iter().map(|g| format!("ALTER TABLE {} DROP COLUMN {}", q(&old_table), q(&g.name))));
        out.extend(head);
        out.extend(late);
        for c in to.columns.iter().filter(|c| c.original_name.is_none()) {
            out.push(format!("ALTER TABLE {table} ADD COLUMN {}", lite_column(c, false)));
        }
        out.extend(ixs.add.iter().map(|ix| lite_index(ix, "", &new_table)));
        return Ok(out);
    }

    // Full rebuild. Refuse whatever would not survive it.
    if !from.warnings.is_empty() {
        return Err(AppError::Unsupported(format!(
            "this change needs the table to be rebuilt, which would lose: {}. Change it with SQL instead",
            from.warnings.join("; ")
        )));
    }
    let kept_text = |s: &str| to.checks.iter().any(|c| c.expr == s) || to.columns.iter().any(|c| c.generated.as_deref() == Some(s));
    let fixed_text: Vec<&str> = from
        .triggers
        .iter()
        .map(String::as_str)
        .chain(from.checks.iter().map(|c| c.expr.as_str()).filter(|s| kept_text(s)))
        .chain(from.columns.iter().filter_map(|c| c.generated.as_deref()).filter(|s| kept_text(s)))
        .chain(fp.iter().filter(|i| tp.iter().any(|t| t.name == i.name)).filter_map(|i| i.definition.as_deref()))
        .collect();
    if let Some((o, _)) = renames.iter().find(|(o, _)| fixed_text.iter().any(|t| mentions(t, o))) {
        return Err(AppError::Unsupported(format!(
            "column '{o}' is used by a trigger, check, generated column or expression index. Rename it first and save, then make the other changes"
        )));
    }
    if old_table != new_table && !from.triggers.is_empty() {
        return Err(AppError::Unsupported(
            "the table has triggers. Rename it first and save, then make the other changes".into(),
        ));
    }
    if let Some(g) = gone.iter().find(|g| from.triggers.iter().any(|t| mentions(t, &g.name))) {
        return Err(AppError::Unsupported(format!(
            "column '{}' may be used by a trigger of this table. Change or drop the trigger first",
            g.name
        )));
    }

    let tmp = format!("__new_{new_table}");
    let mut out = vec!["PRAGMA foreign_keys=off".to_string(), "BEGIN".to_string()];
    // Native renames also update views and other tables' foreign keys.
    out.extend(head);
    out.extend(late);
    // Legacy rename: leave views and foreign keys that name the table alone.
    out.push("PRAGMA legacy_alter_table=on".into());
    let mut tmp_def = to.clone();
    tmp_def.name = tmp.clone();
    tmp_def.indexes = tu.clone();
    out.extend(sqlite_create(None, &tmp_def)?);
    let copied: Vec<String> = to
        .columns
        .iter()
        .filter(|c| c.generated.is_none() && c.original_name.is_some())
        .map(|c| c.name.clone())
        .collect();
    if !copied.is_empty() {
        let cols = list(&copied, q);
        out.push(format!("INSERT INTO {} ({cols}) SELECT {cols} FROM {table}", q(&tmp)));
    }
    let autoinc = |d: &TableDef| d.pk_columns.len() == 1 && d.columns.iter().any(|c| c.is_pk && c.auto_increment);
    if autoinc(from) && autoinc(to) {
        // Keep the counter, or ids of deleted rows would be handed out again.
        out.push(format!("DELETE FROM sqlite_sequence WHERE name = {}", std_str(&tmp)));
        out.push(format!(
            "INSERT INTO sqlite_sequence (name, seq) SELECT {}, seq FROM sqlite_sequence WHERE name = {}",
            std_str(&tmp),
            std_str(&new_table)
        ));
    }
    out.push(format!("DROP TABLE {table}"));
    out.push(format!("ALTER TABLE {} RENAME TO {table}", q(&tmp)));
    out.extend(tp.iter().map(|ix| lite_index(ix, "", &new_table)));
    out.extend(from.triggers.iter().cloned());
    out.push("COMMIT".into());
    out.push("PRAGMA legacy_alter_table=off".into());
    out.push("PRAGMA foreign_keys=on".into());
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::super::ddl_parse::parse_create_table;
    use super::*;

    fn my_def(sql: &str) -> TableDef {
        parse_create_table(sql, Dialect::Mysql).unwrap()
    }
    fn col<'a>(d: &'a mut TableDef, n: &str) -> &'a mut ColumnDef {
        d.columns.iter_mut().find(|c| c.name == n).unwrap()
    }
    const T: &str = "CREATE TABLE `t` (
      `id` int(11) NOT NULL AUTO_INCREMENT,
      `name` varchar(10) COLLATE utf8mb4_bin NOT NULL DEFAULT 'x' COMMENT 'it''s',
      `at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
      `dbl` int(11) GENERATED ALWAYS AS (`id` * 2) VIRTUAL,
      PRIMARY KEY (`id`), KEY `n` (`name`(4))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4";

    #[test]
    fn mysql_modify_restates_every_attribute() {
        let from = my_def(T);
        let mut to = from.clone();
        col(&mut to, "name").data_type = "varchar(20)".into();
        col(&mut to, "at").name = "changed_at".into();
        let s = mysql_alter(&NamespacePath::default(), &from, &to).unwrap();
        assert_eq!(s.len(), 1);
        assert!(s[0].contains("MODIFY COLUMN `name` varchar(20) COLLATE utf8mb4_bin NOT NULL DEFAULT 'x' COMMENT 'it''s'"), "{}", s[0]);
        assert!(s[0].contains("CHANGE COLUMN `at` `changed_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()"), "{}", s[0]);
        assert!(!s[0].contains("dbl") && !s[0].contains("INDEX"), "{}", s[0]);
    }

    #[test]
    fn nothing_changed_means_no_statements() {
        let from = my_def(T);
        assert!(mysql_alter(&NamespacePath::default(), &from, &from).unwrap().is_empty());
        assert!(pg_alter("public", &from, &from).unwrap().is_empty());
        assert!(sqlite_alter(&from, &from).unwrap().is_empty());
    }

    #[test]
    fn sync_definitions_without_original_names_alter_in_place() {
        let from = my_def(T);
        let mut to = from.clone();
        to.columns.iter_mut().for_each(|c| c.original_name = None);
        col(&mut to, "id").data_type = "bigint(20)".into();
        let s = mysql_alter(&NamespacePath::default(), &from, &to).unwrap();
        assert!(s[0].contains("MODIFY COLUMN `id` bigint(20)") && !s[0].contains("ADD COLUMN"), "{}", s[0]);
    }

    #[test]
    fn moving_one_column_moves_only_that_one() {
        let from = my_def(T);
        let mut to = from.clone();
        let c = to.columns.remove(0);
        to.columns.push(c);
        let s = mysql_alter(&NamespacePath::default(), &from, &to).unwrap();
        assert_eq!(s[0].matches("COLUMN").count(), 1, "{}", s[0]);
        assert!(s[0].ends_with("AFTER `dbl`"), "{}", s[0]);
    }

    #[test]
    fn renaming_an_indexed_column_keeps_index_and_key() {
        let from = my_def(T);
        let mut to = from.clone();
        col(&mut to, "name").name = "title".into();
        col(&mut to, "id").name = "pk".into();
        let s = mysql_alter(&NamespacePath::default(), &from, &to).unwrap().join(";");
        assert!(!s.contains("INDEX") && !s.contains("PRIMARY"), "{s}");
    }

    #[test]
    fn postgres_changes_primary_key_and_quotes_comments() {
        let mut from = TableDef { name: "t".into(), pk_name: Some("t_pk".into()), ..Default::default() };
        for (n, pk) in [("a", true), ("b", false)] {
            from.columns.push(ColumnDef {
                name: n.into(),
                original_name: Some(n.into()),
                data_type: "integer".into(),
                is_pk: pk,
                default: (n == "b").then(|| "0".into()),
                ..Default::default()
            });
        }
        let mut to = from.clone();
        col(&mut to, "b").is_pk = true;
        col(&mut to, "b").data_type = "text".into();
        col(&mut to, "b").comment = Some("it's".into());
        let s = pg_alter("app", &from, &to).unwrap();
        assert_eq!(
            s,
            [
                "ALTER TABLE \"app\".\"t\" DROP CONSTRAINT \"t_pk\"",
                "ALTER TABLE \"app\".\"t\" ALTER COLUMN \"b\" DROP DEFAULT",
                "ALTER TABLE \"app\".\"t\" ALTER COLUMN \"b\" TYPE text USING \"b\"::text",
                "ALTER TABLE \"app\".\"t\" ALTER COLUMN \"b\" SET DEFAULT 0",
                "COMMENT ON COLUMN \"app\".\"t\".\"b\" IS 'it''s'",
                "ALTER TABLE \"app\".\"t\" ADD PRIMARY KEY (\"a\", \"b\")",
            ]
        );
    }

    #[test]
    fn sqlite_refuses_a_rebuild_that_would_lose_something() {
        let sql = "CREATE TABLE t (id INTEGER PRIMARY KEY, a INT NOT NULL ON CONFLICT IGNORE, b INT)";
        let from = parse_create_table(sql, Dialect::Sqlite).unwrap();
        let mut to = from.clone();
        col(&mut to, "b").data_type = "TEXT".into();
        assert!(sqlite_alter(&from, &to).unwrap_err().to_string().contains("would lose"));
        // Adding a column needs no rebuild and stays possible.
        let mut to = from.clone();
        to.columns.push(ColumnDef { name: "c".into(), data_type: "INT".into(), nullable: true, ..Default::default() });
        assert_eq!(sqlite_alter(&from, &to).unwrap().len(), 1);
    }

    #[test]
    fn keyword_values_are_checked() {
        let mut d = my_def(T);
        d.options.engine = Some("InnoDB; DROP TABLE t".into());
        assert!(mysql_create(&NamespacePath::default(), &d).is_err());
    }
}
