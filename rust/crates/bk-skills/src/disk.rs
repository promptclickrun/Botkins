//! Files of skills: the walk through a folder of them, the text of a `SKILL.md`, and the writes that never go through a link.
//!
//! Follows the helpers at the top and bottom of `desktop/desktop/integrations.mjs` (`skillsIn`, `skillFile`, `writeFilePlain`) and the
//! calls of `node:fs` that it makes (`mkdirSync`, `rmSync`, `cpSync`), with the same words for what fails.

use std::{
    collections::HashSet,
    fs,
    io::{self, Write as _},
    path::{Path, PathBuf},
};

use bk_base::{
    Error, Json, Result, Value, js, json,
    os::{self, DirBuilderExt as _, MetadataExt as _, OpenOptionsExt as _},
    uuid,
};
use bk_plugins::{
    plugin_files::fs_error,
    reading::MANIFESTS,
    script_commands::{SCRIPT_KIND, command_kind},
    skill_format::parse_skill,
    util::system_join,
};

/// The most of a `SKILL.md` that is read.
pub const MAX_SKILL_TEXT: usize = 60000;
/// The most skills one walk finds.
const MOST_FOUND: usize = 1000;
/// How far below a folder a skill may be.
const MOST_DEPTH: usize = 4;

/// `/^[a-z0-9][a-z0-9-]{0,63}$/`.
pub fn is_skill_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

/// The `SKILL.md` of a skill: its name, what it is for as one JSON text, and its steps.
pub fn skill_file(name: &str, description: &Value, instructions: &str) -> String {
    format!("---\nname: {name}\ndescription: {}\n---\n\n{}\n", js::stringify(description), js::trim(instructions))
}

/// What a path looked like when it was read: enough to tell, by one `stat` and without reading it again, that it was changed since.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Stamp {
    path: PathBuf,
    /// Whether a link at the path is followed (`stat`) or the link itself is looked at (`lstat`).
    follow: bool,
    /// The kind and size of the file, when it changed, when its entry changed, and which file it is. Nothing when it is not there.
    sig: Option<(u32, u64, i64, i64, i64, i64, u64)>,
}

impl Stamp {
    /// The stamp of a path as it is now.
    pub fn of(path: &Path, follow: bool) -> Self {
        let info = if follow { os::stat(path) } else { os::lstat(path) };
        let sig = info.ok().map(|info| (info.mode(), info.len(), info.mtime(), info.mtime_nsec(), info.ctime(), info.ctime_nsec(), info.ino()));
        Self { path: path.to_path_buf(), follow, sig }
    }

    /// Whether the path is as it was.
    pub fn holds(&self) -> bool {
        Self::of(&self.path, self.follow) == *self
    }
}

/// The skills under a folder: every folder holding a `SKILL.md`, up to four levels down. Hidden folders and `node_modules` are skipped.
/// A folder named in `standalone` is a skill of its own: what lies below it is not looked at.
pub fn skills_in(folder: &str, origin: &str, standalone: &[String]) -> Vec<Value> {
    skills_in_stamped(folder, origin, standalone).0
}

/// [`skills_in`], and the stamps of everything it looked at: the folders it listed and the `SKILL.md` it read. While they all hold, a walk
/// again would find the same.
pub fn skills_in_stamped(folder: &str, origin: &str, standalone: &[String]) -> (Vec<Value>, Vec<Stamp>) {
    let mut found: Vec<Value> = Vec::new();
    let mut names: HashSet<String> = HashSet::new();
    let mut stamps: Vec<Stamp> = Vec::new();
    walk(folder, 1, origin, standalone, &mut found, &mut names, &mut stamps);
    (found, stamps)
}

/// The names in a folder as `readdirSync` gives them: in the order of their bytes.
fn names_in(dir: &str) -> Option<Vec<String>> {
    let mut names: Vec<String> = fs::read_dir(dir).ok()?.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
    names.sort_unstable_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
    Some(names)
}

