//! Scoped file operations for a node. Follows node-files.mjs.
//!
//! A file operation is held inside one of the node's shared folders, or, when the owner allows it on
//! the node, anywhere on the computer by an absolute path. A `..` or a link that leads out is refused
//! on every operation, a read or a write is cut at a size, and replacing a file is told from making
//! one, so the node can ask for the two separately.
//!
//! Where this differs from the original: a file with more than one hard link is not written in
//! place in a shared folder (the other name may lead out of it), and a file that was opened is
//! checked again against the path before it is read or changed, so a folder swapped for a link
//! between the check and the use is caught.

use std::{
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
};

use bk_base::{
    Error, Json, Result, Value, js, json,
    os::{Meta, MetadataExt as _},
    refuse,
};

use crate::jspath::{self, basename, dirname, exists, home, is_absolute, is_inside, join, real, relative, resolve};

pub const WHOLE_COMPUTER_RESOURCE: &str = "@computer";
pub const MAX_FILE_READ_BYTES: usize = 256 * 1024;
pub const MAX_FILE_WRITE_BYTES: usize = 256 * 1024;
pub const MAX_LIST_ENTRIES: usize = 200;
pub const MAX_SEARCH_RESULTS: usize = 200;
pub const MAX_SEARCH_DEPTH: usize = 12;
pub const MAX_SEARCH_SCAN_BYTES: u64 = 128 * 1024;

/// A folder of a project the node shares.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SharedFolder {
    pub id: String,
    pub name: String,
    pub path: String,
}

/// Where a file operation may reach.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Scope {
    /// The shared folder as its real path; nothing for the whole computer.
    pub root: Option<String>,
    pub resource_id: String,
    pub resource_name: String,
    pub whole_computer: bool,
}

/// A path that was resolved inside a scope.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub abs_path: String,
    /// The link, when the path is one.
    pub link_path: Option<String>,
    pub display_path: String,
    pub exists: bool,
    pub is_symlink: Option<bool>,
}

impl Target {
    /// In the fields and the order the original gives them.
    pub fn to_json(&self) -> Value {
        let mut out = json!({"absPath": self.abs_path});
        if let Some(link) = &self.link_path {
            out["linkPath"] = json!(link);
        }
        out["displayPath"] = json!(self.display_path);
        out["exists"] = json!(self.exists);
        if let Some(link) = self.is_symlink {
            out["isSymlink"] = json!(link);
        }
        out
    }
}

fn no_null(value: &str, label: &str) -> Result<()> {
    if value.contains('\0') {
        refuse!("{label} is not valid.");
    }
    Ok(())
}

fn expand_home(input: &str) -> String {
    if input == "~" {
        home()
    } else if let Some(rest) = input.strip_prefix("~/").or_else(|| input.strip_prefix("~\\")) {
        join(&[&home(), rest])
    } else {
        input.to_owned()
    }
}

/// Which part of the computer a request may work on: one shared folder by its id, or the whole
/// computer when it is allowed.
pub fn resolve_file_scope(project_id: &Value, projects: &[SharedFolder], whole_computer: bool) -> Result<Scope> {
    let asks_whole = !json::truthy(project_id) || project_id.as_str() == Some(WHOLE_COMPUTER_RESOURCE);
    if asks_whole {
        if !whole_computer {
            if project_id.as_str() == Some(WHOLE_COMPUTER_RESOURCE) {
                refuse!("Whole-computer file access is turned off on this node.");
            }
            refuse!("Pick a shared folder (whole-computer access is turned off on this node).");
        }
        return Ok(Scope { root: None, resource_id: WHOLE_COMPUTER_RESOURCE.into(), resource_name: "Whole computer".into(), whole_computer: true });
    }
    let Some(project) = project_id.as_str().and_then(|id| projects.iter().find(|item| item.id == id)) else {
        refuse!("That folder is not shared by this node.");
    };
    if !exists(&project.path) {
        refuse!("That shared folder no longer exists on this node.");
    }
    let root = real(&project.path).map_err(|error| jspath::failed(&error, "realpath", &project.path))?;
    Ok(Scope { root: Some(root), resource_id: project.id.clone(), resource_name: project.name.clone(), whole_computer: false })
}

