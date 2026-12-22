//! Bringing in skills from a `.md` file or a `.zip` the person picked (follows `link/skill-import.mjs`):
//! the archive is unpacked in memory under hard limits, each skill is staged in a temporary folder
//! and handed to the part that keeps skills.

use std::collections::{HashMap, HashSet};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use base64::Engine as _;
use bk_base::{Error, Json, Result, Value, js, json, refuse};
use regex::Regex;

use crate::skill_format::{parse_skill, slug};
use crate::zip::ZipArchive;

/// The most a picked file may weigh. The relay seals an already base64-encoded file; this fits after both encodings.
pub const MAX_UPLOAD: usize = 3 * 1024 * 1024;
/// The most the unpacked skills may weigh.
pub const MAX_UNPACKED: usize = 12 * 1024 * 1024;
/// The most files an archive may hold.
pub const MAX_ENTRIES: usize = 512;
/// The most skills one archive may hold.
pub const MAX_SKILLS: usize = 24;

/// What keeps skills: `Integrations.importSkillFolders` of the JavaScript host.
pub trait SkillFolders {
    /// Imports the staged folders (each has a `SKILL.md`), replacing the named skills.
    /// `standalone` lists folders that stay on their own although other skills lie below them.
    fn import_skill_folders(&self, folders: &[PathBuf], replace: &[String], enable: bool, standalone: &HashSet<PathBuf>, bots: Option<&Value>)
    -> Result<Value>;
}

/// A file the person picked: its name and its bytes in base64.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PickedSkill {
    /// The file's name without its folders.
    pub filename: String,
    /// The bytes in base64.
    pub data: String,
}

/// Reads the picked file, which must be a file of up to 3 MiB.
pub fn picked_skill(path: &Path) -> Result<PickedSkill> {
    let info = std::fs::metadata(path).map_err(|error| Error::system(error.to_string()))?;
    if !info.is_file() || info.len() > MAX_UPLOAD as u64 {
        refuse!("Choose a skill file of up to 3 MiB.");
    }
    let bytes = std::fs::read(path).map_err(|error| Error::system(error.to_string()))?;
    let filename = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(PickedSkill { filename, data: base64::engine::general_purpose::STANDARD.encode(bytes) })
}

fn bad_part() -> &'static Regex {
    static BAD: OnceLock<Regex> = OnceLock::new();
    BAD.get_or_init(|| Regex::new(r#"[\\:<>"|?*\x00-\x1f]|[. ]$"#).expect("a fixed pattern"))
}

fn reserved_part() -> &'static Regex {
    static RESERVED: OnceLock<Regex> = OnceLock::new();
    RESERVED.get_or_init(|| Regex::new(r"(?i-u)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)").expect("a fixed pattern"))
}

/// Refuses a path that is not portable to every host, case-insensitive filesystems included.
pub fn check_path(path: &str) -> Result<()> {
    if js::len(path) > 1000
        || path.split('/').any(|part| part.is_empty() || part == "." || part == ".." || bad_part().is_match(part) || reserved_part().is_match(part))
    {
        refuse!("Unsafe skill file path.");
    }
    Ok(())
}

/// The files of an archive, in the order of the archive, and which of them are executable.
#[derive(Debug, Default, Clone)]
pub struct Unpacked {
    /// Path and content.
    pub files: Vec<(String, Vec<u8>)>,
    /// Paths whose mode has an execute bit.
    pub executable: HashSet<String>,
}

/// Unpacks a skill archive under the limits.
pub fn unzip(bytes: &[u8]) -> Result<Unpacked> {
    let mut archive = ZipArchive::open(bytes)?;
    let mut unpacked = Unpacked::default();
    let mut seen: HashSet<String> = HashSet::new();
    let mut total = 0f64;
    if archive.entry_count > MAX_ENTRIES as f64 {
        refuse!("Too many files in this zip (maximum 512).");
    }
    while let Some(entry) = archive.next_entry()? {
        let directory = entry.file_name.ends_with('/');
        let path = if directory { &entry.file_name[..entry.file_name.len() - 1] } else { entry.file_name.as_str() };
        check_path(path)?;
        let attributes = entry.external_file_attributes;
        let kind = (attributes >> 16) & 0o170000;
        let special = attributes & (0x08 | 0x40 | 0x400);
        if special != 0 || (kind != 0 && kind != if directory { 0o040000 } else { 0o100000 }) {
            refuse!("A skill zip may contain only regular files and directories.");
        }
        if directory {
            continue;
        }
        if seen.contains(path) {
            refuse!("Duplicate file in skill zip.");
        }
        total += entry.uncompressed_size;
        if total > MAX_UNPACKED as f64 {
            refuse!("The unpacked skills exceed 12 MiB.");
        }
        let content = archive.read(&entry)?;
        if (attributes >> 16) & 0o111 != 0 {
            unpacked.executable.insert(path.to_owned());
        }
        if crc32fast::hash(&content) != entry.crc32 {
            refuse!("A file in the zip failed its checksum.");
        }
        seen.insert(path.to_owned());
        unpacked.files.push((path.to_owned(), content));
    }
    Ok(unpacked)
}

