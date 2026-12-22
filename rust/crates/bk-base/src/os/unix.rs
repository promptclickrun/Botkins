//! Files where they have modes and owners: the system's own.

use std::{
    ffi::CString,
    fs::{self, File, Permissions},
    io,
    os::unix::{ffi::OsStrExt as _, fs::PermissionsExt as _},
    path::Path,
};

pub use std::fs::{canonicalize as realpath, metadata as stat, symlink_metadata as lstat};
pub use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};

/// What `stat` says of a file.
pub type Meta = fs::Metadata;

/// What `fstat` says of an open file.
pub fn fstat(file: &File) -> io::Result<Meta> {
    file.metadata()
}

/// The person, where files have owners.
pub fn uid() -> Option<u32> {
    // SAFETY: getuid has no preconditions and cannot fail.
    Some(unsafe { libc::getuid() })
}

/// Node's `chmod`.
pub fn chmod(path: impl AsRef<Path>, mode: u32) -> io::Result<()> {
    fs::set_permissions(path, Permissions::from_mode(mode))
}

fn access(path: &Path, mode: libc::c_int) -> bool {
    let Ok(path) = CString::new(path.as_os_str().as_bytes()) else { return false };
    // SAFETY: `access` reads the NUL-terminated path it is given and nothing else.
    unsafe { libc::access(path.as_ptr(), mode) == 0 }
}

/// Node's `access(W_OK)`: the person may write there.
pub fn writable(path: impl AsRef<Path>) -> bool {
    access(path.as_ref(), libc::W_OK)
}

/// Node's `access(X_OK)`: the person may run it.
pub fn executable(path: impl AsRef<Path>) -> bool {
    access(path.as_ref(), libc::X_OK)
}

/// The `errno` of a failure, as Node reports it.
pub fn errno(error: &io::Error) -> Option<i32> {
    error.raw_os_error()
}

/// Node reads the environment here as this program does.
pub fn node_environment() {}

/// Node adds nothing to what a program is started with here.
pub fn complete_environment(_command: &mut std::process::Command) {}

/// The rename that ends an atomic write.
pub use std::fs::rename;
