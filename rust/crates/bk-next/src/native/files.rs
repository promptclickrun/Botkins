//! Native coding tools. The caller admits each call before dispatch. Only a relative path
//! under the session's workspace is valid, including for every step of a recursive search.

mod outline;
mod ranges;
mod revision;
mod runs;
mod search;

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
    let mut schemas = vec![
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
    ];
    if bk_base::experiments::enabled("ranges") {
        schemas[0]["parameters"]["properties"]["ranges"] = ranges::schema();
    }
    if bk_base::experiments::enabled("grep-context") {
        let fields = &mut schemas[3]["parameters"]["properties"];
        fields["context"] =
            json!({"type":"integer","minimum":0,"maximum":10,"description":"Lines before and after each hit. Include a match count and revision."});
        fields["matchOffset"] = json!({"type":"integer","minimum":0,"description":"Skip this many matching lines from the previous scan."});
    }
    schemas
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
        let inspected = match &request {
            confined::Request::Ranges(path, _) => Some(Some(path.clone())),
            confined::Request::Grep(_, _, Some(_)) => Some(None),
            _ => None,
        };
        let revision = if let Some(operand) = &inspected {
            #[cfg(target_os = "linux")]
            confined::verify(&self.pinned, &self.path)?;
            #[cfg(not(target_os = "linux"))]
            confined::validate_root(&self.path)?;
            let before = revision::capture(&self.path, operand.as_deref(), &stop).await?;
            Some((before, self.path.clone(), stop.clone()))
        } else {
            None
        };
        // Always join the worker. A cancellation racing a committed rename must not
        // turn a successful change into a failure or lose its completion receipt.
        let text = tokio::task::spawn_blocking(move || request.execute(&self, &stop)).await.map_err(|_| Failure::new("File worker stopped."))??;
        if let Some((before, root, stop)) = revision {
            let after = revision::capture(&root, inspected.as_ref().and_then(|path| path.as_deref()), &stop).await?;
            return before.annotate(after, text);
        }
        Ok(text)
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

    use super::{Workspace, check, ranges, search};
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

    pub(super) fn validate_root(path: &Path) -> Outcome<()> {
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
        Read(String, Option<usize>, Option<usize>),
        Ranges(String, ranges::Selection),
        List(String),
        Glob(String, Regex),
        Grep(String, Regex, Option<search::Window>),
        Edit(String, String, String),
        Write(String, String),
    }

    impl Request {
        pub(super) fn parse(name: &str, args: &Value) -> Outcome<Self> {
            let fields = args.as_object().ok_or_else(|| Failure::new("Expected an argument object."))?;
            let valid: &[&str] = match name {
                "read" if bk_base::experiments::enabled("ranges") => &["filePath", "offset", "limit", "ranges"],
                "read" => &["filePath", "offset", "limit"],
                "grep" if bk_base::experiments::enabled("grep-context") => &["path", "pattern", "context", "matchOffset"],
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
                "read" if fields.contains_key("ranges") => Ok(Self::Ranges(file()?, ranges::parse(args, FILE_BYTES + 1)?)),
                "read" => Ok(Self::Read(file()?, number("offset", FILE_BYTES + 1)?, number("limit", READ_HARD_MAX_LINES)?)),
                "list" => Ok(Self::List(folder()?)),
                "glob" => Ok(Self::Glob(folder()?, compile(string("pattern")?, true)?)),
                "grep" => Ok(Self::Grep(
                    folder()?,
                    compile(string("pattern")?, false)?,
                    (fields.contains_key("context") || fields.contains_key("matchOffset")).then(|| search::Window::parse(args)).transpose()?,
                )),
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
                    Self::Ranges(path, requested) => {
                        let (_, content) = text(&lookup(root, &path)?, FILE_BYTES, false)?;
                        ranges::project(&path, &content, &requested, stop)
                    }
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
                    Self::List(ref path) | Self::Grep(ref path, _, _) | Self::Glob(ref path, _) => walk(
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

    fn numbered(content: &str, offset: Option<usize>, limit: Option<usize>, stop: &CancellationToken) -> Outcome<String> {
        check(stop)?;
        let implicit = offset.is_none() && limit.is_none();
        let offset = offset.unwrap_or(1);
        let max = if limit.is_some() { READ_HARD_MAX_BYTES } else { READ_DEFAULT_MAX_BYTES };
        let mut out = String::new();
        for (at, line) in content.lines().enumerate().skip(offset - 1) {
            let numbered = format!("{}: {line}\n", at + 1);
            if at + 1 - offset >= limit.unwrap_or(READ_DEFAULT_MAX_LINES) || out.len() + numbered.len() + 80 > max {
                if out.is_empty() {
                    return Err(Failure::new("Line exceeds the read limit."));
                }
                if implicit
                    && bk_base::experiments::enabled("read-runs")
                    && let Some(shown) = super::runs::preview(content, at + 1, stop)?
                {
                    return Ok(shown);
                }
                if implicit
                    && bk_base::experiments::enabled("log-outline")
                    && let Some(shown) = super::outline::preview(content, at + 1, stop)?
                {
                    return Ok(shown);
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
        fn details(&self) -> io::Result<Option<(String, bool)>>;
        fn size(&self) -> io::Result<u64>;
    }

    macro_rules! directory_entry {
        ($entry:ty) => {
            impl Entry for $entry {
                fn size(&self) -> io::Result<u64> {
                    Ok(self.metadata()?.len())
                }
                fn details(&self) -> io::Result<Option<(String, bool)>> {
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

    fn matching_lines(pattern: &Regex, path: &str, text: &str, stop: &CancellationToken, emit: &mut impl FnMut(&str) -> bool) -> Outcome<bool> {
        for (idx, line) in text.lines().enumerate() {
            if idx.is_multiple_of(256) {
                check(stop)?;
            }
            if pattern.is_match(line) && !emit(&format!("{path}:{}:{line}", idx + 1)) {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn walk<E: Entry, I: Iterator<Item = io::Result<E>>>(
        base: &str,
        request: &Request,
        stop: &CancellationToken,
        list_dir: impl Fn(&str) -> Outcome<I>,
        read: impl Fn(&str, usize) -> Outcome<String>,
    ) -> Outcome<String> {
        let mut todo = vec![(base.to_owned(), 0)];
        let mut remaining = SEARCH_BYTES;
        let mut context = match request {
            Request::Grep(_, _, Some(window)) => Some(search::Context::new(*window)),
            _ => None,
        };
        let mut seen: usize = 0;
        let mut count = 0;
        let mut out = String::new();
        let mut partial = false;
        let list = matches!(request, Request::List(_));
        // Use only unused space from a plain search. An earlier large log
        // cannot displace a smaller match from a later file or directory.
        let extend = matches!(request, Request::Grep(_, _, None)) && bk_base::experiments::enabled("large-search");
        let mut later = Vec::new();
        let mut full = false;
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
                    Ok(Some((name, dir))) if allowed(&name) => {
                        // This hint only changes scheduling. The normal bounded
                        // reader reopens the path and checks all metadata again.
                        let larger = if extend && !dir { entry.size().ok().filter(|n| *n > INPUT_BYTES as u64) } else { None };
                        entries.push((name, dir, larger));
                    }
                    Err(_) => partial = true,
                    _ => {}
                }
            }
            entries.sort_unstable();
            for (name, is_dir, larger) in entries {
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
                } else if let Request::Grep(_, pattern, _) = request {
                    check(stop)?;
                    if let Some(size) = larger {
                        if size <= FILE_BYTES as u64 {
                            later.push((child, size as usize));
                        } else {
                            partial = true;
                        }
                        continue;
                    }
                    let limit = remaining.min(if context.is_some() { FILE_BYTES } else { INPUT_BYTES });
                    let Ok(content) = read(&child, limit) else {
                        remaining = remaining.saturating_sub(limit);
                        partial = true;
                        continue;
                    };
                    remaining -= content.len();
                    if let Some(collector) = context.as_mut() {
                        collector.visit(&child, pattern, &content, stop)?;
                    } else if !matching_lines(pattern, &child, &content, stop, &mut emit)? {
                        partial = true;
                        full = true;
                        break 'walk;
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
        if let Some(collector) = context {
            return Ok(collector.finish(partial));
        }
        if !full && let Request::Grep(_, pattern, None) = request {
            for (path, size) in later {
                check(stop)?;
                if size > remaining {
                    partial = true;
                    continue;
                }
                remaining -= size;
                let Ok(content) = read(&path, size) else {
                    partial = true;
                    continue;
                };
                if !matching_lines(pattern, &path, &content, stop, &mut emit)? {
                    partial = true;
                    break;
                }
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
        fn an_explicit_window_always_expands_a_log_outline() {
            let stop = CancellationToken::new();
            let mut lines = (0..1300).map(|i| format!("Job fafafafa{i:016x} finished at step 1")).collect::<Vec<_>>();
            lines[1128] = "connection refused".into();
            let log = lines.join("\r\n");
            for (offset, limit) in [(Some(1), None), (None, Some(2)), (Some(1128), Some(2))] {
                let direct = numbered(&log, offset, limit, &stop).unwrap();
                let index = offset.unwrap_or(1);
                assert!(direct.starts_with(&format!("{index}: {}\n", lines[index - 1])));
                assert!(!direct.contains("{id}"));
            }
            let implicit = numbered(&log, None, None, &stop).unwrap();
            assert_eq!(implicit.contains("1129: connection refused\n"), bk_base::experiments::enabled("log-outline"));
        }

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
    async fn a_repeated_log_keeps_each_distinct_line_and_expands_with_ordinary_offsets() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let lines: Vec<_> = (1..=7200)
            .map(|at| match at {
                17 | 1308 | 3337 | 7130 => format!("⚠ check {at}"),
                400..=4100 => format!("phase 01 | req {at:05} done"),
                _ => "still waiting for results".to_owned(),
            })
            .collect();
        fs::write(root.join("build.log"), lines.join("\r\n")).unwrap();
        let read = run(root, "read", &json!({"filePath":"build.log"})).await.unwrap();
        let raw = run(root, "read", &json!({"filePath":"build.log","offset":1})).await.unwrap();
        assert!(raw.contains("Output truncated") && !raw.contains("⚠ check 7130"));
        if !bk_base::experiments::enabled("read-runs") {
            assert_eq!(read, raw);
            return;
        }
        for at in [17, 1308, 3337, 7130] {
            assert!(read.contains(&format!("{at}: ⚠ check {at}\n")), "line {at}");
        }
        assert!(read.contains("7200: still waiting") && read.contains("offset") && read.contains("counter"));
        assert!(!read.contains("Output truncated") && read.len() < raw.len() / 2);
        let detail = run(root, "read", &json!({"filePath":"build.log","offset":730,"limit":2})).await.unwrap();
        assert!(detail.starts_with("730: phase 01 | req 00730 done\n731: phase 01 | req 00731 done\n"));
        let short = run(root, "read", &json!({"filePath":"build.log","limit":18})).await.unwrap();
        assert!(short.contains("12: still waiting") && !short.contains("counter"));
        fs::write(root.join("build.log"), lines[..75].join("\n")).unwrap();
        assert_eq!(
            run(root, "read", &json!({"filePath":"build.log"})).await.unwrap(),
            run(root, "read", &json!({"filePath":"build.log","offset":1})).await.unwrap()
        );
    }

    #[tokio::test]
    async fn one_read_of_three_regions_has_exact_lines_revision_and_change_evidence() {
        if !bk_base::experiments::enabled("ranges") {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let git = |args: &[&str]| {
            let answer = std::process::Command::new("git")
                .args(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false"])
                .args(args)
                .current_dir(root)
                .output()
                .unwrap();
            assert!(answer.status.success(), "{args:?}");
            String::from_utf8(answer.stdout).unwrap().trim().to_owned()
        };
        git(&["init", "-q"]);
        let data = (1..=12000).map(|n| format!("Record {n}\r\n")).collect::<String>();
        let path = "book log";
        fs::write(root.join(path), &data).unwrap();
        git(&["add", "--", path]);
        git(&["commit", "-qm", "First version"]);
        let head = git(&["rev-parse", "HEAD"]);
        let args = json!({"filePath":path,"ranges":[{"start":11999,"end":12000},{"start":1,"end":2},{"start":2,"end":3},{"start":6000,"end":6000}]});
        let answer = run(root, "read", &args).await.unwrap();
        let (info, text) = answer.split_once('\n').unwrap();
        let info: Value = serde_json::from_str(info).unwrap();
        assert_eq!(info["revision"], head);
        assert_eq!(info["workspace"], "matches HEAD");
        assert_eq!(info["path"], path);
        assert_eq!(info["shown"], json!([[1, 3], [6000, 6000], [11999, 12000]]));
        assert_eq!(info["omitted"], json!([[4, 5999], [6001, 11998]]));
        assert_eq!(text, "1: Record 1\n2: Record 2\n3: Record 3\n6000: Record 6000\n11999: Record 11999\n12000: Record 12000\n");
        fs::write(root.join(path), data.replace("Record 6000", "Changed")).unwrap();
        let another = run(root, "read", &args).await.unwrap();
        let changed: Value = serde_json::from_str(another.lines().next().unwrap()).unwrap();
        assert_eq!(changed["revision"], head);
        assert_ne!(changed["sourceVersion"], info["sourceVersion"]);
        assert_eq!(changed["workspace"], "differs from HEAD");
        git(&["commit", "-qam", "Second version"]);
        assert!(!run(root, "read", &args).await.unwrap().contains(&head));
        let linked = tempfile::tempdir().unwrap();
        git(&["worktree", "add", "--detach", "-q", linked.path().to_str().unwrap(), &head]);
        let other = run(linked.path(), "read", &args).await.unwrap();
        assert!(other.contains(&head) && !other.contains("Changed"));
    }

    #[tokio::test]
    async fn ranges_are_bounded_and_confined_even_with_invalid_or_overlapping_inputs() {
        if !bk_base::experiments::enabled("ranges") {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("log"), format!("{}\nsecond\nlast", "界".repeat(30_000))).unwrap();
        symlink("log", dir.path().join("alias")).unwrap();
        let args = json!({"filePath":"log","ranges":[{"start":1,"end":1},{"start":3,"end":3}]});
        let answer = run(dir.path(), "read", &args).await.unwrap();
        assert!(answer.len() <= crate::caps::READ_HARD_MAX_BYTES && answer.contains("3: last") && answer.contains("\"truncated\":true"));
        for bad in [
            json!([]),
            json!([{"start":2,"end":1}]),
            json!([{"start":0,"end":2}]),
            json!([{"start":1,"end":2001}]),
            json!([{"start":1.5,"end":3}]),
            json!([{"start":1,"end":3,"filePath":".env"}]),
            json!(vec![json!({"start":1,"end":1}); 13]),
        ] {
            assert!(run(dir.path(), "read", &json!({"filePath":"log","ranges":bad})).await.is_err(), "{bad}");
        }
        for key in ["offset", "limit"] {
            let mut bad = args.clone();
            bad[key] = json!(1);
            assert!(run(dir.path(), "read", &bad).await.is_err());
        }
        for name in ["alias", ".git/HEAD", "../outside"] {
            let mut bad = args.clone();
            bad["filePath"] = json!(name);
            assert!(run(dir.path(), "read", &bad).await.is_err());
        }
    }
    #[tokio::test]
    async fn plain_search_keeps_small_hits_first_then_uses_space_left_for_large_files() {
        let trial = bk_base::experiments::enabled("large-search");
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("nested")).unwrap();
        fs::write(root.join("a.log"), format!("{}match late\n", "data goes here\n".repeat(30_000))).unwrap();
        fs::write(root.join("nested/z.txt"), "match small\n").unwrap();
        fs::write(root.join(".env"), "match private\n").unwrap();
        let args = json!({"pattern":"^match"});
        let answer = run(root, "grep", &args).await.unwrap();
        assert!(answer.starts_with("nested/z.txt:1:match small\n"));
        assert!(!answer.contains("private"));
        assert_eq!(answer.contains("a.log:30001:match late"), trial);
        assert_eq!(answer.contains("Partial results"), !trial);
        // Only one of these two larger files can fit alongside the first
        // two. Both can be read separately. The response must report the gap.
        for name in ["b.log", "c.log"] {
            fs::write(root.join(name), format!("{}match {name}\n", "line\n".repeat(410_000))).unwrap();
        }
        let answer = run(root, "grep", &args).await.unwrap();
        assert!(answer.starts_with("nested/z.txt:1:match small\n"));
        assert_eq!(answer.contains("b.log:410001:match b.log"), trial);
        assert!(!answer.contains("match c.log"));
        assert!(answer.contains("Partial results"));
        // Explicit limits and links stay protected during the second pass.
        let outside = tempfile::tempdir().unwrap();
        let source = outside.path().join("private");
        fs::write(&source, format!("{}match secret\n", "long\n".repeat(70_000))).unwrap();
        fs::hard_link(&source, root.join("0.link")).unwrap();
        fs::write(root.join("1.big"), format!("{}match oversized\n", "huge\n".repeat(500_000))).unwrap();
        let answer = run(root, "grep", &args).await.unwrap();
        assert!(!answer.contains("secret") && !answer.contains("oversized"));
        assert!(answer.contains("Partial results") && answer.contains("match small"));
    }

    #[tokio::test]
    async fn plain_search_reserves_its_entire_result_budget_for_small_files_first() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.log"), "match huge\n".repeat(40_000)).unwrap();
        fs::write(root.join("z.txt"), "match tiny\n".repeat(200)).unwrap();
        let answer = run(root, "grep", &json!({"pattern":"match"})).await.unwrap();
        assert_eq!(answer.matches("match tiny").count(), 200);
        assert!(!answer.contains("huge"));
        assert!(answer.contains("Partial results"));
        assert!(answer.len() <= crate::caps::READ_DEFAULT_MAX_BYTES);
    }

    #[tokio::test]
    async fn late_search_matches_include_context_counts_and_a_limited_expansion() {
        if !bk_base::experiments::enabled("grep-context") {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let input = format!("{}before\nneedle one\nneedle two\nafter\n", "padding padding\n".repeat(20000));
        fs::write(dir.path().join("source"), input).unwrap();
        fs::write(dir.path().join(".env"), "needle secret").unwrap();
        let args = json!({"pattern":"needle","context":1});
        let result = run(dir.path(), "grep", &args).await.unwrap();
        assert!(!result.contains("secret"));
        assert_eq!(result.matches("source:20002:needle one").count(), 1);
        assert!(result.contains("source:20001:before") && result.contains("source:20004:after"));
        let meta: Value = serde_json::from_str(result.lines().next().unwrap()).unwrap();
        assert_eq!(meta["matches"], 2);
        assert_eq!(meta["complete"], true);
        fs::write(dir.path().join("source"), "needle\n".repeat(255)).unwrap();
        let answer = run(dir.path(), "grep", &args).await.unwrap();
        let meta: Value = serde_json::from_str(answer.lines().next().unwrap()).unwrap();
        assert_eq!(meta["matches"], 255);
        assert_eq!(meta["complete"], false);
        let offset = meta["nextMatchOffset"].as_u64().unwrap();
        let again = run(dir.path(), "grep", &json!({"pattern":"needle","context":1,"matchOffset":offset})).await.unwrap();
        assert!(again.contains("source:255:needle"));
        assert!(answer.len() <= crate::caps::READ_DEFAULT_MAX_BYTES && again.len() <= crate::caps::READ_DEFAULT_MAX_BYTES);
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
        if bk_base::experiments::enabled("read-runs") {
            assert!(read.contains("5000: hello") && read.contains("identical"));
        } else {
            assert!(read.contains("offset 501"));
        }
        assert!(read.len() <= crate::caps::READ_DEFAULT_MAX_BYTES);
        let explicit = run(root, "read", &json!({"filePath":"f","offset":1})).await.unwrap();
        assert!(explicit.contains("offset 501"));
    }
}
