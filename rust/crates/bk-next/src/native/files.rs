//! Native coding tools. The caller admits each call before dispatch. Only a relative path
//! under the session's workspace is valid, including for every step of a recursive search.

use std::path::{Path, PathBuf};
#[cfg(target_os = "linux")]
use std::{fs::File, sync::Arc};

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::{
    failure::{Failure, Outcome},
    session::Session,
};

pub(super) fn changes(name: &str) -> bool {
    matches!(name, "edit" | "write")
}

pub(super) fn schemas() -> Vec<Value> {
    let tool = |name: &str, description: &str, properties: Value, required: &[&str]| {
        json!({
            "type": "function", "name": name, "description": description, "strict": false,
            "parameters": {"type":"object", "properties":properties, "required":required, "additionalProperties":false}
        })
    };
    let text = json!({"type":"string"});
    // The descriptions also form the prompt's inventory. Keep path conventions
    // there so a second description on every path property isn't needed.
    vec![
        tool(
            "read",
            "Read numbered UTF-8 lines from a workspace-relative file. Offset defaults to 1.",
            json!({
                "filePath":text, "offset":{"type":"integer","minimum":1}, "limit":{"type":"integer","minimum":1,"maximum":2000}
            }),
            &["filePath"],
        ),
        tool("list", "List one workspace-relative directory (default root).", json!({"path":text}), &[]),
        tool("glob", "Match paths with *, ? or ** under a workspace directory (default root).", json!({"pattern":text,"path":text}), &["pattern"]),
        tool(
            "grep",
            "Search UTF-8 files recursively by Rust regex under a workspace directory (default root). Show path, line number and match.",
            json!({"pattern":text,"path":text}),
            &["pattern"],
        ),
        tool(
            "edit",
            "Replace a unique exact oldString in a workspace-relative UTF-8 file.",
            json!({"filePath":text,"oldString":text,"newString":text}),
            &["filePath", "oldString", "newString"],
        ),
        tool(
            "write",
            "Create a new UTF-8 file in an existing workspace-relative directory. Never overwrite.",
            json!({"filePath":text,"content":text}),
            &["filePath", "content"],
        ),
    ]
}

fn check(stop: &CancellationToken) -> Outcome<()> {
    if stop.is_cancelled() { Err(Failure::new("The call was cancelled.")) } else { Ok(()) }
}

#[cfg(target_os = "linux")]
impl Session {
    // Bind before the model or an approval hook can run. A failed open cannot
    // silently gain access to a directory created later during the same session.
    pub(in crate::session) fn pin_native_workspace(&self, path: &Path) -> bool {
        match self.native_root.get() {
            Some(Ok(root)) => confined::verify(root, path).is_ok(),
            Some(Err(_)) => false,
            None => self.native_root.get_or_init(|| confined::pin(path).map(Arc::new)).is_ok(),
        }
    }
}

struct Workspace {
    path: PathBuf,
    #[cfg(target_os = "linux")]
    pinned: Arc<File>,
}

pub(super) async fn run(_session: &Session, path: &Path, name: &str, args: &Value, stop: &CancellationToken) -> Outcome<String> {
    let workspace = Workspace {
        path: path.to_owned(),
        #[cfg(target_os = "linux")]
        pinned: _session.native_root.get().ok_or_else(|| Failure::new("This session has no workspace directory."))?.clone()?,
    };
    workspace.run(name, args, stop).await
}