fn walk(dir: &str, depth: usize, origin: &str, standalone: &[String], found: &mut Vec<Value>, names: &mut HashSet<String>, stamps: &mut Vec<Stamp>) {
    // (Stamped before it is read: a change that comes between shows at the next look rather than being missed.)
    stamps.push(Stamp::of(Path::new(dir), true));
    let Some(entries) = names_in(dir) else { return };
    for entry in entries {
        if found.len() >= MOST_FOUND {
            return;
        }
        if entry.starts_with('.') || entry == "node_modules" {
            continue;
        }
        let path = system_join(&[dir, &entry]);
        if !fs::metadata(&path).is_ok_and(|info| info.is_dir()) {
            continue;
        }
        let file = system_join(&[&path, "SKILL.md"]);
        stamps.push(Stamp::of(Path::new(&file), true));
        if fs::metadata(&file).is_ok_and(|info| info.is_file())
            && let Ok(bytes) = fs::read(&file)
        {
            let text = String::from_utf8_lossy(&bytes);
            let text = js::head(&text, MAX_SKILL_TEXT);
            let skill = parse_skill(text, Some(&entry));
            if let Some(name) = skill.filled("name")
                && names.insert(name.to_owned())
            {
                let mut row = json!({
                    "name": name,
                    "description": js::head(skill.text("description").unwrap_or_default(), 600),
                    "path": path,
                    "origin": origin,
                });
                for key in ["hint", "options"] {
                    if skill.truthy(key) {
                        row[key] = skill.at(key).clone();
                    }
                }
                // A skill that says it is a script command is never offered to a model. Whether it can run is for the keeper to say.
                if command_kind(text) == SCRIPT_KIND {
                    row["command"] = SCRIPT_KIND.into();
                }
                found.push(row);
            }
            // Each imported skill has its own top-level folder. A manifest among its references is a companion file.
            if standalone.contains(&path) {
                continue;
            }
        }
        if depth < MOST_DEPTH {
            walk(&path, depth + 1, origin, standalone, found, names, stamps);
        }
    }
}

/// Whether a folder is a plugin: it has one of the files that a plugin is read from.
pub fn is_plugin(path: &str) -> bool {
    MANIFESTS.iter().any(|file| Path::new(path).join(file).exists())
}

/// `lstatSync(path, { throwIfNoEntry: false })`.
pub fn lstat(path: &Path) -> Option<fs::Metadata> {
    fs::symlink_metadata(path).ok()
}

/// `lstatSync(path, { throwIfNoEntry: false })` as it really is: only a path that is not there gives nothing, and a path below a file is an error.
pub fn lstat_checked(path: &Path) -> Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(Some(info)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(fs_error("lstat", path, &error)),
    }
}

/// `mkdtempSync(prefix)`: a new folder that only its owner may enter, named with six more characters.
pub fn make_temp_dir(parent: &Path, prefix: &str) -> Result<PathBuf> {
    let letters: Vec<char> = uuid().chars().filter(char::is_ascii_alphanumeric).collect();
    for start in 0..8 {
        let name: String = letters.iter().cycle().skip(start * 3).take(6).collect();
        let path = parent.join(format!("{prefix}{name}"));
        match fs::DirBuilder::new().mode(0o700).create(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(fs_error("mkdtemp", &parent.join(format!("{prefix}XXXXXX")), &error)),
        }
    }
    Err(fs_error("mkdtemp", &parent.join(format!("{prefix}XXXXXX")), &std::io::Error::from(std::io::ErrorKind::AlreadyExists)))
}

/// Whether the path is a link, as `lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()` has it.
pub fn is_link(path: &Path) -> bool {
    lstat(path).is_some_and(|info| info.file_type().is_symlink())
}

/// `mkdirSync(path, { mode })`: one folder, which must not be there.
pub fn make_dir(path: &Path, mode: Option<u32>) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    if let Some(mode) = mode {
        builder.mode(mode);
    }
    builder.create(path).map_err(|error| fs_error("mkdir", path, &error))
}

/// `mkdirSync(path, { recursive: true, mode })`: the folder and what is above it, as far as they are not there.
pub fn make_dirs(path: &Path, mode: Option<u32>) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    if let Some(mode) = mode {
        builder.mode(mode);
    }
    builder.create(path).map_err(|error| fs_error("mkdir", path, &error))
}

/// `writeFileSync(path, content, { flag: "wx", mode })`: a new file, which must not be there.
pub fn write_new(path: &Path, content: &[u8], mode: u32) -> Result<()> {
    let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(path).map_err(|error| fs_error("open", path, &error))?;
    file.write_all(content).map_err(|error| fs_error("write", path, &error))
}

/// `writeFileSync(path, content)`: the file as it is (a link is written through), made if need be. The content goes to a file beside it and is
/// moved over the name, so a crash leaves the old file or the new one and never half of either. A file that cannot be written fails as the
/// write would, before anything is made.
pub fn write_over(path: &Path, content: &[u8]) -> Result<()> {
    let target = if is_link(path) { os::realpath(path).unwrap_or_else(|_| path.to_path_buf()) } else { path.to_path_buf() };
    let existing = match os::stat(&target) {
        Ok(info) => {
            fs::OpenOptions::new().write(true).open(&target).map_err(|error| fs_error("open", path, &error))?;
            Some(info.mode() & 0o7777)
        }
        Err(_) => None,
    };
    let temporary = PathBuf::from(format!("{}.{}.tmp", target.display(), &uuid()[..8]));
    // (A file that is there keeps its mode, as a write in place does; a new one gets what the person's umask leaves of 0666.)
    let done = write_new(&temporary, content, existing.unwrap_or(0o666))
        .and_then(|()| match existing {
            Some(mode) => os::chmod(&temporary, mode).map_err(|error| fs_error("chmod", &temporary, &error)),
            None => Ok(()),
        })
        .and_then(|()| os::rename(&temporary, &target).map_err(|error| two_paths("rename", &temporary, &target, &error)));
    if done.is_err() {
        let _ = remove_all(&temporary);
    }
    done
}

