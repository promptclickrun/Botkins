//! The folders of a project and the repository a person names to clone (desktop/link/project-folders.mjs).
//! Which folder a chat works in is `bk_core::rules::folder_in`.

use bk_base::{Error, Result, Value, js};

use crate::rx::pattern;

/// The most folders one project holds.
pub const MAX_PROJECT_FOLDERS: usize = 12;

pattern!(PREFIX, i, r"^(?:https://github\.com/|ssh://git@github\.com/|git@github\.com:)");
pattern!(OWNER, i, r"^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$");
pattern!(REPO, i, r"^[a-z0-9_.-]{1,100}$");
pattern!(GIT_SUFFIX, i, r"\.git$");

fn invalid() -> Error {
    Error::new("Enter a GitHub repository as owner/repo or a GitHub URL.")
}

/// A GitHub repository as `owner/repo`, from that or a URL.
pub fn repository_name(input: &Value) -> Result<String> {
    let Some(text) = input.as_str().filter(|text| js::len(text) <= 512) else { return Err(invalid()) };
    let trimmed = js::trim(text);
    let stripped = PREFIX.replace(trimmed, "");
    let path = stripped.strip_suffix('/').unwrap_or(&stripped);
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() != 2 {
        return Err(invalid());
    }
    let (owner, leaf) = (parts[0], parts[1]);
    let repo = GIT_SUFFIX.replace(leaf, "");
    let wrong = !OWNER.is_match(owner) || !REPO.is_match(&repo) || repo.starts_with('-') || repo.ends_with('.') || repo.eq_ignore_ascii_case(".git");
    if wrong {
        return Err(invalid());
    }
    Ok(format!("{owner}/{repo}"))
}

/// The folders after "add", "default" or "remove" of one of them.
pub fn changed_folders(folders: &[Value], action: &Value, path: &Value) -> Result<Vec<Value>> {
    let rest: Vec<Value> = folders.iter().filter(|folder| *folder != path).cloned().collect();
    if action.as_str() == Some("add") {
        if folders.contains(path) {
            return Ok(folders.to_vec());
        }
        if folders.len() >= MAX_PROJECT_FOLDERS {
            return Err(Error::new(format!("A project holds up to {MAX_PROJECT_FOLDERS} folders.")));
        }
        let mut more = folders.to_vec();
        more.push(path.clone());
        return Ok(more);
    }
    if !folders.contains(path) {
        return Err(Error::new("That folder is no longer in the project."));
    }
    match action.as_str() {
        Some("default") => Ok(std::iter::once(path.clone()).chain(rest).collect()),
        Some("remove") => Ok(rest),
        _ => Err(Error::new("Unknown folder action.")),
    }
}
