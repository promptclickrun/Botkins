//! A plugin read from its files: the folder or the downloaded bytes are a set of named files, the
//! set is checked and described as a person is shown it, and its SHA-256 is its revision. It also
//! keeps a plugin's reviewed bytes on disk (read-only snapshots) and checks that they are still
//! the bytes that were reviewed. It follows the first part of `plugin-catalog.mjs`; nothing here
//! starts a command or reads a manifest as anything but data.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use bk_base::json::truthy;
use bk_base::os::{self, Meta, MetadataExt as _};
use bk_base::{Error, Json, Map, Result, Value, js, json};
use regex::Regex;
use sha2::{Digest as _, Sha256};
use unicode_normalization::UnicodeNormalization as _;

use crate::reading::{
    FileEntry, Files, STARTS, config_file, declared_path, dependency_folder, describe_starts, files_reader, handed_on, lsp_names, plugin_starts, start_warnings,
};
use crate::util::{cmp_utf16, entries, locale_compare, node_join, parse_json, sha256_hex, system_join, v8_json_error};

/// The most files a plugin may have.
pub const MAX_PLUGIN_FILES: usize = 1000;
/// The most bytes a plugin may weigh.
pub const MAX_PLUGIN_BYTES: u64 = 50 * 1024 * 1024;
/// How many rows of the plugin's other files are listed. The totals count all of the files.
const MAX_OTHER_FILES: usize = 40;
/// What a plugin's name is refused with.
pub const NAME_REFUSED: &str = "This plugin's name is not one word of letters, digits, dots, dashes and underscores, so Botkins does not install it.";
const SUPPORTED_EXTENSIONS: [&str; 1] = ["com.github.awesome-copilot"];

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

static GITHUB_REPO: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"));
static PLUGIN_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9][A-Za-z0-9._-]*$"));
static WINDOWS_DRIVE: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z]:[\\/]"));
static LOOKS_SECRET: LazyLock<Regex> = LazyLock::new(|| re(r"(?i-u)(?:KEY|TOKEN|SECRET|PASSWORD|AUTH)"));
static CAMEL: LazyLock<Regex> = LazyLock::new(|| re(r"([a-z0-9])([A-Z])"));
static AGENT_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9][a-z0-9-]{0,63}$"));
static AGENT_SOURCE: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*\.json$"));

/// A file of the system that failed, in the words Node uses for it (`ENOENT: no such file or
/// directory, lstat '/x'`), with the code that Node gives the error.
pub fn fs_error(operation: &str, path: &Path, error: &io::Error) -> Error {
    let (code, words) = match os::errno(error) {
        Some(2) => ("ENOENT", "no such file or directory"),
        Some(13) => ("EACCES", "permission denied"),
        Some(1) => ("EPERM", "operation not permitted"),
        Some(17) => ("EEXIST", "file already exists"),
        Some(20) => ("ENOTDIR", "not a directory"),
        Some(21) => ("EISDIR", "illegal operation on a directory"),
        Some(24) => ("EMFILE", "too many open files"),
        Some(30) => ("EROFS", "read-only file system"),
        Some(28) => ("ENOSPC", "no space left on device"),
        Some(36 | 63) => ("ENAMETOOLONG", "name too long"),
        Some(39 | 66) => ("ENOTEMPTY", "directory not empty"),
        Some(40 | 62) => ("ELOOP", "too many symbolic links encountered"),
        _ => match error.kind() {
            io::ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
            io::ErrorKind::PermissionDenied => ("EACCES", "permission denied"),
            _ => ("EIO", "i/o error"),
        },
    };
    Error::coded(code, format!("{code}: {words}, {operation} '{}'", path.display()))
}

/// `lstatSync`.
pub fn lstat(path: &Path) -> Result<Meta> {
    os::lstat(path).map_err(|error| fs_error("lstat", path, &error))
}

/// `realpathSync`: the path with every link resolved. A path that is not there fails at its first
/// part that is not.
pub fn real_path(path: &Path) -> Result<PathBuf> {
    match os::realpath(path) {
        Ok(real) => Ok(real),
        Err(error) => {
            let mut at = PathBuf::new();
            for part in path.components() {
                at.push(part);
                if let Err(inner) = fs::symlink_metadata(&at) {
                    return Err(fs_error("lstat", &at, &inner));
                }
            }
            Err(fs_error("stat", path, &error))
        }
    }
}

/// `path.resolve(path)` for a path that is already absolute: the parts "." and ".." taken out.
pub fn resolve(path: &str) -> String {
    // The system knows its own drives and separators.
    if cfg!(windows) {
        let whole = std::path::absolute(path).map(|whole| whole.components().collect::<PathBuf>());
        return whole.map_or_else(|_| path.to_owned(), |whole| whole.to_string_lossy().into_owned());
    }
    let joined = node_join(&[path]);
    if joined.len() > 1 { joined.trim_end_matches('/').to_owned() } else { joined }
}

/// `readFileSync`.
pub fn read_file(path: &Path) -> Result<Vec<u8>> {
    fs::read(path).map_err(|error| fs_error("open", path, &error))
}

/// `assertString(value, what, max)`: a text of 1 to `max` characters with no NUL, trimmed.
pub fn assert_string(value: &Value, what: &str, max: usize) -> Result<String> {
    match value.as_str() {
        Some(text) if !js::trim(text).is_empty() && !text.contains('\0') && js::len(text) <= max => Ok(js::trim(text).to_owned()),
        _ => Err(Error::new(format!("{what} must be a non-empty string of at most {max} characters."))),
    }
}

/// The hash of a plugin's files, which is its revision: over the names in order, each name, whether
/// the file runs, its size and its bytes.
pub fn hash_files(files: &Files) -> String {
    let mut names: Vec<&String> = files.names().collect();
    names.sort_by(|a, b| cmp_utf16(a, b));
    let mut hash = Sha256::new();
    for name in names {
        let Some(entry) = files.get(name) else { continue };
        hash.update((name.len() as u32).to_be_bytes());
        hash.update(name.as_bytes());
        hash.update(u32::from(entry.mode & 0o111 != 0).to_be_bytes());
        hash.update((entry.bytes.len() as u64).to_be_bytes());
        hash.update(&entry.bytes);
    }
    crate::util::hex(&hash.finalize())
}

