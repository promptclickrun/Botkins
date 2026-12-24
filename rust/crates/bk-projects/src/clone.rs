//! Cloning a GitHub repository into a new project folder (desktop/project-clone.mjs).
//!
//! The person's own `gh` and `git` do the work, found the way every other tool of the host is found
//! (`bk_credentials::tools`). The checkout is made in a hidden folder next to its destination and
//! moved into place, so a failed clone leaves nothing behind. It runs with the computer's git
//! config off: a checkout must not execute filter drivers from the system or global config.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};

use bk_base::{Error, Result, Value, uuid};
use bk_credentials::tools::{ToolOptions, find_tool, inherit, run_tool, search_dirs, tool_env};
use parking_lot::Mutex;

use crate::{git::DEV_NULL, project_folders::repository_name, rx::pattern};

pattern!(NOT_FOUND, i, r"not found|could not resolve to a Repository|authentication|username|403|404|permission denied");

static RUNNING: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

/// Takes the destination while a clone into it runs.
struct Running(PathBuf);

impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.lock().remove(&self.0);
    }
}

/// Removes the staging folder, whatever happens.
struct Stage(PathBuf);

impl Drop for Stage {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Whether the destination is free: nothing there, or an empty folder (then true).
fn check_destination(dest: &Path) -> Result<bool> {
    match std::fs::symlink_metadata(dest) {
        Err(_) => Ok(false),
        Ok(stat) => {
            let full = !stat.is_dir() || std::fs::read_dir(dest).map_or(true, |mut entries| entries.next().is_some());
            if full {
                return Err(Error::new("The destination folder is not empty. Choose another parent."));
            }
            Ok(true)
        }
    }
}

/// The environment git and gh run in: only what they need, with the computer's git config off.
fn environment(dirs: &[PathBuf]) -> Vec<(String, String)> {
    let mut extra = inherit(&["GH_", "GITHUB_TOKEN"]);
    for (name, value) in
        [("GH_PROMPT_DISABLED", "1"), ("GIT_TERMINAL_PROMPT", "0"), ("GIT_OPTIONAL_LOCKS", "0"), ("GIT_LITERAL_PATHSPECS", "1"), ("GIT_PAGER", "cat")]
    {
        extra.push((name.into(), value.into()));
    }
    let mut env = tool_env(dirs, &extra);
    let mut set = |name: &str, value: String| match env.iter_mut().find(|(have, _)| have == name) {
        Some(slot) => slot.1 = value,
        None => env.push((name.into(), value)),
    };
    set("GH_HOST", "github.com".into());
    for key in ["XDG_CONFIG_HOME", "SSH_AUTH_SOCK"] {
        if let Ok(value) = std::env::var(key)
            && !value.is_empty()
        {
            set(key, value);
        }
    }
    set("GIT_CONFIG_NOSYSTEM", "1".into());
    set("GIT_CONFIG_GLOBAL", DEV_NULL.into());
    let config = [
        ("core.fsmonitor", "false"),
        ("core.hooksPath", DEV_NULL),
        ("diff.external", ""),
        ("core.pager", "cat"),
        ("commit.gpgSign", "false"),
        ("credential.helper", ""),
    ];
    set("GIT_CONFIG_COUNT", config.len().to_string());
    for (index, (key, value)) in config.iter().enumerate() {
        set(&format!("GIT_CONFIG_KEY_{index}"), (*key).into());
        set(&format!("GIT_CONFIG_VALUE_{index}"), (*value).into());
    }
    env
}

/// Clones `repository` ("owner/repo" or a GitHub URL) into `parent` (the home folder when none) and
/// gives what `attach` made of the new folder. `attach` runs once the checkout is in place; when it
/// fails the checkout is moved back and the failure is the answer.
pub async fn clone_project_repository<T>(repository: &Value, parent: Option<&str>, attach: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    let repo = repository_name(repository)?;
    if let Some(parent) = parent.filter(|parent| !parent.is_empty())
        && !crate::util::is_absolute(parent)
    {
        return Err(Error::new("Choose an absolute parent folder on the computer."));
    }
    let parent = parent
        .filter(|parent| !parent.is_empty())
        .map_or_else(|| PathBuf::from(std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_default()), PathBuf::from);
    std::fs::create_dir_all(&parent).map_err(|error| Error::new(error.to_string()))?;
    let dest = parent.join(repo.split('/').nth(1).unwrap_or_default());
    check_destination(&dest)?;
    if !RUNNING.lock().insert(dest.clone()) {
        return Err(Error::new("A clone into that folder is already running."));
    }
    let _running = Running(dest.clone());
    let dirs = search_dirs(None);
    let platform = bk_credentials::tools::this_platform();
    let Some(git) = find_tool("git", &dirs, platform) else { return Err(Error::new("Install Git on the computer to clone a repository.")) };
    let gh = find_tool("gh", &dirs, platform);
    let env = environment(&dirs);
    let stage = parent.join(format!(".botkins-clone-{}", &uuid().replace('-', "")[..8]));
    std::fs::create_dir(&stage).map_err(|error| Error::new(error.to_string()))?;
    let _stage = Stage(stage.clone());
    let checkout = stage.join("checkout");
    let signed_in = match &gh {
        Some(gh) => run_tool(
            "GitHub CLI",
            Some(gh),
            &["auth".into(), "status".into(), "--hostname".into(), "github.com".into()],
            &ToolOptions { env: env.clone(), ..ToolOptions::default() },
        )
        .await
        .is_ok(),
        None => false,
    };
    let options = ToolOptions { env: env.clone(), cwd: Some(stage.clone()), timeout: Duration::from_secs(240), keep_error: true, ..ToolOptions::default() };
    let target = checkout.to_string_lossy().into_owned();
    let cloned = match (&gh, signed_in) {
        (Some(gh), true) => {
            run_tool("GitHub CLI", Some(gh), &["repo".into(), "clone".into(), "--no-upstream".into(), "--".into(), repo.clone(), target], &options).await
        }
        _ => run_tool("Git", Some(&git), &["clone".into(), "--".into(), format!("https://github.com/{repo}.git"), target], &options).await,
    };
    if let Err(failure) = cloned {
        if NOT_FOUND.is_match(failure.detail()) {
            return Err(Error::new(format!(
                "Repository not found or access denied.{}",
                if gh.is_some() && !signed_in { " Sign in to GitHub CLI on the computer for private repositories." } else { "" }
            )));
        }
        return Err(Error::new("Clone failed. Check the computer's network connection and GitHub access."));
    }
    let empty = check_destination(&dest)?;
    if empty {
        std::fs::remove_dir(&dest).map_err(|error| Error::new(error.to_string()))?;
    }
    let placed = (|| -> Result<T> {
        std::fs::rename(&checkout, &dest).map_err(|error| Error::new(error.to_string()))?;
        match attach(&dest) {
            Ok(done) => Ok(done),
            Err(error) => {
                let _ = std::fs::rename(&dest, &checkout);
                Err(error)
            }
        }
    })();
    if placed.is_err() && empty {
        let _ = std::fs::create_dir_all(&dest);
    }
    placed
}

#[cfg(test)]
mod tests {
    use bk_base::json;

