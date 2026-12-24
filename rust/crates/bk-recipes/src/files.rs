//! Files this crate keeps: each is written whole and replaced in one step, so a stop in the middle
//! never leaves half a file (`atomic-write.mjs` and the library's own `atomicWriteFile`).

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

use bk_base::Result;

/// A temporary name beside `file`, unique to this write.
fn beside(file: &Path) -> PathBuf {
    let mut name = file.as_os_str().to_owned();
    name.push(format!(".{}.{}.tmp", std::process::id(), &bk_base::uuid()[..8]));
    PathBuf::from(name)
}

/// Writes `data` to `file`, with its folder made if need be, to a temporary file first and then
/// renamed over it. `private` writes it for the person alone and flushes it to the disk first.
pub(crate) fn write_atomic(file: &Path, data: &[u8], private: bool) -> Result<()> {
    if let Some(parent) = file.parent() {
        if private { make_private_dir(parent)? } else { fs::create_dir_all(parent)? }
    }
    let temp = beside(file);
    let written = (|| -> std::io::Result<()> {
        let mut handle = open_new(&temp, private)?;
        handle.write_all(data)?;
        if private {
            handle.sync_all()?;
        }
        drop(handle);
        fs::rename(&temp, file)
    })();
    if let Err(error) = written {
        let _ = fs::remove_file(&temp);
        return Err(error.into());
    }
    Ok(())
}

/// A folder with its parents; the ones it makes are only the person's.
pub(crate) fn make_private_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

#[cfg(unix)]
fn open_new(path: &Path, private: bool) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    if private {
        options.mode(0o600);
    }
    options.open(path)
}

#[cfg(not(unix))]
fn open_new(path: &Path, _private: bool) -> std::io::Result<fs::File> {
    fs::OpenOptions::new().write(true).create_new(true).open(path)
}

/// A file's text as the host reads it (`readFileSync(path, "utf8")`): bytes that aren't UTF-8 become
/// U+FFFD.
pub(crate) fn read_text(path: &Path) -> std::io::Result<String> {
    Ok(String::from_utf8_lossy(&fs::read(path)?).into_owned())
}
