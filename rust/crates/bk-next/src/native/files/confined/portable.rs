//! Keep a directory capability at every level. No path supplied by the
//! model is joined to an ambient path, including during staged edits.
use super::*;
use cap_fs_ext::{DirExt, FollowSymlinks, MetadataExt, OpenOptionsFollowExt};
use cap_std::fs::{Dir, Metadata, OpenOptions};
use std::fs::File;

fn changed() -> Failure {
    Failure::new("Workspace entry changed or is not a regular file.")
}
fn directory(root: &Dir, path: &str) -> Outcome<Dir> {
    let mut current = root.try_clone().map_err(failure)?;
    let device = current.dir_metadata().map_err(failure)?.dev();
    if path != "." {
        for part in path.split('/') {
            current = current.open_dir_nofollow(part).map_err(failure)?;
            if current.dir_metadata().map_err(failure)?.dev() != device {
                return Err(changed());
            }
        }
    }
    Ok(current)
}

fn regular(meta: &Metadata) -> bool {
    #[cfg(unix)]
    {
        use cap_std::fs::PermissionsExt;
        if meta.permissions().mode() & 0o6000 != 0 {
            return false;
        }
    }
    meta.is_file() && meta.nlink() == 1
}

fn identity(m: &Metadata) -> (u64, u64) {
    (m.dev(), m.ino())
}
fn load(dir: &Dir, name: &str, limit: usize, editing: bool) -> Outcome<(File, Metadata, String)> {
    let entry = dir.symlink_metadata(name).map_err(failure)?;
    if !entry.is_file() || entry.len() > limit as u64 {
        return Err(changed());
    }
    let mut opts = OpenOptions::new();
    opts.read(true).write(editing).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY);
    }
    let file = dir.open_with(name, &opts).map_err(failure)?;
    let meta = file.metadata().map_err(failure)?;
    if !regular(&meta) || meta.dev() != dir.dir_metadata().map_err(failure)?.dev() || meta.len() > limit as u64 {
        return Err(changed());
    }
    let mut file = file.into_std();
    if editing {
        file.try_lock().map_err(|_| Failure::new("File is busy."))?;
    }
    let mut text = String::new();
    (&mut file).take(limit as u64 + 1).read_to_string(&mut text).map_err(failure)?;
    if text.len() > limit || text.contains('\0') {
        return Err(Failure::new("Expected bounded UTF-8 text."));
    }
    Ok((file, meta, text))
}

fn read(root: &Dir, path: &str, limit: usize) -> Outcome<String> {
    let (parent, name) = path.rsplit_once('/').unwrap_or((".", path));
    load(&directory(root, parent)?, name, limit, false).map(|(_, _, text)| text)
}

struct Staged<'a>(&'a Dir, String);
impl Drop for Staged<'_> {
    fn drop(&mut self) {
        let _ = self.0.remove_file(&self.1);
    }
}

fn save(root: &Dir, path: &str, change: Option<&str>, new: &str, stop: &CancellationToken) -> Outcome<String> {
    let (parent, name) = path.rsplit_once('/').unwrap_or((".", path));
    let folder = directory(root, parent)?;
    let existing = change.map(|_| load(&folder, name, FILE_BYTES, true)).transpose()?;
    let content = match (&existing, change) {
        (Some((_, _, content)), Some(old)) => {
            let Some(at) = content.find(old) else { return Err(Failure::new("No matching text. Read the file first.")) };
            if content.rfind(old) != Some(at) {
                return Err(Failure::new("More than one match. Provide more surrounding text."));
            }
            content.replacen(old, new, 1)
        }
        _ => new.to_owned(),
    };
    if content.len() > FILE_BYTES {
        return Err(Failure::new("Edited file would exceed the size limit."));
    }
    check(stop)?;
    let temp = format!(".botkins-stage-{}", bk_base::uuid());
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = folder.open_with(&temp, &opts).map_err(failure)?;
    let staged = Staged(&folder, temp);
    file.write_all(content.as_bytes()).map_err(failure)?;
    let now = directory(root, parent)?;
    if identity(&now.dir_metadata().map_err(failure)?) != identity(&folder.dir_metadata().map_err(failure)?) {
        return Err(changed());
    }
    if let Some((_, before, _)) = &existing {
        file.set_permissions(before.permissions()).map_err(failure)?;
        let current = folder.open_with(name, OpenOptions::new().read(true).follow(FollowSymlinks::No)).map_err(failure)?.metadata().map_err(failure)?;
        if !regular(&current) || identity(before) != identity(&current) || current.len() != before.len() || current.modified().ok() != before.modified().ok() {
            return Err(changed());
        }
    }
    drop(file);
    check(stop)?;
    let action = if existing.is_some() {
        folder.rename(&staged.1, &folder, name).map_err(failure)?;
        "Updated"
    } else {
        // Link is a no-clobber publication, even if a competing creator wins.
        folder.hard_link(&staged.1, &folder, name).map_err(failure)?;
        "Created"
    };
    Ok(format!("{action} {path} ({} bytes).", content.len()))
}

