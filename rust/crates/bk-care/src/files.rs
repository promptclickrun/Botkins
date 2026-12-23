//! Small file helpers shared by the parts that keep their state on disk.

use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
};

use bk_base::Result;

/// A folder only this user may open.
pub fn private_dir(path: &Path) -> std::io::Result<()> {
    let existed = path.is_dir();
    fs::create_dir_all(path)?;
    // Only a folder made now is closed: a folder that was there is the person's to have set up.
    if !existed {
        let _ = bk_base::os::chmod(path, 0o700);
    }
    Ok(())
}

/// Writes the bytes to a unique temporary file beside `file`, flushes it, and replaces `file` in
/// one rename, so a reader (or a crash) never sees half of it. The file is private to this user.
pub fn write_atomic(file: &Path, data: &[u8]) -> Result<()> {
    let name = file.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let temp = file.with_file_name(format!("{name}.{}.{}.tmp", std::process::id(), bk_base::uuid()));
    let written = (|| -> std::io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut handle = options.open(&temp)?;
        handle.write_all(data)?;
        handle.sync_all()?;
        drop(handle);
        bk_base::os::rename(&temp, file)
    })();
    if let Err(error) = written {
        let _ = fs::remove_file(&temp);
        return Err(error.into());
    }
    Ok(())
}