/// Options of [`resolve_scoped_path`].
#[derive(Clone, Copy, Debug, Default)]
pub struct Resolve {
    pub allow_missing: bool,
    pub forbid_root: bool,
}

const MISSING: Resolve = Resolve { allow_missing: true, forbid_root: false };
const EXISTING: Resolve = Resolve { allow_missing: false, forbid_root: false };

/// Finds the real path of a request, and refuses what leaves the scope: a `..`, an absolute path that
/// isn't inside, and a link whose target is outside, whether the path exists yet or not.
pub fn resolve_scoped_path(scope: &Scope, raw: &str, options: Resolve) -> Result<Target> {
    no_null(raw, "Path")?;
    let trimmed = js::trim(raw);
    let Resolve { allow_missing, forbid_root } = options;
    if scope.whole_computer {
        if trimmed.is_empty() {
            refuse!("Provide an absolute path for whole-computer file access.");
        }
        let expanded = expand_home(trimmed);
        if !is_absolute(&expanded) {
            refuse!("Whole-computer file operations require an absolute path.");
        }
        let normalized = resolve(&[&expanded]);
        let root_refusal = "Refusing to modify or delete the filesystem root.";
        if forbid_root && dirname(&normalized) == normalized {
            refuse!("{root_refusal}");
        }
        if exists(&normalized) {
            let real_path = real(&normalized).map_err(|error| jspath::failed(&error, "realpath", &normalized))?;
            if forbid_root && dirname(&real_path) == real_path {
                refuse!("{root_refusal}");
            }
            return Ok(Target { abs_path: real_path.clone(), link_path: None, display_path: real_path, exists: true, is_symlink: None });
        }
        if !allow_missing {
            refuse!("Path does not exist on this node.");
        }
        // The deepest part that exists is made real, so links among its parents are followed.
        let mut trailing: Vec<String> = Vec::new();
        let mut cursor = normalized.clone();
        while !exists(&cursor) {
            let parent = dirname(&cursor);
            if parent == cursor {
                break;
            }
            trailing.insert(0, basename(&cursor));
            cursor = parent;
        }
        let ancestor = if exists(&cursor) { real(&cursor).map_err(|error| jspath::failed(&error, "realpath", &cursor))? } else { cursor };
        let mut parts: Vec<&str> = vec![&ancestor];
        parts.extend(trailing.iter().map(String::as_str));
        let final_path = resolve(&parts);
        if forbid_root && dirname(&final_path) == final_path {
            refuse!("{root_refusal}");
        }
        return Ok(Target { abs_path: final_path.clone(), link_path: None, display_path: final_path, exists: false, is_symlink: None });
    }

    let root = scope.root.as_deref().unwrap_or("/");
    if !trimmed.is_empty() && is_absolute(trimmed) {
        // An absolute path is allowed only when it already lies inside the folder.
        let candidate = resolve(&[trimmed]);
        if !is_inside(root, &candidate) {
            refuse!("That path is outside the shared folder.");
        }
        return validate_inside_root(root, &candidate, options);
    }
    let rel = trimmed.trim_start_matches(['/', '\\']);
    let candidate = resolve(&[root, rel]);
    if !is_inside(root, &candidate) {
        refuse!("That path is outside the shared folder.");
    }
    validate_inside_root(root, &candidate, options)
}

