//! Durable atomic file writes (`desktop/desktop/atomic-write.mjs`).
//!
//! The data goes to a unique temporary file next to the target, is flushed to the disk, and then
//! replaces the target in one rename. On Windows a rename can fail for a moment while a virus scanner
//! or the search indexer holds the target open, so it is retried briefly.

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::Path,
    thread,
    time::Duration,
};

const RETRY_DELAYS_MS: [u64; 5] = [5, 10, 20, 40, 80];

/// Writes `data` to `file` atomically.
pub fn write_atomic(file: &Path, data: &[u8]) -> io::Result<()> {
    write_atomic_with(file, data, &|from, to| fs::rename(from, to), &|ms| thread::sleep(Duration::from_millis(ms)))
}

/// [`write_atomic`] with the rename and the wait given, for tests.
pub fn write_atomic_with(file: &Path, data: &[u8], rename: &dyn Fn(&Path, &Path) -> io::Result<()>, sleep: &dyn Fn(u64)) -> io::Result<()> {
    let mut name = file.as_os_str().to_owned();
    name.push(format!(".{}.{}.tmp", std::process::id(), bk_base::uuid()));
    let temp = Path::new(&name);
    let result = (|| {
        let mut out = create_private(temp)?;
        out.write_all(data)?;
        out.sync_all()?;
        drop(out);
        let mut delays = RETRY_DELAYS_MS.iter();
        loop {
            match rename(temp, file) {
                Ok(()) => return Ok(()),
                Err(error)
                    if bk_base::os::held(&error)
                        && let Some(delay) = delays.next() =>
                {
                    sleep(*delay)
                }
                Err(error) => return Err(error),
            }
        }
    })();
    if result.is_err() {
        // The first error is the one to report.
        let _ = fs::remove_file(temp);
    }
    result
}

/// A new file only this user can read, `wx` mode 0600.
fn create_private(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

/// The bytes of a regular file. A symbolic link or anything else is not read through.
fn read_existing(file: &Path) -> Option<Vec<u8>> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let mut opened = options.open(file).ok()?;
    if !opened.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    opened.read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

/// Writes `data` to `file` atomically unless the file already holds exactly these bytes. Returns
/// whether it wrote. A symbolic link at `file` counts as changed and is replaced.
pub fn write_if_changed(file: &Path, data: &[u8]) -> io::Result<bool> {
    if read_existing(file).is_some_and(|existing| existing == data) {
        return Ok(false);
    }
    write_atomic(file, data)?;
    Ok(true)
}