/// `JSON.parse` of a file, refused in V8's words.
pub fn json_of(bytes: &[u8], name: &str) -> Result<Value> {
    let text = String::from_utf8_lossy(bytes);
    parse_json(&text).ok_or_else(|| Error::new(format!("Invalid JSON in {name}: {}", v8_json_error(&text))))
}

/// A relative path that stays in its folder, as the one form it is kept in.
pub fn safe_relative_path(input: &Value, what: &str) -> Result<String> {
    let unsafe_path = || Error::new(format!("{what} is not a safe relative path."));
    let Some(text) = input.as_str().filter(|text| !text.is_empty() && !text.contains('\0') && !text.contains('\\')) else { return Err(unsafe_path()) };
    let value = text.strip_prefix("./").unwrap_or(text);
    if value.starts_with('/') || WINDOWS_DRIVE.is_match(value) {
        return Err(Error::new(format!("{what} must be relative.")));
    }
    if value.split('/').any(|part| part == "..") {
        return Err(Error::new(format!("{what} may not escape its source folder.")));
    }
    let normalized = node_join(&[value]);
    if normalized.is_empty() || normalized == "." || normalized.starts_with("../") || normalized.contains("/../") {
        return Err(unsafe_path());
    }
    Ok(normalized)
}

/// A name made fit for a folder: other characters become `_` (one for each UTF-16 unit), at most 160.
pub fn safe_id(input: &str) -> String {
    let mut out = String::new();
    for c in input.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
            out.push(c);
        } else {
            out.push_str(&"_".repeat(c.len_utf16()));
        }
    }
    let out: String = out.chars().take(160).collect();
    if out.is_empty() { "plugin".to_owned() } else { out }
}

/// Whether the value is an address on the web by HTTPS without a name or password.
pub fn is_https_url(value: &Value) -> bool {
    let text = match value {
        Value::String(text) => text.clone(),
        Value::Array(_) => js::string(value),
        _ => return false,
    };
    url::Url::parse(&text).is_ok_and(|url| url.scheme() == "https" && url.username().is_empty() && url.password().is_none())
}

/// Whether the value names a repository: `owner/name`.
pub fn is_github_repo(value: &Value) -> bool {
    value.as_str().is_some_and(|text| GITHUB_REPO.is_match(text))
}

/// The repository a source object names, or nothing. Copilot writes `{ source: "github", repo }`;
/// Claude and Codex catalogs write the clone address, as `{ source: "url" | "git-subdir", url }`.
pub fn source_repo(source: &Value) -> Option<String> {
    match source.text("source") {
        Some("github") => source.text("repo").filter(|repo| GITHUB_REPO.is_match(repo)).map(str::to_owned),
        Some("url" | "git-subdir") => {
            let url = source.text("url")?;
            let repo = url.strip_prefix("https://github.com/").unwrap_or(url);
            let repo = repo.strip_suffix('/').unwrap_or(repo);
            let repo = repo.strip_suffix(".git").unwrap_or(repo);
            GITHUB_REPO.is_match(repo).then(|| repo.to_owned())
        }
        _ => None,
    }
}

fn repo_parts(repo: &str) -> (String, String) {
    let mut parts = repo.split('/');
    (js::encode_component(parts.next().unwrap_or_default()), js::encode_component(parts.next().unwrap_or_default()))
}

/// Where a file of a repository at a commit is read from.
pub fn github_raw_url(repo: &str, git_ref: &str, path: &str) -> String {
    let (owner, name) = repo_parts(repo);
    let path: Vec<String> = path.split('/').map(js::encode_component).collect();
    format!("https://raw.githubusercontent.com/{owner}/{name}/{}/{}", js::encode_component(git_ref), path.join("/"))
}

/// Where the list of all files of a repository at a commit is read from.
pub fn github_api_tree_url(repo: &str, git_ref: &str) -> String {
    let (owner, name) = repo_parts(repo);
    format!("https://api.github.com/repos/{owner}/{name}/git/trees/{}?recursive=1", js::encode_component(git_ref))
}

/// Where a repository's commit is read from.
pub fn github_api_commit_url(repo: &str, git_ref: &str) -> String {
    let (owner, name) = repo_parts(repo);
    format!("https://api.github.com/repos/{owner}/{name}/commits/{}", js::encode_component(git_ref))
}

/// A repository, a ref and a path in it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GithubRef {
    pub repo: String,
    pub git_ref: String,
    pub path: String,
}

/// What a `github.com` or `raw.githubusercontent.com` address names, or nothing for any other host.
pub fn github_ref_from_url(address: &str) -> Result<Option<GithubRef>> {
    let parsed = url::Url::parse(address).map_err(|_| Error::new("Invalid URL"))?;
    if parsed.scheme() != "https" {
        return Err(Error::new("GitHub sources must use HTTPS."));
    }
    let parts: Vec<&str> = parsed.path().split('/').filter(|part| !part.is_empty()).collect();
    match parsed.host_str() {
        Some("raw.githubusercontent.com") => {
            if parts.len() < 4 {
                return Err(Error::new("The GitHub raw URL is incomplete."));
            }
            Ok(Some(GithubRef { repo: format!("{}/{}", parts[0], parts[1]), git_ref: parts[2].to_owned(), path: parts[3..].join("/") }))
        }
        Some("github.com") => {
            if parts.len() < 2 {
                return Err(Error::new("The GitHub URL is incomplete."));
            }
            let repo = format!("{}/{}", parts[0], parts[1]);
            if matches!(parts.get(2), Some(&"blob" | &"tree")) {
                let Some(git_ref) = parts.get(3) else { return Err(Error::new("The GitHub URL has no ref.")) };
                return Ok(Some(GithubRef { repo, git_ref: (*git_ref).to_owned(), path: parts[4..].join("/") }));
            }
            Ok(Some(GithubRef { repo, git_ref: "HEAD".to_owned(), path: String::new() }))
        }
        _ => Ok(None),
    }
}

