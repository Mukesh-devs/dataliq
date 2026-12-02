//! File sources: format detection and the DuckDB reader call for each format.

pub mod csv;
pub mod database;
pub mod detect;
pub mod excel;
mod friendly;
pub mod integrity;
mod memo;
pub mod multi;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub use csv::CsvOptions;
pub use database::{DatabaseInfo, DatabaseOptions};
pub use detect::{Compression, Detected, FileFormat};
pub use excel::{ExcelInfo, ExcelOptions};
pub use friendly::friendly_error;

use crate::engine::{Engine, Param, RequestKey};
use crate::error::{AppError, Result};

/// What the user asked to open, plus their import settings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OpenOptions {
    pub csv: CsvOptions,
    pub excel: ExcelOptions,
    pub database: DatabaseOptions,
}

/// CSV settings as detected by DuckDB's sniffer, shown in the Import settings popover.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SniffedCsv {
    pub delimiter: String,
    pub quote: String,
    pub escape: String,
    pub new_line: String,
    pub skip_rows: u32,
    pub has_header: bool,
    pub date_format: Option<String>,
    pub timestamp_format: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMeta {
    pub name: String,
    /// DuckDB type name, e.g. `BIGINT`, `VARCHAR`, `DATE`.
    pub r#type: String,
}

/// Everything the UI needs to show a newly opened file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceInfo {
    pub path: PathBuf,
    pub file_name: String,
    pub size_bytes: u64,
    pub format: FileFormat,
    pub compression: Compression,
    /// Detected CSV settings (CSV/TSV only).
    pub sniffed: Option<SniffedCsv>,
    /// Sheets and header row (Excel only).
    pub excel: Option<ExcelInfo>,
    /// Tables, and the one shown (SQLite and DuckDB files; never cached).
    #[serde(skip_deserializing)]
    pub database: Option<DatabaseInfo>,
    pub columns: Vec<ColumnMeta>,
    /// The table expression used to read the file, for "Copy as SQL".
    pub reader_sql: String,
    /// Set once the full data can be paged (after import, or at once for
    /// Parquet, or at once from the cache). Not kept with a cache entry.
    #[serde(skip_deserializing)]
    pub dataset: Option<crate::engine::Dataset>,
    /// A folder or pattern: its files (relative to its folder, at most
    /// [`MAX_LISTED_FILES`]), how many there are, how many were left out.
    pub files: Option<FileList>,
    /// The version of the files shown (size, last change), to notice when
    /// they change on disk. None for URLs.
    #[serde(default)]
    pub stamp: Option<crate::cache::SourceStamp>,
}

/// The files a folder or pattern opened together.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileList {
    pub names: Vec<String>,
    pub count: usize,
    /// Data files of another format, or empty.
    pub skipped: usize,
    /// The column saying which file a row came from.
    pub column: String,
}

/// Files named in [`FileList::names`] (the count is always exact).
pub const MAX_LISTED_FILES: usize = 500;

// What the sniffer, `DESCRIBE` and inspecting found, per file version (see `memo`).
static SNIFFED: memo::Memo<(SniffedCsv, usize, String)> = memo::Memo::new();
static COLUMNS: memo::Memo<Vec<ColumnMeta>> = memo::Memo::new();
static INSPECTED: memo::Memo<SourceInfo> = memo::Memo::new();

/// Forgets what was sniffed and inspected this session, so the next open
/// reads files afresh (benchmarks of a first open).
pub fn forget_inspections() {
    SNIFFED.clear();
    COLUMNS.clear();
    INSPECTED.clear();
}

