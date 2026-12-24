//! Unpacking a release's tarball without letting it write outside its own folder.
//!
//! The release is checked against its signed checksum before this runs, but the checksum says only
//! that this is the file the maintainers made. What an update does with it is still careful: every
//! name must be inside the one folder the release has (no absolute path, no `..`), a link may point
//! only to a place inside that folder, a device, a pipe or a file of any other kind is refused, and
//! nothing is written through a link. The system's own `tar` is not used: it would follow a link a
//! file earlier in the archive made.

use std::{
    io::Read,
    os::unix::fs::PermissionsExt,
    path::{Component, Path, PathBuf},
};

use bk_base::{Error, Result};
use flate2::read::GzDecoder;
use tar::EntryType;

use crate::fsx;

/// The refusal for every name that is not inside the release's own folder.
pub const OUTSIDE: &str = "The release holds files outside its own folder.";
/// The most files and bytes a release may hold: far above any real one, and a stop for one that unpacks to a flood.
const MOST_ENTRIES: usize = 200_000;
const MOST_BYTES: u64 = 4 << 30;

/// What an entry of the tarball is, once its name and its target are known to be inside.
enum Kind {
    Folder,
    File { executable: bool },
    Link { target: String },
    Hard { target: PathBuf },
}

/// An entry's name below the release's folder: the parts after `top`, none of them `..`.
fn inside(name: &[u8], top: &str) -> Result<Vec<String>> {
    let text = std::str::from_utf8(name).map_err(|_| Error::new(OUTSIDE))?;
    if text.contains('\0') {
        return Err(Error::new(OUTSIDE));
    }
    let mut parts = text.split('/');
    if parts.next() != Some(top) {
        return Err(Error::new(OUTSIDE));
    }
    let mut below = Vec::new();
    for part in parts {
        match part {
            ".." => return Err(Error::new(OUTSIDE)),
            "" | "." => {}
            other => below.push(other.to_owned()),
        }
    }
    Ok(below)
}

/// A link's target: relative, and leading `..` steps that stay inside the release's folder. After
/// them no `..` may come: a name that was made a link earlier would turn it into a way out.
fn link_target(target: &[u8], at: &[String]) -> Result<String> {
    let text = std::str::from_utf8(target).map_err(|_| Error::new(OUTSIDE))?;
    if text.is_empty() || text.starts_with('/') || text.contains('\0') {
        return Err(Error::new(OUTSIDE));
    }
    // The folder the link is in, below the release's own folder.
    let mut depth = at.len().saturating_sub(1);
    let mut climbing = true;
    for part in text.split('/') {
        match part {
            ".." if climbing => {
                if depth == 0 {
                    return Err(Error::new(OUTSIDE));
                }
                depth -= 1;
            }
            ".." => return Err(Error::new(OUTSIDE)),
            "" | "." => {}
            _ => climbing = false,
        }
    }
    Ok(text.to_owned())
}

fn classify(entry: &tar::Entry<'_, impl Read>, top: &str) -> Result<Option<(Vec<String>, Kind)>> {
    let kind = entry.header().entry_type();
    if matches!(kind, EntryType::XGlobalHeader | EntryType::XHeader | EntryType::GNULongName | EntryType::GNULongLink) {
        return Ok(None);
    }
    let below = inside(&entry.path_bytes(), top)?;
    let kind = match kind {
        EntryType::Directory => Kind::Folder,
        EntryType::Regular | EntryType::Continuous => {
            let mode = entry.header().mode().unwrap_or(0o644);
            Kind::File { executable: mode & 0o111 != 0 }
        }
        EntryType::Symlink => {
            let target = entry.link_name_bytes().ok_or_else(|| Error::new(OUTSIDE))?;
            Kind::Link { target: link_target(&target, &below)? }
        }
        EntryType::Link => {
            let target = entry.link_name_bytes().ok_or_else(|| Error::new(OUTSIDE))?;
            let target = inside(&target, top)?;
            Kind::Hard { target: target.iter().collect() }
        }
        other => {
            return Err(Error::new(format!(
                "The release holds a file that is not a plain file, a folder or a link ({other:?}): {}.",
                String::from_utf8_lossy(&entry.path_bytes())
            )));
        }
    };
    if below.is_empty() && !matches!(kind, Kind::Folder) {
        return Err(Error::new(OUTSIDE));
    }
    Ok(Some((below, kind)))
}

fn open(archive: &Path) -> Result<tar::Archive<GzDecoder<std::fs::File>>> {
    let file = std::fs::File::open(archive).map_err(|error| unreadable(&error))?;
    Ok(tar::Archive::new(GzDecoder::new(file)))
}