/// The files of a folder, and the folder as it really is.
pub struct LocalFiles {
    pub root: PathBuf,
    pub files: Files,
}

/// Every regular file below a folder. A link is refused. A `.git` entry is skipped (right for a
/// source folder a person works in); with `refuse_git` it is an error, for an installed copy,
/// where nothing may be named `.git`.
pub fn read_local_files(root: &Path, refuse_git: bool) -> Result<LocalFiles> {
    let real_root = real_path(root)?;
    let mut files = Files::new();
    let mut total: u64 = 0;
    fn visit(current: &Path, prefix: &str, refuse_git: bool, files: &mut Files, total: &mut u64) -> Result<()> {
        let mut names: Vec<std::ffi::OsString> = fs::read_dir(current)
            .map_err(|error| fs_error("scandir", current, &error))?
            .filter_map(|entry| entry.ok().map(|entry| entry.file_name()))
            .collect();
        // Node.js lists a folder by the names' bytes: two names that read alike keep that order below.
        names.sort();
        names.sort_by(|a, b| locale_compare(&a.to_string_lossy(), &b.to_string_lossy()));
        for name in names {
            let name = name.to_string_lossy().into_owned();
            // In a copy, a disk that takes ".GIT" for ".git" would give git that entry too.
            if refuse_git && name.to_lowercase() == ".git" {
                return Err(Error::new(format!("Plugin copy contains a .git entry: {}", system_join(&[prefix, &name]))));
            }
            if name == ".git" {
                continue;
            }
            let path = current.join(&name);
            let info = lstat(&path)?;
            if info.file_type().is_symlink() {
                return Err(Error::new(format!("Plugin source contains a symlink: {}", system_join(&[prefix, &name]))));
            }
            let shown = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            if info.is_dir() {
                visit(&path, &shown, refuse_git, files, total)?;
            } else if info.is_file() {
                if files.len() >= MAX_PLUGIN_FILES {
                    return Err(Error::new(format!("Plugin has more than {MAX_PLUGIN_FILES} files.")));
                }
                *total += info.len();
                if *total > MAX_PLUGIN_BYTES {
                    return Err(Error::new(format!("Plugin is larger than {MAX_PLUGIN_BYTES} bytes.")));
                }
                files.insert(shown, FileEntry { bytes: read_file(&path)?, mode: info.mode() & 0o777 });
            }
        }
        Ok(())
    }
    visit(&real_root, "", refuse_git, &mut files, &mut total)?;
    Ok(LocalFiles { root: real_root, files })
}

/// One file of a marketplace folder, found part by part so that no link is followed: its safe name and its bytes.
pub fn read_local_file(root: &Path, name: &str) -> Result<(String, Vec<u8>)> {
    let real_root = real_path(root)?;
    if real_root != root {
        return Err(Error::new("Marketplace source contains a symlink."));
    }
    let safe = safe_relative_path(&Value::from(name), "marketplace path")?;
    let last = safe.split('/').next_back().unwrap_or_default().to_owned();
    let mut current = real_root;
    for part in safe.split('/') {
        current.push(part);
        let info = lstat(&current)?;
        if info.file_type().is_symlink() {
            return Err(Error::new(format!("Marketplace source contains a symlink: {safe}")));
        }
        // The parts are compared by their words, as the JavaScript does.
        if part != last && !info.is_dir() {
            return Err(Error::new(format!("Marketplace path is not a file: {safe}")));
        }
        if part == last {
            if !info.is_file() {
                return Err(Error::new(format!("Marketplace path is not a regular file: {safe}")));
            }
            if info.len() > MAX_PLUGIN_BYTES {
                return Err(Error::new(format!("Marketplace file is larger than {MAX_PLUGIN_BYTES} bytes.")));
            }
        }
    }
    let bytes = read_file(&current)?;
    Ok((safe, bytes))
}

/// Fails when the path, or any part above it up to `stop_at`, is a link.
pub fn assert_no_symlink_path(path: &Path, stop_at: Option<&Path>) -> Result<()> {
    let mut current = PathBuf::from(resolve(&path.to_string_lossy()));
    let boundary = stop_at.map(|stop| PathBuf::from(resolve(&stop.to_string_lossy())));
    loop {
        if fs::symlink_metadata(&current).is_ok_and(|info| info.file_type().is_symlink()) {
            return Err(Error::new(format!("Host-owned plugin path contains a symlink: {}", current.display())));
        }
        if boundary.as_ref() == Some(&current) {
            break;
        }
        match current.parent() {
            Some(parent) if parent != current => current = parent.to_path_buf(),
            _ => break,
        }
    }
    Ok(())
}

/// The names of the files below a folder of the plugin, in order.
fn collect_files(files: &Files, directory: &str) -> Vec<String> {
    let prefix = format!("{directory}/");
    let mut names: Vec<String> = files.names().filter(|name| name.starts_with(&prefix)).cloned().collect();
    names.sort_by(|a, b| cmp_utf16(a, b));
    names
}

/// A key as a person reads it: `apiKey` as "Api Key".
pub fn readable_key(key: &str) -> String {
    let spaced = CAMEL.replace_all(key, "$1 $2").into_owned();
    let dashed: String = {
        let mut out = String::new();
        let mut in_run = false;
        for c in spaced.chars() {
            if c == '_' || c == '-' {
                if !in_run {
                    out.push(' ');
                }
                in_run = true;
            } else {
                in_run = false;
                out.push(c);
            }
        }
        out
    };
    let mut collapsed = String::new();
    let mut space = false;
    for c in dashed.chars() {
        if js::is_space(c) {
            if !space {
                collapsed.push(' ');
            }
            space = true;
        } else {
            space = false;
            collapsed.push(c);
        }
    }
    let trimmed = js::trim(&collapsed);
    let mut out = String::new();
    let mut before_word = false;
    for c in trimmed.chars() {
        let word = c.is_ascii_alphanumeric() || c == '_';
        if word && !before_word {
            out.push(c.to_ascii_uppercase());
        } else {
            out.push(c);
        }
        before_word = word;
    }
    out
}

