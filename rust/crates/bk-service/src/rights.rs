//! Working with another user's rights. Follows `asOwnerOf` of `update-install.mjs`.
//!
//! What root does inside a folder that isn't root's own (the service's data folder) is done with the
//! rights of the user the folder belongs to: a name in there that was made a link then leads only
//! where that user could go anyway.

use std::{io, os::unix::fs::MetadataExt, path::Path, sync::Mutex};

use bk_base::{Error, Result};

/// Who this process is, and how it takes on another user's rights. A test gives its own.
pub trait Identity: Send + Sync {
    /// Whether the process runs as root.
    fn is_root(&self) -> bool;
    /// Takes the rights of this user and group.
    fn assume(&self, uid: u32, gid: u32) -> io::Result<()>;
    /// Goes back to root's own.
    fn restore(&self) -> io::Result<()>;
}

/// This process, by the system's own calls.
#[derive(Default)]
pub struct Process {
    groups: Mutex<Vec<libc::gid_t>>,
}

impl Identity for Process {
    fn is_root(&self) -> bool {
        // SAFETY: `getuid` takes no arguments and cannot fail.
        unsafe { libc::getuid() == 0 }
    }

    fn assume(&self, uid: u32, gid: u32) -> io::Result<()> {
        // SAFETY (each call below): the calls take plain integers or a pointer to a list that lives
        // through the call. On Linux the C library applies them to every thread of the process, so
        // no other thread keeps root's rights while this one has given them up.
        let held = unsafe {
            let count = libc::getgroups(0, std::ptr::null_mut());
            if count < 0 {
                return Err(io::Error::last_os_error());
            }
            let mut held = vec![0 as libc::gid_t; count as usize];
            if libc::getgroups(count, held.as_mut_ptr()) < 0 {
                return Err(io::Error::last_os_error());
            }
            held
        };
        *self.groups.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = held;
        let step = |result: libc::c_int| if result < 0 { Err(io::Error::last_os_error()) } else { Ok(()) };
        let gid = gid as libc::gid_t;
        // SAFETY: see above.
        unsafe {
            step(libc::setgroups(1, &gid))?;
            step(libc::setegid(gid))?;
            step(libc::seteuid(uid as libc::uid_t))
        }
    }

    fn restore(&self) -> io::Result<()> {
        let held = self.groups.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        let step = |result: libc::c_int| if result < 0 { Err(io::Error::last_os_error()) } else { Ok(()) };
        // SAFETY: plain integers, and a pointer to a list that lives through the call.
        unsafe {
            step(libc::seteuid(0))?;
            step(libc::setegid(0))?;
            step(libc::setgroups(held.len() as _, held.as_ptr()))
        }
    }
}

/// Runs `work` with the rights of the user a folder belongs to, when this process is root. Not
/// root, or a folder that is root's own: `work` runs as it is. The rights are given back however
/// `work` ends.
pub fn as_owner_of<T>(who: &dyn Identity, dir: &Path, work: impl FnOnce() -> Result<T>) -> Result<T> {
    if !who.is_root() {
        return work();
    }
    let folder = std::fs::symlink_metadata(dir)?;
    if !folder.is_dir() {
        return Err(Error::new(format!("{} is not a folder.", dir.display())));
    }
    if folder.uid() == 0 {
        return work();
    }
    if let Err(error) = who.assume(folder.uid(), folder.gid()) {
        // Some of the rights may have been given up already: root's own come back before anything else.
        let _ = who.restore();
        return Err(error.into());
    }
    struct Back<'a>(&'a dyn Identity);
    impl Drop for Back<'_> {
        fn drop(&mut self) {
            // Root's rights must come back; when they can't, nothing safe is left to do but stop.
            if self.0.restore().is_err() {
                std::process::abort();
            }
        }
    }
    let _back = Back(who);
    work()
}

/// Who this host is for the checks of ownership: the process, and which user counts as root.
pub struct Host {
    pub identity: Box<dyn Identity>,
    /// The user whose folders are trusted: 0. A test names the user it runs as.
    pub root_uid: u32,
}

impl Host {
    /// This process, with root as root.
    pub fn real() -> Self {
        Self { identity: Box::<Process>::default(), root_uid: 0 }
    }
}