fn validate_inside_root(root: &str, candidate: &str, options: Resolve) -> Result<Target> {
    let Resolve { allow_missing, forbid_root } = options;
    let shown = |path: &str| {
        let rel = relative(root, path);
        if rel.is_empty() { ".".to_owned() } else { rel }
    };
    let root_refusal = "Refusing to delete or move the shared folder root.";
    // Whether the path itself is there, a link that leads nowhere included.
    let lstat = std::fs::symlink_metadata(candidate).ok();
    if let Some(meta) = lstat {
        if meta.file_type().is_symlink() {
            let Ok(target_real) = real(candidate) else { refuse!("Refusing to follow a broken symlink.") };
            if !is_inside(root, &target_real) {
                refuse!("That symlink points outside the shared folder.");
            }
            if forbid_root && target_real == root {
                refuse!("{root_refusal}");
            }
            return Ok(Target {
                abs_path: target_real,
                link_path: Some(candidate.to_owned()),
                display_path: shown(candidate),
                exists: true,
                is_symlink: Some(true),
            });
        }
        let real_path = real(candidate).map_err(|error| jspath::failed(&error, "realpath", candidate))?;
        if !is_inside(root, &real_path) {
            refuse!("That path resolves outside the shared folder.");
        }
        if forbid_root && real_path == root {
            refuse!("{root_refusal}");
        }
        return Ok(Target { display_path: shown(&real_path), abs_path: real_path, link_path: None, exists: true, is_symlink: Some(false) });
    }
    if !allow_missing {
        refuse!("Path does not exist in the shared folder.");
    }
    // The deepest part that exists must be inside the folder, once it is made real.
    let mut trailing: Vec<String> = Vec::new();
    let mut cursor = candidate.to_owned();
    while cursor != root {
        if std::fs::symlink_metadata(&cursor).is_ok() {
            break;
        }
        let parent = dirname(&cursor);
        if parent == cursor {
            break;
        }
        trailing.insert(0, basename(&cursor));
        cursor = parent;
    }
    let ancestor = real(&cursor).map_err(|error| jspath::failed(&error, "realpath", &cursor))?;
    if !is_inside(root, &ancestor) {
        refuse!("Parent directory resolves outside the shared folder.");
    }
    let mut parts: Vec<&str> = vec![&ancestor];
    parts.extend(trailing.iter().map(String::as_str));
    let final_path = resolve(&parts);
    if !is_inside(root, &final_path) {
        refuse!("That path is outside the shared folder.");
    }
    if forbid_root && final_path == root {
        refuse!("{root_refusal}");
    }
    Ok(Target { display_path: shown(&final_path), abs_path: final_path, link_path: None, exists: false, is_symlink: Some(false) })
}

/// A target for a write or a move, and whether it would replace something.
pub fn inspect_write_target(scope: &Scope, raw: &str) -> Result<(Target, bool)> {
    let target = resolve_scoped_path(scope, raw, MISSING)?;
    let overwrite = target.exists;
    Ok((target, overwrite))
}

/// What `String(value ?? "")` gives.
fn text_of(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

fn positive(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite() && *number > 0.0)
}

fn mtime_ms(meta: &std::fs::Metadata) -> i64 {
    let since = meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok());
    since.map_or(0, |since| js::round(since.as_secs_f64() * 1000.0) as i64)
}

/// Makes sure that the open file is the one the path leads to now, and is still inside the scope.
/// A folder swapped for a link after the path was checked would otherwise lead the read or the write
/// out of the shared folder.
fn same_file(scope: &Scope, raw: &str, options: Resolve, file: &File) -> Result<()> {
    let again = resolve_scoped_path(scope, raw, options)?;
    let held = bk_base::os::fstat(file).map_err(|error| jspath::failed(&error, "fstat", &again.abs_path))?;
    let now = bk_base::os::stat(&again.abs_path).map_err(|error| jspath::failed(&error, "stat", &again.abs_path))?;
    if !same_identity(&held, &now) {
        refuse!("That path changed while it was being used.");
    }
    Ok(())
}

fn same_identity(a: &Meta, b: &Meta) -> bool {
    a.dev() == b.dev() && a.ino() == b.ino()
}

/// Opens for reading without following a link at the end of the path.
fn open_read(path: &str) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NOFOLLOW);
    options.open(path)
}

