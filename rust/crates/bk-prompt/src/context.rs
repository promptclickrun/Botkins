//! The project's own guidance: `AGENTS.md` or `CLAUDE.md` in the folder and its parents (JS
//! `projectContext`, which calls Pi's `loadProjectContextFiles`). Botkins passes an empty folder
//! as Pi's `agentDir`, so there is no global file.

use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::js::trim;

/// Pi's candidate file names, in the order it tries them: the first that is a readable file wins.
const CANDIDATES: [&str; 5] = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

struct ContextFile {
    path: PathBuf,
    content: String,
}

/// Node's `path.resolve(base, p)`, without touching the file system.
fn resolve(base: &Path, p: &Path) -> PathBuf {
    let joined = if p.is_absolute() { p.to_path_buf() } else { base.join(p) };
    let mut out = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::Prefix(_) | Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                // At the root, `..` stays at the root.
                if out.parent().is_some() {
                    out.pop();
                }
            }
            Component::Normal(name) => out.push(name),
        }
    }
    out
}

/// Pi's `resolvePath` for a folder: `~` and `~/` expand to the home folder, a relative path
/// starts at the process's working folder. (`file://` URLs are not supported.)
fn resolve_path(input: &Path) -> PathBuf {
    let cwd = std::env::current_dir().unwrap_or_default();
    let text = input.to_string_lossy();
    let expanded = if text == "~" {
        home_dir().unwrap_or_else(|| input.to_path_buf())
    } else if let Some(rest) = text.strip_prefix("~/") {
        home_dir().map(|h| h.join(rest)).unwrap_or_else(|| input.to_path_buf())
    } else {
        input.to_path_buf()
    };
    resolve(&cwd, &expanded)
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).filter(|p| !p.as_os_str().is_empty())
}

/// Pi's `pathsEqual` key: the resolved path, lowercased on Windows.
fn comparison_key(path: &Path) -> String {
    let resolved = resolve(&std::env::current_dir().unwrap_or_default(), path).to_string_lossy().into_owned();
    if cfg!(windows) { resolved.to_lowercase() } else { resolved }
}

fn paths_equal(a: &Path, b: &Path) -> bool {
    comparison_key(a) == comparison_key(b)
}

/// Pi's `isPathWithin`: `child` is `parent` or inside it.
fn is_path_within(parent: &Path, child: &Path) -> bool {
    let parent_key = comparison_key(parent);
    let child_key = comparison_key(child);
    if child_key == parent_key {
        return true;
    }
    let sep = std::path::MAIN_SEPARATOR;
    let prefix = if parent_key.ends_with(sep) { parent_key } else { format!("{parent_key}{sep}") };
    child_key.starts_with(&prefix)
}

/// Pi's `canonicalizePath`: the real path, or the path itself when it cannot be resolved.
fn canonicalize(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// `existsSync(p) && statSync(p).isFile()`, both following symbolic links.
fn is_file(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|m| m.is_file())
}

/// Reads a file as Pi does: UTF-8 (invalid bytes become U+FFFD) without a leading byte order mark.
fn read_text(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    Some(text.strip_prefix('\u{feff}').unwrap_or(&text).to_string())
}

/// Pi's `loadContextFileFromDir`: the first candidate that is a readable file.
fn load_context_file_from_dir(dir: &Path) -> Option<ContextFile> {
    for name in CANDIDATES {
        let path = dir.join(name);
        if !is_file(&path) {
            continue;
        }
        if let Some(content) = read_text(&path) {
            return Some(ContextFile { path, content });
        }
    }
    None
}

struct GitPaths {
    repo_dir: PathBuf,
    common_git_dir: PathBuf,
}

