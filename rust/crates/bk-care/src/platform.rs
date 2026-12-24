//! What decides whether this copy can update itself on a Mac or on Linux, as far as a decision and
//! a check go (mac-update.mjs and linux-update.mjs). Installing and restarting is the shell's.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use bk_core::BoxFuture;
use regex::Regex;

use crate::updates::InstallError;

/// Why a Mac copy can't be replaced in place.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MacProblem {
    pub code: &'static str,
    pub message: &'static str,
}

/// What the Mac check asks of the computer, so a test can answer it.
pub trait MacFiles: Send + Sync {
    fn exists(&self, path: &Path) -> bool;
    fn can_write(&self, path: &Path) -> bool;
}

/// The files of this computer.
pub struct RealFiles;

impl MacFiles for RealFiles {
    fn exists(&self, path: &Path) -> bool {
        path.exists()
    }

    fn can_write(&self, path: &Path) -> bool {
        bk_base::os::writable(path)
    }
}

/// The `.app` an executable is in: the first `.app` that ends a name, as `^(.+?\.app)(?:/|$)` finds it.
fn app_bundle(exec_path: &str) -> Option<&str> {
    exec_path.match_indices(".app").find_map(|(at, _)| {
        let end = at + 4;
        (at > 0 && (end == exec_path.len() || exec_path[end..].starts_with('/'))).then(|| &exec_path[..end])
    })
}

/// How Botkins.app is running on macOS, so the blocker says the real cause instead of telling a
/// person whose app is already in /Applications to move it there again. Nothing when the bundle
/// looks ready for the replacement.
pub fn diagnose_mac_install(exec_path: &str, in_applications: Option<bool>, files: &dyn MacFiles, home: Option<&Path>) -> Option<MacProblem> {
    let has_applications_copy =
        || files.exists(Path::new("/Applications/Botkins.app")) || home.is_some_and(|home| files.exists(&home.join("Applications").join("Botkins.app")));
    if exec_path.to_lowercase().contains("/apptranslocation/") {
        return Some(if has_applications_copy() {
            MacProblem {
                code: "TRANSLOCATED_IN_APPLICATIONS",
                message: "macOS launched Botkins in read-only App Translocation even though Botkins.app is in Applications. Quit Botkins, drag Botkins.app out of Applications and back into Applications in Finder, then reopen it.",
            }
        } else {
            MacProblem {
                code: "TRANSLOCATED",
                message: "macOS launched Botkins in read-only App Translocation. Quit Botkins, drag Botkins.app to Applications in Finder, then reopen it from Applications.",
            }
        });
    }
    if exec_path.starts_with("/Volumes/") {
        return Some(MacProblem {
            code: "DISK_IMAGE",
            message: "Botkins is running from a disk image instead of Applications. Quit Botkins, drag Botkins.app to Applications in Finder, eject the disk image, and reopen Botkins from Applications.",
        });
    }
    if in_applications == Some(false) {
        return Some(MacProblem { code: "OUTSIDE_APPLICATIONS", message: "Move Botkins.app to Applications, open it there, then check for the update again." });
    }
    if let Some(bundle) = app_bundle(exec_path) {
        let parent = Path::new(bundle).parent().unwrap_or(Path::new("."));
        if !files.can_write(Path::new(bundle)) || !files.can_write(parent) {
            return Some(MacProblem {
                code: "NOT_WRITABLE",
                message: "Your macOS account cannot write to Botkins.app in Applications. Fix its permissions, move it to ~/Applications, or install the signed release manually.",
            });
        }
    }
    None
}