/// Reads a file, or a slice of it, as text or as base64.
pub fn node_read_file(scope: &Scope, payload: &Value) -> Result<Value> {
    let base64 = payload.text("encoding") == Some("base64");
    let max_bytes = positive(payload.at("maxBytes")).map_or(MAX_FILE_READ_BYTES, |max| (max.floor() as usize).min(MAX_FILE_READ_BYTES));
    let offset = payload.at("offset").as_f64().filter(|offset| offset.is_finite() && *offset >= 0.0).map_or(0, |offset| offset.floor() as u64);
    let raw = text_of(payload.at("path"));
    let target = resolve_scoped_path(scope, &raw, EXISTING)?;
    let stat = std::fs::metadata(&target.abs_path).map_err(|error| jspath::failed(&error, "stat", &target.abs_path))?;
    if !stat.is_file() {
        refuse!("Target path is not a regular file.");
    }
    if offset == 0 && stat.len() > max_bytes as u64 && payload.at("truncate") != &Value::Bool(true) {
        refuse!("File is {} bytes, exceeding the {}-byte limit (pass offset/maxBytes or truncate: true to read a slice).", stat.len(), max_bytes);
    }
    let mut file = open_read(&target.abs_path).map_err(|error| jspath::failed(&error, "open", &target.abs_path))?;
    if !scope.whole_computer {
        same_file(scope, &raw, EXISTING, &file)?;
    }
    let size = file.metadata().map_err(|error| jspath::failed(&error, "fstat", &target.abs_path))?.len();
    file.seek(SeekFrom::Start(offset.min(size))).map_err(|error| jspath::failed(&error, "read", &target.abs_path))?;
    let mut slice = Vec::new();
    file.take(max_bytes as u64).read_to_end(&mut slice).map_err(|error| jspath::failed(&error, "read", &target.abs_path))?;
    let content = if base64 { encode_base64(&slice) } else { String::from_utf8_lossy(&slice).into_owned() };
    Ok(json!({
        "path": target.display_path,
        "size": stat.len(),
        "offset": offset,
        "bytesRead": slice.len(),
        "truncated": offset + (slice.len() as u64) < size,
        "encoding": if base64 { "base64" } else { "utf8" },
        "content": content,
        "mtimeMs": mtime_ms(&stat),
    }))
}

fn encode_base64(bytes: &[u8]) -> String {
    use base64::{Engine, engine::general_purpose::STANDARD};
    STANDARD.encode(bytes)
}

fn decode(content: &str, base64: bool) -> Vec<u8> {
    if base64 { bk_computer::tree::lenient_base64(content) } else { content.as_bytes().to_vec() }
}

/// Writes a file: new, or over an old one when the request says so.
pub fn node_write_file(scope: &Scope, payload: &Value) -> Result<Value> {
    let base64 = payload.text("encoding") == Some("base64");
    let Some(content) = payload.text("content") else { refuse!("File content must be a string.") };
    let buffer = decode(content, base64);
    if buffer.len() > MAX_FILE_WRITE_BYTES {
        refuse!("Write size {} bytes exceeds the {MAX_FILE_WRITE_BYTES}-byte limit.", buffer.len());
    }
    let raw = text_of(payload.at("path"));
    let options = Resolve { allow_missing: true, forbid_root: true };
    let target = resolve_scoped_path(scope, &raw, options)?;
    if target.exists {
        if payload.at("overwrite") != &Value::Bool(true) {
            refuse!("File already exists. Pass overwrite: true to replace it.");
        }
        let stat = std::fs::metadata(&target.abs_path).map_err(|error| jspath::failed(&error, "stat", &target.abs_path))?;
        if stat.is_dir() {
            refuse!("Cannot overwrite a directory with a file.");
        }
    }
    let parent = dirname(&target.abs_path);
    if !exists(&parent) {
        if payload.at("createParents") != &Value::Bool(true) {
            refuse!("Parent directory does not exist (pass createParents: true to create it).");
        }
        // The parent must be inside the scope too before it is made.
        let shown = if scope.whole_computer { parent.clone() } else { relative(scope.root.as_deref().unwrap_or("/"), &parent) };
        resolve_scoped_path(scope, &shown, MISSING)?;
        std::fs::create_dir_all(&parent).map_err(|error| jspath::failed(&error, "mkdir", &parent))?;
    }
    write_checked(scope, &raw, options, &target, &buffer)?;
    Ok(json!({"path": target.display_path, "bytesWritten": buffer.len(), "created": !target.exists, "overwritten": target.exists}))
}

/// A file opened for writing together with the folder it was opened in, so it can be taken back.
struct Opened {
    file: File,
    /// The folder and the name the file was made under; nothing for a file that is written anywhere on the computer.
    #[cfg(unix)]
    home: Option<(std::os::fd::OwnedFd, std::ffi::CString)>,
}

