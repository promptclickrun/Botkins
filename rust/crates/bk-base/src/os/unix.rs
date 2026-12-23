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

/// The account's own home folder, whatever `HOME` says.
pub fn account_home() -> Option<std::path::PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let mut buffer = vec![0u8; 4096];
    let mut entry = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: the buffer outlives the call, and its length is passed along; `found` points into `entry` or is null.
    let status = unsafe { libc::getpwuid_r(libc::getuid(), entry.as_mut_ptr(), buffer.as_mut_ptr().cast(), buffer.len(), &mut found) };
    if status != 0 || found.is_null() {
        return None;
    }
    // SAFETY: `getpwuid_r` filled `entry` and `pw_dir` points into `buffer`, a C string.
    let dir = unsafe { std::ffi::CStr::from_ptr((*found).pw_dir) };
    Some(std::path::PathBuf::from(std::ffi::OsString::from_vec(dir.to_bytes().to_vec()))).filter(|home| home.is_absolute())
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

/// Takes as many open files as the system lets this person have, as Node does when it starts. A service begins with 1024 on
/// Linux and with 256 on a Mac, which a busy host needs more than. What the host starts has the same limit, as it has from Node.
pub fn more_files() {
    // SAFETY: both calls read or write the structure they are given, which is plain numbers.
    unsafe {
        let mut limit: libc::rlimit = std::mem::zeroed();
        if libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit) != 0 || limit.rlim_cur == limit.rlim_max {
            return;
        }
        let (mut low, mut high) = (limit.rlim_cur, limit.rlim_max.min(1 << 20));
        limit.rlim_cur = limit.rlim_max;
        if limit.rlim_max != libc::RLIM_INFINITY && libc::setrlimit(libc::RLIMIT_NOFILE, &raw const limit) == 0 {
            return;
        }
        // A Mac names no upper bound, or one it refuses: the most that it takes is looked for.
        while low + 1 < high {
            limit.rlim_cur = low + (high - low) / 2;
            if libc::setrlimit(libc::RLIMIT_NOFILE, &raw const limit) == 0 {
                low = limit.rlim_cur;
            } else {
                high = limit.rlim_cur;
            }
        }
    }
}

/// How many files this process may have open.
pub fn most_files() -> Option<u64> {
    // SAFETY: the call writes the structure it is given, which is plain numbers.
    unsafe {
        let mut limit: libc::rlimit = std::mem::zeroed();
        (libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit) == 0).then_some(limit.rlim_cur)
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

/// Waits until what a file holds is on the disk.
pub fn sync_file(path: impl AsRef<Path>) -> io::Result<()> {
    File::open(path)?.sync_all()
}

/// Waits until the names in a folder are on the disk, so that a new or renamed one is still there after a power cut.
pub fn sync_folder(path: impl AsRef<Path>) -> io::Result<()> {
    File::open(path)?.sync_all()
}
