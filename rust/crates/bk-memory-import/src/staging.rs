//! Where an uploaded archive waits until it is read: `memory-imports/uploads/<uuid>.zip` in the data folder. Follows
//! `isSafeNoSymlinkPath`, `sweepUuidUploads`, `ensureUploadsDirSafe` and the file part of `writeUploadChunk` in `memory-import.mjs`.
//!
//! The folder is the person's own data, so nothing here follows a link: every part of a path is looked at with `lstat`, a file is
//! opened with `O_NOFOLLOW`, and only a regular file whose name is a UUID with `.zip` is ever removed. Nothing is deleted recursively.

use std::{
    collections::HashSet,
    fs::{self, DirBuilder, OpenOptions},
    io::Write as _,
    path::{Component, Path, PathBuf},
    sync::LazyLock,
};

use bk_base::{
    Error, Result,
    os::{DirBuilderExt as _, OpenOptionsExt as _},
};
use regex::Regex;

static UUID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?i-u:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$").unwrap_or_else(|_| unreachable!("a fixed pattern"))
});
static UUID_ZIP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?i-u:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(?i-u:zip)$")
        .unwrap_or_else(|_| unreachable!("a fixed pattern"))
});

/// Whether a text is a UUID of the versions 1 to 8.
pub fn is_uuid(text: &str) -> bool {
    UUID.is_match(text)
}

/// What is to be checked of the last part of a path.
#[derive(Clone, Copy, Default)]
pub struct Leaf {
    pub dir: bool,
    pub file: bool,
    /// A leaf that is not there yet is fine.
    pub may_be_missing: bool,
}

/// The staging folders of one data folder.
#[derive(Clone, Debug)]
pub struct Staging {
    root: PathBuf,
    staging: PathBuf,
    uploads: PathBuf,
}