/// `renameSync`.
pub fn rename(from: &Path, to: &Path) -> Result<()> {
    os::rename(from, to).map_err(|error| two_paths("rename", from, to, &error))
}

/// A failure of the system that names two paths, as Node does (`EACCES: permission denied, rename 'a' -> 'b'`).
fn two_paths(operation: &str, from: &Path, to: &Path, error: &io::Error) -> Error {
    let first = fs_error(operation, from, error);
    Error::coded(first.code().unwrap_or("EIO").to_owned(), format!("{} -> '{}'", first.message(), to.display()))
}

/// What a failed removal says, as Node's `rmSync` words it: `EACCES, Permission denied: '<path>'`. (Until Node.js 24.21 a
/// Mac's had the path in it twice.)
fn removal_error(path: &Path, error: &io::Error) -> Error {
    let (code, words) = match os::errno(error) {
        Some(1) => ("EPERM", "Operation not permitted"),
        Some(13) => ("EACCES", "Permission denied"),
        Some(16) => ("EBUSY", "Resource busy"),
        Some(30) => ("EROFS", "Read-only file system"),
        Some(39 | 66) => ("ENOTEMPTY", "Directory not empty"),
        _ => ("EIO", "Input/output error"),
    };
    Error::coded(code, format!("{code}, {words}: '{}'", path.display()))
}

/// `rmSync(path, { recursive: true, force: true })`: what is there goes; a link goes without what it points to.
pub fn remove_all(path: &Path) -> Result<()> {
    let Some(info) = lstat(path) else { return Ok(()) };
    let result = if info.is_dir() {
        // (By hand, to say which entry could not go, as Node does.)
        let entries = match fs::read_dir(path) {
            Ok(entries) => entries.filter_map(|entry| entry.ok()).map(|entry| entry.path()).collect::<Vec<_>>(),
            Err(error) => return if error.kind() == io::ErrorKind::NotFound { Ok(()) } else { Err(removal_error(path, &error)) },
        };
        for entry in entries {
            remove_all(&entry)?;
        }
        fs::remove_dir(path)
    } else {
        fs::remove_file(path)
    };
    match result {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(removal_error(path, &error)),
        _ => Ok(()),
    }
}

/// Writes a file as a new plain file: to a file of its own beside it, then moved over the name. A link at the name is replaced and never
/// followed, so what it pointed to is not written.
pub fn write_file_plain(path: &Path, content: &[u8], mode: u32) -> Result<()> {
    let temporary = PathBuf::from(format!("{}.{}.tmp", path.display(), &uuid()[..8]));
    let done = write_new(&temporary, content, mode).and_then(|()| os::rename(&temporary, path).map_err(|error| two_paths("rename", &temporary, path, &error)));
    if done.is_err() {
        let _ = remove_all(&temporary);
    }
    done
}

/// `cpSync(from, to, { recursive: true, filter })` with the filter every copy of a skill uses: no link is followed or copied, and no `.git`
/// folder. Files and folders keep their modes.
pub fn copy_without_links(from: &Path, to: &Path, skip_git: bool) -> Result<()> {
    let name = from.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let info = os::lstat(from).map_err(|error| fs_error("lstat", from, &error))?;
    if info.file_type().is_symlink() || (skip_git && name == ".git") {
        return Ok(());
    }
    if info.is_dir() {
        make_dirs(to, Some(0o777))?;
        let entries = fs::read_dir(from).map_err(|error| fs_error("scandir", from, &error))?;
        let mut names: Vec<String> = entries.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        names.sort_unstable();
        for entry in names {
            copy_without_links(&from.join(&entry), &to.join(&entry), skip_git)?;
        }
        os::chmod(to, info.mode() & 0o7777).map_err(|error| fs_error("chmod", to, &error))
    } else {
        fs::copy(from, to).map(|_| ()).map_err(|error| two_paths("copyfile", from, to, &error))
    }
}

/// The error of a failing read that the page is shown: `ENOENT: no such file or directory, open '…'`.
pub fn read_text(path: &Path) -> Result<String> {
    match fs::read(path) {
        Ok(bytes) => Ok(String::from_utf8_lossy(&bytes).into_owned()),
        Err(error) => Err(fs_error("open", path, &error)),
    }
}

/// `existsSync`.
pub fn exists(path: &Path) -> bool {
    path.exists()
}
