//! Pure helpers for CSV import: encoding and delimiter detection, a streaming
//! decoder to UTF-8, and the line format fed to PostgreSQL `COPY`.

use std::io::Read;

use encoding_rs::{CoderResult, Decoder, Encoding, UTF_8, WINDOWS_1252};

use crate::error::AppError;

/// Bytes read from the start of a file to detect its encoding/delimiter.
pub const SNIFF_BYTES: usize = 64 * 1024;

/// Guess the encoding of `sample` (the first bytes of a file): a BOM wins,
/// then valid UTF-8, else Windows-1252, which decodes any byte. A multi-byte
/// character cut at the end only counts as UTF-8 when the sample is full
/// (the file goes on); in a short file it is a legacy byte such as `é`.
pub fn detect_encoding(sample: &[u8]) -> &'static Encoding {
    if let Some((enc, _)) = Encoding::for_bom(sample) {
        return enc;
    }
    match std::str::from_utf8(sample) {
        Ok(_) => UTF_8,
        Err(e) if e.error_len().is_none() && sample.len() >= SNIFF_BYTES => UTF_8,
        Err(_) => WINDOWS_1252,
    }
}

/// `"auto"` / empty → detect from `sample`; otherwise a WHATWG label such as
/// `utf-8`, `windows-1258`, `shift_jis`, `utf-16le`.
pub fn resolve_encoding(label: Option<&str>, sample: &[u8]) -> Result<&'static Encoding, AppError> {
    match label.map(str::trim).filter(|l| !l.is_empty() && !l.eq_ignore_ascii_case("auto")) {
        None => Ok(detect_encoding(sample)),
        Some(l) => Encoding::for_label(l.as_bytes())
            .ok_or_else(|| AppError::Query(format!("unknown encoding '{l}'"))),
    }
}

/// Reads bytes in `encoding` and yields UTF-8, stripping a BOM. Streams, so
/// a large file is never held in memory.
pub struct DecodeReader<R: Read> {
    inner: R,
    decoder: Decoder,
    raw: Vec<u8>,
    raw_pos: usize,
    raw_len: usize,
    out: Vec<u8>,
    out_pos: usize,
    input_done: bool,
    finished: bool,
}

impl<R: Read> DecodeReader<R> {
    pub fn new(inner: R, encoding: &'static Encoding) -> Self {
        Self {
            inner,
            // BOM sniffing: a BOM is removed (and overrides the label, which is
            // what the BOM says the bytes really are).
            decoder: encoding.new_decoder(),
            raw: vec![0; 32 * 1024],
            raw_pos: 0,
            raw_len: 0,
            out: Vec::new(),
            out_pos: 0,
            input_done: false,
            finished: false,
        }
    }
}

impl<R: Read> Read for DecodeReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        loop {
            if self.out_pos < self.out.len() {
                let n = buf.len().min(self.out.len() - self.out_pos);
                buf[..n].copy_from_slice(&self.out[self.out_pos..self.out_pos + n]);
                self.out_pos += n;
                return Ok(n);
            }
            if self.finished {
                return Ok(0);
            }
            if self.raw_pos == self.raw_len && !self.input_done {
                self.raw_len = self.inner.read(&mut self.raw)?;
                self.raw_pos = 0;
                self.input_done = self.raw_len == 0;
            }
            let input = &self.raw[self.raw_pos..self.raw_len];
            let cap = self
                .decoder
                .max_utf8_buffer_length(input.len())
                .unwrap_or(input.len() * 3 + 16);
            self.out.clear();
            self.out.resize(cap, 0);
            let (res, read, written, _) =
                self.decoder.decode_to_utf8(input, &mut self.out, self.input_done);
            self.raw_pos += read;
            self.out.truncate(written);
            self.out_pos = 0;
            if self.input_done && res == CoderResult::InputEmpty {
                self.finished = true;
            }
        }
    }
}

/// Decode a byte sample for previews/sniffing (lossy at a cut character).
pub fn decode_sample(sample: &[u8], encoding: &'static Encoding) -> String {
    let (text, _, _) = encoding.decode(sample);
    text.into_owned()
}

/// Candidate separators, in tie-break order.
const DELIMS: [char; 4] = [',', ';', '\t', '|'];

/// Pick the separator that splits the sample's first records into the same
/// number (>1) of fields most consistently. Quotes are honoured, including
/// line breaks inside quoted fields. Falls back to `,`.
pub fn sniff_delimiter(text: &str) -> char {
    // Records (outside quotes), at most 30.
    let mut records: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut in_q = false;
    for ch in text.chars() {
        if ch == '"' {
            in_q = !in_q;
        }
        if (ch == '\n') && !in_q {
            records.push(std::mem::take(&mut cur));
            if records.len() >= 30 {
                break;
            }
        } else if ch != '\r' || in_q {
            cur.push(ch);
        }
    }
    // An unterminated last line may be cut by the sample boundary: only use
    // it when there is too little else to go on.
    if !cur.is_empty() && records.len() < 2 {
        records.push(cur);
    }
    records.retain(|r| !r.trim().is_empty());
    if records.is_empty() {
        return ',';
    }
    let count = |rec: &str, d: char| -> usize {
        let mut n = 1;
        let mut q = false;
        for ch in rec.chars() {
            if ch == '"' {
                q = !q;
            } else if ch == d && !q {
                n += 1;
            }
        }
        n
    };
    let mut best: Option<(char, usize, usize)> = None; // (delim, consistent records, fields)
    for d in DELIMS {
        let counts: Vec<usize> = records.iter().map(|r| count(r, d)).collect();
        let first = counts[0];
        if first < 2 {
            continue;
        }
        let consistent = counts.iter().filter(|&&c| c == first).count();
        let better = match best {
            None => true,
            Some((_, bc, bf)) => consistent > bc || (consistent == bc && first > bf),
        };
        if better {
            best = Some((d, consistent, first));
        }
    }
    best.map(|(d, _, _)| d).unwrap_or(',')
}

