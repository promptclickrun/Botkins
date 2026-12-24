//! Removing the daily logs that are past their retention. No staged file can say "this file is gone", so this
//! is the one removal that happens before staging; it never touches a path outside the data folder or a link.

use std::{fs, path::Path};

use bk_memory::files::is_safe_path;

/// Removes each file that is inside the data folder with no link on the way. A file that cannot be removed stays.
pub fn remove_expired(files: &[std::path::PathBuf], dir: &Path) -> usize {
    files.iter().filter(|file| is_safe_path(dir, file, false) && fs::remove_file(file).is_ok()).count()
}