/// A file (or a folder or pattern of files) plus the options to read it:
/// everything needed to build its SQL.
/// A line of a CSV file that doesn't fit its columns.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BadLine {
    /// Line number in the file (from 1, the header line included).
    pub line: u64,
    /// DuckDB's kind of error, e.g. `TOO MANY COLUMNS`, `CAST`.
    pub reason: String,
    /// The column the problem is in, when there is one.
    pub column: Option<String>,
    /// The line as written in the file.
    pub text: String,
    /// DuckDB's explanation.
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BadLines {
    /// Bad lines in the whole file (`lines` may hold fewer).
    pub total: u64,
    /// Rows read fine.
    pub good_rows: u64,
    pub lines: Vec<BadLine>,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone)]
pub struct Source {
    /// What was opened: a file, a folder or a pattern.
    pub path: PathBuf,
    pub detected: Detected,
    pub options: OpenOptions,
    /// The files read: just `path` for a file.
    pub files: Vec<PathBuf>,
    /// A folder or pattern: the folder the files are relative to.
    pub root: Option<PathBuf>,
    /// Files of a folder or pattern left out (another format, or empty).
    pub skipped: usize,
    /// The column naming each row's file (folders and patterns).
    pub file_column: String,
    /// A database file, once attached by [`Source::resolve_dialect`].
    pub db: Option<database::Opened>,
    /// CSV files of a folder that all start with the same header line:
    /// read with the first file's dialect and types instead of sniffing
    /// every file (see [`Source::resolve_dialect`]).
    pub same_header: bool,
}

impl Source {
    /// Validates the path and options and detects the format. Call
    /// [`Source::resolve_dialect`] before reading CSV files.
    pub fn new(path: &Path, options: OpenOptions) -> Result<Source> {
        if crate::remote::is_url(path) {
            options.csv.validate().map_err(AppError::Query)?;
            let url = path.to_string_lossy().into_owned();
            let detected = detect::detect_from_name(crate::remote::url_file_part(&url))
                .ok_or_else(|| {
                    AppError::Query(
                        "DataLiq tells a file's type from its URL: it should end in .csv, .tsv, \
                         .json, .ndjson or .parquet (optionally .gz or .zst)."
                            .into(),
                    )
                })?;
            if matches!(detected.format, FileFormat::Xlsx | FileFormat::Xls) {
                return Err(AppError::Query(
                    "Excel workbooks can't be read from a URL; download the file and open it."
                        .into(),
                ));
            }
            if database::is_database(detected.format) {
                return Err(AppError::Query(
                    "Databases can't be read from a URL; download the file and open it.".into(),
                ));
            }
            return Ok(Source {
                path: path.to_path_buf(),
                detected,
                options,
                files: vec![path.to_path_buf()],
                root: None,
                skipped: 0,
                file_column: "filename".into(),
                db: None,
                same_header: false,
            });
        }
        if path.is_dir() || (!path.is_file() && multi::is_pattern(path)) {
            options.csv.validate().map_err(AppError::Query)?;
            let set = multi::resolve(path)?;
            return Ok(Source {
                path: path.to_path_buf(),
                detected: set.detected,
                options,
                files: set.files,
                root: Some(set.root),
                skipped: set.skipped,
                file_column: "filename".into(),
                db: None,
                same_header: false,
            });
        }
        if !path.is_file() {
            return Err(AppError::Query(format!(
                "File not found: {}",
                path.display()
            )));
        }
        if std::fs::metadata(path)?.len() == 0 {
            return Err(AppError::Query("This file is empty.".into()));
        }
        options.csv.validate().map_err(AppError::Query)?;
        let detected = detect::detect(path)?;
        Ok(Source {
            path: path.to_path_buf(),
            detected,
            options,
            files: vec![path.to_path_buf()],
            root: None,
            skipped: 0,
            file_column: "filename".into(),
            db: None,
            same_header: false,
        })
    }

    /// A file on the web or in S3 (read by httpfs).
    pub fn is_remote(&self) -> bool {
        crate::remote::is_url(&self.path)
    }

    /// Several files read together (a folder or pattern).
    pub fn is_multi(&self) -> bool {
        self.root.is_some()
    }

    /// The file that is sniffed (the first of a folder).
    fn path_str(&self) -> String {
        self.files[0].to_string_lossy().into_owned()
    }