fn unreadable(error: &dyn std::fmt::Display) -> Error {
    Error::new(format!("The release couldn't be unpacked ({error})."))
}

/// Looks at every entry of the tarball and refuses it whole when one of them is not inside the
/// release's folder or is of a kind that is not unpacked. Nothing is written.
pub fn check(archive: &Path, top: &str) -> Result<()> {
    let mut tarball = open(archive)?;
    let (mut count, mut bytes) = (0usize, 0u64);
    for entry in tarball.entries().map_err(|error| unreadable(&error))? {
        let entry = entry.map_err(|error| unreadable(&error))?;
        classify(&entry, top)?;
        count += 1;
        bytes = bytes.saturating_add(entry.size());
        if count > MOST_ENTRIES || bytes > MOST_BYTES {
            return Err(Error::new("The release holds more than any release does."));
        }
    }
    Ok(())
}

/// Unpacks the tarball into `into`, which gets the release's one folder. Files are made with the
/// plain modes of a program (`rwxr-xr-x` or `rw-r--r--`) and the owner who unpacks them.
pub fn extract(archive: &Path, into: &Path, top: &str) -> Result<()> {
    let mut tarball = open(archive)?;
    let root = into.join(top);
    let mut written = 0u64;
    for entry in tarball.entries().map_err(|error| unreadable(&error))? {
        let mut entry = entry.map_err(|error| unreadable(&error))?;
        let Some((below, kind)) = classify(&entry, top)? else { continue };
        let here = below.iter().fold(root.clone(), |path, part| path.join(part));
        // Every folder above is one of this unpacking's own, never a link an earlier entry made.
        if let Some(parent) = here.parent().filter(|_| !below.is_empty()) {
            make_folders(&root, parent)?;
        } else {
            make_folders(into, &root)?;
        }
        match kind {
            Kind::Folder => {
                clear(&here, true)?;
                std::fs::create_dir_all(&here).map_err(|error| unreadable(&error))?;
                std::fs::set_permissions(&here, std::fs::Permissions::from_mode(0o755)).map_err(|error| unreadable(&error))?;
            }
            Kind::File { executable } => {
                written = written.saturating_add(entry.size());
                if written > MOST_BYTES {
                    return Err(Error::new("The release holds more than any release does."));
                }
                clear(&here, false)?;
                let mut data = Vec::with_capacity(entry.size().min(1 << 24) as usize);
                entry.read_to_end(&mut data).map_err(|error| unreadable(&error))?;
                fsx::create_new(&here, if executable { 0o755 } else { 0o644 }, &data).map_err(|error| unreadable(&error))?;
            }
            Kind::Link { target } => {
                clear(&here, false)?;
                std::os::unix::fs::symlink(target, &here).map_err(|error| unreadable(&error))?;
            }
            Kind::Hard { target } => {
                let from = root.join(target);
                // Only a plain file this unpacking made: a link is never the other end of a hard link.
                match std::fs::symlink_metadata(&from) {
                    Ok(meta) if meta.is_file() => {}
                    _ => return Err(Error::new(OUTSIDE)),
                }
                clear(&here, false)?;
                std::fs::hard_link(&from, &here).map_err(|error| unreadable(&error))?;
            }
        }
    }
    if !root.is_dir() {
        return Err(Error::new("The release holds no folder of its own."));
    }
    Ok(())
}

/// Makes `folder` and every folder above it up to `base`, refusing a link in the way.
fn make_folders(base: &Path, folder: &Path) -> Result<()> {
    let below = folder.strip_prefix(base).map_err(|_| Error::new(OUTSIDE))?;
    let mut path = base.to_path_buf();
    std::fs::create_dir_all(&path).map_err(|error| unreadable(&error))?;
    for part in below.components() {
        let Component::Normal(part) = part else { return Err(Error::new(OUTSIDE)) };
        path.push(part);
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Err(Error::new(OUTSIDE)),
            Err(_) => {
                std::fs::create_dir(&path).map_err(|error| unreadable(&error))?;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).map_err(|error| unreadable(&error))?;
            }
        }
    }
    Ok(())
}

/// What a later entry of the same name replaces: a file or a link goes (the link itself, never what
/// it points at); a folder stays when a folder comes, and is an error where a file would go.
fn clear(path: &Path, folder: bool) -> Result<()> {
    match std::fs::symlink_metadata(path) {
        Err(_) => Ok(()),
        Ok(meta) if meta.is_dir() && folder => Ok(()),
        Ok(meta) if meta.is_dir() => Err(Error::new(OUTSIDE)),
        Ok(_) => std::fs::remove_file(path).map_err(|error| unreadable(&error)),
    }
}
