//! Background import of a file into a cached DuckDB database, with progress,
//! cancellation and an integrity check for gzip input.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;

use crate::cache::{self, Cache, CacheMeta};
use crate::engine::raw::{Progress, RawConnection};
use crate::engine::sql::quote_ident;
use crate::engine::{Dataset, DatasetSource, Engine};
use crate::error::{AppError, Result};
use crate::sources::{Compression, FileFormat, Source, excel, friendly_error, integrity};

/// Progress report sent to the UI while an import runs.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProgress {
    pub job_id: String,
    /// 0–100 when DuckDB can estimate it (bytes read for CSV, incl. .gz).
    pub percent: Option<f64>,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportOutcome {
    pub dataset: Dataset,
    /// True when an existing cache entry was reused (no import ran).
    pub from_cache: bool,
    pub elapsed_ms: u64,
}

struct Job {
    conn: Arc<RawConnection>,
    cancelled: Arc<AtomicBool>,
}

/// Running imports, for cancellation.
#[derive(Default)]
pub struct Imports {
    jobs: Mutex<HashMap<String, Job>>,
}

impl Imports {
    pub fn cancel(&self, job_id: &str) -> bool {
        match self.jobs.lock().get(job_id) {
            Some(job) => {
                job.cancelled.store(true, Ordering::SeqCst);
                job.conn.interrupt();
                true
            }
            None => false,
        }
    }
}

/// Where the import writes: the persistent cache, or a temp file when
/// caching is disabled.
pub struct ImportTarget<'a> {
    pub cache: &'a Cache,
    /// Used instead of the cache dir when caching is off.
    pub temp_dir: PathBuf,
}

fn alias(key: &str) -> String {
    quote_ident(&format!("ds_{key}"))
}