/// Opens the file one folder at a time from the shared folder down, and never follows a link on the way.
/// A folder that is swapped for a link after the path was checked makes the open fail, so nothing is made outside.
#[cfg(unix)]
fn open_beneath(root: &str, abs_path: &str, create: bool) -> std::io::Result<Opened> {
    use std::{
        ffi::CString,
        os::fd::{AsRawFd, FromRawFd, OwnedFd},
    };
    let changed = || std::io::Error::from_raw_os_error(libc::ELOOP);
    let rest = abs_path.strip_prefix(root).ok_or_else(changed)?;
    let mut names: Vec<&str> = rest.split('/').filter(|name| !name.is_empty()).collect();
    let Some(last) = names.pop() else { return Err(changed()) };
    let open_at = |from: libc::c_int, name: &str, flags: libc::c_int| -> std::io::Result<OwnedFd> {
        let name = CString::new(name).map_err(|_| changed())?;
        // SAFETY: `name` is a valid C string and `from` is a folder that stays open for the call.
        let fd = unsafe { libc::openat(from, name.as_ptr(), flags | libc::O_CLOEXEC, 0o666 as libc::c_uint) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: `openat` returned this descriptor and nothing else owns it.
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    };
    let root_name = CString::new(root).map_err(|_| changed())?;
    // SAFETY: `root_name` is a valid C string.
    let first = unsafe { libc::open(root_name.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };
    if first < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `open` returned this descriptor and nothing else owns it.
    let mut folder = unsafe { OwnedFd::from_raw_fd(first) };
    for name in names {
        folder = open_at(folder.as_raw_fd(), name, libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW)?;
    }
    let mode = if create { libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL } else { libc::O_WRONLY };
    let fd = open_at(folder.as_raw_fd(), last, mode | libc::O_NOFOLLOW)?;
    Ok(Opened { file: File::from(fd), home: Some((folder, CString::new(last).map_err(|_| changed())?)) })
}

/// Takes back a file this call made, when the folder it is in still holds that very file.
#[cfg(unix)]
fn take_back(opened: &Opened, held: &std::fs::Metadata) {
    use std::os::{fd::AsRawFd, unix::fs::MetadataExt};
    let Some((folder, name)) = &opened.home else { return };
    // SAFETY: an all-zero `stat` is a valid value to be filled in.
    let mut seen: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: the folder is open, the name is a valid C string and `seen` is a writable `stat`.
    let found = unsafe { libc::fstatat(folder.as_raw_fd(), name.as_ptr(), &mut seen, libc::AT_SYMLINK_NOFOLLOW) };
    if found == 0 && seen.st_ino == held.ino() && seen.st_dev as u64 == held.dev() {
        // SAFETY: the same folder and name as above.
        unsafe { libc::unlinkat(folder.as_raw_fd(), name.as_ptr(), 0) };
    }
}

/// Writes the bytes to the file the path leads to, after the open file was checked against the path.
fn write_checked(scope: &Scope, raw: &str, options: Resolve, target: &Target, bytes: &[u8]) -> Result<()> {
    let opened = open_for_write(scope, target).map_err(|error| match error.raw_os_error() {
        Some(libc::ELOOP | libc::ENOTDIR) if !scope.whole_computer => Error::from("That path changed while it was being used."),
        _ => jspath::failed(&error, "open", &target.abs_path),
    })?;
    let held = bk_base::os::fstat(&opened.file).map_err(|error| jspath::failed(&error, "fstat", &target.abs_path))?;
    let verdict = (|| {
        if !scope.whole_computer {
            if target.exists && held.nlink() > 1 {
                refuse!("Refusing to write through a hard link: the same file has another name.");
            }
            let again = resolve_scoped_path(scope, raw, Resolve { allow_missing: true, ..options })?;
            let now = bk_base::os::stat(&again.abs_path).map_err(|error| jspath::failed(&error, "stat", &again.abs_path))?;
            if !same_identity(&held, &now) {
                refuse!("That path changed while it was being used.");
            }
        }
        Ok::<(), Error>(())
    })();
    if let Err(error) = verdict {
        if !target.exists {
            // The file was just made, by a path that no longer leads where it was checked.
            #[cfg(unix)]
            take_back(&opened, &held);
        }
        return Err(error);
    }
    let mut file = opened.file;
    file.set_len(0).map_err(|error| jspath::failed(&error, "open", &target.abs_path))?;
    file.write_all(bytes).map_err(|error| jspath::failed(&error, "write", &target.abs_path))
}

/// Opens the target for writing: inside a shared folder through its folders, anywhere else by its path.
fn open_for_write(scope: &Scope, target: &Target) -> std::io::Result<Opened> {
    #[cfg(unix)]
    if let Some(root) = scope.root.as_deref().filter(|_| !scope.whole_computer) {
        return open_beneath(root, &target.abs_path, !target.exists);
    }
    // Windows has no walk through held folders: the path was checked, as the JavaScript host checks it there.
    #[cfg(not(unix))]
    let _ = scope;
    let mut open = OpenOptions::new();
    open.write(true);
    if target.exists {
        // Nothing is cut until the file is known to be the right one.
        open.create(false);
    } else {
        open.create_new(true);
    }
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut open, libc::O_NOFOLLOW);
    let file = open.open(&target.abs_path)?;
    Ok(Opened {
        file,
        #[cfg(unix)]
        home: None,
    })
}

/// Makes a folder.
pub fn node_mkdir(scope: &Scope, payload: &Value) -> Result<Value> {
    let target = resolve_scoped_path(scope, &text_of(payload.at("path")), Resolve { allow_missing: true, forbid_root: true })?;
    if target.exists {
        let stat = std::fs::metadata(&target.abs_path).map_err(|error| jspath::failed(&error, "stat", &target.abs_path))?;
        if !stat.is_dir() {
            refuse!("A non-directory already exists at that path.");
        }
        return Ok(json!({"path": target.display_path, "created": false}));
    }
    let made = if payload.at("recursive") == &Value::Bool(false) { std::fs::create_dir(&target.abs_path) } else { std::fs::create_dir_all(&target.abs_path) };
    made.map_err(|error| jspath::failed(&error, "mkdir", &target.abs_path))?;
    Ok(json!({"path": target.display_path, "created": true}))
}

/// Moves or renames a file or a folder.
pub fn node_move(scope: &Scope, payload: &Value) -> Result<Value> {
    let from = resolve_scoped_path(scope, &text_of(payload.at("from")), Resolve { allow_missing: false, forbid_root: true })?;
    let to = resolve_scoped_path(scope, &text_of(payload.at("to")), Resolve { allow_missing: true, forbid_root: true })?;
    if to.exists && payload.at("overwrite") != &Value::Bool(true) {
        refuse!("Destination already exists. Pass overwrite: true to replace it.");
    }
    if !exists(&dirname(&to.abs_path)) {
        refuse!("Destination parent directory does not exist.");
    }
    if let Err(error) = std::fs::rename(&from.abs_path, &to.abs_path) {
        if error.raw_os_error() != Some(18) {
            return Err(jspath::failed_between(&error, "rename", &from.abs_path, &to.abs_path));
        }
        let stat = std::fs::metadata(&from.abs_path).map_err(|error| jspath::failed(&error, "stat", &from.abs_path))?;
        if !stat.is_file() {
            refuse!("Cannot move directories across filesystems.");
        }
        copy_over(scope, &from.abs_path, &to)?;
        std::fs::remove_file(&from.abs_path).map_err(|error| jspath::failed(&error, "unlink", &from.abs_path))?;
    }
    Ok(json!({"from": from.display_path, "to": to.display_path, "overwritten": to.exists}))
}

/// Copies a file to where a move across disks puts it, never through a hard link of a shared folder.
fn copy_over(scope: &Scope, from: &str, to: &Target) -> Result<()> {
    if !scope.whole_computer && to.exists && bk_base::os::stat(&to.abs_path).is_ok_and(|meta| meta.nlink() > 1) {
        refuse!("Refusing to write through a hard link: the same file has another name.");
    }
    std::fs::copy(from, &to.abs_path).map_err(|error| jspath::failed_between(&error, "copyfile", from, &to.abs_path))?;
    Ok(())
}

/// Deletes a file, a link, or a folder with what is in it when the request says so.
pub fn node_delete(scope: &Scope, payload: &Value) -> Result<Value> {
    let target = resolve_scoped_path(scope, &text_of(payload.at("path")), Resolve { allow_missing: false, forbid_root: true })?;
    let what = target.link_path.clone().unwrap_or_else(|| target.abs_path.clone());
    let stat = std::fs::symlink_metadata(&what).map_err(|error| jspath::failed(&error, "lstat", &what))?;
    let kind = if stat.is_dir() {
        "dir"
    } else if stat.file_type().is_symlink() {
        "symlink"
    } else {
        "file"
    };
    let recursive = payload.at("recursive") == &Value::Bool(true);
    if kind == "dir" && !recursive {
        let empty = std::fs::read_dir(&target.abs_path).map_err(|error| jspath::failed(&error, "scandir", &target.abs_path))?.next().is_none();
        if !empty {
            refuse!("Directory is not empty. Pass recursive: true to delete it.");
        }
        // Node's `rmSync` refuses a folder it was not told to go into, empty or not.
        refuse!("Path is a directory: rm returned EISDIR (is a directory) {what}");
    }
    let removed = if kind == "dir" { std::fs::remove_dir_all(&what) } else { std::fs::remove_file(&what) };
    removed.map_err(|error| jspath::failed(&error, "rm", &what))?;
    Ok(json!({"path": target.display_path, "deleted": true, "kind": kind}))
}

/// What is at a path.
pub fn node_stat(scope: &Scope, payload: &Value) -> Result<Value> {
    let target = resolve_scoped_path(scope, &text_of(payload.at("path")), MISSING)?;
    if !target.exists {
        return Ok(json!({"path": target.display_path, "exists": false}));
    }
    let stat = bk_base::os::stat(&target.abs_path).map_err(|error| jspath::failed(&error, "stat", &target.abs_path))?;
    let kind = if stat.is_dir() {
        "dir"
    } else if stat.is_file() {
        "file"
    } else {
        "other"
    };
    let mode = i64::from(bk_base::os::MetadataExt::mode(&stat) & 0o777);
    Ok(json!({
        "path": target.display_path,
        "exists": true,
        "type": kind,
        "size": stat.len(),
        "mtimeMs": mtime_ms(&stat),
        "mode": mode,
        "isSymlink": target.is_symlink == Some(true),
    }))
}

/// Entries of a folder, by name as the system gives them: sorted by the bytes of the names.
fn entries_of(dir: &str) -> Option<Vec<(String, std::fs::FileType)>> {
    let mut entries: Vec<(String, std::fs::FileType)> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| Some((entry.file_name().to_string_lossy().into_owned(), entry.file_type().ok()?)))
        .collect();
    entries.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
    Some(entries)
}

