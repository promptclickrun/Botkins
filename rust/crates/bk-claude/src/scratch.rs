//! The files and folders a run keeps (`mkdirSync`, `mkdtempSync`, `writeFileSync` with a mode, and
//! `removeLogs` in harness/claude.mjs). Only the person may read them: they hold prompts and secrets.

use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    time::Duration,
};

/// Makes a folder and the ones above it that are missing. A new folder is only the person's own (mode 0700 where it means something).
pub fn make_dir(path: &Path, private: bool) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    #[cfg(not(unix))]
    let _ = private;
    builder.create(path)
}

/// A new folder in `base` with a name that starts with `prefix`, like `mkdtemp`.
pub fn make_temp_dir(base: &Path, prefix: &str) -> io::Result<PathBuf> {
    const LETTERS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    for _ in 0..100 {
        let suffix: String = bk_base::random_bytes::<6>().iter().map(|byte| char::from(LETTERS[usize::from(*byte) % LETTERS.len()])).collect();
        let path = base.join(format!("{prefix}{suffix}"));
        let mut builder = fs::DirBuilder::new();
        bk_base::os::DirBuilderExt::mode(&mut builder, 0o700);
        match builder.create(&path) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            other => return other.map(|()| path),
        }
    }
    Err(io::Error::new(io::ErrorKind::AlreadyExists, "no unused folder name was found"))
}

/// Writes a file only the person can read.
pub fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)?.write_all(bytes)
}

/// Removes a folder with all in it. A run that was ended a moment ago can still be writing its log,
/// and a folder something is written into can't be removed: it is tried again a few times, shortly.
/// This never fails the caller, which is stopping.
pub fn remove_logs(folder: PathBuf) {
    remove_logs_after(folder, 5);
}

fn remove_logs_after(folder: PathBuf, tries: u32) {
    let mut result = Ok(());
    for _ in 0..3 {
        result = match fs::remove_dir_all(&folder) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            other => other,
        };
        if result.is_ok() {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    if result.is_err()
        && tries > 0
        && let Ok(handle) = tokio::runtime::Handle::try_current()
    {
        handle.spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            remove_logs_after(folder, tries - 1);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn what_a_run_keeps_is_only_the_persons() {
        use std::os::unix::fs::PermissionsExt;
        let base = tempfile::tempdir().unwrap();
        let nested = base.path().join("a").join("b");
        make_dir(&nested, true).unwrap();
        assert_eq!(fs::metadata(&nested).unwrap().permissions().mode() & 0o777, 0o700);
        make_dir(&nested, true).unwrap();
        let temp = make_temp_dir(&nested, "botkins-claude-").unwrap();
        assert!(temp.file_name().unwrap().to_string_lossy().starts_with("botkins-claude-"));
        assert_eq!(temp.file_name().unwrap().len(), "botkins-claude-".len() + 6);
        assert_eq!(fs::metadata(&temp).unwrap().permissions().mode() & 0o777, 0o700);
        let file = temp.join("system.md");
        write_private(&file, b"secret").unwrap();
        assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::read(&file).unwrap(), b"secret");
        write_private(&file, b"x").unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"x");
    }

    #[test]
    fn logs_go_with_everything_in_them() {
        let base = tempfile::tempdir().unwrap();
        let logs = make_temp_dir(base.path(), "botkins-claude-logs-").unwrap();
        fs::write(logs.join("1.log"), "x").unwrap();
        remove_logs(logs.clone());
        assert!(!logs.exists());
        remove_logs(logs);
    }
}
