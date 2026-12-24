//! Pure helpers for `dump_database`: DDL rewrites driven by the dump options,
//! per-object file names, and an output sink that is plain or gzip.

use std::collections::HashSet;
use std::fs::File;
use std::io::{BufWriter, Write};

use flate2::write::GzEncoder;
use flate2::Compression;

use crate::drivers::sql_common::Dialect;

/// `CREATE TABLE x` → `CREATE TABLE IF NOT EXISTS x` (no-op when already there
/// or when the statement is not a CREATE TABLE).
pub fn add_if_not_exists(ddl: &str) -> String {
    let lead = ddl.len() - ddl.trim_start().len();
    let body = &ddl[lead..];
    let words: Vec<&str> = body.splitn(3, char::is_whitespace).collect();
    if words.len() < 3
        || !words[0].eq_ignore_ascii_case("create")
        || !words[1].eq_ignore_ascii_case("table")
    {
        return ddl.to_string();
    }
    let rest = words[2].trim_start();
    if rest.len() >= 13 && rest[..13].eq_ignore_ascii_case("if not exists") {
        return ddl.to_string();
    }
    format!("{}CREATE TABLE IF NOT EXISTS {rest}", &ddl[..lead])
}

/// Byte ranges of `ddl` that are outside quotes (`'…'`, `"…"`, `` `…` ``).
fn unquoted_mask(ddl: &str) -> Vec<bool> {
    let b = ddl.as_bytes();
    let mut mask = vec![true; b.len()];
    let mut quote: Option<u8> = None;
    let mut i = 0;
    while i < b.len() {
        match quote {
            None => {
                if matches!(b[i], b'\'' | b'"' | b'`') {
                    quote = Some(b[i]);
                    mask[i] = false;
                }
            }
            Some(q) => {
                mask[i] = false;
                if b[i] == b'\\' && q != b'`' && i + 1 < b.len() {
                    mask[i + 1] = false;
                    i += 1;
                } else if b[i] == q {
                    if i + 1 < b.len() && b[i + 1] == q {
                        mask[i + 1] = false;
                        i += 1;
                    } else {
                        quote = None;
                    }
                }
            }
        }
        i += 1;
    }
    mask
}

fn find_unquoted_ci(ddl: &str, needle: &str, mask: &[bool], from: usize) -> Option<usize> {
    let hay = ddl.as_bytes();
    let n = needle.as_bytes();
    (from..hay.len().saturating_sub(n.len() - 1)).find(|&i| {
        mask[i] && hay[i..i + n.len()].eq_ignore_ascii_case(n)
    })
}

/// Length of a MySQL account part (`` `root` ``, `'root'`, `root`) at `i`.
fn account_part_len(b: &[u8], i: usize) -> usize {
    match b.get(i) {
        Some(&q) if matches!(q, b'`' | b'\'' | b'"') => {
            let mut j = i + 1;
            while j < b.len() {
                if b[j] == q {
                    if j + 1 < b.len() && b[j + 1] == q {
                        j += 2;
                        continue;
                    }
                    return j + 1 - i;
                }
                j += 1;
            }
            b.len() - i
        }
        _ => b[i..]
            .iter()
            .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'%' | b'.' | b'-' | b'$'))
            .count(),
    }
}

/// Remove MySQL's `DEFINER=user@host` from a view/trigger/routine/event
/// header so the object can be restored by another account.
pub fn strip_definer(ddl: &str) -> String {
    let mask = unquoted_mask(ddl);
    let Some(at) = find_unquoted_ci(ddl, "DEFINER", &mask, 0) else { return ddl.to_string() };
    // Only the header: the keyword must come before the object's body.
    if at > 400 || (at > 0 && !ddl.as_bytes()[at - 1].is_ascii_whitespace()) {
        return ddl.to_string();
    }
    let b = ddl.as_bytes();
    let mut j = at + "DEFINER".len();
    while j < b.len() && b[j] == b' ' {
        j += 1;
    }
    if b.get(j) != Some(&b'=') {
        // `SQL SECURITY DEFINER` and friends.
        return ddl.to_string();
    }
    j += 1;
    while j < b.len() && b[j] == b' ' {
        j += 1;
    }
    j += account_part_len(b, j);
    if b.get(j) == Some(&b'@') {
        j += 1;
        j += account_part_len(b, j);
    }
    while j < b.len() && b[j] == b' ' {
        j += 1;
    }
    format!("{}{}", &ddl[..at], &ddl[j..])
}