struct Search<'a> {
    scope: &'a Scope,
    pattern: Option<String>,
    needle: Option<String>,
    max_results: usize,
    max_depth: usize,
    matches: Vec<Value>,
    truncated: bool,
    visited: std::collections::HashSet<String>,
}

impl Search<'_> {
    fn name_matches(&self, name: &str, display: &str) -> bool {
        self.pattern.as_ref().is_none_or(|pattern| js_glob(pattern, name) || js_glob(pattern, display))
    }

    fn full(&mut self) -> bool {
        if self.matches.len() >= self.max_results {
            self.truncated = true;
        }
        self.truncated
    }

    fn walk(&mut self, dir: &str, depth: usize) {
        if self.truncated || depth > self.max_depth {
            return;
        }
        let Ok(real_dir) = real(dir) else { return };
        if !self.scope.whole_computer && !is_inside(self.scope.root.as_deref().unwrap_or("/"), &real_dir) {
            return;
        }
        if !self.visited.insert(real_dir.clone()) {
            return;
        }
        let Some(entries) = entries_of(&real_dir) else { return };
        for (name, kind) in entries {
            if self.truncated {
                return;
            }
            if name == ".git" || name == "node_modules" {
                continue;
            }
            let full = join(&[&real_dir, &name]);
            let (mut real_entry, mut is_dir, mut is_file) = (full.clone(), kind.is_dir(), kind.is_file());
            if kind.is_symlink() {
                let Ok(target) = real(&full) else { continue };
                if !self.scope.whole_computer && !is_inside(self.scope.root.as_deref().unwrap_or("/"), &target) {
                    continue;
                }
                let Ok(stat) = std::fs::metadata(&target) else { continue };
                (real_entry, is_dir, is_file) = (target, stat.is_dir(), stat.is_file());
            }
            let display = if self.scope.whole_computer {
                real_entry.clone()
            } else {
                let rel = relative(self.scope.root.as_deref().unwrap_or("/"), &real_entry);
                if rel.is_empty() { name.clone() } else { rel }
            };
            let named = self.name_matches(&name, &display);
            if is_file && named {
                match self.needle.clone() {
                    Some(needle) => {
                        if self.scan(&real_entry, &display, &needle) {
                            return;
                        }
                    }
                    None => {
                        self.matches.push(json!({"path": display, "type": "file"}));
                        if self.full() {
                            return;
                        }
                    }
                }
            } else if is_dir {
                if self.needle.is_none() && self.pattern.is_some() && named {
                    self.matches.push(json!({"path": display, "type": "dir"}));
                    if self.full() {
                        return;
                    }
                }
                self.walk(&real_entry, depth + 1);
            }
        }
    }

    /// Looks in one file for the text; true when the search is full.
    fn scan(&mut self, file: &str, display: &str, needle: &str) -> bool {
        let Ok(stat) = std::fs::metadata(file) else { return false };
        if stat.len() > MAX_SEARCH_SCAN_BYTES {
            return false;
        }
        let Ok(bytes) = std::fs::read(file) else { return false };
        let text = String::from_utf8_lossy(&bytes);
        if text.contains('\0') {
            return false;
        }
        for (index, line) in split_lines(&text).iter().enumerate() {
            if line.to_lowercase().contains(needle) {
                self.matches.push(json!({"path": display, "type": "file", "line": index + 1, "snippet": js::head(line, 200)}));
                return self.full();
            }
        }
        false
    }
}