/// Whether a setting's name says that its value is a secret.
pub fn looks_secret(key: &str) -> bool {
    LOOKS_SECRET.is_match(key)
}

/// The entries of an object, a list or a text as `Object.entries` lists them.
fn entries_of(value: &Value) -> Vec<(String, &Value)> {
    match value {
        Value::Object(map) => entries(map).into_iter().map(|(key, value)| (key.clone(), value)).collect(),
        Value::Array(list) => list.iter().enumerate().map(|(index, value)| (index.to_string(), value)).collect(),
        _ => Vec::new(),
    }
}

/// The settings a manifest declares (`userConfig` or `settings`), in the order declared, one for each key.
fn fields_from_manifest(user_config: &Value) -> Vec<(String, Map)> {
    let mut result: Vec<(String, Map)> = Vec::new();
    if !truthy(user_config) {
        return result;
    }
    let pairs: Vec<(Value, Value)> = match user_config {
        Value::Array(list) => {
            list.iter().map(|entry| (if entry.at("key").is_null() { entry.at("name").clone() } else { entry.at("key").clone() }, entry.clone())).collect()
        }
        Value::String(text) => text.chars().enumerate().map(|(index, c)| (Value::from(index.to_string()), Value::from(c.to_string()))).collect(),
        other => entries_of(other).into_iter().map(|(key, value)| (Value::from(key), value.clone())).collect(),
    };
    for (key, raw) in pairs {
        let Some(key) = key.as_str().filter(|key| !key.is_empty()) else { continue };
        let value = if raw.is_object() || raw.is_array() { raw } else { json!({}) };
        let sensitive = if value.at("sensitive").is_null() { value.at("secret") } else { value.at("sensitive") };
        let secret = truthy(sensitive) || looks_secret(key);
        let label = [value.at("title"), value.at("label")].into_iter().find(|candidate| !candidate.is_null()).map_or_else(|| readable_key(key), js::string);
        let mut field = Map::new();
        field.insert("key".into(), Value::from(key));
        field.insert("label".into(), Value::from(label));
        if truthy(value.at("description")) {
            field.insert("description".into(), Value::from(js::string(value.at("description"))));
        }
        field.insert("secret".into(), Value::Bool(secret));
        field.insert("required".into(), Value::Bool(truthy(value.at("required"))));
        if !secret && let Some(default) = value.get("default") {
            field.insert("default".into(), Value::from(js::string(default)));
        }
        match result.iter_mut().find(|(kept, _)| kept == key) {
            Some((_, kept)) => *kept = field,
            None => result.push((key.to_owned(), field)),
        }
    }
    result
}

/// An author as a text, or whatever name the author object has.
pub fn normalize_author(author: &Value) -> Option<Value> {
    match author {
        Value::String(_) => Some(author.clone()),
        Value::Object(_) => [author.at("name"), author.at("login")].into_iter().find(|candidate| truthy(candidate)).cloned(),
        _ => None,
    }
}

/// What a listing or a manifest says about a plugin, cut to what is shown.
pub fn normalize_metadata(entry: &Value) -> Map {
    let mut metadata = Map::new();
    // A value of another type is left out: one odd entry must not break the whole list.
    let plain = |value: &&Value| value.is_string() || value.is_number();
    for key in ["description", "version", "license"] {
        if let Some(value) = entry.get(key).filter(plain) {
            metadata.insert(key.into(), Value::from(js::string(value)));
        }
    }
    if let Some(author) = normalize_author(entry.at("author")).filter(|author| author.is_string() && truthy(author)) {
        metadata.insert("author".into(), author);
    }
    for key in ["homepage", "repository"] {
        if is_https_url(entry.at(key)) {
            metadata.insert(key.into(), entry.at(key).clone());
        }
    }
    if let Some(keywords) = entry.at("keywords").as_array() {
        let words = keywords.iter().filter(plain).take(100).map(|keyword| Value::from(js::string(keyword)));
        metadata.insert("keywords".into(), Value::Array(words.collect()));
    }
    metadata
}

/// A plugin's name, or nothing. A name is one word of letters, digits, dots, dashes and
/// underscores, with a letter or a digit first. The id (`name@marketplace`) is printed inside
/// commands that a person or an agent is told to run; a name with a space, a quote, a semicolon,
/// a `$` or a leading dash would be more than a name once it is pasted into a shell. The text is
/// trimmed first, as the manifest's name always was.
pub fn plugin_name(value: &Value) -> Option<String> {
    let name = js::trim(value.as_str()?);
    (js::len(name) >= 1 && js::len(name) <= 200 && PLUGIN_NAME.is_match(name)).then(|| name.to_owned())
}

/// A catalog entry as a listing, or nothing when it is not a plugin that can be shown.
pub fn listing_from_entry(entry: &Value, marketplace_id: &str) -> Option<Value> {
    if !entry.is_object() {
        return None;
    }
    let name = plugin_name(entry.at("name"))?;
    let source = entry.at("source");
    if !truthy(source) {
        return None;
    }
    // A source Botkins can't read (another Git host, a command to run) would only fail at its review.
    if (source.is_object() || source.is_array()) && source.text("source") != Some("local") && source_repo(source).is_none() {
        return None;
    }
    let mut listing = Map::new();
    listing.insert("id".into(), Value::from(format!("{name}@{marketplace_id}")));
    listing.insert("name".into(), Value::from(name));
    listing.insert("marketplace".into(), Value::from(marketplace_id));
    for (key, value) in normalize_metadata(entry) {
        listing.insert(key, value);
    }
    Some(Value::Object(listing))
}

/// What a listing says, with what the entry says over it.
pub fn listing_details(listing: &Value, entry: Option<&Value>) -> Value {
    let mut out = listing.as_object().cloned().unwrap_or_default();
    if let Some(entry) = entry.filter(|entry| truthy(entry)) {
        for (key, value) in normalize_metadata(entry) {
            out.insert(key, value);
        }
    }
    Value::Object(out)
}