/// Drop the `AUTO_INCREMENT=n` table option from a MySQL CREATE TABLE (the
/// column attribute `AUTO_INCREMENT` has no `=` and is kept).
pub fn strip_table_auto_increment(ddl: &str) -> String {
    let mask = unquoted_mask(ddl);
    let b = ddl.as_bytes();
    let mut from = 0;
    while let Some(at) = find_unquoted_ci(ddl, "AUTO_INCREMENT", &mask, from) {
        let mut j = at + "AUTO_INCREMENT".len();
        while j < b.len() && b[j] == b' ' {
            j += 1;
        }
        if b.get(j) == Some(&b'=') {
            j += 1;
            while j < b.len() && b[j] == b' ' {
                j += 1;
            }
            let digits = b[j..].iter().take_while(|c| c.is_ascii_digit()).count();
            if digits > 0 {
                let mut start = at;
                while start > 0 && b[start - 1] == b' ' {
                    start -= 1;
                }
                // The spaces before the option go; the one after it (if any)
                // now separates the neighbours.
                let end = j + digits;
                return strip_table_auto_increment(&format!("{}{}", &ddl[..start], &ddl[end..]));
            }
        }
        from = at + 1;
    }
    ddl.to_string()
}

/// Whether a MySQL object of this kind has a compound body that needs a
/// custom delimiter when replayed from a script.
pub fn needs_delimiter(dialect: Dialect, kind: &str) -> bool {
    dialect == Dialect::Mysql && matches!(kind, "trigger" | "procedure" | "function" | "event")
}

/// The statement as it goes into the script, terminated. MySQL compound
/// statements are wrapped in `DELIMITER ;;` so `split_statements` (and the
/// mysql client) keep the body in one piece.
pub fn script_statement(dialect: Dialect, kind: &str, ddl: &str) -> String {
    let t = ddl.trim_end();
    if needs_delimiter(dialect, kind) {
        let t = t.trim_end_matches(';').trim_end();
        return format!("DELIMITER ;;\n{t};;\nDELIMITER ;\n\n");
    }
    if t.ends_with(';') {
        format!("{t}\n\n")
    } else {
        format!("{t};\n\n")
    }
}

/// `DROP … IF EXISTS` for an object about to be recreated. `None` where the
/// engine needs more than the name (PG triggers need the table, PG routines
/// their signature; PG views use CREATE OR REPLACE already).
pub fn drop_statement(dialect: Dialect, kind: &str, qualified: &str) -> Option<String> {
    let what = match (dialect, kind) {
        (_, "table") => "TABLE",
        (Dialect::Postgres, "view") => "VIEW",
        (_, "view") => "VIEW",
        (Dialect::Postgres, _) => return None,
        (Dialect::Sqlite, "trigger") => "TRIGGER",
        (Dialect::Sqlite, _) => return None,
        (Dialect::Mysql, "trigger") => "TRIGGER",
        (Dialect::Mysql, "procedure") => "PROCEDURE",
        (Dialect::Mysql, "function") => "FUNCTION",
        (Dialect::Mysql, "event") => "EVENT",
        _ => return None,
    };
    Some(format!("DROP {what} IF EXISTS {qualified};\n"))
}

/// First words of every dump file.
pub const DUMP_MARK: &str = "-- Database Companion dump of ";

/// Dumps made before 1.4.0 hold UTC values without saying so: they must be
/// restored on a UTC connection. (Newer ones set the zone themselves.)
pub fn is_own_dump(script: &str) -> bool {
    script.trim_start_matches('\u{feff}').starts_with(DUMP_MARK)
}

/// MySQL keeps the session's time zone in an event and reads its schedule in
/// it, so the event is created under the zone it had.
pub fn event_in_zone(zone: &str, script: &str) -> String {
    let zone = Dialect::Mysql.string_literal(zone);
    format!("SET TIME_ZONE = {zone};\n{script}SET TIME_ZONE = '+00:00';\n\n")
}

