//! Files other apps are using. DataLiq never writes to a file it opened
//! (edited data is always saved as a new file), and it doesn't write over a
//! file another app holds open, or read one another app is writing:
//!
//! - **Writing** a file that already exists: it is locked for DataLiq alone
//!   while the new one is written next to it, then replaced in one step. If
//!   another app has it open (Excel, LibreOffice, or any app holding a lock
//!   on it), DataLiq refuses and says which app, when it can tell.
//! - **Reading** a file (importing it, exporting from it): it is locked for
//!   reading, so it can't change half-way. If another app is writing it,
//!   DataLiq says so instead of reading half a file.
//!
//! On Windows these locks are enforced for every app (sharing modes and
//! `LockFileEx`). On macOS and Linux file locks are advisory: apps that
//! check locks wait, others don't; the lock files that office apps leave
//! next to a document they have open are checked everywhere.

use std::fs::{File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};

use crate::error::{AppError, Result};

/// A lock DataLiq holds on a file; dropping it lets the file go.
#[derive(Debug)]
pub struct Held {
    _file: File,
}

/// The file's name, for messages.
fn name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| path.display().to_string())
}

/// The lock files office apps keep next to a document they have open:
/// Microsoft Office's owner file (`~$name`, or `~$` over the first two
/// letters of a long name) and LibreOffice's `.~lock.name#`.
fn lock_files(path: &Path) -> Vec<(PathBuf, &'static str)> {
    let Some(file) = path.file_name().map(|n| n.to_string_lossy().to_string()) else {
        return Vec::new();
    };
    let dir = path.parent().unwrap_or_else(|| Path::new(""));
    let mut out = vec![
        (dir.join(format!("~${file}")), "Microsoft Office"),
        (dir.join(format!(".~lock.{file}#")), "LibreOffice"),
    ];
    let rest: String = file.chars().skip(2).collect();
    if !rest.is_empty() {
        out.push((dir.join(format!("~${rest}")), "Microsoft Office"));
    }
    out
}

/// The office app that has `path` open, by its lock file, if any.
pub fn office_app(path: &Path) -> Option<&'static str> {
    lock_files(path)
        .into_iter()
        .find(|(lock, _)| lock.is_file())
        .map(|(_, app)| app)
}

/// "is open in Microsoft Office" / "is open in another app".
fn open_in(path: &Path) -> String {
    match office_app(path) {
        Some(app) => format!("is open in {app}"),
        None => "is open in another app".into(),
    }
}

fn is_sharing_violation(e: &std::io::Error) -> bool {
    // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION (Windows).
    cfg!(windows) && matches!(e.raw_os_error(), Some(32) | Some(33))
}

/// Opens `path` for a lock: on Windows sharing only `share` with other apps
/// (1 = reading, 0 = nothing).
fn open(path: &Path, write: bool, share: u32) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true).write(write);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.share_mode(share);
    }
    #[cfg(not(windows))]
    let _ = share;
    opts.open(path)
}

/// Locks `path` while DataLiq reads it: other apps can still read it, but
/// not change it. Fails, saying so, when another app is writing it. A file
/// that can't be opened at all gives `None` (reading it then reports why).
pub fn lock_for_reading(path: &Path) -> Result<Option<Held>> {
    let file = match open(path, false, 1) {
        Ok(f) => f,
        Err(e) if is_sharing_violation(&e) => {
            return Err(busy_reading(path));
        }
        Err(_) => return Ok(None),
    };
    match file.try_lock_shared() {
        Ok(()) => Ok(Some(Held { _file: file })),
        Err(TryLockError::WouldBlock) => Err(busy_reading(path)),
        // Locks aren't supported there (some network drives): read anyway.
        Err(TryLockError::Error(_)) => Ok(Some(Held { _file: file })),
    }
}

fn busy_reading(path: &Path) -> AppError {
    AppError::Query(format!(
        "\u{201c}{}\u{201d} {} that is changing it. Save and close it there, then try again.",
        name(path),
        open_in(path)
    ))
}

