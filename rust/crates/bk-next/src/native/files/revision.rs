//! Git metadata for a specific inspected path. Never run status, diff, a
//! shell or a worktree filter. Only full object IDs can leave this reader.
//! Content hashes remain available for folders without local Git metadata.
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command};
use tokio_util::sync::CancellationToken;

use crate::failure::{Failure, Outcome};

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Revision {
    head: Option<String>,
    blob: Option<String>,
}

fn object(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|c| c.is_ascii_hexdigit())
}

fn binary(root: &Path) -> Option<PathBuf> {
    let search = std::env::var_os("PATH")?;
    let name = if cfg!(windows) { "git.exe" } else { "git" };
    std::env::split_paths(&search).filter(|p| p.is_absolute()).filter_map(|p| p.join(name).canonicalize().ok()).find(|p| !p.starts_with(root) && p.is_file())
}

// Git stores a linked worktree's private HEAD under <main>/.git/worktrees.
// Refuse arbitrary gitdir redirects and require the matching back pointer.
fn worktree(root: &Path) -> bool {
    fn small(path: &Path) -> Option<String> {
        let meta = path.symlink_metadata().ok()?;
        if !meta.is_file() || meta.len() > 8192 {
            return None;
        }
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = options.open(path).ok()?;
        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.len() > 8192 {
            return None;
        }
        let mut text = String::new();
        std::io::Read::read_to_string(&mut std::io::Read::take(file, 8193), &mut text).ok()?;
        (text.len() <= 8192).then(|| text.trim_end().to_owned())
    }
    let marker = root.join(".git");
    if marker.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return true;
    }
    let Some(content) = small(&marker) else { return false };
    let Some(path) = content.strip_prefix("gitdir: ") else { return false };
    let Ok(directory) = root.join(path).canonicalize() else { return false };
    let Some(parent) = directory.parent().filter(|p| p.ends_with(".git/worktrees")) else { return false };
    if small(&directory.join("commondir")).as_deref() != Some("../..") || parent.parent().is_none() {
        return false;
    }
    small(&directory.join("gitdir")).and_then(|s| directory.join(s).canonicalize().ok()).as_deref() == Some(&marker)
}

async fn inspect(root: PathBuf, path: Option<&str>) -> Option<Revision> {
    let (git, root) = tokio::task::spawn_blocking(move || {
        let root = root.canonicalize().ok()?;
        if !worktree(&root) {
            return None;
        }
        Some((binary(&root)?, root))
    })
    .await
    .ok()??;
    let null = if cfg!(windows) { "nul" } else { "/dev/null" };
    let mut cmd = Command::new(git);
    cmd.kill_on_drop(true)
        .current_dir(&root)
        .env_clear()
        .env("GIT_CONFIG_GLOBAL", null)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .args(["--no-pager", "--git-dir=.git", "--work-tree=.", "-c", "core.fsmonitor=false", "-c"])
        .arg(format!("core.hooksPath={null}"))
        .args(["-c", "credential.helper=", "rev-parse", "HEAD^{commit}"]);
    #[cfg(windows)]
    if let Some(system) = std::env::var_os("SystemRoot") {
        cmd.env("SystemRoot", system);
    }
    if let Some(path) = path {
        cmd.arg(format!("HEAD:{path}"));
    }
    let mut child = cmd.spawn().ok()?;
    let mut text = String::new();
    child.stdout.take()?.take(8192).read_to_string(&mut text).await.ok()?;
    let ok = child.wait().await.ok()?.success();
    let mut lines = text.lines();
    let head = lines.next().filter(|s| object(s))?.to_owned();
    let blob = lines.next().filter(|s| ok && s.len() == head.len() && object(s)).map(str::to_owned);
    Some(Revision { head: Some(head), blob })
}

pub(super) async fn capture(root: &Path, path: Option<&str>, stop: &CancellationToken) -> Outcome<Revision> {
    tokio::select! {
        biased;
        ()=stop.cancelled()=>Err(Failure::new("The call was cancelled.")),
        value=tokio::time::timeout(Duration::from_secs(2),inspect(root.to_owned(),path))=>Ok(value.ok().flatten().unwrap_or_default()),
    }
}

impl Revision {
    pub(super) fn annotate(self, after: Self, answer: String) -> Outcome<String> {
        if self != after {
            return Err(Failure::new("The checkout changed during the read. Read the current revision before drawing a conclusion."));
        }
        let invalid = || Failure::new("Could not verify the requested file ranges.");
        let (meta, body) = answer.split_once('\n').ok_or_else(invalid)?;
        let mut meta: Value = serde_json::from_str(meta).map_err(|_| invalid())?;
        let data = meta.as_object_mut().ok_or_else(invalid)?;
        let sha1 = data.shift_remove("_blob1");
        let sha256 = data.shift_remove("_blob256");
        let state = match self.blob {
            Some(id) if sha1.as_ref().or(sha256.as_ref()).is_some() => {
                let same = if id.len() == 40 { sha1 } else { sha256 };
                if same.as_ref().and_then(Value::as_str) == Some(&id) { "matches HEAD" } else { "differs from HEAD" }
            }
            _ if self.head.is_some() && sha1.is_some() => "untracked or unavailable at HEAD",
            _ if sha1.is_none() => "searched working files",
            _ => "revision unavailable",
        };
        meta["revision"] = json!(self.head);
        meta["workspace"] = state.into();
        Ok(format!("{meta}\n{body}"))
    }
}
