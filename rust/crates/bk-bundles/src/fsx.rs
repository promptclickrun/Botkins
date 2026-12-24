//! Small file helpers the bundle code shares: private folders and files, and names in the order
//! JavaScript's `localeCompare` gives them.

use std::{
    fs,
    path::{Path, PathBuf},
};

use bk_base::{Error, Result};
use bk_convert::text::locale_compare;

/// A system error from a file operation.
pub fn io(error: std::io::Error) -> Error {
    Error::system(error.to_string())
}

/// `mkdirSync(path, { recursive: true, mode: 0o700 })`.
pub fn mkdirs(path: &Path) -> Result<()> {
    fs::create_dir_all(path).map_err(io)?;
    chmod(path, 0o700);
    Ok(())
}

/// Sets the mode of a file or folder; a failure leaves the mode as it was.
pub fn chmod(path: &Path, mode: u32) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
    }
    #[cfg(not(unix))]
    let _ = (path, mode);
}

/// Writes a file of mode 0600 in one step: a temporary file beside it, then a rename.
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut temporary = path.as_os_str().to_owned();
    temporary.push(format!(".tmp.{}.{}", std::process::id(), bk_base::now_ms()));
    let temporary = PathBuf::from(temporary);
    fs::write(&temporary, bytes).map_err(io)?;
    chmod(&temporary, 0o600);
    bk_base::os::rename(&temporary, path).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        io(error)
    })
}

/// The entries of a folder in `localeCompare` order of their names; a folder that cannot be read has none.
pub fn sorted_entries(dir: &Path) -> Vec<fs::DirEntry> {
    let Ok(read) = fs::read_dir(dir) else { return Vec::new() };
    let mut entries: Vec<fs::DirEntry> = read.flatten().collect();
    entries.sort_by(|a, b| locale_compare(&a.file_name().to_string_lossy(), &b.file_name().to_string_lossy()));
    entries
}

/// Whether a path is a plain file, not a link.
pub fn is_plain_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file())
}

/// The path below `root` with `/` between the parts.
pub fn below(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let parts: Vec<String> = rel.components().map(|part| part.as_os_str().to_string_lossy().into_owned()).collect();
    Some(parts.join("/"))
}

/// Reads a file as UTF-8, the way Node does: bytes that are not text become U+FFFD.
pub fn read_text(path: &Path) -> Result<String> {
    Ok(String::from_utf8_lossy(&fs::read(path).map_err(io)?).into_owned())
}

/// The SHA-256 of a file and its size, read in pieces.
pub fn sha256_file(path: &Path) -> Result<(String, u64)> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut file = fs::File::open(path).map_err(io)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0u8; bk_convert::text::CHUNK_BYTES];
    let mut bytes = 0u64;
    loop {
        let read = file.read(&mut buffer).map_err(io)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
        bytes += read as u64;
    }
    Ok((bk_convert::text::hex(&hash.finalize()), bytes))
}

/// Copies a file beside its place and renames it in, so a reader never sees half of it.
pub fn copy_private(from: &Path, to: &Path) -> Result<()> {
    let mut temporary = to.as_os_str().to_owned();
    temporary.push(format!(".tmp.{}.{}", std::process::id(), bk_base::now_ms()));
    let temporary = PathBuf::from(temporary);
    fs::copy(from, &temporary).map_err(io)?;
    chmod(&temporary, 0o600);
    bk_base::os::rename(&temporary, to).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        io(error)
    })
}
