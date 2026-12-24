//! The programs the engine's shell and the provider tools start through (`compute/launch.mjs`).
//!
//! The engine launches `$SHELL` for every command, and a provider finds `node`, `cargo` and the like on
//! its `PATH`. Each is a small script in Botkins' own folder that runs the helper program of this
//! crate (`bk-exec`): the shell asks the supervisor for a lease before it starts the command, and
//! the tool adapters do the same for the commands of a provider that picked its own shell.

use std::{
    fs,
    path::{Path, PathBuf},
};

use bk_base::{
    Result,
    os::{self, MetadataExt},
};

use crate::runner::{Env, basename};

/// The helper program and what comes before its subcommand.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Helper {
    pub exe: PathBuf,
    pub prefix: Vec<String>,
}

impl Helper {
    pub fn new(exe: impl Into<PathBuf>, prefix: Vec<String>) -> Self {
        Self { exe: exe.into(), prefix }
    }

    /// `bk-exec` beside this program, as an install has it.
    pub fn beside() -> Self {
        let exe = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|dir| dir.join(format!("bk-exec{}", std::env::consts::EXE_SUFFIX))))
            .unwrap_or_else(|| PathBuf::from("bk-exec"));
        Self { exe, prefix: Vec::new() }
    }
}

impl Default for Helper {
    fn default() -> Self {
        Self::beside()
    }
}

fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Writes `dir/name`, a script that runs `subcommand` of the helper with `args` and what it is given.
/// A script that is already there with the same words is left alone.
fn launcher(helper: &Helper, dir: &Path, name: &str, subcommand: &str, args: &[&str]) -> Result<PathBuf> {
    make_private_dir(dir)?;
    let command: Vec<String> = std::iter::once(helper.exe.to_string_lossy().into_owned())
        .chain(helper.prefix.iter().cloned())
        .chain([subcommand.to_owned()])
        .chain(args.iter().map(|arg| (*arg).to_owned()))
        .collect();
    let body = format!("#!/bin/sh\nexec {} \"$@\"\n", command.iter().map(|word| quote(word)).collect::<Vec<_>>().join(" "));
    let path = dir.join(name);
    if fs::read_to_string(&path).is_ok_and(|current| current == body) {
        return Ok(path);
    }
    let temporary = dir.join(format!("{name}.{}", bk_base::uuid()));
    write_private(&temporary, body.as_bytes())?;
    fs::rename(&temporary, &path)?;
    Ok(path)
}

#[cfg(unix)]
fn make_private_dir(dir: &Path) -> Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    Ok(())
}

#[cfg(not(unix))]
fn make_private_dir(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir)?;
    Ok(())
}

#[cfg(unix)]
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o700).open(path)?;
    file.write_all(bytes)?;
    Ok(())
}

#[cfg(not(unix))]
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    fs::write(path, bytes)?;
    Ok(())
}

/// The shell the engine is given: a script named as the person's shell is, because the engine reads
/// the name to choose its syntax and flags.
pub fn shell_launcher(helper: &Helper, dir: &Path, shell: Option<&str>, path_variable: &str) -> Result<PathBuf> {
    let chosen = match shell.filter(|shell| !shell.is_empty()) {
        Some(shell) => shell.to_owned(),
        None if cfg!(target_os = "macos") => "/bin/zsh".to_owned(),
        None => resolve_tool(path_variable, "bash", dir).map_or_else(|| "/bin/sh".to_owned(), |found| found.to_string_lossy().into_owned()),
    };
    let dir_text = dir.to_string_lossy();
    launcher(helper, &dir.join("compute").join("shell"), basename(&chosen), "shell", &[&dir_text, &chosen])
}

/// The folder that has `node`, a script that adds a command's own limits to the person's Node.
pub fn runner_path(helper: &Helper, dir: &Path) -> Result<PathBuf> {
    let bin = dir.join("compute").join("bin");
    launcher(helper, &bin, "node", "node", &[&bin.to_string_lossy()])?;
    Ok(bin)
}

const PROVIDER_TOOLS: [&str; 10] = ["node", "npm", "pnpm", "yarn", "bun", "cargo", "make", "cmake", "go", "xcodebuild"];

/// What a provider that picks its own shell is given: the person's environment with the adapters first
/// on `PATH`, for each tool the person has. The command itself is never altered.
pub fn provider_environment(helper: &Helper, dir: &Path, env: &Env) -> Env {
    let Some(path) = env.get("PATH").filter(|path| !path.is_empty()).filter(|_| cfg!(unix)) else { return env.clone() };
    let bin = dir.join("compute").join("provider");
    let dir_text = dir.to_string_lossy();
    let bin_text = bin.to_string_lossy();
    for name in PROVIDER_TOOLS {
        if resolve_tool(path, name, &bin).is_some() {
            let _ = launcher(helper, &bin, name, "provider", &[&dir_text, &bin_text, name]);
        }
    }
    let mut env = env.clone();
    env.insert("PATH".into(), format!("{}{}{}", bin.display(), delimiter(), path));
    env
}

/// The separator of a `PATH`.
pub fn delimiter() -> char {
    if cfg!(windows) { ';' } else { ':' }
}

/// The program `name` on `path`, other than the adapter in `bin`. The shell can canonicalise `PATH` while
/// the adapter still has the symlinked data path: files are compared by identity, so neither name
/// nor another link can start the adapter again.
pub fn resolve_tool(path: &str, name: &str, bin: &Path) -> Option<PathBuf> {
    let adapter = os::stat(absolute(&bin.join(name))).ok();
    for folder in path.split(delimiter()) {
        let file = absolute(&Path::new(folder).join(name));
        if absolute(Path::new(folder)) == absolute(bin) {
            continue;
        }
        let Ok(candidate) = os::stat(&file) else { continue };
        if !candidate.is_file() || adapter.as_ref().is_some_and(|adapter| same_file(adapter, &candidate)) {
            continue;
        }
        if executable(&candidate) {
            return Some(file);
        }
    }
    None
}

fn absolute(path: &Path) -> PathBuf {
    let joined = if path.is_absolute() { path.to_path_buf() } else { std::env::current_dir().map(|cwd| cwd.join(path)).unwrap_or_else(|_| path.to_path_buf()) };
    // `path.resolve` removes `.` and `..` without asking the disk.
    let mut out = PathBuf::new();
    for part in joined.components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

fn same_file(a: &os::Meta, b: &os::Meta) -> bool {
    a.dev() == b.dev() && a.ino() == b.ino()
}

#[cfg(unix)]
fn executable(metadata: &fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    // `access(X_OK)` for the person is what the JavaScript asks; any execute bit is the answer a program gets from the mode.
    metadata.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn executable(_: &fs::Metadata) -> bool {
    true
}
