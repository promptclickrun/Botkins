//! A trial never runs on a folder that has somebody's own Botkins.
//!
//! A trial keeps its keys in files and opens nothing that the system's key store guards. On a person's own folder it would find
//! their sign-ins and paired computers locked, and what it saves would be a trial's. An environment variable is enough to ask
//! for one: `open` passes a caller's on to the app. So a trial is refused there, before anything of the folder is touched.
//!
//! A folder is somebody's own when it is where the app or the service keeps things by itself, or when a host that is no trial has
//! run on it: that one leaves a note of the folder in the folder. A copy is another folder, and may be tried.

use std::path::{Path, PathBuf};

use bk_base::{Json, Value, json, os};

/// The note, in the folder's `data`.
const NOTE: &str = "own-folder.json";

fn note_of(root: &Path) -> PathBuf {
    root.join("data").join(NOTE)
}

/// The folder as the system names it, whatever link leads there.
fn place(root: &Path) -> PathBuf {
    std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf())
}

/// The folder's number on its disk: it stays the same when the folder is moved, and a copy has another.
fn number(root: &Path) -> Value {
    use os::MetadataExt;
    os::stat(root).map_or(Value::Null, |meta| json!(format!("{}:{}", meta.dev(), meta.ino())))
}

/// Where the app and the service keep a person's things when nobody names a folder.
fn usual(home: &Path) -> Vec<PathBuf> {
    let platform = bk_core::platform();
    let apps = match platform {
        "darwin" => home.join("Library/Application Support"),
        "win32" => home.join("AppData/Roaming"),
        _ => home.join(".config"),
    };
    vec![apps.join("Botkins"), bk_control::paths::user_root(platform, None, home), bk_control::paths::system_root(platform)]
}

/// Whether the folder has somebody's own Botkins. `home` is the account's own, whatever the environment says.
fn is_own(root: &Path, home: Option<&Path>) -> bool {
    let here = place(root);
    if home.is_some_and(|home| usual(home).iter().any(|folder| place(folder) == here)) {
        return true;
    }
    let Some(note) = std::fs::read(note_of(root)).ok().and_then(|text| serde_json::from_slice::<Value>(&text).ok()) else { return false };
    note.text("path") == here.to_str() || (!note.at("folder").is_null() && note.at("folder") == &number(root))
}

/// Refuses a trial on somebody's own folder; leaves the note for any other host.
pub fn check(root: &Path, trial: bool) -> Result<(), String> {
    check_for(root, trial, os::account_home().as_deref())
}

fn check_for(root: &Path, trial: bool, home: Option<&Path>) -> Result<(), String> {
    if trial {
        if is_own(root, home) {
            return Err(format!(
                "{} has your own Botkins data, so a trial can't run on it. Start Botkins without BOTKINS_DATA_DIR and --trial, or name another folder.",
                root.display()
            ));
        }
        return Ok(());
    }
    let note = json!({"path": place(root).to_string_lossy(), "folder": number(root)});
    let file = note_of(root);
    let known = std::fs::read(&file).ok().and_then(|text| serde_json::from_slice::<Value>(&text).ok());
    if known.as_ref() != Some(&note)
        && let Err(error) = std::fs::create_dir_all(root.join("data")).and_then(|()| std::fs::write(&file, note.to_string()))
    {
        tracing::warn!("The note of whose folder this is couldn't be written: {error}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_trial_is_refused_on_a_persons_own_folder_and_runs_on_a_copy() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let ask = |root: &Path, trial: bool| check_for(root, trial, Some(home));
        // Where the app keeps things by itself, before any host left a note there, and by another name for it.
        let own = usual(home)[0].clone();
        std::fs::create_dir_all(own.join("data")).unwrap();
        std::fs::write(own.join("data/remote-hosts.json"), "{}").unwrap();
        let refused = ask(&own, true).unwrap_err();
        assert!(refused.contains("a trial can't run on it"), "{refused}");
        assert_eq!(std::fs::read_dir(own.join("data")).unwrap().count(), 1, "nothing is written there");
        #[cfg(unix)]
        {
            let link = home.join("link");
            std::os::unix::fs::symlink(&own, &link).unwrap();
            assert!(ask(&link, true).is_err());
        }
        // A folder that a person named for their own host: a trial may run there until a host that is none did.
        let named = home.join("named");
        std::fs::create_dir_all(&named).unwrap();
        ask(&named, true).unwrap();
        ask(&named, false).unwrap();
        assert!(ask(&named, true).is_err());
        // Moved, it is the same folder. A copy is another one.
        let copy = home.join("copy");
        std::fs::create_dir_all(copy.join("data")).unwrap();
        std::fs::copy(note_of(&named), note_of(&copy)).unwrap();
        ask(&copy, true).unwrap();
        let moved = home.join("moved");
        std::fs::rename(&named, &moved).unwrap();
        #[cfg(unix)]
        assert!(ask(&moved, true).is_err());
        ask(&moved, false).unwrap();
        assert!(ask(&moved, true).is_err());
    }
}
