//! Attachment bytes for the external Inbox, kept by content hash in a private folder. Follows
//! `external-inbox/blobs.mjs`. The store keeps only each attachment's metadata; the service checks
//! that the bytes are here and match before it accepts a message, and serves them only through the
//! event that carries them, so a hash alone never grants access.

use std::{
    fs,
    path::{Path, PathBuf},
};

use crate::{
    contract::MAX_ATTACHMENT_BYTES,
    fault::{Done, Fault},
    util::{make_private_dir, sha256_hex, write_atomic},
};

fn is_sha256(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// The attachment folder of one scope.
#[derive(Clone, Debug)]
pub struct InboxBlobs {
    dir: PathBuf,
}

impl InboxBlobs {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Where the bytes with this hash are kept.
    pub fn path(&self, sha256: &str) -> Done<PathBuf> {
        if !is_sha256(sha256) {
            return Err(Fault::inbox("INVALID_INPUT", "Invalid attachment hash."));
        }
        Ok(self.dir.join(sha256))
    }

    /// Keeps the bytes and tells their hash and size.
    pub fn put(&self, bytes: &[u8]) -> Done<(String, i64)> {
        self.keep(sha256_hex(bytes), bytes)
    }

    /// Keeps the bytes this is the hash of.
    pub fn keep(&self, sha256: String, bytes: &[u8]) -> Done<(String, i64)> {
        if bytes.len() as i64 > MAX_ATTACHMENT_BYTES {
            return Err(Fault::inbox("INVALID_INPUT", "An attachment can be up to 25 MiB."));
        }
        let size = bytes.len() as i64;
        if !self.has(&sha256, size)? {
            #[cfg(test)]
            slow::wait(&self.dir);
            make_private_dir(&self.dir)?;
            write_atomic(&self.path(&sha256)?, bytes)?;
        }
        Ok((sha256, size))
    }

    /// Keeps a file of this folder's disk that has this hash and size, without reading it.
    pub fn adopt(&self, sha256: &str, size_bytes: i64, file: &Path) -> Done<()> {
        if self.has(sha256, size_bytes)? {
            return Ok(());
        }
        make_private_dir(&self.dir)?;
        let kept = self.path(sha256)?;
        // A disk that knows no second name for a file gets a copy, whole or not at all.
        if fs::hard_link(file, &kept).is_err() {
            write_atomic(&kept, &fs::read(file)?)?;
        }
        Ok(())
    }

    /// Whether bytes of this hash and size are kept.
    pub fn has(&self, sha256: &str, size_bytes: i64) -> Done<bool> {
        Ok(fs::metadata(self.path(sha256)?).is_ok_and(|info| info.is_file() && info.len() as i64 == size_bytes))
    }

    /// The bytes, checked against their hash.
    pub fn read(&self, sha256: &str) -> Done<Vec<u8>> {
        let missing = || Fault::inbox("NOT_FOUND", "Inbox item not found.");
        let bytes = fs::read(self.path(sha256)?).map_err(|_| missing())?;
        if sha256_hex(&bytes) != sha256 {
            return Err(missing());
        }
        Ok(bytes)
    }
}

/// A disk that takes its time, for a test of what goes on meanwhile.
#[cfg(test)]
pub(crate) mod slow {
    use std::{
        path::{Path, PathBuf},
        sync::Arc,
    };

    use parking_lot::Mutex;

    type Wait = Arc<dyn Fn() + Send + Sync>;
    static DISKS: Mutex<Vec<(PathBuf, Wait)>> = Mutex::new(Vec::new());

    /// Runs `wait` before each write below this folder.
    pub fn disk(folder: &Path, wait: impl Fn() + Send + Sync + 'static) {
        DISKS.lock().push((folder.to_owned(), Arc::new(wait)));
    }

    pub fn wait(dir: &Path) {
        let waits: Vec<Wait> = DISKS.lock().iter().filter(|(folder, _)| dir.starts_with(folder)).map(|(_, wait)| wait.clone()).collect();
        waits.iter().for_each(|wait| wait());
    }
}