/// Pi's `findGitPaths`: the git metadata found by walking up from `cwd`. A linked worktree has a
/// `.git` file that names its own git folder; that folder's `commondir` names the shared one.
fn find_git_paths(cwd: &Path) -> Option<GitPaths> {
    let mut dir = cwd.to_path_buf();
    loop {
        let git_path = dir.join(".git");
        if git_path.exists() {
            let meta = fs::metadata(&git_path).ok()?;
            if meta.is_file() {
                let raw = fs::read(&git_path).ok()?;
                let text = String::from_utf8_lossy(&raw);
                let content = trim(&text);
                if let Some(target) = content.strip_prefix("gitdir: ") {
                    let git_dir = resolve(&dir, Path::new(trim(target)));
                    if !git_dir.join("HEAD").exists() {
                        return None;
                    }
                    let common_dir_path = git_dir.join("commondir");
                    let common_git_dir = if common_dir_path.exists() {
                        let raw = fs::read(&common_dir_path).ok()?;
                        resolve(&git_dir, Path::new(trim(&String::from_utf8_lossy(&raw))))
                    } else {
                        git_dir
                    };
                    return Some(GitPaths { repo_dir: dir, common_git_dir });
                }
            } else if meta.is_dir() {
                if !git_path.join("HEAD").exists() {
                    return None;
                }
                return Some(GitPaths { repo_dir: dir, common_git_dir: git_path });
            }
        }
        match dir.parent() {
            Some(parent) if parent != dir => dir = parent.to_path_buf(),
            _ => return None,
        }
    }
}

/// Pi's `findShadowedContextFile`: the main repository's context file that a nested linked
/// worktree's own copy shadows. Both occupy the same logical repository, so loading both would
/// apply that context twice.
fn find_shadowed_context_file(cwd: &Path) -> Option<PathBuf> {
    let git = find_git_paths(cwd)?;
    let common_git_dir = canonicalize(&git.common_git_dir);
    let worktree_root = canonicalize(&git.repo_dir);
    let main_repo_root = common_git_dir.parent()?.to_path_buf();
    if !is_path_within(&main_repo_root, &worktree_root) || paths_equal(&worktree_root, &main_repo_root) {
        return None;
    }
    // The main root holds the common git folder only when it is checked out from the same repository.
    if !paths_equal(&canonicalize(&main_repo_root.join(".git")), &common_git_dir) {
        return None;
    }
    let worktree_file = load_context_file_from_dir(&worktree_root)?;
    Some(main_repo_root.join(worktree_file.path.file_name()?))
}

/// Pi's `loadProjectContextFiles` without a global file: the context files of the folder and its
/// parents, the outermost first.
fn load_project_context_files(cwd: &Path) -> Vec<ContextFile> {
    let resolved = resolve_path(cwd);
    let shadowed = find_shadowed_context_file(&resolved);
    let mut found: Vec<ContextFile> = Vec::new();
    let mut current = resolved;
    loop {
        if let Some(file) = load_context_file_from_dir(&current) {
            // Compare the directory's real path, not the file's: a worktree AGENTS.md that
            // symlinks to the main repo's file resolves to the shadowed path itself.
            let is_shadowed = shadowed.as_ref().is_some_and(|s| file.path.file_name().is_some_and(|name| paths_equal(&canonicalize(&current).join(name), s)));
            if !is_shadowed && !found.iter().any(|f| f.path == file.path) {
                found.push(file);
            }
        }
        match current.parent() {
            Some(parent) if parent != current => current = parent.to_path_buf(),
            _ => break,
        }
    }
    found.reverse();
    found
}

/// JS `projectContext(spec, agentDir)` for a spec with `coding`, not `sourcesOnly`, and this
/// folder: the `<project_context>` section, or "" when `coding` is false, the folder is empty or
/// no file is found. Never fails: an unreadable file is skipped.
pub fn project_context(folder: &Path, coding: bool) -> String {
    if !coding || folder.as_os_str().is_empty() {
        return String::new();
    }
    let files = load_project_context_files(folder);
    if files.is_empty() {
        return String::new();
    }
    let body: Vec<String> =
        files.iter().map(|f| format!("<project_instructions path=\"{}\">\n{}\n</project_instructions>", f.path.to_string_lossy(), f.content)).collect();
    format!("<project_context>\nProject-specific instructions and guidelines:\n\n{}\n</project_context>", body.join("\n\n"))
}