fn sql_string(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// Attaches a finished database read-only and registers it as a dataset.
pub(crate) fn attach(
    engine: &Engine,
    key: &str,
    db: &std::path::Path,
    row_count: u64,
) -> Result<Dataset> {
    let alias = alias(key);
    engine.execute_batch(&format!(
        "ATTACH IF NOT EXISTS {} AS {alias} (READ_ONLY)",
        sql_string(&db.to_string_lossy())
    ))?;
    let dataset = Dataset {
        id: key.to_string(),
        source: DatasetSource::Table(format!("{alias}.main.data")),
        row_count,
        cached: true,
    };
    engine.datasets.insert(dataset.clone());
    Ok(dataset)
}

/// Attaches cache entry `key` and checks it holds its rows. A damaged
/// entry (unreadable file, wrong row count) is detached and deleted:
/// None, and the caller imports the file again.
pub(crate) fn attach_cached(
    engine: &Engine,
    cache: &Cache,
    key: &str,
    row_count: u64,
) -> Option<Dataset> {
    let check = || -> Result<Dataset> {
        let ds = attach(engine, key, &cache.db_path(key), row_count)?;
        // Kept in the file's metadata: no scan.
        let rows: i64 = engine.connection()?.query_row(
            &format!("SELECT count(*) FROM {}.main.data", alias(key)),
            [],
            |r| r.get(0),
        )?;
        if rows as u64 != row_count {
            return Err(AppError::Internal(format!(
                "{rows} rows instead of {row_count}"
            )));
        }
        Ok(ds)
    };
    match check() {
        Ok(ds) => Some(ds),
        Err(e) => {
            tracing::warn!("cache entry {key} is damaged ({e}); importing again");
            engine.datasets.remove(key);
            let _ = engine.execute_batch(&format!("DETACH DATABASE IF EXISTS {}", alias(key)));
            cache.remove(key);
            None
        }
    }
}

/// Closes a dataset: removes it from the registry and detaches its database.
pub fn close_dataset(engine: &Engine, id: &str) -> Result<()> {
    // Stop a view that is still being written in the background.
    engine.cancel(&crate::view::materialize_request_id(id));
    if let Some(ds) = engine.datasets.remove(id) {
        match ds.source {
            DatasetSource::Table(_) => {
                engine.execute_batch(&format!("DETACH DATABASE IF EXISTS {}", alias(id)))?;
            }
            DatasetSource::Materialized { table } => {
                engine.execute_batch(&format!("DROP TABLE IF EXISTS {table}"))?;
            }
            DatasetSource::Sorting {
                head,
                tail,
                ordered,
                ..
            } => {
                engine.execute_batch(&format!("DROP TABLE IF EXISTS {head}"))?;
                for table in tail.iter().chain(&ordered) {
                    engine.execute_batch(&format!("DROP TABLE IF EXISTS {table}"))?;
                }
            }
            DatasetSource::Query { .. } | DatasetSource::Parquet { .. } => {}
        }
    }
    Ok(())
}

/// Margin kept free on the cache disk.
const DISK_MARGIN: u64 = 1 << 30;

/// Conservative on-disk size of the imported database. DuckDB's columnar
/// compression typically stores CSV in ~20% of its text size (measured: 5 GB
/// CSV -> 0.96 GB; 100 MB .csv.gz -> 40 MB), so these leave room to spare.
fn estimate_db_bytes(source: &Source, file_size: u64) -> u64 {
    match source.detected.compression {
        Compression::Gzip | Compression::Zstd | Compression::Mixed => {
            file_size.saturating_mul(3) / 2
        }
        Compression::None => file_size / 2,
    }
}

/// Imports `source` (or reuses the cache) and returns a pageable dataset.
/// Blocking; run on a worker thread. `on_progress` is called ~4×/second.
pub fn import(
    engine: &Engine,
    imports: &Imports,
    target: &ImportTarget<'_>,
    source: &Source,
    job_id: &str,
    on_progress: &(dyn Fn(ImportProgress) + Sync),
) -> Result<ImportOutcome> {
    match import_once(engine, imports, target, source, job_id, on_progress) {
        // A folder read with its first file's types: a later file's values
        // didn't fit them. Read again with every file sniffed.
        Err(AppError::Query(e)) if source.same_header => {
            tracing::info!("folder import falls back to sniffing every file: {e}");
            import_once(
                engine,
                imports,
                target,
                &source.sniffing_every_file(),
                job_id,
                on_progress,
            )
        }
        other => other,
    }
}

fn import_once(
    engine: &Engine,
    imports: &Imports,
    target: &ImportTarget<'_>,
    source: &Source,
    job_id: &str,
    on_progress: &(dyn Fn(ImportProgress) + Sync),
) -> Result<ImportOutcome> {
    // Keeps `release_memory` away while the import runs.
    let _busy = engine.busy();
    let started = Instant::now();
    let stamp = source.stamp()?;
    let key = cache::cache_key(&stamp, &source.options);
    let cache = target.cache;
    // Files on the web may change without notice: imported for this session only.
    let caching = cache.enabled() && !source.is_remote();

    // Already open in this session.
    if let Ok(ds) = engine.datasets.get(&key) {
        return Ok(ImportOutcome {
            dataset: ds,
            from_cache: true,
            elapsed_ms: 0,
        });
    }
    // Reopen an unchanged file: attach the cached database (a damaged one
    // is deleted and the file imported again).
    if caching
        && let Some(meta) = cache.lookup(&key)
        && let Some(ds) = attach_cached(engine, cache, &key, meta.row_count)
    {
        cache.touch(&key);
        return Ok(ImportOutcome {
            dataset: ds,
            from_cache: true,
            elapsed_ms: started.elapsed().as_millis() as u64,
        });
    }

    // The file is locked for reading while it is imported, so another app
    // can't change it half-way (and one that is writing it is named).
    let _reading = match source.files.as_slice() {
        [file] if !source.is_remote() && source.db.is_none() => {
            crate::filelock::lock_for_reading(file)?
        }
        _ => None,
    };

    let dir = if caching {
        cache.dir().to_path_buf()
    } else {
        target.temp_dir.clone()
    };
    std::fs::create_dir_all(&dir)?;
    let needed = estimate_db_bytes(source, stamp.size);
    if let Some(free) = cache::available_space(&dir)
        && free < needed.saturating_add(DISK_MARGIN)
    {
        return Err(AppError::LowDisk {
            needed,
            available: free,
        });
    }

    let partial = dir.join(format!("{key}.duckdb.partial"));
    let final_path = dir.join(format!("{key}.duckdb"));
    let discard = || {
        let _ = std::fs::remove_file(&partial);
        let _ = std::fs::remove_file(partial.with_extension("partial.wal"));
    };
    discard();
    let staging = quote_ident(&format!("import_{key}"));
    engine.execute_batch(&format!(
        "ATTACH {} AS {staging}",
        sql_string(&partial.to_string_lossy())
    ))?;

    let conn = Arc::new(engine.raw_connection()?);
    let cancelled = Arc::new(AtomicBool::new(false));
    imports.jobs.lock().insert(
        job_id.to_string(),
        Job {
            conn: Arc::clone(&conn),
            cancelled: Arc::clone(&cancelled),
        },
    );
    let corrupt = AtomicBool::new(false);
    let done = AtomicBool::new(false);

    let is_excel = source.is_excel();
    let report = |percent: Option<f64>| {
        on_progress(ImportProgress {
            job_id: job_id.to_string(),
            percent,
            elapsed_ms: started.elapsed().as_millis() as u64,
        })
    };
    // Gzip files to check for damage while they are read.
    let gzipped: Vec<&std::path::Path> = match source.detected.compression {
        // httpfs reads remote files; they can't be checked here.
        _ if source.is_remote() => Vec::new(),
        Compression::Gzip => source.files.iter().map(|f| f.as_path()).collect(),
        // A folder of some compressed files: check the gzip ones.
        Compression::Mixed => source
            .files
            .iter()
            .filter(|f| {
                crate::sources::detect::detect(f).is_ok_and(|d| d.compression == Compression::Gzip)
            })
            .map(|f| f.as_path())
            .collect(),
        _ => Vec::new(),
    };
    let result: Result<u64> = std::thread::scope(|scope| {
        // Progress reporter for DuckDB readers (Excel reports per batch of rows).
        // Parked rather than sleeping, so it exits as soon as the import ends.
        let reporter = scope.spawn(|| {
            if is_excel {
                return;
            }
            loop {
                std::thread::park_timeout(Duration::from_millis(250));
                if done.load(Ordering::SeqCst) {
                    break;
                }
                let Progress { percent, .. } = conn.progress();
                report(percent);
            }
        });
        // Gzip integrity check, on another core, alongside DuckDB.
        let checker = (!gzipped.is_empty()).then(|| {
            scope.spawn(|| {
                for f in &gzipped {
                    if integrity::verify_gzip(f, &done).is_err() {
                        corrupt.store(true, Ordering::SeqCst);
                        conn.interrupt();
                        return;
                    }
                }
            })
        });

        let run = || -> Result<u64> {
            if is_excel {
                let sheet = source.load_excel(None)?;
                let conn = engine.connection()?;
                let staging_name = format!("import_{key}");
                return excel::write_table(
                    &conn,
                    Some(&staging_name),
                    "data",
                    &sheet,
                    &cancelled,
                    &|p| report(Some(p)),
                );
            }
            conn.execute("SET enable_progress_bar = true", &[])?;
            conn.execute("SET enable_progress_bar_print = false", &[])?;
            let (reader, params) = source.reader()?;
            // An interrupt only stops a running statement, so a cancel that
            // arrived before this point must be checked by hand.
            if cancelled.load(Ordering::SeqCst) {
                return Err(AppError::Cancelled);
            }
            conn.execute(
                &format!("CREATE TABLE {staging}.main.data AS SELECT * FROM {reader}"),
                &params,
            )
            .map_err(|e| match e {
                AppError::Query(m) => friendly_error(&m),
                other => other,
            })?;
            // The table must be complete: wait for the integrity check.
            if let Some(c) = checker
                && c.join().is_err()
            {
                // A bug in the check, not in the file: say so in the log
                // rather than calling a good file damaged.
                tracing::error!("the gzip integrity check stopped unexpectedly");
            }
            if corrupt.load(Ordering::SeqCst) {
                return Err(AppError::Query(
                    "This compressed file looks damaged or incomplete, so it can't be fully read."
                        .into(),
                ));
            }
            let conn = engine.connection()?;
            let rows: i64 = conn.query_row(
                &format!("SELECT count(*) FROM {staging}.main.data"),
                [],
                |r| r.get(0),
            )?;
            Ok(rows as u64)
        };
        let r = run();
        done.store(true, Ordering::SeqCst);
        reporter.thread().unpark();
        r
    });
    imports.jobs.lock().remove(job_id);
    let _ = engine.execute_batch(&format!("DETACH DATABASE IF EXISTS {staging}"));

    // A cancel that raced with the end of the import still wins: the user
    // asked for it, and nothing has been committed to the cache yet.
    let result = match result {
        Ok(_) if cancelled.load(Ordering::SeqCst) => Err(AppError::Cancelled),
        other => other,
    };
    let rows = match result {
        Ok(rows) => rows,
        Err(e) => {
            discard();
            if corrupt.load(Ordering::SeqCst) {
                return Err(AppError::Query(
                    "This compressed file looks damaged or incomplete, so it can't be fully read."
                        .into(),
                ));
            }
            if cancelled.load(Ordering::SeqCst) {
                return Err(AppError::Cancelled);
            }
            return Err(e);
        }
    };

    if caching {
        // What a reopen shows without reading the file again (the sniff and
        // columns are remembered from opening it, so this costs nothing).
        let info = source
            .inspect(engine)
            .ok()
            .and_then(|i| serde_json::to_value(i).ok());
        let fingerprint = (!source.is_multi())
            .then(|| cache::fingerprint(&stamp.path))
            .flatten();
        let meta = CacheMeta {
            key: key.clone(),
            source: stamp,
            row_count: rows,
            created_ms: cache::now_ms(),
            last_used_ms: cache::now_ms(),
            info,
            fingerprint,
        };
        cache.commit(&meta)?;
    } else {
        std::fs::rename(&partial, &final_path)?;
    }
    let ds = attach(engine, &key, &final_path, rows)?;
    if caching {
        cache.cleanup(&engine.datasets.ids());
    }
    Ok(ImportOutcome {
        dataset: ds,
        from_cache: false,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// Reads the file directly, without importing (e.g. when disk space is low).
pub fn open_direct(engine: &Engine, source: &Source) -> Result<Dataset> {
    let stamp = source.stamp()?;
    let key = format!("direct-{}", cache::cache_key(&stamp, &source.options));
    let (sql, params) = source.reader()?;
    let conn = engine.connection()?;
    let rows: i64 = conn
        .query_row(
            &format!("SELECT count(*) FROM {sql}"),
            duckdb::params_from_iter(params.iter()),
            |r| r.get(0),
        )
        .map_err(|e| friendly_error(&e.to_string()))?;
    let ds = Dataset {
        id: key,
        source: DatasetSource::Query { sql, params },
        row_count: rows as u64,
        cached: false,
    };
    engine.datasets.insert(ds.clone());
    Ok(ds)
}

/// Opens a Parquet file as a dataset without importing. The row count comes
/// from the file metadata, so this is instant even for 50M rows.
/// A dataset that reads the file through its reader on every query (no
/// cache, no import): for one pass over a file, e.g. `dataliq run`.
pub fn open_query(engine: &Engine, source: &Source) -> Result<Dataset> {
    if source.detected.format == FileFormat::Parquet && !source.is_multi() {
        return open_in_place(engine, source);
    }
    if source.is_excel() {
        return Err(AppError::Query(
            "Excel files are read in the app; save the sheet as CSV or Parquet first.".into(),
        ));
    }
    let (sql, params) = source.reader()?;
    let rows: i64 = engine
        .connection()?
        .query_row(
            &format!("SELECT count(*) FROM {sql}"),
            duckdb::params_from_iter(params.iter()),
            |r| r.get(0),
        )
        .map_err(|e| friendly_error(&e.to_string()))?;
    let ds = Dataset {
        id: format!("q-{}", cache::cache_key(&source.stamp()?, &source.options)),
        source: DatasetSource::Query { sql, params },
        row_count: rows as u64,
        cached: false,
    };
    engine.datasets.insert(ds.clone());
    Ok(ds)
}

pub fn open_in_place(engine: &Engine, source: &Source) -> Result<Dataset> {
    let stamp = source.stamp()?;
    let key = format!("pq-{}", cache::cache_key(&stamp, &source.options));
    if let Ok(ds) = engine.datasets.get(&key) {
        return Ok(ds);
    }
    if source.is_multi() || source.detected.format == FileFormat::Duckdb {
        // Several files, or a DuckDB table: paged through their reader.
        let (sql, params) = source.reader()?;
        let rows: i64 = engine
            .connection()?
            .query_row(
                &format!("SELECT count(*) FROM {sql}"),
                duckdb::params_from_iter(params.iter()),
                |r| r.get(0),
            )
            .map_err(|e| friendly_error(&e.to_string()))?;
        let ds = Dataset {
            id: key,
            source: DatasetSource::Query { sql, params },
            row_count: rows as u64,
            cached: false,
        };
        engine.datasets.insert(ds.clone());
        return Ok(ds);
    }
    let path = source.path.to_string_lossy().into_owned();
    let conn = engine.connection()?;
    let rows: i64 = conn
        .query_row("SELECT count(*) FROM read_parquet(?)", [&path], |r| {
            r.get(0)
        })
        .map_err(|e| friendly_error(&e.to_string()))?;
    // `file_row_number` paging needs the name to be free.
    let clash: i64 = conn
        .query_row(
            "SELECT count(*) FROM (DESCRIBE SELECT * FROM read_parquet(?)) \
             WHERE column_name = 'file_row_number'",
            [&path],
            |r| r.get(0),
        )
        .map_err(|e| friendly_error(&e.to_string()))?;
    let dataset_source = if clash == 0 {
        DatasetSource::Parquet { path }
    } else {
        let (sql, params) = source.reader()?;
        DatasetSource::Query { sql, params }
    };
    let ds = Dataset {
        id: key,
        source: dataset_source,
        row_count: rows as u64,
        cached: false,
    };
    engine.datasets.insert(ds.clone());
    Ok(ds)
}
