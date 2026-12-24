//! Files kept whole or not at all: written beside the target, flushed, then renamed over it
//! (`atomic-write.mjs`), so a face or an image setting is never half written.

use std::{
    io::Write,
    path::{Path, PathBuf},
};

/// A file next to `file` for the bytes to wait in.
fn beside(file: &Path) -> PathBuf {
    let mut name = file.file_name().map(|name| name.to_os_string()).unwrap_or_default();
    name.push(format!(".{}.{}.tmp", std::process::id(), bk_base::uuid()));
    file.with_file_name(name)
}

/// Writes `data` to `file` in one step, readable by its owner only.
pub fn write_atomic(file: &Path, data: &[u8]) -> std::io::Result<()> {
    let temp = beside(file);
    let written = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut handle = options.open(&temp)?;
        handle.write_all(data)?;
        handle.sync_all()?;
        std::fs::rename(&temp, file)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    written
}

/// The folder, made when it isn't there, for its owner only.
pub fn private_folder(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    std::fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_is_replaced_whole_and_no_temporary_is_left() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.json");
        write_atomic(&file, b"one").unwrap();
        write_atomic(&file, b"two").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "two");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