/// The words a category is shown with.
pub fn category_listed(word: &str) -> bool {
    crate::plugin_catalog::agent_category_name(word).is_some()
}

/// A catalog's agent entry, cut to what is shown and where its file is, or nothing when it isn't one.
pub fn agent_entry(entry: &Value) -> Option<Value> {
    if !entry.is_object() {
        return None;
    }
    let name = entry.text("name").filter(|name| AGENT_NAME.is_match(name))?;
    let source = entry.text("source").map(|source| source.strip_prefix("./").unwrap_or(source)).unwrap_or_default();
    if !AGENT_SOURCE.is_match(source) || source.split('/').any(|part| part == ".." || part == ".") {
        return None;
    }
    let word = entry.text("category").map(|word| js::trim(word).to_lowercase()).unwrap_or_default();
    let author = normalize_author(entry.at("author"));
    let keywords: Vec<Value> = entry
        .at("keywords")
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .filter(|keyword| !js::trim(keyword).is_empty())
                .map(|keyword| Value::from(js::head(js::trim(keyword), 40)))
                .take(12)
                .collect()
        })
        .unwrap_or_default();
    let mut out = Map::new();
    out.insert("name".into(), Value::from(name));
    out.insert("source".into(), Value::from(source));
    if !word.is_empty() {
        out.insert("category".into(), Value::from(if category_listed(&word) { word } else { "other".to_owned() }));
    }
    if let Some(version) = entry.text("version").filter(|version| !js::trim(version).is_empty()) {
        out.insert("version".into(), Value::from(js::head(js::trim(version), 40)));
    }
    if let Some(author) = author.as_ref().and_then(Value::as_str).filter(|author| !js::trim(author).is_empty()) {
        out.insert("author".into(), Value::from(js::head(js::trim(author), 80)));
    }
    if !keywords.is_empty() {
        out.insert("keywords".into(), Value::Array(keywords));
    }
    Some(Value::Object(out))
}

/// The most agent templates one catalog may list.
pub const MAX_AGENT_TEMPLATES: usize = 200;

/// The agent entries of a catalog, each once, at most `MAX_AGENT_TEMPLATES`.
pub fn agent_entries(value: &Value) -> Vec<Value> {
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for raw in value.list("agents") {
        let Some(entry) = agent_entry(raw) else { continue };
        let name = entry.text("name").unwrap_or_default().to_owned();
        if seen.contains(&name) {
            continue;
        }
        seen.push(name);
        out.push(entry);
        if out.len() >= MAX_AGENT_TEMPLATES {
            break;
        }
    }
    out
}

/// What a client shows of a template that was read (`agent` is the entry with its `template`).
pub fn agent_listing(agent: &Value, marketplace: &Value) -> Value {
    let template = agent.at("template");
    let mut out = Map::new();
    out.insert("id".into(), Value::from(format!("{}@{}", js::string(agent.at("name")), js::string(marketplace.at("id")))));
    for key in ["name", "role"] {
        if let Some(value) = template.get(key) {
            out.insert(key.into(), value.clone());
        }
    }
    out.insert("summary".into(), if template.at("summary").is_null() { Value::from("") } else { template.at("summary").clone() });
    if truthy(template.at("look")) {
        out.insert("look".into(), template.at("look").clone());
    }
    if truthy(agent.at("category")) {
        out.insert("category".into(), agent.at("category").clone());
        out.insert("categoryName".into(), crate::plugin_catalog::agent_category_name(&js::string(agent.at("category"))).map_or(Value::Null, Value::from));
    }
    out.insert("marketplace".into(), marketplace.at("id").clone());
    out.insert("marketplaceName".into(), marketplace.at("name").clone());
    out.insert("builtIn".into(), Value::Bool(truthy(marketplace.at("builtIn"))));
    for key in ["version", "author"] {
        if truthy(agent.at(key)) {
            out.insert(key.into(), agent.at(key).clone());
        }
    }
    if truthy(agent.at("keywords")) {
        out.insert("keywords".into(), agent.at("keywords").clone());
    }
    Value::Object(out)
}

/// The plugin entries of a catalog: `plugins`, or `entries`, or the catalog itself when it is a list.
pub fn catalog_entries(value: &Value) -> Vec<Value> {
    for found in [value.at("plugins"), value.at("entries"), value] {
        if let Some(list) = found.as_array() {
            return list.clone();
        }
    }
    Vec::new()
}

/// What a manifest's `extensions` ask for: the paths of the extensions that are supported, and the names of the others.
pub fn extension_paths(manifest: &Value) -> (Vec<String>, Vec<String>) {
    let (mut requested, mut unsupported): (Vec<String>, Vec<String>) = (Vec::new(), Vec::new());
    let extensions = manifest.at("extensions");
    if !truthy(extensions) || !(extensions.is_object() || extensions.is_array()) {
        return (requested, unsupported);
    }
    for (extension, value) in entries_of(extensions) {
        if !SUPPORTED_EXTENSIONS.contains(&extension.as_str()) {
            unsupported.push(extension);
            continue;
        }
        if !(value.is_object() || value.is_array()) {
            continue;
        }
        for (component, listed) in entries_of(value) {
            if !["skills", "agents", "commands", "hooks", "lspServers"].contains(&component.as_str()) {
                continue;
            }
            let items: Vec<&Value> = match listed {
                Value::Array(list) => list.iter().collect(),
                single => vec![single],
            };
            requested.extend(items.into_iter().filter_map(Value::as_str).map(str::to_owned));
        }
    }
    let unique = |list: Vec<String>| {
        let mut out: Vec<String> = Vec::new();
        for item in list {
            if !out.contains(&item) {
                out.push(item);
            }
        }
        out
    };
    (unique(requested), unique(unsupported))
}