/// `"auto"`/empty → sniff; `"\t"` / `"tab"` → tab; otherwise one ASCII char.
pub fn resolve_delimiter(choice: Option<&str>, sample_text: &str) -> Result<u8, AppError> {
    let c = match choice.unwrap_or("") {
        "" | "auto" => sniff_delimiter(sample_text),
        "\\t" | "\t" | "tab" => '\t',
        s if s.len() == 1 && s.is_ascii() => s.chars().next().unwrap_or(','),
        s => return Err(AppError::Query(format!("delimiter must be one ASCII character: '{s}'"))),
    };
    Ok(c as u8)
}

/// What a raw CSV field becomes.
pub fn field_value(raw: &str, empty_is_null: bool, backslash_n_is_null: bool) -> Option<String> {
    if (empty_is_null && raw.is_empty()) || (backslash_n_is_null && raw == "\\N") {
        None
    } else {
        Some(raw.to_string())
    }
}

/// One record for `COPY … FROM STDIN (FORMAT csv, NULL '\N')`: NULL is the
/// bare marker, every value is quoted (so an empty string stays a string and
/// a value of `\N` stays text).
pub fn copy_csv_line(fields: &[Option<String>]) -> String {
    let mut out = String::new();
    for (i, f) in fields.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        match f {
            None => out.push_str("\\N"),
            Some(s) => {
                out.push('"');
                out.push_str(&s.replace('"', "\"\""));
                out.push('"');
            }
        }
    }
    out.push('\n');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use encoding_rs::{UTF_16BE, UTF_16LE};

    fn decode_all(bytes: &[u8], enc: &'static Encoding) -> String {
        let mut r = DecodeReader::new(bytes, enc);
        // Small reads exercise the buffering.
        let mut out = Vec::new();
        let mut buf = [0u8; 3];
        loop {
            let n = r.read(&mut buf).unwrap();
            if n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n]);
        }
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn detects_bom_utf8_and_legacy() {
        assert_eq!(detect_encoding(b"\xEF\xBB\xBFid,name"), UTF_8);
        assert_eq!(detect_encoding(b"\xFF\xFEi\0d\0"), UTF_16LE);
        assert_eq!(detect_encoding(b"\xFE\xFF\0i\0d"), UTF_16BE);
        assert_eq!(detect_encoding("Tiếng Việt".as_bytes()), UTF_8);
        // A multi-byte char cut by the sample boundary is still UTF-8.
        let mut s = vec![b'a'; SNIFF_BYTES - 2];
        s.extend_from_slice(&"€".as_bytes()[..2]);
        assert_eq!(detect_encoding(&s), UTF_8);
        assert_eq!(detect_encoding(b"caf\xE9"), WINDOWS_1252);
        assert!(resolve_encoding(Some("bogus"), b"").is_err());
        assert_eq!(resolve_encoding(Some("Shift_JIS"), b"").unwrap().name(), "Shift_JIS");
        assert_eq!(resolve_encoding(Some("auto"), b"x").unwrap(), UTF_8);
    }

    #[test]
    fn decode_reader_streams_and_strips_bom() {
        assert_eq!(decode_all(b"\xEF\xBB\xBFa,\xC3\xA9", UTF_8), "a,é");
        assert_eq!(decode_all(b"caf\xE9", WINDOWS_1252), "café");
        let utf16: Vec<u8> = [0xFF, 0xFE].into_iter().chain("xé\n".encode_utf16().flat_map(|u| u.to_le_bytes())).collect();
        assert_eq!(decode_all(&utf16, UTF_16LE), "xé\n");
        // Longer than one internal buffer.
        let big = "é".repeat(40_000);
        assert_eq!(decode_all(big.as_bytes(), UTF_8), big);
        // Truncated trailing byte becomes U+FFFD instead of vanishing.
        assert_eq!(decode_all(b"a\xC3", UTF_8), "a\u{FFFD}");
    }

    #[test]
    fn sniffs_delimiters() {
        assert_eq!(sniff_delimiter("a;b;c\n1;2;3\n4;5;6\n"), ';');
        assert_eq!(sniff_delimiter("a\tb\n1\t2\n"), '\t');
        assert_eq!(sniff_delimiter("a,b\n1,2\n"), ',');
        assert_eq!(sniff_delimiter("a|b|c\n1|2|3\n"), '|');
        // Separators inside quotes (and quoted line breaks) do not count.
        assert_eq!(sniff_delimiter("name;note\n\"x, y, z\";\"a\nb, c\"\n\"p,q\";r\n"), ';');
        // European decimals: commas in values, semicolons between fields.
        assert_eq!(sniff_delimiter("price;qty\n1,50;2\n3,25;4\n"), ';');
        assert_eq!(sniff_delimiter("single column\nx\n"), ',');
        assert_eq!(resolve_delimiter(Some("tab"), "").unwrap(), b'\t');
        assert!(resolve_delimiter(Some(";;"), "").is_err());
    }

    #[test]
    fn null_handling_and_copy_lines() {
        assert_eq!(field_value("", true, false), None);
        assert_eq!(field_value("", false, false), Some(String::new()));
        assert_eq!(field_value("\\N", true, true), None);
        assert_eq!(field_value("\\N", true, false), Some("\\N".into()));
        assert_eq!(
            copy_csv_line(&[Some("a\"b".into()), None, Some(String::new()), Some("\\N".into())]),
            "\"a\"\"b\",\\N,\"\",\"\\N\"\n"
        );
    }
}
