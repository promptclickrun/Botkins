//! A file replaced in one step (`atomic-write.mjs`): the data goes to a unique temporary file next
//! to the target, is flushed to the disk, and then replaces the target by a rename.

use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::Path,
    thread,
    time::Duration,
};

/// On Windows a rename can fail for a moment while a virus scanner or the search indexer holds the
/// target open, so it is tried again after these waits.
const RETRY_DELAYS_MS: [u64; 5] = [5, 10, 20, 40, 80];

pub(crate) fn write_atomic(file: &Path, data: &[u8]) -> io::Result<()> {
    let mut name = file.as_os_str().to_owned();
    name.push(format!(".{}.{}.tmp", std::process::id(), bk_base::uuid()));
    let temp = Path::new(&name);
    let result = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut out = options.open(temp)?;
        out.write_all(data)?;
        out.sync_all()?;
        drop(out);
        let mut waits = RETRY_DELAYS_MS.iter();
        loop {
            match fs::rename(temp, file) {
                Ok(()) => return Ok(()),
                Err(error) if bk_base::os::held(&error) && waits.len() > 0 => {
                    thread::sleep(Duration::from_millis(*waits.next().unwrap_or(&0)));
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