/// A plugin's file names, checked: each in its one form, and no two that a disk could take for
/// the same file. The installed copy is read by exact name; without this, a disk that takes "A"
/// for "a" could keep one file where the reviewed plugin had two.
pub fn assert_plain_names(files: &Files) -> Result<()> {
    let mut seen: HashMap<String, String> = HashMap::new();
    for name in files.names() {
        if declared_path(name).as_deref() != Some(name.as_str()) {
            return Err(Error::new(format!("Plugin has a file with an unsafe name: {}", js::head(&js::quoted(name), 200))));
        }
        // A copy with a .git entry is never seen as the reviewed one (verify_snapshot), so it is not made.
        if name.split('/').any(|part| part.to_lowercase() == ".git") {
            return Err(Error::new(format!("Plugin has a .git entry: {}", js::head(&js::quoted(name), 200))));
        }
        let mut from = 0;
        loop {
            let found = name[from..].find('/').map(|at| at + from);
            let path = found.map_or(name.as_str(), |at| &name[..at]);
            let folded = path.nfc().collect::<String>().to_lowercase();
            if seen.get(&folded).is_some_and(|kept| kept != path) {
                return Err(Error::new(format!("Plugin has two names that differ only by case or accent form: {}", js::head(&js::quoted(path), 200))));
            }
            seen.insert(folded, path.to_owned());
            match found {
                Some(at) => from = at + 1,
                None => break,
            }
        }
    }
    Ok(())
}

/// The plugin's files that are not handed on as skills, agents or commands: the manifest, the hook
/// and tool files, scripts, dotfiles, a `node_modules`. A command runs in the plugin's folder, so
/// these files decide what it does; the person sees at least that they are there.
///   - `count` and `bytes` are totals over the files that are NOT in the three lists, so that the
///     numbers keep their meaning;
///   - the rows are those files, plus every file anywhere that a tool reads by itself (`config`),
///     also below `skills/`, `agents/` and `commands/`: a `package.json` there would change what
///     `npm test` does, and its place in a list does not say so;
///   - all files below a folder of dependencies (`node_modules/`, `vendor/` ...) are one row for
///     the top-most such folder, with their total and their number, so that they cannot push out
///     the other rows;
///   - the marked rows come first, then the rest, each group by path; at most 40 rows.
pub fn other_files(files: &Files, handed: &HashSet<String>) -> Value {
    let (mut count, mut bytes) = (0u64, 0u64);
    let mut rows: Vec<Map> = Vec::new();
    let mut folders: Vec<(String, u64, u64)> = Vec::new();
    for (path, entry) in files.iter() {
        let size = entry.bytes.len() as u64;
        let outside = !handed.contains(path);
        if outside {
            count += 1;
            bytes += size;
        }
        if let Some(folder) = dependency_folder(path) {
            match folders.iter_mut().find(|(name, ..)| *name == folder) {
                Some((_, total, number)) => {
                    *total += size;
                    *number += 1;
                }
                None => folders.push((folder, size, 1)),
            }
        } else if outside || config_file(path) {
            let mut row = Map::new();
            row.insert("path".into(), Value::from(path.as_str()));
            row.insert("bytes".into(), Value::from(size));
            if config_file(path) {
                row.insert("config".into(), Value::Bool(true));
            }
            rows.push(row);
        }
    }
    for (folder, total, number) in folders {
        let mut row = Map::new();
        row.insert("path".into(), Value::from(folder));
        row.insert("bytes".into(), Value::from(total));
        row.insert("files".into(), Value::from(number));
        row.insert("config".into(), Value::Bool(true));
        rows.push(row);
    }
    let path_of = |row: &Map| row.get("path").and_then(Value::as_str).unwrap_or_default().to_owned();
    let (mut marked, mut plain): (Vec<Map>, Vec<Map>) = rows.into_iter().partition(|row| row.contains_key("config"));
    marked.sort_by(|a, b| cmp_utf16(&path_of(a), &path_of(b)));
    plain.sort_by(|a, b| cmp_utf16(&path_of(a), &path_of(b)));
    let listed: Vec<Value> = marked.into_iter().chain(plain).take(MAX_OTHER_FILES).map(Value::Object).collect();
    json!({ "count": count, "bytes": bytes, "files": listed })
}