/// `path.resolve` without the file system: `.` and `..` are folded away.
fn resolve(path: &Path) -> PathBuf {
    let mut out = if path.is_absolute() { PathBuf::new() } else { std::env::current_dir().unwrap_or_default() };
    for part in path.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

impl Staging {
    /// The folders of this data folder. The folder's real path is taken once, as the JavaScript does.
    pub fn new(dir: &Path) -> Self {
        let root = if dir.exists() { bk_base::os::realpath(dir).unwrap_or_else(|_| resolve(dir)) } else { resolve(dir) };
        let staging = root.join("memory-imports");
        let uploads = staging.join("uploads");
        Self { root, staging, uploads }
    }

    /// The data folder's real path.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// `memory-imports/uploads`.
    pub fn uploads(&self) -> &Path {
        &self.uploads
    }

    /// Where the archive of this upload waits.
    pub fn path_for(&self, upload_id: &str) -> PathBuf {
        self.uploads.join(format!("{upload_id}.zip"))
    }

    /// Walks every part of `target` under the data folder and refuses a link, a part that isn't a folder, and a way out.
    pub fn is_safe(&self, target: &Path, leaf: Leaf) -> bool {
        let resolved = resolve(target);
        let Ok(rel) = resolved.strip_prefix(&self.root) else { return false };
        if rel.as_os_str().is_empty() || rel.to_string_lossy().starts_with("..") {
            return false;
        }
        let parts: Vec<&std::ffi::OsStr> = rel.components().filter_map(|part| if let Component::Normal(name) = part { Some(name) } else { None }).collect();
        let mut current = self.root.clone();
        for (at, part) in parts.iter().enumerate() {
            current.push(part);
            let last = at + 1 == parts.len();
            let meta = match fs::symlink_metadata(&current) {
                Ok(meta) => meta,
                Err(error) => return error.kind() == std::io::ErrorKind::NotFound && last && leaf.may_be_missing,
            };
            if meta.file_type().is_symlink() {
                return false;
            }
            if !last {
                if !meta.is_dir() {
                    return false;
                }
            } else if (leaf.dir && !meta.is_dir()) || (leaf.file && !meta.is_file()) {
                return false;
            }
        }
        true
    }

    /// Whether `path` is a regular `<uuid>.zip` strictly under the uploads folder, with no link on the way.
    pub fn is_contained(&self, path: &Path, may_be_missing: bool) -> bool {
        let named = path.file_name().and_then(|name| name.to_str()).is_some_and(|name| UUID_ZIP.is_match(name));
        named && self.is_safe(path, Leaf { file: true, may_be_missing, ..Leaf::default() })
    }

    /// Removes the regular `<uuid>.zip` files of the uploads folder: all of them, or those older than `cutoff_ms` that are not in `keep`.
    /// With `all`, the two folders go too when they are empty.
    pub fn sweep(&self, all: bool, cutoff_ms: i64, keep: &HashSet<PathBuf>) {
        if !self.staging.exists() || !self.is_safe(&self.staging, Leaf { dir: true, ..Leaf::default() }) {
            return;
        }
        if self.uploads.exists() {
            if !self.is_safe(&self.uploads, Leaf { dir: true, ..Leaf::default() }) {
                return;
            }
            if let Ok(entries) = fs::read_dir(&self.uploads) {
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    let Some(name) = name.to_str().filter(|name| UUID_ZIP.is_match(name)) else { continue };
                    let Ok(kind) = entry.file_type() else { continue };
                    if kind.is_symlink() || !kind.is_file() {
                        continue;
                    }
                    let full = self.uploads.join(name);
                    if !all && keep.contains(&full) {
                        continue;
                    }
                    if !self.is_safe(&full, Leaf { file: true, ..Leaf::default() }) {
                        continue;
                    }
                    let Ok(meta) = fs::symlink_metadata(&full) else { continue };
                    if meta.file_type().is_symlink() || !meta.is_file() {
                        continue;
                    }
                    let modified =
                        meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0.0, |since| since.as_secs_f64() * 1000.0);
                    if all || modified < cutoff_ms as f64 {
                        let _ = fs::remove_file(&full);
                    }
                }
            }
            if all {
                let _ = fs::remove_dir(&self.uploads);
            }
        }
        if all {
            let _ = fs::remove_dir(&self.staging);
        }
    }

    /// Makes the two folders when they are missing, and refuses ones that are not plain folders.
    pub fn ensure_folders(&self) -> Result<()> {
        for (path, refusal) in [
            (&self.staging, "Memory import staging directory is not a safe directory."),
            (&self.uploads, "Memory import uploads directory is not a safe directory."),
        ] {
            if path.exists() {
                if !self.is_safe(path, Leaf { dir: true, ..Leaf::default() }) {
                    return Err(Error::new(refusal));
                }
            } else {
                DirBuilder::new().mode(0o700).create(path).map_err(|error| Error::system(error.to_string()))?;
            }
        }
        Ok(())
    }

    /// Removes a staged archive when it is a regular, contained file.
    pub fn delete(&self, path: &Path) {
        if self.is_contained(path, false)
            && let Ok(meta) = fs::symlink_metadata(path)
            && !meta.file_type().is_symlink()
            && meta.is_file()
        {
            let _ = fs::remove_file(path);
        }
    }

    /// Makes room for a new upload at `path`: a regular file that is already there is removed, anything else refuses.
    pub fn clear_for_new(&self, path: &Path) -> Result<()> {
        if !self.is_contained(path, true) {
            return Err(Error::new("Could not stage uploaded archive."));
        }
        if path.exists() || fs::symlink_metadata(path).is_ok() {
            let meta = fs::symlink_metadata(path).map_err(|error| Error::system(error.to_string()))?;
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(Error::new("Could not stage uploaded archive."));
            }
            fs::remove_file(path).map_err(|error| Error::system(error.to_string()))?;
        }
        Ok(())
    }

    /// Appends bytes to a staged archive, which is made with mode 0600 when it isn't there.
    pub fn append(&self, path: &Path, bytes: &[u8], first: bool) -> Result<()> {
        self.ensure_folders()?;
        if !self.is_contained(path, first) {
            return Err(Error::new("Staged upload path is invalid."));
        }
        let mut options = OpenOptions::new();
        options.append(true).create(true).mode(0o600);
        // Windows has no such flag, and Node opens without it there.
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NOFOLLOW);
        let mut file = options.open(path).map_err(|error| Error::system(error.to_string()))?;
        let meta = file.metadata().map_err(|error| Error::system(error.to_string()))?;
        if !meta.is_file() {
            return Err(Error::new("Staged upload target is not a regular file."));
        }
        if !bytes.is_empty() {
            file.write_all(bytes).map_err(|error| Error::system(error.to_string()))?;
        }
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::symlink;

    use super::*;

    const ID: &str = "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d";

    #[test]
    fn only_uuids_of_versions_one_to_eight_are_staged_names() {
        assert!(is_uuid(ID));
        assert!(is_uuid(&ID.to_uppercase()));
        assert!(!is_uuid("0a1b2c3d-4e5f-9a6b-8c7d-8e9f0a1b2c3d"));
        assert!(!is_uuid("0a1b2c3d-4e5f-4a6b-0c7d-8e9f0a1b2c3d"));
        assert!(!is_uuid("../0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d"));
    }

    #[test]
    fn a_link_anywhere_on_the_way_makes_a_path_unsafe() {
        let dir = tempfile::tempdir().unwrap();
        let staging = Staging::new(dir.path());
        staging.ensure_folders().unwrap();
        let path = staging.path_for(ID);
        assert!(staging.is_contained(&path, true));
        assert!(!staging.is_contained(&path, false));
        staging.append(&path, b"abc", true).unwrap();
        assert!(staging.is_contained(&path, false));

        let other = tempfile::tempdir().unwrap();
        let link = dir.path().join("elsewhere");
        symlink(other.path(), &link).unwrap();
        assert!(!staging.is_safe(&link.join("x"), Leaf::default()));
        assert!(!staging.is_safe(&dir.path().join("memory-imports/../.."), Leaf::default()));
        assert!(!staging.is_safe(&staging.root().join("memory-imports/uploads/../../.."), Leaf::default()));
    }

    #[test]
    fn a_linked_uploads_folder_is_refused_and_never_swept() {
        let dir = tempfile::tempdir().unwrap();
        let victim = tempfile::tempdir().unwrap();
        let bait = victim.path().join(format!("{ID}.zip"));
        fs::write(&bait, b"keep me").unwrap();
        fs::create_dir(dir.path().join("memory-imports")).unwrap();
        symlink(victim.path(), dir.path().join("memory-imports/uploads")).unwrap();
        let staging = Staging::new(dir.path());
        assert!(staging.ensure_folders().is_err());
        staging.sweep(true, 0, &HashSet::new());
        assert!(bait.exists());
    }

    #[test]
    fn a_sweep_removes_staged_archives_and_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let staging = Staging::new(dir.path());
        staging.ensure_folders().unwrap();
        let kept = staging.uploads().join("notes.txt");
        fs::write(&kept, b"x").unwrap();
        let first = staging.path_for(ID);
        staging.append(&first, b"zip", true).unwrap();
        let tracked = staging.path_for("1a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d");
        staging.append(&tracked, b"zip", true).unwrap();
        staging.sweep(false, i64::MAX, &HashSet::from([tracked.clone()]));
        assert!(!first.exists() && tracked.exists() && kept.exists());
        staging.sweep(true, 0, &HashSet::new());
        assert!(!tracked.exists() && kept.exists());
        assert!(staging.uploads().exists(), "a folder that still holds something stays");
        fs::remove_file(&kept).unwrap();
        staging.sweep(true, 0, &HashSet::new());
        assert!(!dir.path().join("memory-imports").exists());
    }

    #[test]
    fn a_staged_archive_is_private_to_the_person() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let staging = Staging::new(dir.path());
        staging.ensure_folders().unwrap();
        let path = staging.path_for(ID);
        staging.append(&path, b"zip", true).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(staging.uploads()).unwrap().permissions().mode() & 0o777, 0o700);
    }
}