/// What to tell of a failed Mac install. Native error details can contain paths and request
/// headers, so only the recognized cause is shown: nothing for any other.
pub fn mac_install_failure(error: &InstallError, diagnose: &dyn Fn() -> Option<MacProblem>) -> Option<String> {
    let message = &error.message;
    let code = error.code.as_deref();
    let lower = message.to_lowercase();
    let read_only = Regex::new(r"read.only|translocat").expect("a fixed pattern");
    if code == Some("EROFS") || read_only.is_match(&lower) {
        return Some(diagnose().map_or_else(
            || "macOS blocked Botkins from updating in Applications. Allow Botkins under System Settings > Privacy & Security > App Management, or drag Botkins.app out of Applications and back in using Finder, then reopen it.".to_owned(),
            |found| found.message.to_owned(),
        ));
    }
    if code == Some("EACCES") || lower.contains("permission denied") || lower.contains("permission to write") {
        return Some(diagnose().map_or_else(
            || "macOS blocked Botkins from replacing Botkins.app in Applications. Allow Botkins under System Settings > Privacy & Security > App Management, or install the signed release manually.".to_owned(),
            |found| found.message.to_owned(),
        ));
    }
    if ["signature", "checksum", "sha512"].iter().any(|word| lower.contains(word)) {
        return Some("The downloaded update failed verification. Check for the update again to retry.".into());
    }
    if code == Some("RELEASE_CHANGED") {
        return Some("The release changed. Check for updates again.".into());
    }
    None
}

const UNIT: &str = "botkins-update.service";

/// Whether `executable` is the `botkins-desktop` of an installed tarball: beside a `current` link
/// that points at its folder, or is its folder.
pub fn is_linux_tarball_executable(executable: &Path) -> bool {
    if executable.file_name().and_then(|name| name.to_str()) != Some("botkins-desktop") {
        return false;
    }
    let Some(directory) = executable.parent() else { return false };
    let Some(root) = directory.parent() else { return false };
    let current = root.join("current");
    if !std::fs::symlink_metadata(&current).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return false;
    }
    directory.file_name().and_then(|name| name.to_str()) == Some("current")
        || matches!((bk_base::os::realpath(&current), bk_base::os::realpath(directory)), (Ok(a), Ok(b)) if a == b)
}

/// Runs a program and gives what it printed. A failure, or a program that is not there, is an error.
pub trait Programs: Send + Sync {
    fn run(&self, program: &str, args: &[&str], timeout: Duration) -> BoxFuture<Result<String, String>>;
}

/// The programs of this computer.
pub struct RealPrograms;

impl Programs for RealPrograms {
    fn run(&self, program: &str, args: &[&str], timeout: Duration) -> BoxFuture<Result<String, String>> {
        let (program, args): (String, Vec<String>) = (program.to_owned(), args.iter().map(|arg| (*arg).to_owned()).collect());
        Box::pin(async move {
            let mut command = tokio::process::Command::new(&program);
            command.args(&args).kill_on_drop(true);
            let output = tokio::time::timeout(timeout, command.output()).await.map_err(|_| "timeout".to_owned())?.map_err(|error| error.to_string())?;
            if output.status.success() { Ok(String::from_utf8_lossy(&output.stdout).into_owned()) } else { Err(format!("exit {:?}", output.status.code())) }
        })
    }
}

/// Whether the system unit that installs updates is loaded.
pub async fn linux_unit_available(programs: &dyn Programs) -> bool {
    let shown = programs.run("systemctl", &["show", UNIT, "--property=LoadState", "--value"], Duration::from_secs(10)).await;
    shown.is_ok_and(|out| bk_base::js::trim(&out) == "loaded")
}

/// Asks the system to start the install. systemd owns the job and its health check even after it
/// restarts this process.
pub async fn install_linux_tarball(programs: &dyn Programs) -> Result<(), InstallError> {
    programs.run("systemctl", &["--no-ask-password", "start", UNIT], Duration::from_secs(480)).await.map(|_| ()).map_err(InstallError::new)
}

/// The folder a tarball's executable is in, for a platform that wants to say where Botkins lives.
pub fn install_folder(executable: &Path) -> Option<PathBuf> {
    executable.parent().and_then(Path::parent).map(Path::to_path_buf)
}