/// Locks `path`, a file about to be replaced by a new one, for DataLiq
/// alone while the new file is written. Nothing to lock when it doesn't
/// exist yet. Fails, saying which app, when another app has it open.
pub fn lock_for_writing(path: &Path) -> Result<Option<Held>> {
    if !path.is_file() {
        return Ok(None);
    }
    let busy = || {
        AppError::Query(format!(
            "\u{201c}{}\u{201d} {}. Close it there, or save under another name.",
            name(path),
            open_in(path)
        ))
    };
    if office_app(path).is_some() {
        return Err(busy());
    }
    let file = match open(path, true, 0) {
        Ok(f) => f,
        Err(e) if is_sharing_violation(&e) => return Err(busy()),
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(AppError::Query(format!(
                "\u{201c}{}\u{201d} can't be written over: it is read-only, or you don't have \
                 permission. Save under another name.",
                name(path)
            )));
        }
        Err(e) => return Err(e.into()),
    };
    match file.try_lock() {
        Ok(()) => Ok(Some(Held { _file: file })),
        Err(TryLockError::WouldBlock) => Err(busy()),
        Err(TryLockError::Error(_)) => Ok(Some(Held { _file: file })),
    }
}

/// The same file, however it is written (`a/../b.csv`, a link, other case
/// on Windows and macOS): compared by its real path, or its folder's for a
/// file that doesn't exist yet.
pub fn same_file(a: &Path, b: &Path) -> bool {
    fn real(p: &Path) -> Option<PathBuf> {
        if let Ok(r) = p.canonicalize() {
            return Some(r);
        }
        let dir = p.parent().filter(|d| !d.as_os_str().is_empty())?;
        Some(dir.canonicalize().ok()?.join(p.file_name()?))
    }
    match (real(a), real(b)) {
        (Some(x), Some(y)) => {
            if cfg!(any(windows, target_os = "macos")) {
                x.to_string_lossy().to_lowercase() == y.to_string_lossy().to_lowercase()
            } else {
                x == y
            }
        }
        _ => a == b,
    }
}

/// Refuses to write `target` when it is one of the files open in DataLiq
/// (`opened`): edited and cleaned data is saved as a new file.
pub fn refuse_opened(target: &Path, opened: &[PathBuf]) -> Result<()> {
    if opened.iter().any(|o| same_file(target, o)) {
        return Err(AppError::Query(format!(
            "\u{201c}{}\u{201d} is open in DataLiq. DataLiq never changes the files it opens: \
             save under a new name.",
            name(target)
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn office_lock_files_tell_the_app() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("orders.xlsx");
        std::fs::write(&file, b"x").unwrap();
        assert_eq!(office_app(&file), None);
        assert!(lock_for_writing(&file).is_ok());

        std::fs::write(dir.path().join("~$orders.xlsx"), b"owner").unwrap();
        assert_eq!(office_app(&file), Some("Microsoft Office"));
        let err = lock_for_writing(&file).unwrap_err().to_string();
        assert!(err.contains("is open in Microsoft Office"), "{err}");

        let csv = dir.path().join("people.csv");
        std::fs::write(&csv, b"a\n1\n").unwrap();
        std::fs::write(dir.path().join(".~lock.people.csv#"), b"x").unwrap();
        assert_eq!(office_app(&csv), Some("LibreOffice"));
        // Long names: Office replaces the first two letters.
        let long = dir.path().join("quarterly.docx");
        std::fs::write(dir.path().join("~$arterly.docx"), b"x").unwrap();
        assert_eq!(office_app(&long), Some("Microsoft Office"));
    }

    #[test]
    fn a_file_locked_by_another_holder_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("data.csv");
        std::fs::write(&file, b"a\n1\n").unwrap();
        // Another holder writing it: reading and writing over it wait.
        let other = File::options().read(true).write(true).open(&file).unwrap();
        other.lock().unwrap();
        assert!(
            lock_for_reading(&file)
                .unwrap_err()
                .to_string()
                .contains("that is changing it")
        );
        assert!(
            lock_for_writing(&file)
                .unwrap_err()
                .to_string()
                .contains("is open in another app")
        );
        // Closed there. (Unlocking isn't enough on Windows: a file open for
        // writing in another app counts as being changed.)
        drop(other);
        // Readers share: two can read at once, a writer can't.
        let a = lock_for_reading(&file).unwrap();
        assert!(lock_for_reading(&file).unwrap().is_some());
        assert!(lock_for_writing(&file).is_err());
        drop(a);
        // Nothing to lock for a new file; one that can't be opened is read normally.
        assert!(
            lock_for_writing(&dir.path().join("new.csv"))
                .unwrap()
                .is_none()
        );
        assert!(
            lock_for_reading(&dir.path().join("gone.csv"))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn the_opened_file_is_never_written_over() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("people.csv");
        std::fs::write(&file, b"a\n").unwrap();
        let other = dir.path().join("sub").join("..").join("people.csv");
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        assert!(same_file(&file, &other));
        assert!(refuse_opened(&other, std::slice::from_ref(&file)).is_err());
        assert!(refuse_opened(&dir.path().join("people-edited.csv"), &[file]).is_ok());
    }
}