/// `text.split(/\r?\n/)`.
fn split_lines(text: &str) -> Vec<&str> {
    text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect()
}

fn js_glob(pattern: &str, value: &str) -> bool {
    crate::exec::glob_match(pattern, value, true)
}

/// Looks for files by name, or for text in them, below a folder.
pub fn node_search(scope: &Scope, payload: &Value) -> Result<Value> {
    let given = if payload.at("path").is_null() { if scope.whole_computer { home() } else { String::new() } } else { js::string(payload.at("path")) };
    let start = resolve_scoped_path(scope, &given, EXISTING)?;
    let stat = std::fs::metadata(&start.abs_path).map_err(|error| jspath::failed(&error, "stat", &start.abs_path))?;
    if !stat.is_dir() {
        refuse!("Search root must be a directory.");
    }
    let pattern = payload.text("pattern").map(js::trim).filter(|pattern| !pattern.is_empty()).map(str::to_owned);
    let query = payload.text("query").filter(|query| !query.is_empty()).map(str::to_lowercase);
    if pattern.is_none() && query.is_none() {
        refuse!("Provide a filename pattern or text query to search.");
    }
    let max_results = positive(payload.at("limit")).map_or(MAX_SEARCH_RESULTS, |limit| (limit.floor() as usize).min(MAX_SEARCH_RESULTS));
    let max_depth = payload
        .at("maxDepth")
        .as_f64()
        .filter(|depth| depth.is_finite() && *depth >= 0.0)
        .map_or(MAX_SEARCH_DEPTH, |depth| (depth.floor() as usize).min(MAX_SEARCH_DEPTH));
    let mut search = Search { scope, pattern, needle: query, max_results, max_depth, matches: Vec::new(), truncated: false, visited: Default::default() };
    search.walk(&start.abs_path, 0);
    Ok(json!({"path": start.display_path, "matches": search.matches, "truncated": search.truncated}))
}

/// Whether a path is a folder, for a caller that has none of its own.
pub fn is_dir(path: &str) -> bool {
    Path::new(path).is_dir()
}