pub(super) fn execute(request: Request, path: &Path, stop: &CancellationToken) -> Outcome<String> {
    check(stop)?;
    if !path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return Err(changed());
    }
    let root = Dir::open_ambient_dir(path, cap_std::ambient_authority()).map_err(failure)?;
    match request {
        Request::Ranges(path, requested) => ranges::project(&path, &read(&root, &path, FILE_BYTES)?, &requested, stop),
        Request::Read(path, offset, limit) => numbered(&read(&root, &path, FILE_BYTES)?, offset, limit, stop),
        Request::Write(path, content) => save(&root, &path, None, &content, stop),
        Request::Edit(path, old, new) => save(&root, &path, Some(&old), &new, stop),
        Request::List(ref path) | Request::Grep(ref path, _, _) | Request::Glob(ref path, _) => {
            walk(path, &request, stop, |path| directory(&root, path)?.entries().map_err(failure), |path, limit| read(&root, path, limit))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn plain_search_uses_remaining_bytes_for_a_larger_capability_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("large"), "more data\n".repeat(32_768) + "end\n").unwrap();
        let search = Request::parse("grep", &json!({"pattern":"^end$"})).unwrap();
        let shown = execute(search, dir.path(), &CancellationToken::new()).unwrap();
        assert_eq!(shown.contains("large:32769:end"), bk_base::experiments::enabled("large-search"));
    }

    #[test]
    fn capability_tools_share_validation_and_stay_confined() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("workspace");
        std::fs::create_dir_all(root.join("nested")).unwrap();
        let run = |name, args: Value| execute(Request::parse(name, &args)?, &root, &CancellationToken::new());
        let write = json!({"filePath":"nested/x","content":"old"});
        run("write", write.clone()).unwrap();
        assert!(run("write", write).is_err());
        run("edit", json!({"filePath":"nested/x","oldString":"old","newString":"new"})).unwrap();
        assert_eq!(run("read", json!({"filePath":"nested/x"})).unwrap(), "1: new\n");
        assert_eq!(run("list", json!({})).unwrap(), "nested/\n");
        assert!(run("grep", json!({"pattern":"new"})).unwrap().contains("nested/x:1:new"));
        assert!(run("glob", json!({"pattern":"**"})).unwrap().contains("nested/x"));
        let outside = dir.path().join("outside");
        std::fs::write(&outside, "external").unwrap();
        std::fs::hard_link(&outside, root.join("hard")).unwrap();
        for name in ["hard", "../outside", ".env", ".git/config"] {
            assert!(run("read", json!({"filePath":name})).is_err());
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.path(), root.join("escape")).unwrap();
            std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
            for name in ["escape/outside", "link"] {
                assert!(run("read", json!({"filePath":name})).is_err());
                assert!(run("edit", json!({"filePath":name,"oldString":"external","newString":"x"})).is_err());
            }
        }
        assert_eq!(std::fs::read_to_string(outside).unwrap(), "external");
    }
}