/// Session setup at the top of a dump file, and its undo at the bottom.
pub fn preamble(dialect: Dialect, disable_fk: bool, transaction: bool) -> (String, String) {
    let mut head = String::new();
    let mut tail = String::new();
    match dialect {
        Dialect::Mysql => {
            head.push_str("SET NAMES utf8mb4;\n");
            // TIMESTAMP values are dumped as UTC (see `Connection::open_utc`).
            head.push_str("SET @OLD_TIME_ZONE = @@TIME_ZONE;\nSET TIME_ZONE = '+00:00';\n");
            if disable_fk {
                head.push_str("SET FOREIGN_KEY_CHECKS = 0;\n");
            }
            if transaction {
                head.push_str("START TRANSACTION;\n");
                tail.push_str("COMMIT;\n");
            }
            if disable_fk {
                tail.push_str("SET FOREIGN_KEY_CHECKS = 1;\n");
            }
            tail.push_str("SET TIME_ZONE = @OLD_TIME_ZONE;\n");
        }
        Dialect::Sqlite => {
            // The pragma is a no-op inside a transaction: set it first.
            if disable_fk {
                head.push_str("PRAGMA foreign_keys = OFF;\n");
            }
            if transaction {
                head.push_str("BEGIN;\n");
                tail.push_str("COMMIT;\n");
            }
            if disable_fk {
                tail.push_str("PRAGMA foreign_keys = ON;\n");
            }
        }
        Dialect::Postgres => {
            if transaction {
                head.push_str("BEGIN;\n");
                tail.push_str("COMMIT;\n");
            }
        }
    }
    if !head.is_empty() {
        head.push('\n');
    }
    (head, tail)
}

/// A file name for one object in split mode: unsafe characters replaced,
/// non-table kinds tagged, collisions numbered.
pub fn object_file_name(name: &str, kind: &str, gz: bool, used: &mut HashSet<String>) -> String {
    let mut base: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') { c } else { '_' })
        .collect();
    if base.is_empty() || base.chars().all(|c| c == '.') {
        base = "object".into();
    }
    if kind != "table" {
        base = format!("{base}.{kind}");
    }
    let ext = if gz { "sql.gz" } else { "sql" };
    let mut candidate = format!("{base}.{ext}");
    let mut n = 2;
    while used.contains(&candidate.to_ascii_lowercase()) {
        candidate = format!("{base}_{n}.{ext}");
        n += 1;
    }
    used.insert(candidate.to_ascii_lowercase());
    candidate
}

/// Where dump text goes: a buffered file, gzip-compressed or not.
/// The encoder is boxed: its compressor state dwarfs the plain writer.
pub enum Sink {
    Plain(BufWriter<File>),
    Gz(Box<GzEncoder<BufWriter<File>>>),
}

impl Sink {
    pub fn create(path: &std::path::Path, gz: bool) -> std::io::Result<Self> {
        let w = BufWriter::new(File::create(path)?);
        Ok(if gz { Sink::Gz(Box::new(GzEncoder::new(w, Compression::default()))) } else { Sink::Plain(w) })
    }

    /// Flush everything (and the gzip trailer); errors surface here.
    pub fn finish(self) -> std::io::Result<()> {
        match self {
            Sink::Plain(mut w) => w.flush(),
            Sink::Gz(enc) => enc.finish()?.flush(),
        }
    }
}

