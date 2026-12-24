//! Files this crate keeps, written whole and replaced in one step so a stop in the middle never
//! leaves half of one (`atomic-write.mjs`), and read the way the JavaScript host reads them.

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

use bk_base::{Result, Value};

/// Writes `data` to `file`: to a temporary file beside it first (`<file>.<pid>.<uuid>.tmp`, only the
/// person's), flushed to the disk, then renamed over it.
pub fn write_atomic(file: &Path, data: &[u8]) -> Result<()> {
    let mut name = file.as_os_str().to_owned();
    name.push(format!(".{}.{}.tmp", std::process::id(), bk_base::uuid()));
    let temp = PathBuf::from(name);
    let written = (|| -> std::io::Result<()> {
        let mut handle = open_private(&temp)?;
        handle.write_all(data)?;
        handle.sync_all()?;
        drop(handle);
        fs::rename(&temp, file)
    })();
    if let Err(error) = written {
        let _ = fs::remove_file(&temp);
        return Err(error.into());
    }
    Ok(())
}

#[cfg(unix)]
fn open_private(path: &Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)
}

#[cfg(not(unix))]
fn open_private(path: &Path) -> std::io::Result<fs::File> {
    fs::OpenOptions::new().write(true).create_new(true).open(path)
}

/// Makes a folder, with its parents; the ones it makes are only the person's.
pub fn private_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

/// A JSON file, or nothing when it isn't there or isn't JSON.
pub fn read_json(file: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(file).ok()?).ok()
}

/// A text file, or nothing when it can't be read. Invalid UTF-8 is replaced, as Node reads it.
pub fn read_text(file: &Path) -> Option<String> {
    fs::read(file).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}