/// `path.dirname` for a path with "/" and no trailing slash.
fn dirname(path: &str) -> &str {
    match path.rfind('/') {
        Some(0) => "/",
        Some(at) => &path[..at],
        None => ".",
    }
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Stages every skill of the files in a temporary folder and imports them all at once.
pub fn import_files(
    integrations: &dyn SkillFolders,
    files: &[(String, Vec<u8>)],
    fallback: &str,
    replace: Option<&Value>,
    executable: &HashSet<String>,
    bots: Option<&Value>,
) -> Result<Value> {
    let index: HashMap<&str, usize> = files.iter().enumerate().map(|(at, (path, _))| (path.as_str(), at)).collect();
    let manifests: Vec<&str> = files.iter().map(|(path, _)| path.as_str()).filter(|path| *path == "SKILL.md" || path.ends_with("/SKILL.md")).collect();
    if manifests.len() > MAX_SKILLS {
        refuse!("A zip can contain up to 24 skills.");
    }
    let roots: Vec<&str> = if index.contains_key("SKILL.md") { vec![""] } else { manifests.iter().map(|path| dirname(path)).collect() };
    if roots.is_empty() {
        refuse!("No SKILL.md was found in this archive.");
    }
    let replace: Vec<String> = match replace {
        None => Vec::new(),
        Some(value) => match value.as_array() {
            Some(list) if list.len() <= MAX_SKILLS && list.iter().all(Value::is_string) => {
                list.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect()
            }
            _ => refuse!("Choose the skills to replace."),
        },
    };
    let stage = tempfile::Builder::new().prefix("botkins-skills-").tempdir().map_err(|error| Error::system(error.to_string()))?;
    let mut staged_size = 0usize;
    let mut staged_files = 0usize;
    let mut standalone: HashSet<PathBuf> = HashSet::new();
    let mut folders: Vec<PathBuf> = Vec::new();
    for (number, root) in roots.iter().enumerate() {
        let manifest = if root.is_empty() { "SKILL.md".to_owned() } else { format!("{root}/SKILL.md") };
        let mut name = slug(if root.is_empty() { fallback } else { basename(root) });
        if name.is_empty() {
            let text = String::from_utf8_lossy(&files[index[manifest.as_str()]].1).into_owned();
            name = slug(parse_skill(&text, None).text("name").unwrap_or_default());
        }
        if name.is_empty() {
            refuse!("This skill needs a file or folder name.");
        }
        let folder = stage.path().join(number.to_string()).join(&name);
        for (path, data) in files {
            check_path(path)?;
            if !root.is_empty() && !path.starts_with(&format!("{root}/")) {
                continue;
            }
            staged_files += 1;
            if staged_files > MAX_ENTRIES {
                refuse!("Too many files in the unpacked skill folders.");
            }
            staged_size += data.len();
            if staged_size > MAX_UNPACKED {
                refuse!("The unpacked skill folders exceed 12 MiB.");
            }
            let relative = &path[if root.is_empty() { 0 } else { root.len() + 1 }..];
            let target = folder.join(relative);
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|error| Error::system(error.to_string()))?;
            }
            write_new(&target, data, if executable.contains(path) { 0o755 } else { 0o644 })?;
        }
        let own = manifest.as_str();
        if manifests.iter().any(|path| *path != own && (root.is_empty() || path.starts_with(&format!("{root}/")))) {
            standalone.insert(folder.clone());
        }
        folders.push(folder);
    }
    integrations.import_skill_folders(&folders, &replace, true, &standalone, bots)
}

/// `writeFileSync(target, data, { flag: "wx", mode })`.
fn write_new(target: &Path, data: &[u8], mode: u32) -> Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(mode);
    }
    #[cfg(not(unix))]
    let _ = mode;
    let mut file = options.open(target).map_err(|error| Error::system(error.to_string()))?;
    file.write_all(data).map_err(|error| Error::system(error.to_string()))
}

/// `path.extname` for a name without folders.
fn extname(name: &str) -> &str {
    let bytes = name.as_bytes();
    let (mut start_dot, mut pre_dot_state) = (-1i64, 0i32);
    let end = bytes.len() as i64;
    for at in (0..bytes.len()).rev() {
        if bytes[at] == b'.' {
            if start_dot == -1 {
                start_dot = at as i64;
            } else if pre_dot_state != 1 {
                pre_dot_state = 1;
            }
        } else if start_dot != -1 {
            pre_dot_state = -1;
        }
    }
    if start_dot == -1 || end == 0 || pre_dot_state == 0 || (pre_dot_state == 1 && start_dot == end - 1 && start_dot == 1) {
        return "";
    }
    &name[start_dot as usize..]
}

/// Imports an uploaded `.md` or `.zip`: `{ filename, data (base64), replace?, bots? }`.
pub fn upload_skill(integrations: &dyn SkillFolders, upload: Option<&Value>) -> Result<Value> {
    if upload.is_some_and(Value::is_null) {
        // The JavaScript destructures its argument; for null V8 says this.
        refuse!("Cannot destructure property 'filename' of '(intermediate value)(intermediate value)(intermediate value)' as it is null.");
    }
    let empty = json!({});
    let upload = upload.filter(|value| value.is_object()).unwrap_or(&empty);
    let filename = match upload.get("filename") {
        Some(Value::String(name)) => name.as_str(),
        _ => refuse!("Unsafe skill file path."),
    };
    check_path(filename)?;
    let lower = filename.to_ascii_lowercase();
    if filename.contains('/') || !(lower.ends_with(".md") || lower.ends_with(".zip")) {
        refuse!("Choose a .md or .zip file.");
    }
    let data = match upload.get("data") {
        Some(Value::String(data)) if js::len(data) <= MAX_UPLOAD * 4 / 3 => data.as_str(),
        _ => refuse!("Choose a skill file of up to 3 MiB."),
    };
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data) else { refuse!("Invalid skill file data.") };
    let extension = extname(filename);
    let unpacked = if extension.eq_ignore_ascii_case(".md") {
        Unpacked { files: vec![("SKILL.md".to_owned(), bytes)], executable: HashSet::new() }
    } else {
        unzip(&bytes)?
    };
    let fallback = if extension.is_empty() { filename } else { filename.strip_suffix(extension).unwrap_or(filename) };
    import_files(integrations, &unpacked.files, fallback, upload.get("replace"), &unpacked.executable, upload.get("bots"))
}