impl Write for Sink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Sink::Plain(w) => w.write(buf),
            Sink::Gz(w) => w.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Sink::Plain(w) => w.flush(),
            Sink::Gz(w) => w.flush(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drivers::sql_common::split_statements;

    #[test]
    fn if_not_exists_only_for_create_table() {
        assert_eq!(add_if_not_exists("CREATE TABLE `t` (a int)"), "CREATE TABLE IF NOT EXISTS `t` (a int)");
        assert_eq!(add_if_not_exists("create table\n\"t\"(a)"), "CREATE TABLE IF NOT EXISTS \"t\"(a)");
        assert_eq!(add_if_not_exists("CREATE TABLE IF NOT EXISTS t (a)"), "CREATE TABLE IF NOT EXISTS t (a)");
        assert_eq!(add_if_not_exists("CREATE VIEW v AS SELECT 1"), "CREATE VIEW v AS SELECT 1");
    }

    #[test]
    fn strips_definer_but_keeps_sql_security() {
        assert_eq!(
            strip_definer("CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`%` SQL SECURITY DEFINER VIEW `v` AS select 1"),
            "CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `v` AS select 1"
        );
        assert_eq!(
            strip_definer("CREATE DEFINER=`ad``min`@`local host` TRIGGER t BEFORE INSERT ON x FOR EACH ROW SET @a=1"),
            "CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW SET @a=1"
        );
        assert_eq!(
            strip_definer("CREATE DEFINER=root@localhost PROCEDURE p() BEGIN END"),
            "CREATE PROCEDURE p() BEGIN END"
        );
        // Nothing to strip.
        let v = "CREATE SQL SECURITY DEFINER VIEW v AS SELECT 'DEFINER=x@y'";
        assert_eq!(strip_definer(v), v);
    }

    #[test]
    fn strips_only_the_table_option_auto_increment() {
        let ddl = "CREATE TABLE `t` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `c` varchar(9) DEFAULT 'AUTO_INCREMENT=3'\n) ENGINE=InnoDB AUTO_INCREMENT=42 DEFAULT CHARSET=utf8mb4";
        let out = strip_table_auto_increment(ddl);
        assert!(out.contains("`id` int NOT NULL AUTO_INCREMENT,"));
        assert!(out.contains("'AUTO_INCREMENT=3'"));
        assert!(out.ends_with(") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4"));
        assert_eq!(strip_table_auto_increment("CREATE TABLE t (a int) AUTO_INCREMENT=5"), "CREATE TABLE t (a int)");
    }

    #[test]
    fn mysql_trigger_survives_statement_splitting() {
        let body = "CREATE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW BEGIN\n  SET NEW.a = 1;\n  SET NEW.b = 2;\nEND";
        let script = format!(
            "INSERT INTO t VALUES (1);\n{}INSERT INTO t VALUES (2);\n",
            script_statement(Dialect::Mysql, "trigger", body)
        );
        let stmts = split_statements(&script, Dialect::Mysql);
        let stmts: Vec<&str> = stmts.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
        assert_eq!(stmts.len(), 3, "{stmts:?}");
        assert_eq!(stmts[1], body);
        assert_eq!(script_statement(Dialect::Postgres, "view", "CREATE VIEW v AS SELECT 1"), "CREATE VIEW v AS SELECT 1;\n\n");
    }

    #[test]
    fn drop_statements_per_engine() {
        assert_eq!(drop_statement(Dialect::Mysql, "procedure", "`p`").unwrap(), "DROP PROCEDURE IF EXISTS `p`;\n");
        assert!(drop_statement(Dialect::Postgres, "trigger", "\"t\"").is_none());
        assert!(drop_statement(Dialect::Postgres, "function", "\"f\"").is_none());
        assert_eq!(drop_statement(Dialect::Sqlite, "view", "\"v\"").unwrap(), "DROP VIEW IF EXISTS \"v\";\n");
    }

    #[test]
    fn preamble_orders_pragmas_and_transactions() {
        let (h, t) = preamble(Dialect::Sqlite, true, true);
        assert!(h.find("PRAGMA").unwrap() < h.find("BEGIN").unwrap());
        assert!(t.find("COMMIT").unwrap() < t.find("PRAGMA").unwrap());
        let (h, t) = preamble(Dialect::Mysql, true, false);
        assert!(h.contains("FOREIGN_KEY_CHECKS = 0") && t.contains("FOREIGN_KEY_CHECKS = 1"));
        // The rows are UTC; the session gets its own zone back at the end.
        assert!(h.contains("SET TIME_ZONE = '+00:00';") && t.ends_with("SET TIME_ZONE = @OLD_TIME_ZONE;\n"));
        let (h, _) = preamble(Dialect::Postgres, true, false);
        assert!(h.is_empty());
    }

    #[test]
    fn recognises_own_dumps_and_wraps_events() {
        assert!(is_own_dump("-- Database Companion dump of shop (mysql)\n-- 2026-01-01\n"));
        assert!(!is_own_dump("-- MySQL dump 10.13\nSELECT 1;"));
        let s = event_in_zone("SYSTEM", &script_statement(Dialect::Mysql, "event", "CREATE EVENT e DO BEGIN SELECT 1; END"));
        let stmts: Vec<String> = split_statements(&s, Dialect::Mysql).iter().map(|s| s.trim().to_string()).collect();
        assert_eq!(stmts, ["SET TIME_ZONE = 'SYSTEM'", "CREATE EVENT e DO BEGIN SELECT 1; END", "SET TIME_ZONE = '+00:00'"]);
    }

    #[test]
    fn file_names_are_safe_and_unique() {
        let mut used = HashSet::new();
        assert_eq!(object_file_name("users", "table", false, &mut used), "users.sql");
        assert_eq!(object_file_name("Users", "table", false, &mut used), "Users_2.sql");
        assert_eq!(object_file_name("a/b:c", "view", true, &mut used), "a_b_c.view.sql.gz");
        assert_eq!(object_file_name("..", "table", false, &mut used), "object.sql");
    }

    #[test]
    fn gzip_sink_round_trips() {
        use std::io::Read;
        let dir = std::env::temp_dir().join(format!("dc-dump-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("x.sql.gz");
        let mut s = Sink::create(&p, true).unwrap();
        s.write_all(b"SELECT 1;\n").unwrap();
        s.finish().unwrap();
        let mut d = flate2::read::GzDecoder::new(File::open(&p).unwrap());
        let mut out = String::new();
        d.read_to_string(&mut out).unwrap();
        assert_eq!(out, "SELECT 1;\n");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
