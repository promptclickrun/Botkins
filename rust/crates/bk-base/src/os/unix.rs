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

/// The environment a process of the host is started with, so that large pieces of memory go back to the system once they
/// are free. A Mac's allocator keeps up to 128 of them otherwise, each as large as the largest text that was written, and
/// lets go of none when it is asked to. It reads this before the program begins.
pub const FRUGAL: &[(&str, &str)] = if cfg!(target_os = "macos") { &[("MallocLargeCache", "0")] } else { &[] };

/// The same for a process that has begun, called first of all: what it starts is not started with [`FRUGAL`], and glibc
/// takes every large piece from the system and gives it back, instead of making room for the next in what it holds.
pub fn frugal() {
    for (name, _) in FRUGAL {
        // SAFETY: no other thread runs yet.
        unsafe { std::env::remove_var(name) };
    }
    // SAFETY: they set how the allocator works from here on.
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        libc::mallopt(libc::M_MMAP_THRESHOLD, 256 * 1024);
        libc::mallopt(libc::M_ARENA_MAX, 4);
    }
}

/// Gives memory that was freed back to the system where the allocator keeps it: glibc's, after a busy moment.
pub fn give_back_memory() {
    // SAFETY: it only lets go of what nobody uses.
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        libc::malloc_trim(0);
    }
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