/// A plugin read from its files, checked and described: `{ folder?, manifest, manifestPath, name,
/// contents, config, hooks, mcpServers, lspServers?, unsupportedExtensions?, postInstallMessage?,
/// warnings? }`.
pub fn parse_plugin_files(files: &Files, folder: Option<&str>) -> Result<Value> {
    assert_plain_names(files)?;
    let starts = plugin_starts(&files_reader(files));
    if starts.manifest_path.is_none() {
        return Err(Error::new("Plugin has no supported plugin.json manifest."));
    }
    let Some(manifest) = starts.manifest.clone() else {
        return Err(Error::new(format!("The plugin's manifest ({}) is not a JSON object.", starts.manifest_path.unwrap_or_default())));
    };
    let manifest = Value::Object(manifest);
    let named = manifest.text("name").map(js::trim).filter(|name| !name.is_empty());
    let Some(named) = named else { return Err(Error::new("Plugin manifest is missing a name.")) };
    let Some(name) = plugin_name(&Value::from(named)) else { return Err(Error::new(NAME_REFUSED)) };
    // What is shown is shown whole. A plugin with a command too long to show is not installed.
    if let Some(first) = starts.refused.first() {
        return Err(Error::new(format!("This plugin cannot be shown whole, so Botkins does not install it. {}", first.why)));
    }
    let described = describe_starts(&starts);
    let user_config = if manifest.at("userConfig").is_null() { manifest.at("settings") } else { manifest.at("userConfig") };
    let mut config = fields_from_manifest(user_config);
    // A setting the plugin uses and does not declare is asked for too.
    for (key, _) in &described.sent_to {
        if !config.iter().any(|(kept, _)| kept == key) {
            let mut field = Map::new();
            field.insert("key".into(), Value::from(key.as_str()));
            field.insert("label".into(), Value::from(readable_key(key)));
            field.insert("secret".into(), Value::Bool(looks_secret(key)));
            field.insert("required".into(), Value::Bool(true));
            config.push((key.clone(), field));
        }
    }
    // Where each setting's value goes: the environment names and headers that get it.
    for (key, places) in &described.sent_to {
        if let Some((_, field)) = config.iter_mut().find(|(kept, _)| kept == key) {
            field.insert("sentTo".into(), Value::Array(places.clone()));
        }
    }
    // Only the names of language servers are listed. Nothing is started from them.
    let lsp_servers = lsp_names(&files_reader(files));
    // The files that go on to the runtime, and no others (`handed_on` is the one rule for them).
    let handed = |directory: &str| -> Vec<String> {
        collect_files(files, directory).into_iter().filter(|name| files.get(name).is_some_and(|entry| handed_on(name, entry.bytes.len() as f64))).collect()
    };
    let (skills, agents, commands) = (handed("skills"), handed("agents"), handed("commands"));
    let all_handed: HashSet<String> = skills.iter().chain(&agents).chain(&commands).cloned().collect();
    let mut contents = Map::new();
    contents.insert("skills".into(), json!(skills));
    contents.insert("agents".into(), json!(agents));
    contents.insert("commands".into(), json!(commands));
    contents.insert("mcpServers".into(), Value::Array(described.mcp_servers.clone()));
    contents.insert("hooks".into(), Value::Array(described.hooks.clone()));
    if let Some(not_run) = &described.not_run {
        contents.insert("notRun".into(), not_run.clone());
    }
    if !lsp_servers.is_empty() {
        contents.insert("lspServers".into(), json!(lsp_servers));
    }
    contents.insert("otherFiles".into(), other_files(files, &all_handed));
    let (_, unsupported) = extension_paths(&manifest);
    let mut others: Vec<String> =
        if unsupported.is_empty() { Vec::new() } else { vec![format!("Uses unsupported plugin extensions: {}.", unsupported.join(", "))] };
    // A Codex plugin's "apps" are ChatGPT connectors: only Codex can sign in to them.
    if truthy(manifest.at("apps")) {
        others.push("Uses a ChatGPT app connection that works only in Codex. To connect the app to your bots, look in Marketplace › Apps.".to_owned());
    }
    if skills.is_empty() && agents.is_empty() && commands.is_empty() && described.mcp_servers.is_empty() && described.hooks.is_empty() {
        others.push("Botkins finds nothing in this plugin that a bot can use.".to_owned());
    }
    let warnings = start_warnings(&described.mcp_servers, &described.hooks, &others, described.not_run.as_ref().unwrap_or(&Value::Null));
    let post_install = if manifest.at("postInstallMessage").is_null() { manifest.at("postInstall") } else { manifest.at("postInstallMessage") };
    let mut out = Map::new();
    if let Some(folder) = folder.filter(|folder| !folder.is_empty()) {
        out.insert("folder".into(), Value::from(folder));
    }
    out.insert("manifest".into(), manifest.clone());
    out.insert("manifestPath".into(), Value::from(starts.manifest_path.unwrap_or_default()));
    out.insert("name".into(), Value::from(name));
    out.insert("contents".into(), Value::Object(contents));
    out.insert("config".into(), Value::Array(config.into_iter().map(|(_, field)| Value::Object(field)).collect()));
    out.insert("hooks".into(), Value::Array(described.hooks));
    out.insert("mcpServers".into(), Value::Array(described.mcp_servers));
    if !lsp_servers.is_empty() {
        out.insert("lspServers".into(), json!(lsp_servers));
    }
    if !unsupported.is_empty() {
        out.insert("unsupportedExtensions".into(), json!(unsupported));
    }
    if let Some(message) = post_install.as_str().filter(|message| !message.is_empty()) {
        out.insert("postInstallMessage".into(), Value::from(message));
    }
    if !warnings.is_empty() {
        out.insert("warnings".into(), json!(warnings));
    }
    Ok(Value::Object(out))
}

/// What a person is shown of a plugin before it is installed: the listing with its contents,
/// settings, warnings and revision.
pub fn public_preview(parsed: &Value, listing: &Value, revision: &str) -> Value {
    let mut preview = listing.as_object().cloned().unwrap_or_default();
    let name = if truthy(listing.at("name")) { listing.at("name").clone() } else { parsed.at("name").clone() };
    preview.insert("name".into(), name);
    preview.insert("contents".into(), parsed.at("contents").clone());
    preview.insert("config".into(), parsed.at("config").clone());
    if truthy(parsed.at("postInstallMessage")) {
        preview.insert("postInstallMessage".into(), parsed.at("postInstallMessage").clone());
    }
    if !parsed.list("warnings").is_empty() {
        preview.insert("warnings".into(), Value::Array(parsed.list("warnings").to_vec()));
    }
    preview.insert("revision".into(), Value::from(revision));
    // Only this reading makes the mark: an older app's description has none.
    preview.insert("starts".into(), Value::from(STARTS));
    Value::Object(preview)
}

/// Whether `child` is `parent` or below it.
pub fn local_path_is_within(child: &Path, parent: &Path) -> bool {
    // `path.relative`, which compares without letter case on Windows.
    if cfg!(windows) {
        let lower = |path: &Path| PathBuf::from(path.to_string_lossy().to_lowercase());
        return lower(child).starts_with(lower(parent));
    }
    child.starts_with(parent)
}

/// Whether an installed copy is still the bytes that were reviewed (the hash of its files is its
/// revision): `Some(true)` it is; `Some(false)` it is not (another hash, a link in it, a `.git` in
/// it, too many files or bytes, a file added, changed or taken away, or the folder is not there);
/// nothing when the check could not be done (the system said "too many open files", an I/O error,
/// no right to read a file). That says nothing about the copy, so it is not "changed".
pub fn verify_snapshot(folder: &Path, revision: &str) -> Option<bool> {
    match read_local_files(folder, true) {
        Ok(local) => Some(hash_files(&local.files) == revision),
        Err(error) => match error.code() {
            Some(code) if !["ENOENT", "ENOTDIR", "ELOOP"].contains(&code) => None,
            _ => Some(false),
        },
    }
}

