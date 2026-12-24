//! Small file helpers the stores share: atomic writes and permissions.

use std::fs::{self, File, OpenOptions};
use std::io::Write as _;
use std::path::Path;

use bk_base::{Result, time::now_ms};

/// Sets a file's or folder's permissions on systems that have them; a failure is not an error.
pub fn restrict(path: &Path, mode: u32) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
    }
}

/// Makes a folder (and its parents) that only its owner may enter.
pub fn private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path)?;
    restrict(path, 0o700);
    Ok(())
}

/// A name no other write of this process uses: `<path>.tmp.<pid>.<ms>.<6 hex>`.
pub fn temp_name(path: &Path) -> String {
    let random = bk_base::random_bytes::<3>();
    format!("{}.tmp.{}.{}.{:02x}{:02x}{:02x}", path.display(), std::process::id(), now_ms(), random[0], random[1], random[2])
}

/// `writeAtomicFile` of the frames: the content goes to a temp file (mode 0600), is flushed to disk and
/// renamed over `path`, so a reader sees the old file or the new one and never half of either.
pub fn write_atomic(path: &Path, content: &[u8]) -> Result<()> {
    let tmp = temp_name(path);
    let written = (|| -> std::io::Result<()> {
        let mut file = open_private(Path::new(&tmp))?;
        file.write_all(content)?;
        let _ = file.sync_all();
        drop(file);
        bk_base::os::rename(&tmp, path)
    })();
    if let Err(error) = written {
        let _ = fs::remove_file(&tmp);
        return Err(error.into());
    }
    Ok(())
}

fn open_private(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

/// The symbolic link check JavaScript's `lstatSync(path).isSymbolicLink()` makes; false for a missing path.
pub fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

/// `writeFileSync(path, content, { mode: 0o600 })`: written in place, with mode 0600 when it is created.
pub fn write_private(path: &Path, content: &[u8]) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(content)?;
    Ok(())
}
