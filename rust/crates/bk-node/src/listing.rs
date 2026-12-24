//! One folder of a shared project, listed for another computer. Follows `listProjectFiles` of
//! node-host.mjs.
//!
//! The folder boundary is held by the real path (no `..`, no link that leads out), and the list is
//! cut at a number of entries and at a size.

use bk_base::{Json, Result, Value, js, json, refuse};

use crate::jspath::{self, is_absolute, is_inside, resolve};

pub const MAX_LISTING_ENTRIES: usize = 500;
pub const MAX_LISTING_BYTES: usize = 64 * 1024;

/// A relative path inside a shared folder, tidied: no `.`, `/` between the parts, and a refusal for
/// whatever leaves the folder. Nothing given is the folder itself.
pub fn normalize_relative_path(raw: &Value) -> Result<String> {
    let path = match raw {
        Value::Null => return Ok(String::new()),
        Value::String(text) if text.is_empty() => return Ok(String::new()),
        Value::String(text) => text,
        _ => refuse!("Subfolder path must be text."),
    };
    if js::len(path) > 1024 || path.chars().any(|c| c.is_control() && (c as u32) < 0x20 || c == '\u{7f}') {
        refuse!("Subfolder path contains disallowed characters.");
    }
    let drive = path.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) && path.as_bytes().get(1) == Some(&b':');
    if is_absolute(path) || path.starts_with('/') || path.starts_with('\\') || drive {
        refuse!("Subfolder path must stay inside the shared folder.");
    }
    let parts: Vec<&str> = path.split(['/', '\\']).filter(|part| !part.is_empty()).collect();
    if parts.contains(&"..") {
        refuse!("Subfolder path cannot move outside the shared folder.");
    }
    Ok(parts.into_iter().filter(|part| *part != ".").collect::<Vec<_>>().join("/"))
}

/// What was asked of a listing, and where it is cut.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub max_entries: usize,
    pub max_bytes: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self { max_entries: MAX_LISTING_ENTRIES, max_bytes: MAX_LISTING_BYTES }
    }
}

/// Lists one folder inside a shared project folder, sorted by name.
pub fn list_project_files(root: &Value, relative: &Value, limits: Limits) -> Result<Value> {
    let Some(folder) = root.as_str().filter(|folder| !js::trim(folder).is_empty()) else { refuse!("This shared project has no folder.") };
    let unavailable = "The shared project folder is unavailable.";
    let Ok(root_real) = jspath::real(folder) else { refuse!("{unavailable}") };
    if !std::fs::metadata(&root_real).is_ok_and(|meta| meta.is_dir()) {
        refuse!("{unavailable}");
    }
    let clean = normalize_relative_path(relative)?;
    let candidate = if clean.is_empty() { root_real.clone() } else { resolve(&[&root_real, &clean]) };
    if !is_inside(&root_real, &candidate) {
        refuse!("Subfolder path cannot move outside the shared folder.");
    }
    let Ok(target) = jspath::real(&candidate) else { refuse!("That subfolder does not exist inside the shared project.") };
    if !is_inside(&root_real, &target) {
        refuse!("Subfolder path cannot follow a link outside the shared folder.");
    }
    if !std::fs::metadata(&target).is_ok_and(|meta| meta.is_dir()) {
        refuse!("That path is not a folder.");
    }
    let mut dirents: Vec<(String, std::fs::FileType)> = std::fs::read_dir(&target)
        .map_err(|error| jspath::failed(&error, "scandir", &target))?
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| Some((entry.file_name().to_string_lossy().into_owned(), entry.file_type().ok()?)))
        .collect();
    dirents.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));

    let mut entries: Vec<Value> = Vec::new();
    // The two brackets of the list.
    let mut bytes = 2usize;
    let (mut truncated, mut visible) = (false, 0usize);
    for (name, kind) in dirents {
        let full = jspath::join(&[&target, &name]);
        let (mut kind_name, mut size) = ("other", None);
        if kind.is_symlink() {
            let Ok(resolved) = jspath::real(&full) else { continue };
            if !is_inside(&root_real, &resolved) {
                continue;
            }
            let Ok(stat) = std::fs::metadata(&resolved) else { continue };
            kind_name = if stat.is_dir() {
                "directory"
            } else if stat.is_file() {
                "file"
            } else {
                "other"
            };
            if kind_name == "file" {
                size = Some(stat.len());
            }
        } else if kind.is_dir() {
            kind_name = "directory";
        } else if kind.is_file() {
            kind_name = "file";
            size = std::fs::metadata(&full).ok().map(|stat| stat.len());
        }
        visible += 1;
        if truncated {
            continue;
        }
        if entries.len() >= limits.max_entries {
            truncated = true;
            continue;
        }
        let mut item = json!({"name": name, "type": kind_name});
        if let Some(size) = size {
            item["size"] = json!(size);
        }
        let item_bytes = js::stringify(&item).len() + 1;
        if bytes + item_bytes > limits.max_bytes {
            truncated = true;
            continue;
        }
        bytes += item_bytes;
        entries.push(item);
    }
    Ok(json!({"path": clean, "entries": entries, "truncated": truncated, "totalEntries": visible}))
}

/// The number the list counts, for a caller that wants the answer's fields by name.
pub fn total(listing: &Value) -> i64 {
    listing.whole("totalEntries").unwrap_or(0)
}