    fn file_strs(&self) -> Vec<String> {
        self.files
            .iter()
            .map(|f| f.to_string_lossy().into_owned())
            .collect()
    }

    /// Options every multi-file reader takes: the file column, columns
    /// matched by name.
    fn multi_options(&self) -> [(&'static str, Param); 2] {
        [
            ("filename", Param::Text(self.file_column.clone())),
            ("union_by_name", Param::Bool(true)),
        ]
    }

    /// The options of a multi-file CSV reader. Columns are matched by name,
    /// which makes DuckDB sniff every file (seconds for hundreds of files);
    /// files with the same header need only the first one's.
    fn csv_multi_options(&self) -> [(&'static str, Param); 2] {
        let [file, union] = self.multi_options();
        if self.same_header {
            [file, ("files_to_sniff", Param::Int(1))]
        } else {
            [file, union]
        }
    }

    /// The same files read with every file sniffed and columns matched by
    /// name: what a folder falls back to when a later file's values don't
    /// fit the first file's types.
    pub fn sniffing_every_file(&self) -> Source {
        Source {
            same_header: false,
            ..self.clone()
        }
    }

    /// Wraps a multi-file reader so its file column is relative to the folder.
    fn relative_files(&self, call: String) -> String {
        let Some(root) = &self.root else {
            return call;
        };
        let root = root.to_string_lossy();
        // 1-based, after the folder and its separator (DuckDB counts characters).
        let from = if root.is_empty() {
            1
        } else {
            root.trim_end_matches(['/', '\\']).chars().count() + 2
        };
        let col = crate::engine::sql::quote_ident(&self.file_column);
        let relative = format!("substr({col}, {from})");
        // `/` between folders on Windows too, as the file list shows them.
        let relative = if cfg!(windows) {
            format!("replace({relative}, '\\', '/')")
        } else {
            relative
        };
        format!("(SELECT * REPLACE ({relative} AS {col}) FROM {call})")
    }

    /// Every file read, with its size, last change and a digest of the
    /// list: what the cache key of a folder or pattern is made of.
    pub fn stamp(&self) -> Result<crate::cache::SourceStamp> {
        if self.is_remote() {
            // Never cached (see `import`): the URL names it for this session.
            return Ok(crate::cache::SourceStamp {
                path: self.path.clone(),
                size: 0,
                modified_ms: 0,
                parts: None,
            });
        }
        if !self.is_multi() {
            return crate::cache::SourceStamp::of(&self.path);
        }
        let mut parts = Vec::with_capacity(self.files.len());
        let (mut size, mut modified_ms) = (0u64, 0u64);
        for f in &self.files {
            let s = crate::cache::SourceStamp::of(f)?;
            size += s.size;
            modified_ms = modified_ms.max(s.modified_ms);
            parts.push(s);
        }
        let root = self.root.as_deref().unwrap_or(&self.path);
        let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        Ok(crate::cache::SourceStamp {
            path: root.join(self.path.file_name().unwrap_or_default()),
            size,
            modified_ms,
            parts: Some(crate::cache::digest_parts(&parts)),
        })
    }

    /// Table expression and parameters, e.g. `read_csv(?, compression = ?)`.
    pub fn reader(&self) -> Result<(String, Vec<Param>)> {
        let Detected {
            format,
            compression,
        } = self.detected;
        if self.is_multi() {
            return self.multi_reader();
        }
        match format {
            FileFormat::Csv | FileFormat::Tsv => Ok(csv::reader_call(
                "read_csv",
                &self.path_str(),
                format,
                compression,
                &self.options.csv,
            )),
            FileFormat::Json | FileFormat::Ndjson => {
                // `auto` accepts both a JSON array and newline-delimited JSON,
                // so a mislabeled .json still opens.
                let layout = if format == FileFormat::Ndjson {
                    "newline_delimited"
                } else {
                    "auto"
                };
                Ok((
                    "read_json(?, format = ?, compression = ?)".to_string(),
                    vec![
                        Param::Text(self.path_str()),
                        Param::Text(layout.into()),
                        Param::Text(compression.duckdb_file_compression().into()),
                    ],
                ))
            }
            FileFormat::Parquet => Ok((
                "read_parquet(?)".to_string(),
                vec![Param::Text(self.path_str())],
            )),
            FileFormat::Xlsx | FileFormat::Xls => Err(AppError::Query(
                "Excel files can't be read in place. Free up some disk space so the sheet can be imported.".into(),
            )),
            FileFormat::Sqlite | FileFormat::Duckdb => match &self.db {
                Some(db) => Ok((db.relation(), Vec::new())),
                None => Err(AppError::Internal("the database isn't attached".into())),
            },
        }
    }

    /// The reader over every file of a folder or pattern.
    fn multi_reader(&self) -> Result<(String, Vec<Param>)> {
        let Detected {
            format,
            compression,
        } = self.detected;
        let files = self.file_strs();
        let extra = self.multi_options();
        let (call, params) = match format {
            FileFormat::Csv | FileFormat::Tsv => csv::reader_call_files(
                "read_csv",
                &files,
                format,
                compression,
                &self.options.csv,
                &self.csv_multi_options(),
            ),
            FileFormat::Json | FileFormat::Ndjson => {
                let layout = if format == FileFormat::Ndjson {
                    "newline_delimited"
                } else {
                    "auto"
                };
                let mut params = vec![
                    Param::Text(layout.into()),
                    Param::Text(compression.duckdb_file_compression().into()),
                ];
                params.extend(extra.iter().map(|(_, v)| v.clone()));
                (
                    format!(
                        "read_json({}, format = ?, compression = ?, filename = ?, union_by_name = ?)",
                        csv::path_list(&files)
                    ),
                    params,
                )
            }
            FileFormat::Parquet => (
                format!(
                    "read_parquet({}, filename = ?, union_by_name = ?)",
                    csv::path_list(&files)
                ),
                extra.iter().map(|(_, v)| v.clone()).collect(),
            ),
            FileFormat::Xlsx | FileFormat::Xls | FileFormat::Sqlite | FileFormat::Duckdb => {
                return Err(AppError::Query(
                    "Excel workbooks and databases can't be opened together as one table.".into(),
                ));
            }
        };
        Ok((self.relative_files(call), params))
    }

    /// Parquet and DuckDB tables are already columnar and fast: they are
    /// queried in place instead of being imported.
    pub fn is_queried_in_place(&self) -> bool {
        matches!(
            self.detected.format,
            FileFormat::Parquet | FileFormat::Duckdb
        )
    }

    /// Reader SQL with literal values, for display ("Copy as SQL") only.
    pub fn reader_display_sql(&self) -> Result<String> {
        if let (FileFormat::Sqlite, Some(db)) = (self.detected.format, &self.db) {
            // Runs in plain DuckDB (with the sqlite extension), no ATTACH needed.
            return Ok(database::sqlite_scan_sql(&self.path, &db.table));
        }
        let (sql, params) = self.reader()?;
        Ok(inline_params(&sql, &params))
    }

    fn is_csv(&self) -> bool {
        matches!(self.detected.format, FileFormat::Csv | FileFormat::Tsv)
    }

    /// Runs DuckDB's CSV sniffer. Returns the settings plus (column count,
    /// first column name).
    fn sniff_raw(&self, engine: &Engine) -> Result<(SniffedCsv, usize, String)> {
        SNIFFED.get_or_try(self.memo_key("sniff"), || self.sniff_uncached(engine))
    }

    /// What a session-long memo of this source's sniff or columns is kept
    /// under: the files' version and everything that changes the reader.
    /// None for files on the web (they may change without notice).
    fn memo_key(&self, kind: &str) -> Option<String> {
        if self.is_remote() {
            return None;
        }
        let stamp = self.stamp().ok()?;
        let key = serde_json::json!({
            "kind": kind,
            "stamp": stamp,
            "first": self.files.first(),
            "options": self.options,
            "sameHeader": self.same_header,
            "fileColumn": self.file_column,
            "table": self.db.as_ref().map(|d| d.table.clone()),
        });
        Some(key.to_string())
    }

    fn sniff_uncached(&self, engine: &Engine) -> Result<(SniffedCsv, usize, String)> {
        let Detected {
            format,
            compression,
        } = self.detected;
        let (call, params) = csv::reader_call(
            "sniff_csv",
            &self.path_str(),
            format,
            compression,
            &self.options.csv,
        );
        let sql = format!(
            "SELECT Delimiter, Quote, Escape, NewLineDelimiter, SkipRows::INTEGER, HasHeader, \
             DateFormat, TimestampFormat, len(Columns)::INTEGER, Columns[1].name FROM {call}"
        );
        let conn = engine.connection()?;
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| self.explain_sniff_error(engine, &e.to_string()))?;
        stmt.query_row(duckdb::params_from_iter(params.iter()), |r| {
            Ok((
                SniffedCsv {
                    delimiter: r.get(0)?,
                    quote: r.get(1)?,
                    escape: r.get(2)?,
                    new_line: r.get(3)?,
                    skip_rows: r.get::<_, i32>(4)? as u32,
                    has_header: r.get(5)?,
                    date_format: r.get::<_, Option<String>>(6)?.filter(|s| !s.is_empty()),
                    timestamp_format: r.get::<_, Option<String>>(7)?.filter(|s| !s.is_empty()),
                },
                r.get::<_, i32>(8)? as usize,
                r.get::<_, Option<String>>(9)?.unwrap_or_default(),
            ))
        })
        .map_err(|e| self.explain_sniff_error(engine, &e.to_string()))
    }

    /// The sniffer only says "could not detect the dialect". When the
    /// delimiter is known, scan the sample with DuckDB's reject tables to name
    /// the first bad line instead.
    fn explain_sniff_error(&self, engine: &Engine, raw: &str) -> AppError {
        if !raw.contains("not possible to automatically detect")
            || self.options.csv.delimiter.is_none()
        {
            return friendly_error(raw);
        }
        self.first_bad_line(engine)
            .map(AppError::Query)
            .unwrap_or_else(|| friendly_error(raw))
    }

    fn first_bad_line(&self, engine: &Engine) -> Option<String> {
        let Detected {
            format,
            compression,
        } = self.detected;
        let mut opts = self.options.csv.clone();
        opts.ignore_errors = false;
        if opts.header.is_none() {
            opts.header = Some(true);
        }
        let (call, params) = csv::reader_call_with(
            "read_csv",
            &self.path_str(),
            format,
            compression,
            &opts,
            &[
                ("store_rejects", Param::Bool(true)),
                ("rejects_table", Param::Text("dl_rejects".into())),
                ("rejects_scan", Param::Text("dl_reject_scans".into())),
            ],
        );
        // Temp tables live only on this connection.
        let conn = engine.connection().ok()?;
        conn.execute(
            &format!("CREATE TEMP TABLE dl_probe AS SELECT * FROM {call} LIMIT 20480"),
            duckdb::params_from_iter(params.iter()),
        )
        .ok()?;
        let expected: i64 = conn
            .query_row("SELECT count(*) FROM (DESCRIBE dl_probe)", [], |r| r.get(0))
            .ok()?;
        let (line, kind, col): (i64, String, i64) = conn
            .query_row(
                "SELECT line, error_type::VARCHAR, column_idx FROM dl_rejects ORDER BY line LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .ok()?;
        let line = friendly::group_digits(&line.to_string());
        Some(match kind.as_str() {
            "TOO MANY COLUMNS" => format!(
                "Line {line} has {col} columns, expected {expected}. Try \"Ignore bad rows\" in Import settings."
            ),
            "MISSING COLUMNS" => format!(
                "Line {line} has {} columns, expected {expected}. Try \"Ignore bad rows\" in Import settings.",
                col - 1
            ),
            _ => format!(
                "Line {line} has a value that doesn't fit its column. Try \"Ignore bad rows\" in Import settings."
            ),
        })
    }

    /// Every line of a CSV/TSV file that doesn't fit its columns (too many
    /// or too few values, a value of the wrong type, a broken quote), read
    /// with the file's dialect and types: up to `limit` of them in file
    /// order, each with its line number, the reason and the line as written.
    pub fn bad_lines(&self, engine: &Engine, limit: usize) -> Result<BadLines> {
        if !self.is_csv() || self.files.len() != 1 {
            return Err(AppError::Query(
                "Bad lines are listed for one CSV or TSV file.".into(),
            ));
        }
        let started = std::time::Instant::now();
        let _reading = crate::filelock::lock_for_reading(&self.files[0])?;
        let Detected {
            format,
            compression,
        } = self.detected;
        let opts = self.options.csv.clone();
        let (call, params) = csv::reader_call_with(
            "read_csv",
            &self.path_str(),
            format,
            compression,
            &opts,
            &[
                ("store_rejects", Param::Bool(true)),
                ("rejects_table", Param::Text("dl_bad_lines".into())),
                ("rejects_scan", Param::Text("dl_bad_scans".into())),
            ],
        );
        // Temp tables live only on this connection. Every column is read
        // (a count alone wouldn't convert the values, so wouldn't find bad ones).
        let conn = engine.connection()?;
        let rows: i64 = conn.query_row(
            &format!("SELECT count(*), count(COLUMNS(*)) FROM {call}"),
            duckdb::params_from_iter(params.iter()),
            |r| r.get(0),
        )?;
        let total: i64 =
            conn.query_row("SELECT count(DISTINCT line) FROM dl_bad_lines", [], |r| {
                r.get(0)
            })?;
        let mut stmt = conn.prepare(
            // A line can have several problems: the number of values
            // first (it explains the rest), then quoting, then types.
            "SELECT line, arg_min(kind, rank), arg_min(column_name, rank), any_value(csv_line), \
             arg_min(error_message, rank) FROM (SELECT *, error_type::VARCHAR AS kind, \
             CASE error_type::VARCHAR WHEN 'TOO MANY COLUMNS' THEN 0 WHEN 'MISSING COLUMNS' THEN 1 \
             WHEN 'UNQUOTED VALUE' THEN 2 WHEN 'INVALID ENCODING' THEN 3 ELSE 4 END AS rank \
             FROM dl_bad_lines) GROUP BY line ORDER BY line LIMIT ?",
        )?;
        let lines = stmt
            .query_map([limit as i64], |r| {
                Ok(BadLine {
                    line: r.get::<_, i64>(0)? as u64,
                    reason: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    column: r.get::<_, Option<String>>(2)?,
                    text: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                    message: r.get::<_, Option<String>>(4)?.unwrap_or_default(),
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let _ = conn
            .execute_batch("DROP TABLE IF EXISTS dl_bad_lines; DROP TABLE IF EXISTS dl_bad_scans;");
        Ok(BadLines {
            total: total as u64,
            good_rows: rows as u64,
            lines,
            elapsed_ms: started.elapsed().as_millis() as u64,
        })
    }

    /// Runs DuckDB's CSV sniffer on the file (CSV/TSV only).
    pub fn sniff(&self, engine: &Engine) -> Result<Option<SniffedCsv>> {
        if !self.is_csv() {
            return Ok(None);
        }
        Ok(Some(self.sniff_raw(engine)?.0))
    }

    /// DuckDB's sniffer needs every sampled row to have the same number of
    /// columns; one bad row makes it fall back to a single text column. If
    /// that single column's name contains a common delimiter, use that
    /// delimiter explicitly so the real problem (a bad row) is reported and
    /// "Ignore bad rows" can fix it.
    pub fn resolve_dialect(mut self, engine: &Engine) -> Result<Source> {
        if self.is_remote() {
            // Opening a URL is what asks for httpfs.
            engine.enable_remote()?;
        }
        if database::is_database(self.detected.format) {
            self.db = Some(database::open(
                engine,
                &self.path,
                self.detected.format,
                &self.options.database,
            )?);
            return Ok(self);
        }
        if self.is_multi() {
            self = self.resolve_single_dialect(engine)?;
            self.same_header = self.is_csv() && multi::same_header(&self.files, &self.options.csv);
            // The file column needs a name no file uses (as read from the first).
            let mut first = self.clone();
            first.root = None;
            first.files.truncate(1);
            let names: Vec<String> = first.columns(engine)?.into_iter().map(|c| c.name).collect();
            self.file_column = ["filename", "source_file", "dataliq_file"]
                .into_iter()
                .find(|n| !names.iter().any(|c| c.eq_ignore_ascii_case(n)))
                .unwrap_or("dataliq_source_file")
                .to_string();
            return Ok(self);
        }
        self.resolve_single_dialect(engine)
    }

    fn resolve_single_dialect(mut self, engine: &Engine) -> Result<Source> {
        if !self.is_csv() || self.options.csv.delimiter.is_some() {
            return Ok(self);
        }
        let (_, columns, first) = self.sniff_raw(engine)?;
        if columns == 1 {
            let candidate = [",", ";", "\t", "|"]
                .into_iter()
                .filter(|d| first.contains(d))
                .max_by_key(|d| first.matches(d).count());
            if let Some(d) = candidate {
                self.options.csv.delimiter = Some(d.to_string());
            }
        }
        Ok(self)
    }

    /// Column names and DuckDB types, via `DESCRIBE`.
    pub fn columns(&self, engine: &Engine) -> Result<Vec<ColumnMeta>> {
        if self.is_excel() {
            return self.columns_uncached(engine);
        }
        COLUMNS.get_or_try(self.memo_key("columns"), || self.columns_uncached(engine))
    }

    fn columns_uncached(&self, engine: &Engine) -> Result<Vec<ColumnMeta>> {
        let (reader, params) = self.reader()?;
        let conn = engine.connection()?;
        let mut stmt = conn
            .prepare(&format!("DESCRIBE SELECT * FROM {reader}"))
            .map_err(|e| friendly_error(&e.to_string()))?;
        let rows = stmt
            .query_map(duckdb::params_from_iter(params.iter()), |r| {
                Ok(ColumnMeta {
                    name: r.get(0)?,
                    r#type: r.get(1)?,
                })
            })
            .map_err(|e| friendly_error(&e.to_string()))?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| friendly_error(&e.to_string()))
    }

    pub fn is_excel(&self) -> bool {
        matches!(self.detected.format, FileFormat::Xlsx | FileFormat::Xls)
    }

    /// Reads an Excel sheet (all of it, or the first `max_rows` data rows).
    pub fn load_excel(&self, max_rows: Option<usize>) -> Result<excel::Sheet> {
        excel::load(
            &self.path,
            &self.options.excel,
            self.detected.format == FileFormat::Xlsx,
            max_rows,
        )
    }

    /// Detects, sniffs and describes the file.
    pub fn inspect(&self, engine: &Engine) -> Result<SourceInfo> {
        INSPECTED.get_or_try(self.memo_key("inspect"), || self.inspect_uncached(engine))
    }

    fn inspect_uncached(&self, engine: &Engine) -> Result<SourceInfo> {
        let (sniffed, columns, excel, reader_sql) = if self.is_excel() {
            let sheet = self.load_excel(Some(1000))?;
            let columns = sheet
                .names
                .iter()
                .zip(&sheet.types)
                .map(|(n, t)| ColumnMeta {
                    name: n.clone(),
                    r#type: t.sql().to_string(),
                })
                .collect();
            let sql =
                excel::reader_sql(&self.path, self.detected.format == FileFormat::Xlsx, &sheet);
            (None, columns, Some(sheet.info), sql)
        } else {
            (
                self.sniff(engine)?,
                self.columns(engine)?,
                None,
                self.reader_display_sql()?,
            )
        };
        let files = self.root.as_ref().map(|root| FileList {
            names: self
                .files
                .iter()
                .take(MAX_LISTED_FILES)
                .map(|f| multi::relative(root, f))
                .collect(),
            count: self.files.len(),
            skipped: self.skipped,
            column: self.file_column.clone(),
        });
        let mut size_bytes = 0;
        if !self.is_remote() {
            for f in &self.files {
                size_bytes += std::fs::metadata(f)?.len();
            }
        }
        Ok(SourceInfo {
            file_name: self.display_name(),
            size_bytes,
            files,
            format: self.detected.format,
            compression: self.detected.compression,
            sniffed,
            excel,
            database: self.db.as_ref().map(database::Opened::info),
            columns,
            reader_sql,
            dataset: None,
            path: self.path.clone(),
            stamp: if self.is_remote() {
                None
            } else {
                self.stamp().ok()
            },
        })
    }

    /// The current version of what `path` names (a file, folder or
    /// pattern): None when it is gone or can't be read.
    pub fn current_stamp(path: &Path) -> Option<crate::cache::SourceStamp> {
        if crate::remote::is_url(path) {
            return None;
        }
        if path.is_file() {
            // Even emptied, it is still there (and changed).
            return crate::cache::SourceStamp::of(path).ok();
        }
        Source::new(path, OpenOptions::default()).ok()?.stamp().ok()
    }

    /// The file's name; for a pattern its last two parts (`logs/*.csv.gz`),
    /// for a folder its name.
    pub fn display_name(&self) -> String {
        if self.is_remote() {
            return crate::remote::url_name(&self.path.to_string_lossy());
        }
        let name = |p: &Path| {
            p.file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| p.to_string_lossy().into_owned())
        };
        if self.is_multi() && !self.path.is_dir() {
            let parent = self.path.parent().map(name).filter(|n| !n.is_empty());
            return match parent {
                Some(p) => format!("{p}/{}", name(&self.path)),
                None => name(&self.path),
            };
        }
        name(&self.path)
    }

    /// First `limit` rows read straight from the file, as Arrow IPC bytes.
    pub fn preview_ipc(&self, engine: &Engine, limit: usize, key: &RequestKey) -> Result<Vec<u8>> {
        if self.is_excel() {
            // Temp table on one connection, queried on that same connection.
            let sheet = self.load_excel(Some(limit))?;
            if sheet.names.is_empty() {
                // An empty sheet: no columns, no rows.
                return crate::engine::batches_to_ipc(&arrow::datatypes::Schema::empty(), &[]);
            }
            let conn = engine.connection()?;
            let never = std::sync::atomic::AtomicBool::new(false);
            excel::write_table(&conn, None, "dl_preview", &sheet, &never, &|_| {})?;
            return Engine::query_ipc_on(&conn, "SELECT * FROM temp.dl_preview", limit);
        }
        let (reader, params) = self.reader()?;
        let sql = format!("SELECT * FROM {reader} LIMIT {limit}");
        engine
            .query_ipc(&sql, &params, limit, key)
            .map_err(|e| match e {
                AppError::Query(m) => friendly_error(&m),
                other => other,
            })
    }
}

pub use crate::engine::sql::inline_params;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inlines_params_as_escaped_literals() {
        let sql = inline_params(
            "read_csv(?, header = ?, skip = ?)",
            &[
                Param::Text("/a/it's.csv".into()),
                Param::Bool(true),
                Param::Int(2),
            ],
        );
        assert_eq!(sql, "read_csv('/a/it''s.csv', header = true, skip = 2)");
    }
}
