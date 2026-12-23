//! The folders a paired device may name, and the repository a device may ask to clone. A folder of a
//! project that a device sends must be one the folder browser could have shown, as for the calls that
//! pick a folder. It follows `deviceArgs` in `desktop/desktop/folders.mjs` and `repositoryName` in
//! `desktop/desktop/link/project-folders.mjs`.

use std::future::Future;
use std::sync::LazyLock;

use bk_base::{Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, g, is_true, own_fields, refusal, s, text};
use crate::checks::re;

static PREFIX: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^(?:https://github\.com/|ssh://git@github\.com/|git@github\.com:)"));
static OWNER: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$"));
static REPO: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^[a-z0-9_.-]{1,100}$"));
static GIT_SUFFIX: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\.git$"));

/// A folder the browser may show, as its real path and the place it is in.
#[derive(Clone, Debug, PartialEq)]
pub struct AllowedFolder {
    /// The folder's real path.
    pub path: String,
    /// The name of the place it is in: "Home" or a disk's name.
    pub root_name: String,
    /// That place's real path.
    pub root_path: String,
}

/// The rule of the folder browser, which reads the disk of this computer.
pub trait FolderGate {
    /// The folder the browser starts in.
    fn home(&self) -> String;
    /// "darwin", "linux" or "win32".
    fn platform(&self) -> &str;
    /// A folder that may be chosen, or the refusal in words: not a folder, outside the home folder and the plugged-in disks, or hidden.
    fn allowed(&self, path: &Value) -> impl Future<Output = Result<AllowedFolder>> + Send;
}

fn invalid() -> bk_base::Error {
    refusal("Enter a GitHub repository as owner/repo or a GitHub URL.")
}

/// A GitHub repository as `owner/repo`, from that or a URL.
pub fn repository_name(input: A) -> Result<String> {
    let Some(input) = text(input).filter(|input| crate::access::len(input) <= 512) else { return Err(invalid()) };
    let trimmed = js::trim(input);
    let stripped = PREFIX.replace(trimmed, "");
    let path = stripped.strip_suffix('/').unwrap_or(&stripped);
    let parts: Vec<&str> = path.split('/').collect();
    let [owner, leaf] = parts[..] else { return Err(invalid()) };
    let repo = GIT_SUFFIX.replace(leaf, "");
    let wrong = !OWNER.is_match(owner) || !REPO.is_match(&repo) || repo.starts_with('-') || repo.ends_with('.') || repo.eq_ignore_ascii_case(".git");
    if wrong {
        return Err(invalid());
    }
    Ok(format!("{owner}/{repo}"))
}

/// A path as `path.isAbsolute` sees it: one that starts at a root. Windows reads `\dir` from the current
/// drive, so `Path::is_absolute`, which wants the drive, would let such a folder pass unchecked.
fn is_absolute(path: &str) -> bool {
    std::path::Path::new(path).has_root()
}

/// The arguments of an app call that came from a paired device, with any folder in them checked. Other calls pass as they are.
pub async fn device_args<F: FolderGate>(folders: &F, name: &str, args: &[Value]) -> Result<Vec<Value>> {
    let first = arg(args, 0);
    let path_of = |folder: AllowedFolder| Value::String(folder.path);
    let missing = Value::Null;
    if name == "plugins.addFolder" || (name == "plugins.addMarketplace" && text(first).is_some_and(is_absolute)) {
        return Ok(vec![path_of(folders.allowed(first.unwrap_or(&missing)).await?)]);
    }
    if name == "editProjectFolder" && text(arg(args, 1)) == Some("add") {
        return Ok(vec![args[0].clone(), s("add"), path_of(folders.allowed(arg(args, 2).unwrap_or(&missing)).await?)]);
    }
    if name == "cloneProjectRepository" {
        let repo = repository_name(first)?;
        let leaf = repo.split('/').nth(1).unwrap_or_default();
        let home = Value::String(folders.home());
        let wanted = arg(args, 1).filter(|wanted| is_true(Some(wanted))).unwrap_or(&home);
        let parent = folders.allowed(wanted).await?;
        let library = folders.platform() == "darwin" && parent.root_name == "Home" && parent.path == parent.root_path && leaf.to_lowercase() == "library";
        if leaf.starts_with('.') || library {
            return Err(refusal("Choose a destination the computer's folder browser can show."));
        }
        let mut out = vec![s(&repo), Value::String(parent.path)];
        out.extend(args.iter().skip(2).cloned());
        return Ok(out);
    }
    if name == "updateProject"
        && let Some(options) = arg(args, 1).filter(|options| options.is_object())
        && let Some(folder) = g(Some(options), "folder").filter(|folder| is_true(Some(folder)))
    {
        let mut patched = own_fields(options);
        patched.insert("folder".into(), path_of(folders.allowed(folder).await?));
        let mut out = vec![args[0].clone(), Value::Object(patched)];
        out.extend(args.iter().skip(2).cloned());
        return Ok(out);
    }
    if name == "createProject"
        && let Some(project) = first.filter(|project| project.is_object())
        && let Some(folder) = g(Some(project), "folder").filter(|folder| is_true(Some(folder)))
    {
        let mut patched = own_fields(project);
        patched.insert("folder".into(), path_of(folders.allowed(folder).await?));
        let mut out = vec![Value::Object(patched)];
        out.extend(args.iter().skip(1).cloned());
        return Ok(out);
    }
    Ok(args.to_vec())
}

#[cfg(test)]
mod tests {
    use super::is_absolute;

    #[test]
    fn a_folder_named_from_a_root_is_checked_as_the_javascript_checks_it() {
        assert!(is_absolute("/etc/m"));
        assert!(!is_absolute("etc/m") && !is_absolute("C:etc"));
        // Windows reads each of these from a root too, so a device's folder is checked there as well.
        #[cfg(windows)]
        assert!([r"\etc\m", r"C:\etc", "C:/etc", r"\\server\share\m"].into_iter().all(is_absolute));
    }
}