impl Workspace {
    async fn run(self, name: &str, args: &Value, stop: &CancellationToken) -> Outcome<String> {
        check(stop)?;
        let request = confined::Request::parse(name, args)?;
        check(stop)?;
        let stop = stop.clone();
        // Always join the worker. A cancellation racing a committed rename must not
        // turn a successful change into a failure or lose its completion receipt.
        tokio::task::spawn_blocking(move || request.execute(&self, &stop)).await.map_err(|_| Failure::new("File worker stopped."))?
    }
}
mod confined {
    #[cfg(target_os = "linux")]
    use std::{
        ffi::CString,
        fs::{self, File, Metadata, OpenOptions},
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::{
                ffi::OsStrExt,
                fs::{MetadataExt, OpenOptionsExt},
            },
        },
        path::PathBuf,
    };
    use std::{
        io::{self, Read, Write},
        path::{Component, Path},
    };

    use regex::{Regex, RegexBuilder};
    use serde_json::Value;
    #[cfg(target_os = "linux")]
    use tempfile::NamedTempFile;
    use tokio_util::sync::CancellationToken;

    use super::{Workspace, check};
    use crate::{
        caps::{READ_DEFAULT_MAX_BYTES, READ_DEFAULT_MAX_LINES, READ_HARD_MAX_BYTES, READ_HARD_MAX_LINES},
        failure::{Failure, Outcome},
    };

    const FILE_BYTES: usize = 2 * 1024 * 1024;
    const INPUT_BYTES: usize = 256 * 1024;
    const SEARCH_BYTES: usize = 4 * 1024 * 1024;
    const ENTRIES: usize = 4096;
    const RESULTS: usize = 200;
    const DEPTH: usize = 12;
    const PATH_BYTES: usize = 4095;
    #[cfg(target_os = "linux")]
    const BENEATH: u64 = libc::RESOLVE_NO_SYMLINKS | libc::RESOLVE_NO_MAGICLINKS | libc::RESOLVE_BENEATH | libc::RESOLVE_NO_XDEV;

    fn failure(error: io::Error) -> Failure {
        Failure::new(format!("Workspace file operation failed. {error}"))
    }

    // Never resolve an untrusted path twice with separate canonicalization and open calls.
    // O_PATH lets us reject FIFOs, devices and sockets before opening them for I/O.
    #[cfg(target_os = "linux")]
    fn open(at: i32, path: &Path, flags: i32, mode: u64, resolve: u64) -> Outcome<File> {
        let name = CString::new(path.as_os_str().as_bytes()).map_err(|_| Failure::new("Invalid path."))?;
        // SAFETY: open_how consists of integer fields. Any future fields must start as zero.
        let mut how: libc::open_how = unsafe { std::mem::zeroed() };
        how.flags = (flags | libc::O_CLOEXEC) as u64;
        how.mode = mode;
        how.resolve = resolve;
        // SAFETY: both inputs remain valid for the whole syscall. No fallback to path-based I/O.
        let fd = unsafe { libc::syscall(libc::SYS_openat2, at, name.as_ptr(), &how, std::mem::size_of_val(&how)) };
        if fd < 0 {
            return Err(failure(io::Error::last_os_error()));
        }
        // SAFETY: openat2 returned a new descriptor and this is its sole owner.
        Ok(unsafe { File::from_raw_fd(fd as i32) })
    }

    fn validate_root(path: &Path) -> Outcome<()> {
        if !path.is_absolute() || path.parent().is_none() || path.components().any(|part| part == Component::ParentDir) {
            return Err(Failure::new("A workspace directory is required."));
        }
        Ok(())
    }

    // The workspace supplies this absolute path. An ordinary symlink anywhere
    // in it is valid. Kernel magic links and the filesystem root are not.
    #[cfg(target_os = "linux")]
    fn directory(path: &Path) -> Outcome<File> {
        validate_root(path)?;
        open(libc::AT_FDCWD, path, libc::O_PATH | libc::O_DIRECTORY, 0, libc::RESOLVE_NO_MAGICLINKS)
    }

    #[cfg(target_os = "linux")]
    fn identity(meta: Metadata) -> (u64, u64) {
        (meta.dev(), meta.ino())
    }

    #[cfg(target_os = "linux")]
    pub(super) fn pin(path: &Path) -> Outcome<File> {
        let root = directory(path)?;
        if identity(root.metadata().map_err(failure)?) == identity(fs::metadata("/").map_err(failure)?) {
            return Err(Failure::new("A workspace directory is required."));
        }
        Ok(root)
    }

    #[cfg(target_os = "linux")]
    pub(super) fn verify(root: &File, path: &Path) -> Outcome<()> {
        let current = directory(path)?;
        if identity(root.metadata().map_err(failure)?) != identity(current.metadata().map_err(failure)?) {
            return Err(Failure::new("The workspace directory changed. Reopen the session."));
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    fn lookup(root: &File, path: &str) -> Outcome<File> {
        open(root.as_raw_fd(), Path::new(path), libc::O_PATH, 0, BENEATH)
    }

    // The only magic links we follow are our own already verified, still-open descriptors.
    #[cfg(target_os = "linux")]
    fn descriptor(file: &File) -> PathBuf {
        PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()))
    }

    #[cfg(target_os = "linux")]
    fn regular(meta: &Metadata) -> bool {
        meta.is_file() && meta.nlink() == 1 && meta.mode() & 0o6000 == 0
    }

    #[cfg(target_os = "linux")]
    fn same(a: &Metadata, b: &Metadata) -> bool {
        regular(a) && regular(b) && a.dev() == b.dev() && a.ino() == b.ino()
    }

    #[cfg(target_os = "linux")]
    fn text(file: &File, limit: usize, editing: bool) -> Outcome<(File, String)> {
        let meta = file.metadata().map_err(failure)?;
        if !regular(&meta) || meta.len() > limit as u64 {
            return Err(Failure::new("Expected a single-link regular file within the size limit."));
        }
        let mut handle =
            OpenOptions::new().read(true).write(editing).custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY).open(descriptor(file)).map_err(failure)?;
        if !same(&meta, &handle.metadata().map_err(failure)?) {
            return Err(Failure::new("File changed while opening."));
        }
        if editing {
            // SAFETY: the descriptor is owned by handle. Its close releases the advisory lock.
            if unsafe { libc::flock(handle.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
                return Err(Failure::new("File is busy."));
            }
        }
        let mut content = String::new();
        (&mut handle).take(limit as u64 + 1).read_to_string(&mut content).map_err(failure)?;
        if content.len() > limit || content.contains('\0') {
            return Err(Failure::new("Expected bounded UTF-8 text."));
        }
        Ok((handle, content))
    }

    fn allowed(part: &str) -> bool {
        let name = part.to_ascii_lowercase();
        !part.is_empty()
            && !name.starts_with(".botkins-stage-")
            && !(cfg!(windows)
                && (part.ends_with([' ', '.'])
                    || part.contains('~')
                    || matches!(name.split('.').next(), Some("nul" | "prn" | "aux" | "con" | "conin$" | "conout$"))
                    || name.starts_with("com") && name[3..].starts_with(char::is_numeric)
                    || name.starts_with("lpt") && name[3..].starts_with(char::is_numeric)))
            && !part.chars().any(char::is_control)
            && !part.contains(['\\', ':'])
            && !matches!(
                name.as_str(),
                "." | ".."
                    | ".git"
                    | ".hg"
                    | ".svn"
                    | ".ssh"
                    | ".aws"
                    | ".botkins"
                    | ".codex"
                    | ".netrc"
                    | ".npmrc"
                    | ".pypirc"
                    | ".env"
                    | "id_rsa"
                    | "id_ed25519"
                    | "id_ecdsa"
            )
            && !name.starts_with(".env.")
            && !name.ends_with(".pem")
            && !name.ends_with(".key")
    }

    fn relative(path: &str, folder: bool) -> Outcome<String> {
        if folder && path == "." {
            return Ok(".".to_owned());
        }
        let path = path.strip_prefix("./").unwrap_or(path);
        if path.len() > PATH_BYTES || !path.split('/').all(allowed) {
            return Err(Failure::new("Use a workspace-relative path without parent segments or protected files."));
        }
        Ok(path.to_owned())
    }

    fn compile(pattern: &str, glob: bool) -> Outcome<Regex> {
        if pattern.is_empty() || pattern.len() > 256 {
            return Err(Failure::new("Provide a pattern of 1 to 256 bytes."));
        }
        let source = if glob {
            let mut regex = String::from(r"\A");
            let mut chars = pattern.chars().peekable();
            while let Some(c) = chars.next() {
                match c {
                    '*' if chars.next_if_eq(&'*').is_some() => {
                        regex.push_str(if chars.next_if_eq(&'/').is_some() { "(?:.*/)?" } else { ".*" });
                    }
                    '*' => regex.push_str("[^/]*"),
                    '?' => regex.push_str("[^/]"),
                    other => regex.push_str(&regex::escape(&other.to_string())),
                }
            }
            regex.push_str(r"\z");
            regex
        } else {
            pattern.to_owned()
        };
        RegexBuilder::new(&source)
            .size_limit(256 * 1024)
            .dfa_size_limit(1024 * 1024)
            .nest_limit(32)
            .build()
            .map_err(|_| Failure::new("Invalid or overly complex search pattern."))
    }

    pub(super) enum Request {
        Read(String, usize, Option<usize>),
        List(String),
        Glob(String, Regex),
        Grep(String, Regex),
        Edit(String, String, String),
        Write(String, String),
    }

    impl Request {
        pub(super) fn parse(name: &str, args: &Value) -> Outcome<Self> {
            let fields = args.as_object().ok_or_else(|| Failure::new("Expected an argument object."))?;
            let valid: &[&str] = match name {
                "read" => &["filePath", "offset", "limit"],
                "list" => &["path"],
                "glob" | "grep" => &["path", "pattern"],
                "edit" => &["filePath", "oldString", "newString"],
                "write" => &["filePath", "content"],
                _ => return Err(Failure::new("Unknown file tool.")),
            };
            if fields.keys().any(|key| !valid.contains(&key.as_str())) {
                return Err(Failure::new("Unknown file argument."));
            }
            let string = |key: &str| {
                fields
                    .get(key)
                    .and_then(Value::as_str)
                    .filter(|s| s.len() <= INPUT_BYTES && !s.contains('\0'))
                    .ok_or_else(|| Failure::new(format!("Invalid or oversized {key}.")))
            };
            let number = |key: &str, max: usize| -> Outcome<Option<usize>> {
                let Some(v) = fields.get(key) else { return Ok(None) };
                v.as_u64().filter(|n| *n > 0 && *n <= max as u64).map(|n| Some(n as usize)).ok_or_else(|| Failure::new(format!("Invalid {key}.")))
            };
            let file = || relative(string("filePath")?, false);
            let folder = || relative(if fields.contains_key("path") { string("path")? } else { "." }, true);
            match name {
                "read" => Ok(Self::Read(file()?, number("offset", FILE_BYTES + 1)?.unwrap_or(1), number("limit", READ_HARD_MAX_LINES)?)),
                "list" => Ok(Self::List(folder()?)),
                "glob" => Ok(Self::Glob(folder()?, compile(string("pattern")?, true)?)),
                "grep" => Ok(Self::Grep(folder()?, compile(string("pattern")?, false)?)),
                "edit" => {
                    let (old, new) = (string("oldString")?, string("newString")?);
                    if old.is_empty() || old == new {
                        return Err(Failure::new("Provide a non-empty match and a different replacement."));
                    }
                    Ok(Self::Edit(file()?, old.to_owned(), new.to_owned()))
                }
                "write" => Ok(Self::Write(file()?, string("content")?.to_owned())),
                _ => Err(Failure::new("Unknown file tool.")),
            }
        }

        pub(super) fn execute(self, workspace: &Workspace, stop: &CancellationToken) -> Outcome<String> {
            check(stop)?;
            #[cfg(not(target_os = "linux"))]
            {
                validate_root(&workspace.path)?;
                portable::execute(self, &workspace.path, stop)
            }
            #[cfg(target_os = "linux")]
            {
                // Reject a changed alias. Even if it is swapped again after
                // this check, every operation uses the original descriptor.
                let root = workspace.pinned.as_ref();
                verify(root, &workspace.path)?;
                match self {
                    Self::Read(path, offset, limit) => {
                        let (_, content) = text(&lookup(root, &path)?, FILE_BYTES, false)?;
                        numbered(&content, offset, limit, stop)
                    }
                    Self::Write(path, content) => {
                        let (parent, name) = path.rsplit_once('/').unwrap_or((".", &path));
                        let folder = lookup(root, parent)?;
                        let dir = descriptor(&folder);
                        check(stop)?;
                        let mut temp = NamedTempFile::new_in(&dir).map_err(failure)?;
                        temp.write_all(content.as_bytes()).map_err(failure)?;
                        let before = folder.metadata().map_err(failure)?;
                        let now = lookup(root, parent)?.metadata().map_err(failure)?;
                        if (before.dev(), before.ino()) != (now.dev(), now.ino()) {
                            return Err(Failure::new("Directory changed while creating the file."));
                        }
                        publish(temp, dir.join(name), false, stop)?;
                        Ok(format!("Created {path} ({} bytes).", content.len()))
                    }
                    Self::Edit(path, old, new) => edit(root, &path, &old, &new, stop),
                    Self::List(ref path) | Self::Grep(ref path, _) | Self::Glob(ref path, _) => walk(
                        path,
                        &self,
                        stop,
                        |path| lookup(root, path).and_then(|d| fs::read_dir(descriptor(&d)).map_err(failure)),
                        |path, limit| text(&lookup(root, path)?, limit, false).map(|(_, s)| s),
                    ),
                }
            }
        }
    }

    // Both operations prepare complete files in the pinned directory. Before this
    // point cancellation drops the temporary file without touching the target.
    #[cfg(target_os = "linux")]
    fn publish(temp: NamedTempFile, target: PathBuf, replace: bool, stop: &CancellationToken) -> Outcome<()> {
        check(stop)?;
        let result = if replace { temp.persist(target) } else { temp.persist_noclobber(target) };
        result.map(|_| ()).map_err(|error| failure(error.error))
    }

    #[cfg(target_os = "linux")]
    fn edit(root: &File, path: &str, old: &str, new: &str, stop: &CancellationToken) -> Outcome<String> {
        let (parent, name) = path.rsplit_once('/').unwrap_or((".", path));
        let folder = lookup(root, parent)?;
        let input = lookup(&folder, name)?;
        let before = input.metadata().map_err(failure)?;
        let (_lock, content) = text(&input, FILE_BYTES, true)?;
        let Some(at) = content.find(old) else { return Err(Failure::new("No matching text. Read the file first.")) };
        if content.rfind(old) != Some(at) {
            return Err(Failure::new("More than one match. Provide more surrounding text."));
        }
        let size = content.len() - old.len() + new.len();
        if size > FILE_BYTES {
            return Err(Failure::new("Edited file would exceed the size limit."));
        }
        // Prepare the whole replacement first. A short write cannot truncate the original.
        // The rename stays in the pinned directory and never follows the destination.
        let dir = descriptor(&folder);
        check(stop)?;
        let mut temp = NamedTempFile::new_in(&dir).map_err(failure)?;
        temp.write_all(&content.as_bytes()[..at]).map_err(failure)?;
        temp.write_all(new.as_bytes()).map_err(failure)?;
        temp.write_all(&content.as_bytes()[at + old.len()..]).map_err(failure)?;
        temp.as_file().set_permissions(before.permissions()).map_err(failure)?;
        let now = lookup(root, path)?.metadata().map_err(failure)?;
        if !same(&before, &now)
            || (before.ctime(), before.ctime_nsec()) != (now.ctime(), now.ctime_nsec())
            || !same(&now, &lookup(&folder, name)?.metadata().map_err(failure)?)
        {
            return Err(Failure::new("File changed during editing. Read it again."));
        }
        publish(temp, dir.join(name), true, stop)?;
        Ok(format!("Updated {path} ({size} bytes)."))
    }

    fn numbered(content: &str, offset: usize, limit: Option<usize>, stop: &CancellationToken) -> Outcome<String> {
        check(stop)?;
        let max = if limit.is_some() { READ_HARD_MAX_BYTES } else { READ_DEFAULT_MAX_BYTES };
        let mut out = String::new();
        for (at, line) in content.lines().enumerate().skip(offset - 1) {
            let numbered = format!("{}: {line}\n", at + 1);
            if at + 1 - offset >= limit.unwrap_or(READ_DEFAULT_MAX_LINES) || out.len() + numbered.len() + 80 > max {
                if out.is_empty() {
                    return Err(Failure::new("Line exceeds the read limit."));
                }
                out.push_str(&format!("[Output truncated. Continue reading with offset {}.]", at + 1));
                break;
            }
            out.push_str(&numbered);
        }
        Ok(out)
    }

    #[cfg(any(test, not(target_os = "linux")))]
    mod portable;

    trait Entry {
        fn details(self) -> io::Result<Option<(String, bool)>>;
    }

    macro_rules! directory_entry {
        ($entry:ty) => {
            impl Entry for $entry {
                fn details(self) -> io::Result<Option<(String, bool)>> {
                    let kind = self.file_type()?;
                    Ok(self.file_name().into_string().ok().filter(|_| kind.is_dir() || kind.is_file()).map(|name| (name, kind.is_dir())))
                }
            }
        };
    }
    #[cfg(target_os = "linux")]
    directory_entry!(fs::DirEntry);
    #[cfg(any(test, not(target_os = "linux")))]
    directory_entry!(cap_std::fs::DirEntry);

    fn walk<E: Entry, I: Iterator<Item = io::Result<E>>>(
        base: &str,
        request: &Request,
        stop: &CancellationToken,
        list_dir: impl Fn(&str) -> Outcome<I>,
        read: impl Fn(&str, usize) -> Outcome<String>,
    ) -> Outcome<String> {
        let mut todo = vec![(base.to_owned(), 0)];
        let mut remaining = SEARCH_BYTES;
        let mut seen: usize = 0;
        let mut count = 0;
        let mut out = String::new();
        let mut partial = false;
        let list = matches!(request, Request::List(_));
        let mut emit = |line: &str| {
            if count >= RESULTS || out.len() + line.len() + 64 > READ_DEFAULT_MAX_BYTES {
                return false;
            }
            out.push_str(line);
            out.push('\n');
            count += 1;
            true
        };
        'walk: while let Some((path, depth)) = todo.pop() {
            check(stop)?;
            let dir = match list_dir(&path) {
                Ok(dir) => dir,
                Err(e) if depth == 0 => return Err(e),
                Err(_) => {
                    partial = true;
                    continue;
                }
            };
            let mut entries = Vec::new();
            for entry in dir {
                if seen.is_multiple_of(128) {
                    check(stop)?;
                }
                if seen >= ENTRIES {
                    partial = true;
                    break;
                }
                seen += 1;
                let Ok(entry) = entry else {
                    partial = true;
                    continue;
                };
                match entry.details() {
                    Ok(Some((name, dir))) if allowed(&name) => entries.push((name, dir)),
                    Err(_) => partial = true,
                    _ => {}
                }
            }
            entries.sort_unstable();
            for (name, is_dir) in entries {
                let child = if path == "." { name.clone() } else { format!("{path}/{name}") };
                if child.len() > PATH_BYTES {
                    partial = true;
                    continue;
                }
                if list {
                    let suffix = if is_dir { "/" } else { "" };
                    if !emit(&format!("{child}{suffix}")) {
                        partial = true;
                        break 'walk;
                    }
                    continue;
                }
                if is_dir {
                    if matches!(name.as_str(), "target" | "node_modules" | "__pycache__" | ".venv") {
                        continue;
                    }
                    if depth < DEPTH && seen < ENTRIES {
                        todo.push((child, depth + 1));
                    } else {
                        partial = true;
                    }
                    continue;
                }
                if let Request::Glob(_, pattern) = request {
                    let relative = if base == "." { child.as_str() } else { &child[base.len() + 1..] };
                    if pattern.is_match(relative) && !emit(&child) {
                        partial = true;
                        break 'walk;
                    }
                } else if let Request::Grep(_, pattern) = request {
                    check(stop)?;
                    let limit = remaining.min(INPUT_BYTES);
                    let Ok(content) = read(&child, limit) else {
                        remaining = remaining.saturating_sub(limit);
                        partial = true;
                        continue;
                    };
                    remaining -= content.len();
                    for (idx, line) in content.lines().enumerate() {
                        if pattern.is_match(line) && !emit(&format!("{child}:{}:{line}", idx + 1)) {
                            partial = true;
                            break 'walk;
                        }
                    }
                    if remaining == 0 {
                        partial = true;
                        break 'walk;
                    }
                }
            }
            if seen >= ENTRIES {
                partial = true;
                break;
            }
        }
        if partial {
            out.push_str("[Partial results. Narrow the search.]");
        }
        Ok(out)
    }

    #[cfg(all(test, target_os = "linux"))]
    mod tests {
        use super::*;

        #[test]
        fn cancellation_after_staging_leaves_no_partial_file() {
            let dir = tempfile::tempdir().unwrap();
            let original = dir.path().join("existing");
            let created = dir.path().join("new");
            fs::write(&original, "before").unwrap();
            for (target, replace) in [(&original, true), (&created, false)] {
                let stop = CancellationToken::new();
                let mut temp = NamedTempFile::new_in(dir.path()).unwrap();
                temp.write_all(b"after").unwrap();
                stop.cancel();
                let error = publish(temp, target.clone(), replace, &stop).unwrap_err();
                assert_eq!(error.message, "The call was cancelled.");
                assert_eq!(fs::read_to_string(&original).unwrap(), "before");
                assert!(!created.exists());
                assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
            }
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use std::{
        fs,
        os::unix::{
            fs::{PermissionsExt, symlink},
            net::UnixListener,
        },
    };

    use super::*;

    fn workspace(root: &Path) -> Outcome<Workspace> {
        Ok(Workspace { path: root.to_owned(), pinned: Arc::new(confined::pin(root)?) })
    }

    async fn run(root: &Path, name: &str, args: &Value) -> Outcome<String> {
        workspace(root)?.run(name, args, &CancellationToken::new()).await
    }

    #[tokio::test]
    async fn cancellation_before_dispatch_or_while_queued_never_mutates() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("existing");
        fs::write(&original, "before").unwrap();
        for (name, args) in
            [("write", json!({"filePath":"new","content":"after"})), ("edit", json!({"filePath":"existing","oldString":"before","newString":"after"}))]
        {
            let stop = CancellationToken::new();
            let queued = confined::Request::parse(name, &args).unwrap();
            stop.cancel();
            let rejected = workspace(dir.path()).unwrap().run(name, &args, &stop).await.unwrap_err();
            assert_eq!(rejected.message, "The call was cancelled.");
            assert_eq!(queued.execute(&workspace(dir.path()).unwrap(), &stop).unwrap_err(), rejected);
            assert_eq!(fs::read_to_string(&original).unwrap(), "before");
            assert!(!dir.path().join("new").exists());
        }
    }

    #[test]
    fn exposes_only_file_tools_with_matching_write_permissions() {
        let tools = schemas();
        let names: Vec<_> = tools.iter().map(|tool| tool["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["read", "list", "glob", "grep", "edit", "write"]);
        for tool in tools {
            let name = tool["name"].as_str().unwrap();
            assert!(crate::rules::NATIVE_TOOLS.contains(&name));
            assert_eq!(changes(name), !crate::rules::NATIVE_READ_TOOLS.contains(&name));
            assert_eq!(tool["type"], "function");
            assert_eq!(tool["parameters"]["additionalProperties"], false);
        }
    }

    #[tokio::test]
    async fn navigate_create_edit_and_verify_without_overwriting() {
        let dir = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(dir.path()).unwrap();
        fs::create_dir(base.join("physical")).unwrap();
        symlink("physical", base.join("alias")).unwrap();
        symlink("physical/linked", base.join("linked")).unwrap();
        for name in ["physical/direct", "alias/ancestor", "linked"] {
            fs::create_dir(base.join("physical").join(name.rsplit('/').next().unwrap())).unwrap();
            exercise_file_tools(&base.join(name)).await;
        }
    }

    async fn exercise_file_tools(root: &Path) {
        fs::create_dir(root.join("src")).unwrap();
        let create = json!({"filePath":"src/a.rs","content":"alpha\nbeta\ngamma\n"});
        run(root, "write", &create).await.unwrap();
        assert!(run(root, "write", &create).await.is_err());
        assert_eq!(run(root, "list", &json!({})).await.unwrap(), "src/\n");
        assert_eq!(run(root, "glob", &json!({"pattern":"**/*.rs"})).await.unwrap(), "src/a.rs\n");
        assert_eq!(run(root, "glob", &json!({"path":"src","pattern":"?.rs"})).await.unwrap(), "src/a.rs\n");
        assert_eq!(run(root, "grep", &json!({"pattern":"^be.a$"})).await.unwrap(), "src/a.rs:2:beta\n");
        let path = root.join("src/a.rs");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o750)).unwrap();
        run(root, "edit", &json!({"filePath":"src/a.rs","oldString":"beta","newString":"β"})).await.unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "alpha\nβ\ngamma\n");
        assert_eq!(fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o750);
        let read = run(root, "read", &json!({"filePath":"./src/a.rs","offset":2,"limit":1})).await.unwrap();
        assert!(read.starts_with("2: β\n") && read.contains("offset 3"));
    }

    #[tokio::test]
    async fn refuses_socket_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let _socket = UnixListener::bind(root.join("socket")).unwrap();
        assert!(run(root, "read", &json!({"filePath":"socket"})).await.is_err());
        assert!(run(root, "edit", &json!({"filePath":"socket","oldString":"private","newString":"bad"})).await.is_err());
        assert!(!run(root, "glob", &json!({"pattern":"**"})).await.unwrap().contains("socket"));
    }

    #[tokio::test]
    async fn refuses_links_special_files_and_escapes_even_in_search() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        fs::create_dir(&root).unwrap();
        let outside = dir.path().join("outside");
        fs::write(&outside, "private").unwrap();
        symlink(dir.path(), root.join("out")).unwrap();
        symlink(&outside, root.join("linked")).unwrap();
        fs::hard_link(&outside, root.join("hard")).unwrap();

        fs::write(root.join(".env"), "private").unwrap();
        fs::create_dir(root.join(".git")).unwrap();
        fs::write(root.join(".git/config"), "private").unwrap();
        let alias = dir.path().join("alias");
        symlink(&root, &alias).unwrap();
        for root in [root, alias] {
            for path in ["../outside", "x/../../outside", "/etc/passwd", "out/outside", "linked", "hard", ".env", ".git/config", "..\\outside", "a\0b"] {
                assert!(run(&root, "read", &json!({"filePath":path})).await.is_err(), "{path}");
                assert!(run(&root, "edit", &json!({"filePath":path,"oldString":"private","newString":"bad"})).await.is_err(), "{path}");
            }
            for path in ["out/new", "../new", "linked", "hard", ".git/new"] {
                assert!(run(&root, "write", &json!({"filePath":path,"content":"bad"})).await.is_err(), "{path}");
            }
            assert!(run(&root, "list", &json!({"path":"out"})).await.is_err());
            assert!(run(&root, "grep", &json!({"path":"out","pattern":"private"})).await.is_err());
            assert!(!run(&root, "grep", &json!({"pattern":"private"})).await.unwrap().contains("private"));
            assert!(!run(&root, "glob", &json!({"pattern":"**"})).await.unwrap().contains("outside"));
        }
        assert_eq!(fs::read_to_string(outside).unwrap(), "private");
        assert!(!dir.path().join("new").exists());
    }

    #[test]
    fn aliases_cannot_name_the_filesystem_root_or_use_magic_links() {
        use std::os::fd::AsRawFd;

        let dir = tempfile::tempdir().unwrap();
        let alias = dir.path().join("alias");
        symlink("/", &alias).unwrap();
        let handle = File::open(dir.path()).unwrap();
        let magic = dir.path().join("magic");
        symlink(format!("/proc/self/fd/{}", handle.as_raw_fd()), &magic).unwrap();
        for invalid in [Path::new("/"), Path::new("relative"), &dir.path().join(".."), &alias, &magic] {
            assert!(workspace(invalid).is_err(), "{invalid:?}");
        }
    }

    #[tokio::test]
    async fn rejects_ambiguous_edits_and_invalid_or_unbounded_inputs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("f"), "aaa").unwrap();
        for old in ["", "missing", "a", "aa"] {
            assert!(run(root, "edit", &json!({"filePath":"f","oldString":old,"newString":"new"})).await.is_err());
        }
        assert_eq!(fs::read_to_string(root.join("f")).unwrap(), "aaa");
        for args in [json!({"filePath":"f","offset":0}), json!({"filePath":"f","limit":2001}), json!({"filePath":"f","unknown":true})] {
            assert!(run(root, "read", &args).await.is_err());
        }
        assert!(run(root, "grep", &json!({"pattern":"["})).await.is_err());
        assert!(run(root, "shell", &json!({})).await.is_err());
        assert!(run(root, "write", &json!({"filePath":"big","content":"X".repeat(256*1024+1)})).await.is_err());
        assert!(!root.join("big").exists());
        for bytes in [vec![0, 1], vec![255], vec![b'x'; 2 * 1024 * 1024 + 1]] {
            fs::write(root.join("f"), bytes).unwrap();
            assert!(run(root, "read", &json!({"filePath":"f"})).await.is_err());
        }
        fs::write(root.join("f"), "hello\n".repeat(5000)).unwrap();
        let grep = run(root, "grep", &json!({"pattern":"hello"})).await.unwrap();
        assert!(grep.contains("Partial results") && grep.len() <= crate::caps::READ_DEFAULT_MAX_BYTES);
        let read = run(root, "read", &json!({"filePath":"f"})).await.unwrap();
        assert!(read.contains("offset 501") && read.len() <= crate::caps::READ_DEFAULT_MAX_BYTES);
    }
}