    use super::*;

    #[tokio::test]
    async fn a_name_that_is_not_github_a_relative_parent_and_a_full_destination_are_refused_before_anything_runs() {
        let parent = tempfile::tempdir().unwrap();
        let parent_text = parent.path().to_string_lossy().into_owned();
        let attach = |_: &Path| -> Result<()> { panic!("nothing was cloned") };
        for bad in ["https://evil.test/Org/repo", "Org/..", "-Org/foo", "Org/a/b", "Org/repo#main"] {
            let error = clone_project_repository(&json!(bad), Some(&parent_text), attach).await.unwrap_err();
            assert!(error.to_string().contains("GitHub"), "{bad}: {error}");
        }
        let error = clone_project_repository(&json!("Org/repo"), Some("relative/folder"), attach).await.unwrap_err();
        assert_eq!(error.to_string(), "Choose an absolute parent folder on the computer.");
        std::fs::create_dir(parent.path().join("site")).unwrap();
        std::fs::write(parent.path().join("site/tracked"), "content").unwrap();
        let error = clone_project_repository(&json!("Owner/site"), Some(&parent_text), attach).await.unwrap_err();
        assert!(error.to_string().contains("not empty"), "{error}");
        assert!(std::fs::read_dir(parent.path()).unwrap().all(|entry| entry.unwrap().file_name() == "site"), "nothing was left beside it");
    }
}