/// A mark of a folder's state that reads no file: it is another one when a file or a folder below
/// is added, taken away, written or given other rights (the times, sizes and rights of all of
/// them). Nothing when the folder cannot be walked. An installed copy is hashed again only when
/// its mark is not the one it had at the last hash.
pub fn snapshot_stamp(folder: &Path) -> Option<String> {
    fn nanoseconds(seconds: i64, nanos: i64) -> String {
        (i128::from(seconds) * 1_000_000_000 + i128::from(nanos)).to_string()
    }
    fn visit(current: &Path, prefix: &str, hash: &mut Sha256, count: &mut usize) -> Option<()> {
        let mut listed: Vec<(String, PathBuf)> =
            fs::read_dir(current).ok()?.filter_map(|entry| entry.ok()).map(|entry| (entry.file_name().to_string_lossy().into_owned(), entry.path())).collect();
        listed.sort_by(|a, b| cmp_utf16(&a.0, &b.0));
        for (name, path) in listed {
            *count += 1;
            if *count > MAX_PLUGIN_FILES * 4 {
                return None;
            }
            let info = os::lstat(&path).ok()?;
            let shown = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
            let kind = if info.is_dir() {
                "d"
            } else if info.is_file() {
                "f"
            } else {
                "x"
            };
            let row = json!([
                shown,
                kind,
                info.len().to_string(),
                nanoseconds(info.mtime(), info.mtime_nsec()),
                nanoseconds(info.ctime(), info.ctime_nsec()),
                info.mode().to_string(),
                info.ino().to_string()
            ]);
            hash.update(js::stringify(&row).as_bytes());
            if info.is_dir() {
                visit(&path, &shown, hash, count)?;
            }
        }
        Some(())
    }
    let top = os::lstat(folder).ok()?;
    if !top.is_dir() {
        return None;
    }
    let mut hash = Sha256::new();
    let row = json!([nanoseconds(top.mtime(), top.mtime_nsec()), nanoseconds(top.ctime(), top.ctime_nsec()), top.mode().to_string(), top.ino().to_string()]);
    hash.update(js::stringify(&row).as_bytes());
    let mut count = 0;
    visit(folder, "", &mut hash, &mut count)?;
    Some(crate::util::hex(&hash.finalize()))
}

/// A plugin in a folder on this computer, read and described.
pub fn inspect_plugin(folder: &Value) -> Result<Value> {
    let folder = assert_string(folder, "Plugin folder", 2000)?;
    if !Path::new(&folder).has_root() {
        return Err(Error::new("Plugin folders must use an absolute path."));
    }
    let info = lstat(Path::new(&folder))?;
    if !info.is_dir() || info.file_type().is_symlink() {
        return Err(Error::new("Plugin folder must be a real directory."));
    }
    let local = read_local_files(Path::new(&folder), false)?;
    parse_plugin_files(&local.files, Some(&local.root.to_string_lossy()))
}

/// The SHA-256 of a text, in hex.
pub fn sha256_text(text: &str) -> String {
    sha256_hex(text.as_bytes())
}

/// Keeps a plugin's reviewed files in a folder of their own, read-only, and gives the folder. A copy
/// that is already there and is the reviewed bytes is kept; any other is taken away and written again.
pub fn write_snapshot(plugin_dir: &Path, root: &Path, id: &str, revision: &str, files: &Files) -> Result<PathBuf> {
    let destination = plugin_dir.join(safe_id(id)).join(revision);
    assert_no_symlink_path(&destination, Some(root))?;
    if destination.exists() {
        if verify_snapshot(&destination, revision) == Some(true) {
            return Ok(destination);
        }
        // A copy that is no longer the reviewed bytes, or that could not be checked, is taken away, and the reviewed bytes are written again.
        let _ = fs::remove_dir_all(&destination);
    }
    let parent = destination.parent().map(Path::to_path_buf).unwrap_or_default();
    fs::create_dir_all(&parent).map_err(|error| fs_error("mkdir", &parent, &error))?;
    let temp = parent.join(format!(".{revision}.{}.{}", std::process::id(), bk_base::uuid()));
    fs::create_dir_all(&temp).map_err(|error| fs_error("mkdir", &temp, &error))?;
    let written = (|| -> Result<()> {
        for (name, entry) in files.iter() {
            let mut output = temp.clone();
            output.extend(name.split('/'));
            if let Some(directory) = output.parent() {
                fs::create_dir_all(directory).map_err(|error| fs_error("mkdir", directory, &error))?;
            }
            fs::write(&output, &entry.bytes).map_err(|error| fs_error("open", &output, &error))?;
            let mode = if entry.mode & 0o777 == 0 { 0o644 } else { entry.mode & 0o777 };
            // The mode a file is first written with is the one given (less what the umask takes); then it is made read-only.
            let _ = os::chmod(&output, mode);
            let read_only = if entry.mode & 0o111 != 0 { 0o555 } else { 0o444 };
            os::chmod(&output, read_only).map_err(|error| fs_error("chmod", &output, &error))?;
        }
        let mut directories: Vec<PathBuf> = vec![temp.clone()];
        for name in files.names() {
            let mut current = temp.clone();
            current.extend(name.split('/'));
            let mut at = current.parent().map(Path::to_path_buf);
            while let Some(directory) = at.filter(|directory| *directory != temp && directory.starts_with(&temp)) {
                if !directories.contains(&directory) {
                    directories.push(directory.clone());
                }
                at = directory.parent().map(Path::to_path_buf);
            }
        }
        // Keep directories owner-writable so normal host cleanup works. File bytes remain read-only
        // and every reuse verifies the content digest.
        directories.sort_by_key(|directory| std::cmp::Reverse(directory.as_os_str().len()));
        for directory in &directories {
            os::chmod(directory, 0o700).map_err(|error| fs_error("chmod", directory, &error))?;
        }
        fs::rename(&temp, &destination).map_err(|error| fs_error("rename", &temp, &error))
    })();
    if let Err(error) = written {
        let _ = fs::remove_dir_all(&temp);
        return Err(error);
    }
    Ok(destination)
}
